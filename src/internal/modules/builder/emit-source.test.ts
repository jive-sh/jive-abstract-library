import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { currentEnvironment } from "../../common/environment";
import { PackageJsonSchema, REQUIRED_SCRIPTS } from "../../public/manifest";
import { DaemonImpl } from "../daemon/impl";
import { GitImpl } from "../git/impl";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import type { SpawnProcessInput } from "../os-platform/interface";
import { PackageImpl } from "../package/impl";
import { BuilderImpl } from "./impl";

/** The build's emit of a package's source with the package's own TypeScript and tsconfig.json, both real. */

// Each test runs the compiler, which on a busy machine waits for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

const NODE_MODULES = join(import.meta.dir, "../../../../node_modules");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "emit-source-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makePackage(files: Readonly<Record<string, string>>): string {
  const root = mkdtempSync(join(scratch, "package-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  symlinkSync(NODE_MODULES, join(root, "node_modules"));
  return root;
}

const manifest = Schema.decodeUnknownSync(PackageJsonSchema)({
  $schema: "./package.schema.json",
  name: "@acme/emitted",
  version: "1.0.0",
  license: "MIT",
  scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "true"])),
  jive: {
    cicd: {
      deploy: { verb: "Publish", branches: { main: ["latest"] }, previews: false, sequentially: true },
      runsOnPullRequests: true,
      runsOn: "ubuntu-latest",
      requiredSecrets: [],
    },
    library: { daemons: [], copy: [] },
  },
});

function build(root: string) {
  const real = new OSPlatformImpl();
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return root;
    },
    *getExecutablePath() {
      return process.execPath;
    },
    *spawnProcess(input: SpawnProcessInput) {
      return yield* real.spawnProcess(input);
    },
  });
  return Effect.runPromise(
    pipe(
      effunct(function* () {
        yield* (yield* libraryModules.Builder).build({ localOnly: true, maybeTarget: Option.none() });
      })(),
      Effect.result,
      Effect.provide(
        pipe(
          BuilderImpl.Layer,
          Layer.provideMerge(
            Layer.mergeAll(
              DaemonImpl.mockLayer({
                *discoverNames() {
                  return [];
                },
              }),
              GitImpl.mockLayer({
                *getRemoteOrigin() {
                  return Option.none();
                },
              }),
              PackageImpl.mockLayer({
                *load() {
                  return manifest;
                },
              }),
            ),
          ),
          Layer.provideMerge(osPlatform),
          Layer.provideMerge(BunFileSystem.layer),
        ),
      ),
    ),
  );
}

/** Every file under a folder but what is installed, by path from it, with its text. */
const filesIn = (dir: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.parentPath.includes("node_modules"))
      .map((entry) => join(entry.parentPath, entry.name))
      .toSorted()
      .map((path) => [relative(dir, path), readFileSync(path, "utf8")]),
  );
const without = (files: Readonly<Record<string, string>>, folder: string) =>
  Object.fromEntries(Object.entries(files).filter(([path]) => !path.startsWith(`${folder}/`)));

const OPTIONS = {
  target: "ESNext",
  module: "Preserve",
  moduleResolution: "bundler",
  allowImportingTsExtensions: true,
  noEmit: true,
  strict: true,
  skipLibCheck: true,
  types: [],
};
const tsconfig = (more: Readonly<Record<string, unknown>>, options: Readonly<Record<string, unknown>> = {}) =>
  JSON.stringify({ compilerOptions: { ...OPTIONS, ...options }, ...more });

test("a package whose tsconfig.json includes test and scripts builds, and ships neither", async () => {
  const root = makePackage({
    "tsconfig.json": tsconfig({ include: ["src", "test", "scripts", "*.ts"] }),
    "src/index.ts": 'export { helper } from "./helper";\n',
    "src/helper.ts": "export const helper = 1;\n",
    "test/helper.test.ts": 'import { helper } from "../src/helper";\nexport const checked = helper;\n',
    // An error here is the type check's to report.
    "test/wrong.ts": 'export const wrong: number = "one";\n',
    "scripts/run.mts": 'import "../src/index";\n',
    "config.ts": "export const config = 1;\n",
  });
  expect(await build(root)).toEqual(Result.void);
  expect(Object.keys(filesIn(join(root, "dist")))).toEqual([
    ".jive-build-manifest.json",
    "base/dist/helper.js",
    "base/dist/helper.js.map",
    "base/dist/index.js",
    "base/dist/index.js.map",
    "base/package.json",
    "base/src/helper.ts",
    "base/src/index.ts",
  ]);
});

