import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Layer, Result, pipe } from "effect";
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
 * tracked by git.
 */
const select = async (input: { readonly files: Readonly<Record<string, string>>; readonly changedFiles: ReadonlyArray<string> }): Promise<TestSelection> =>
  Result.getOrThrow((await selectIn({ ...input, links: {} })).result);

/** `select`, in a package that also has `links`: a node_modules path to the package folder it links to, as a workspace install makes. */
async function selectIn(input: {
  readonly files: Readonly<Record<string, string>>;
  readonly changedFiles: ReadonlyArray<string>;
  readonly links: Readonly<Record<string, string>>;
}) {
  const rootDir = mkdtempSync(join(tmpdir(), "test-selection-"));
  packageDirs.push(rootDir);
  for (const [path, text] of Object.entries(input.files)) {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), text);
  }
  for (const [link, target] of Object.entries(input.links)) {
    mkdirSync(dirname(join(rootDir, link)), { recursive: true });
    symlinkSync(join(rootDir, target), join(rootDir, link));
  }
  return { rootDir, result: await selectAt({ rootDir, trackedFiles: Object.keys(input.files), changedFiles: input.changedFiles }) };
}

function selectAt(input: { readonly rootDir: string; readonly trackedFiles: ReadonlyArray<string>; readonly changedFiles: ReadonlyArray<string> }) {
  const layer = pipe(
    TestSelectionImpl.Layer,
    Layer.provideMerge(
      GitImpl.mockLayer({
        *listTrackedFiles() {
          return input.trackedFiles;
        },
      }),
    ),
    Layer.provideMerge(
      OSPlatformImpl.mockLayer({
        *getCurrentDirectory() {
          return input.rootDir;
        },
      }),
    ),
    Layer.provideMerge(BunFileSystem.layer),
  );
  return Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* (yield* libraryModules.TestSelection).selectTestsAffectedBy(input.changedFiles);
      })(),
      Effect.result,
      Effect.provide(layer),
    ),
  );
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
  { name: "the manifest", changed: "package.json" },
  { name: "a workspace package's manifest", changed: "workspace/package.json" },
  { name: "the lockfile", changed: "bun.lock" },
  { name: "the tsconfig", changed: "tsconfig.json" },
  { name: "a tsconfig another extends", changed: "tsconfig.base.json" },
  { name: "bunfig.toml", changed: "bunfig.toml" },
])("selects every test when $name changed", async ({ changed }) => {
  expect(await select({ files: TWO_TESTS, changedFiles: ["src/a.ts", changed] })).toEqual(TestSelection.Everything({ reason: `${changed} changed` }));
});

describe("selects every test when a test depends on an import nothing can follow", () => {
  test("a computed import()", async () => {
    const files = { ...TWO_TESTS, "src/a.ts": `const name = "./b";\nexport const a = await import(name);\n` };
    expect(await select({ files, changedFiles: ["README.md"] })).toEqual(
      TestSelection.Everything({
        reason: `the import graph can't follow src/a.ts's import(name), which src/a.test.ts depends on`,
      }),
    );
  });

  test("a computed require()", async () => {
    const files = { ...TWO_TESTS, "src/b.test.ts": `const name = "./b";\nrequire(name);\n` };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(
      TestSelection.Everything({
        reason: `the import graph can't follow src/b.test.ts's require(name)`,
      }),
    );
  });

  test("a relative import of a file that is not there", async () => {
    const files = { ...TWO_TESTS, "src/middle.ts": `import { a } from "./removed";\nexport const middle = a;\n` };
    expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(
      TestSelection.Everything({
        reason: `the import graph can't follow src/middle.ts's import of "./removed", which src/a.test.ts depends on`,
      }),
    );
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
    const { result } = await selectIn({ files, changedFiles: ["workspace/index.ts"], links: { "node_modules/workspace-package": "workspace" } });
    expect(result).toEqual(Result.succeed(TestSelection.Affected({ testFiles: ["src/uses.test.ts"], total: 2 })));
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
      "src/cli.test.ts": 'Bun.spawn(["bun", "-e", `import { middle } from ${JSON.stringify(import.meta.dir + "/middle.ts")}`]);\n',
    };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/a.test.ts", "src/cli.test.ts"], total: 3 }));
  });

  test("a folder of fixtures a test reads", async () => {
    const files = {
      ...TWO_TESTS,
      "src/recorded/page.json": `{}\n`,
      "src/fixtures.test.ts": `import { join } from "node:path";\nconst read = (file: string) => Bun.file(join(import.meta.dir, "recorded", file));\nconsole.log(read);\n`,
    };
    expect(await select({ files, changedFiles: ["src/recorded/page.json"] })).toEqual(
      TestSelection.Affected({ testFiles: ["src/fixtures.test.ts"], total: 3 }),
    );
  });

  test("but not a string of dots and slashes, which would name every file", async () => {
    const files = { ...TWO_TESTS, "src/b.test.ts": `import { b } from "./b";\nconsole.log(b, "../..", ".", "/");\n` };
    expect(await select({ files, changedFiles: ["src/a.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/a.test.ts"], total: 2 }));
  });
});

