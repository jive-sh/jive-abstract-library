import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { GitImpl } from "../git/impl";
import { OSPlatformImpl } from "../os-platform/impl";
import { TestSelectionImpl } from "./impl";
import { TestSelection } from "./interface";

const packageDirs: string[] = [];
afterAll(() => packageDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/**
 * Selects the tests `changedFiles` need in a package of `files` (path from the package root to source), all of them
 * tracked by git, plus `links` (a node_modules path to the package folder it links to, as a workspace install makes).
 */
async function select(input: {
  readonly files: Readonly<Record<string, string>>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly links?: Readonly<Record<string, string>>;
}): Promise<TestSelection> {
  const rootDir = mkdtempSync(join(tmpdir(), "test-selection-"));
  packageDirs.push(rootDir);
  for (const [path, text] of Object.entries(input.files)) {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), text);
  }
  for (const [link, target] of Object.entries(input.links ?? {})) {
    mkdirSync(dirname(join(rootDir, link)), { recursive: true });
    symlinkSync(join(rootDir, target), join(rootDir, link));
  }
  const trackedFiles = Object.keys(input.files);
  const layer = pipe(
    TestSelectionImpl.Layer,
    Layer.provideMerge(GitImpl.mockLayer({ *listTrackedFiles() { return trackedFiles; } })),
    Layer.provideMerge(OSPlatformImpl.mockLayer({ *getCurrentDirectory() { return rootDir; } })),
    Layer.provideMerge(BunFileSystem.layer),
  );
  return Effect.runPromise(pipe(
    effunct(function* () {
      return yield* (yield* libraryModules.TestSelection).selectTestsAffectedBy(input.changedFiles);
    })(),
    Effect.provide(layer),
  ));
}

/** A package where `a.test.ts` reaches `src/a.ts` through `src/middle.ts`, and `b.test.ts` imports only `src/b.ts`. */
const TWO_TESTS = {
  "src/a.ts": `export const a = 1;\n`,
  "src/middle.ts": `import { a } from "./a";\nexport const middle = a + 1;\n`,
  "src/b.ts": `export const b = 2;\n`,
  "src/a.test.ts": `import { middle } from "./middle";\nconsole.log(middle);\n`,
  "src/b.test.ts": `import { b } from "./b.ts";\nconsole.log(b);\n`,
  "README.md": "# A package\n",
};

describe("selects the tests that import a changed file", () => {
  test.each([
    { name: "through another file", changedFiles: ["src/a.ts"], testFiles: ["src/a.test.ts"] },
    { name: "directly, with the extension written", changedFiles: ["src/b.ts"], testFiles: ["src/b.test.ts"] },
    { name: "when the test itself changed", changedFiles: ["src/b.test.ts"], testFiles: ["src/b.test.ts"] },
    { name: "for each of several changes", changedFiles: ["src/a.ts", "src/b.ts"], testFiles: ["src/a.test.ts", "src/b.test.ts"] },
    { name: "and none for a file no test imports", changedFiles: ["README.md"], testFiles: [] },
    { name: "and none for no change", changedFiles: [], testFiles: [] },
  ])("$name", async ({ changedFiles, testFiles }) => {
    expect(await select({ files: TWO_TESTS, changedFiles })).toEqual(TestSelection.Affected({ testFiles, total: 2 }));
  });
});

test.each([
  { name: "the manifest", changedFiles: ["package.json"] },
  { name: "a workspace package's manifest", changedFiles: ["src/a.ts", "workspace/package.json"] },
  { name: "the lockfile", changedFiles: ["bun.lock"] },
  { name: "the tsconfig", changedFiles: ["tsconfig.json"] },
  { name: "a tsconfig another extends", changedFiles: ["tsconfig.base.json"] },
  { name: "bunfig.toml", changedFiles: ["bunfig.toml"] },
])("selects every test when $name changed", async ({ changedFiles }) => {
  const changed = changedFiles.at(-1);
  expect(await select({ files: TWO_TESTS, changedFiles })).toEqual(TestSelection.Everything({ reason: `${changed} changed` }));
});