/** What a package's own config can say about its emit: a chain of `extends`, `paths`, `exclude`, a JSX runtime and types beside src. */
const CONFIGURED = {
  "config/strict.json": tsconfig({}, { jsx: "react", jsxFactory: "h", removeComments: true }),
  "tsconfig.json": JSON.stringify({
    extends: "./config/strict.json",
    compilerOptions: { paths: { "@/*": ["./src/*"] } },
    include: ["src", "types"],
    exclude: ["src/left-out"],
  }),
  "types/global.d.ts": "declare const VERSION: string;\ndeclare namespace JSX {\n  interface IntrinsicElements {\n    readonly br: {};\n  }\n}\n",
  "src/index.ts":
    '/** Dropped by removeComments. */\nexport { view } from "./view.tsx";\nexport { helper } from "@/deep/helper";\nexport const version = VERSION;\n',
  "src/view.tsx": "const h = (tag: string) => tag;\nexport const view = <br />;\n",
  "src/deep/helper.mts": "export const helper = 1;\n",
  "src/deep/helper.ts": "export const helper = 1;\n",
  "src/legacy.cts": "const legacy = 1;\nexport = legacy;\n",
  "src/left-out/broken.ts": 'export const broken: number = "one";\n',
};

test("emits byte for byte what the package's own tsc emits with its tsconfig.json", async () => {
  const root = makePackage(CONFIGURED);
  const own = ["--noEmit", "false", "--declaration", "false", "--declarationMap", "false", "--sourceMap", "--rewriteRelativeImportExtensions"];
  const plain = Bun.spawnSync(
    ["node", join(NODE_MODULES, "typescript/bin/tsc"), "-p", "tsconfig.json", "--rootDir", "src", "--outDir", "dist/base/dist", ...own],
    {
      cwd: root,
      env: { ...currentEnvironment(), NODE_DISABLE_COMPILE_CACHE: "1" },
    },
  );
  expect({ exitCode: plain.exitCode, output: plain.stdout.toString() }).toEqual({ exitCode: 0, output: "" });
  const expected = filesIn(join(root, "dist/base/dist"));
  expect(Object.keys(expected).filter((path) => !path.endsWith(".map"))).toEqual(["deep/helper.js", "deep/helper.mjs", "index.js", "legacy.cjs", "view.js"]);
  expect(expected).toMatchObject({ "index.js": expect.not.stringContaining("Dropped") });

  expect(await build(root)).toEqual(Result.void);
  expect(filesIn(join(root, "dist/base/dist"))).toEqual(expected);
});

test("a failed build names the package's own files, and no build leaves a file outside dist", async () => {
  const wrong = { ...CONFIGURED, "src/wrong.ts": 'export const wrong: number = "one";\n' };
  const root = makePackage(wrong);
  const before = filesIn(root);
  const failure = Option.getOrThrow(Result.getFailure(await build(root)));
  expect(failure).toMatch(/^tsc failed with exit code 2:\n/);
  expect(Bun.stripANSI(failure)).toContain("src/wrong.ts:1:14 - error TS2322");
  expect(without(filesIn(root), "dist")).toEqual(before);

  rmSync(join(root, "src/wrong.ts"));
  expect(await build(root)).toEqual(Result.void);
  expect(Object.keys(without(filesIn(root), "dist"))).toEqual(Object.keys(CONFIGURED).toSorted());
});

test("source that imports a file from outside src still fails, naming both", async () => {
  const root = makePackage({
    "tsconfig.json": tsconfig({ include: ["src", "test"] }),
    "src/index.ts": 'export { shared } from "../test/shared";\n',
    "test/shared.ts": "export const shared = 1;\n",
  });
  const failure = Bun.stripANSI(Option.getOrThrow(Result.getFailure(await build(root))));
  expect(failure).toContain(`error TS6059: File '${join(root, "test/shared.ts")}' is not under 'rootDir'`);
  expect(failure).toContain("src/index.ts:1:24 - error TS6059");
});