test("follows a cycle of imports once around", async () => {
  const files = {
    ...TWO_TESTS,
    "src/a.ts": `import { middle } from "./middle";\nexport const a = () => middle;\n`,
    "src/b.test.ts": `import { a } from "./a";\nconsole.log(a);\n`,
  };
  expect(await select({ files, changedFiles: ["src/middle.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/a.test.ts", "src/b.test.ts"], total: 2 }));
});

test("fails on a tsconfig.json TypeScript can't open, rather than resolving imports as if there were none", async () => {
  const { rootDir, result } = await selectIn({ files: { ...TWO_TESTS, "tsconfig.json": "" }, changedFiles: ["src/b.ts"], links: {} });
  expect(Result.isSuccess(result)).toBe(true);
  chmodSync(join(rootDir, "tsconfig.json"), 0o000);
  const again = await selectAt({ rootDir, trackedFiles: Object.keys(TWO_TESTS), changedFiles: ["src/b.ts"] });
  expect(again).toEqual(
    expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(new RegExp(`^Cannot read ${join(rootDir, "tsconfig.json")}: `)) }),
  );
});

test("resolves imports with the package's own tsconfig paths", async () => {
  const files = {
    ...TWO_TESTS,
    "tsconfig.json": JSON.stringify({ compilerOptions: { module: "preserve", moduleResolution: "bundler", paths: { "@/*": ["./src/*"] } } }),
    "src/b.test.ts": `import { b } from "@/b";\nconsole.log(b);\n`,
  };
  expect(await select({ files, changedFiles: ["src/b.ts"] })).toEqual(TestSelection.Affected({ testFiles: ["src/b.test.ts"], total: 2 }));
});

test("selectFilesAffectedBy selects only affected candidate files outside *.test.ts, such as e2e/*.e2e.ts", async () => {
  const files = {
    "e2e/support/shared.ts": `export const shared = 1;\n`,
    "e2e/support/onlyA.ts": `export const onlyA = 2;\n`,
    "e2e/a.e2e.ts": `import { shared } from "./support/shared";\nimport { onlyA } from "./support/onlyA";\nconsole.log(shared, onlyA);\n`,
    "e2e/b.e2e.ts": `import { shared } from "./support/shared";\nconsole.log(shared);\n`,
    "README.md": "# App\n",
  };
  const rootDir = mkdtempSync(join(tmpdir(), "test-selection-candidates-"));
  packageDirs.push(rootDir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), text);
  }
  const runSelect = (changedFiles: ReadonlyArray<string>) =>
    Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.TestSelection).selectFilesAffectedBy({
            changedFiles,
            candidateFiles: ["e2e/a.e2e.ts", "e2e/b.e2e.ts"],
          });
        })(),
        Effect.provide(
          pipe(
            TestSelectionImpl.Layer,
            Layer.provideMerge(
              GitImpl.mockLayer({
                *listTrackedFiles() {
                  return Object.keys(files);
                },
              }),
            ),
            Layer.provideMerge(
              OSPlatformImpl.mockLayer({
                *getCurrentDirectory() {
                  return rootDir;
                },
              }),
            ),
            Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );
  expect(await runSelect(["e2e/support/onlyA.ts"])).toEqual(TestSelection.Affected({ testFiles: ["e2e/a.e2e.ts"], total: 2 }));
  expect(await runSelect(["e2e/support/shared.ts"])).toEqual(TestSelection.Affected({ testFiles: ["e2e/a.e2e.ts", "e2e/b.e2e.ts"], total: 2 }));
  expect(await runSelect(["README.md"])).toEqual(TestSelection.Affected({ testFiles: [], total: 2 }));
});