describe("selects every test when a test depends on an import nothing can follow", () => {
  test("a computed import()", async () => {
    const files = { ...TWO_TESTS, "src/a.ts": `const name = "./b";\nexport const a = await import(name);\n` };
    expect(await select({ files, changedFiles: ["README.md"] })).toEqual(TestSelection.Everything({
      reason: `the import graph can't follow src/a.ts's import(name), which src/a.test.ts depends on`,
    }));
  });

  test("a computed require()", async () => {
    const files = { ...TWO_TESTS, "src/b.test.ts": `const name = "./b";\nrequire(name);\n` };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(TestSelection.Everything({
      reason: `the import graph can't follow src/b.test.ts's require(name)`,
    }));
  });

  test("a relative import of a file that is not there", async () => {
    const files = { ...TWO_TESTS, "src/middle.ts": `import { a } from "./removed";\nexport const middle = a;\n` };
    expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(TestSelection.Everything({
      reason: `the import graph can't follow src/middle.ts's import of "./removed", which src/a.test.ts depends on`,
    }));
  });

  test("but not when no test depends on it", async () => {
    const files = { ...TWO_TESTS, "scripts/tool.ts": `const name = "../src/b";\nawait import(name);\n` };
    expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/b.test.ts"], total: 2 }));
  });
});

describe("follows what an import resolves to", () => {
  test("a workspace package, through its node_modules link", async () => {
    const files = {
      "workspace/package.json": JSON.stringify({ name: "workspace-package", main: "index.ts" }),
      "workspace/index.ts": `export const value = 1;\n`,
      "src/uses.test.ts": `import { value } from "workspace-package";\nconsole.log(value);\n`,
      "src/other.test.ts": `console.log(1);\n`,
    };
    expect(await select({ files, changedFiles: ["workspace/index.ts"], links: { "node_modules/workspace-package": "workspace" } }))
      .toEqual(TestSelection.Affected({ testFiles: ["src/uses.test.ts"], total: 2 }));
  });

  test("a JavaScript module and a JSON file", async () => {
    const files = {
      "src/data.json": `{ "value": 1 }\n`,
      "src/legacy.js": `module.exports = require("./data.json");\n`,
      "src/legacy.test.ts": `import legacy from "./legacy.js";\nconsole.log(legacy);\n`,
      "src/other.test.ts": `console.log(1);\n`,
    };
    expect(await select({ files, changedFiles: ["src/data.json"] })).toEqual(TestSelection.Affected({ testFiles: ["src/legacy.test.ts"], total: 2 }));
  });

  test("but not an import type, which is erased before the test runs", async () => {
    const files = {
      ...TWO_TESTS,
      "src/types.ts": `export interface Shape { readonly side: number }\n`,
      "src/b.test.ts": `import type { Shape } from "./types.ts";\nconst shape: Shape = { side: 1 };\nconsole.log(shape);\n`,
    };
    expect(await select({ files, changedFiles: ["src/types.ts"] })).toEqual(TestSelection.Affected({ testFiles: [], total: 2 }));
  });
});

describe("follows a path a string names", () => {
  test("an entrypoint a test runs, from the package root", async () => {
    const files = {
      ...TWO_TESTS,
      "src/entrypoints/cli.ts": `import { b } from "../b";\nconsole.log(b);\n`,
      "src/cli.test.ts": `Bun.spawn(["bun", "src/entrypoints/cli.ts"]);\n`,
    };
    expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/b.test.ts", "src/cli.test.ts"], total: 3 }));
  });

  test("a module a test runs, from its own folder", async () => {
    const files = {
      ...TWO_TESTS,
      "src/cli.test.ts": "Bun.spawn([\"bun\", \"-e\", `import { middle } from ${JSON.stringify(import.meta.dir + \"/middle.ts\")}`]);\n",
    };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/a.test.ts", "src/cli.test.ts"], total: 3 }));
  });

  test("a folder of fixtures a test reads", async () => {
    const files = {
      ...TWO_TESTS,
      "src/recorded/page.json": `{}\n`,
      "src/fixtures.test.ts": `import { join } from "node:path";\nconst read = (file: string) => Bun.file(join(import.meta.dir, "recorded", file));\nconsole.log(read);\n`,
    };
    expect(await select({ files, changedFiles: ["src/recorded/page.json"] })).toEqual(TestSelection.Affected({ testFiles: ["src/fixtures.test.ts"], total: 3 }));
  });

  test("but not a string of dots and slashes, which would name every file", async () => {
    const files = { ...TWO_TESTS, "src/b.test.ts": `import { b } from "./b";\nconsole.log(b, "../..", ".", "/");\n` };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/a.test.ts"], total: 2 }));
  });
});

test("resolves imports with the package's own tsconfig paths", async () => {
  const files = {
    ...TWO_TESTS,
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler", paths: { "@/*": ["./src/*"] } } }),
    "src/b.test.ts": `import { b } from "@/b";\nconsole.log(b);\n`,
  };
  expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/b.test.ts"], total: 2 }));
});
