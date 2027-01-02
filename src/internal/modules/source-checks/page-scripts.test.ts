import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, pipe } from "effect";
import { findPageScripts } from "./page-scripts";

const scratch = join(tmpdir(), `page-scripts-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** What the audit finds in a package holding `files`, all tracked but `untracked`. */
const found = (input: { readonly files: Readonly<Record<string, string>>; readonly untracked: ReadonlyArray<string> }) => {
  mkdirSync(scratch, { recursive: true });
  const rootDir = mkdtempSync(join(scratch, "package-"));
  for (const [path, text] of Object.entries(input.files)) {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), text);
  }
  const trackedFiles = Object.keys(input.files).filter((path) => !input.untracked.includes(path));
  return Effect.runPromise(
    pipe(
      Effect.gen(() => findPageScripts({ rootDir, trackedFiles })),
      Effect.provide(BunFileSystem.layer),
    ),
  );
};

const ALLOWED = {
  "src/components/Showcase.astro": [
    "---",
    'import { EXAMPLES } from "../data/examples";',
    'import type { Props as ShowcaseProps } from "./showcase";',
    "const { title } = Astro.props;",
    "---",
    "",
    "<h2>{title}</h2>",
    "<script>",
    '  import "./showcase";',
    "</script>",
    '<script type="application/ld+json">{ "@type": "WebSite" }</script>',
    "",
  ].join("\n"),
  "public/index.html": '<!doctype html>\n<html><body><script type="module" src="./main.js"></script></body></html>\n',
  "src/content/docs/index.mdx":
    "---\ntitle: Home\n---\n\nimport { Card } from '@astrojs/starlight/components';\nimport Showcase from '../../components/Showcase.astro';\n\n<Showcase />\n",
  "src/components/Plain.astro": "<p>No script at all.</p>\n",
};

test("passes pages whose script is imports, Astro's props, or data", async () => {
  expect(await found({ files: ALLOWED, untracked: [] })).toEqual([]);
});

test.each([
  {
    kind: "a <script> with code in an Astro page",
    path: "src/components/Showcase.astro",
    text: '<div data-showcase></div>\n<script>\n  import { mount } from "./showcase";\n  for (const root of document.querySelectorAll("[data-showcase]")) mount(root);\n</script>\n',
    line: 4,
  },
  {
    kind: "a value in an Astro frontmatter",
    path: "src/pages/index.astro",
    text: '---\nimport Layout from "../layouts/Layout.astro";\nconst title = "Home";\n---\n<Layout title={title} />\n',
    line: 3,
  },
  {
    kind: "a props read that also computes",
    path: "src/pages/card.astro",
    text: "---\nconst { count } = Astro.props;\nconst doubled = count * 2;\n---\n<p>{doubled}</p>\n",
    line: 3,
  },
  {
    kind: "an inline script in HTML",
    path: "site/index.html",
    text: "<html>\n<body>\n<script>\nwindow.started = Date.now();\n</script>\n</body>\n</html>\n",
    line: 4,
  },
  { kind: "an export in MDX", path: "docs/guide.mdx", text: "# Guide\n\nexport const year = 2027;\n\nText.\n", line: 3 },
  {
    kind: "a Vue component's script",
    path: "src/Counter.vue",
    text: '<script setup lang="ts">\nconst count = 0;\n</script>\n<template><p>{{ count }}</p></template>\n',
    line: 2,
  },
  { kind: "a Svelte component's script", path: "src/Counter.svelte", text: "<script>\n  let count = 0;\n</script>\n<p>{count}</p>\n", line: 2 },
])("refuses $kind, at the line of its first statement", async ({ path, text, line }) => {
  const refusals = await found({ files: { [path]: text }, untracked: [] });
  expect(refusals).toHaveLength(1);
  expect(refusals.join()).toStartWith(`${path}:${line}: script code in a page, which the lint can't read: move it into a .ts file`);
});

test("leaves a page git doesn't track, such as one a build writes", async () => {
  expect(await found({ files: { "dist/index.html": "<script>\nwindow.built = true;\n</script>\n" }, untracked: ["dist/index.html"] })).toEqual([]);
});
