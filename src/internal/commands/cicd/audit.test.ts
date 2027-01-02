import { afterAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Option, Record, Schema, pipe } from "effect";
import {
  BIN_DIR,
  BUNFIG_FILE,
  CLI_CMD_NAME,
  DELEGATED_AUDIT_ENV,
  NODE_MODULES_DIR,
  OUTDIR,
  PACKAGE_SCHEMA_FILE,
  PACKAGE_SCHEMA_REF,
  RENOVATE_CONFIG_FILE,
  RENOVATE_PRESET,
} from "../../common/constants";
import { currentEnvironment, environmentVariable } from "../../modules/os-platform/environment";
import { jsonFileText } from "../../modules/package/json";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../public/pipeline-context";
import { TSCONFIG_FILE } from "../../modules/typescript/tsconfig";
import { platformBinaryFile } from "../../modules/builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS } from "../../modules/builder/interface";
import { OUT_OF_REACH_SUFFIX } from "../../public/build-checkout";
import { listCopyablePaths } from "../../public/copy";
import { makePackageJsonSchema } from "../../public/manifest";
import { renderPackageSchema } from "../../public/package-schema";

const PACKAGE_ROOT = resolve(import.meta.dir, "../../../..");
const ENTRYPOINT = resolve(PACKAGE_ROOT, "src/entrypoints/jive-library.ts");

/** How the hook is started: from this package's source, or as the binary its build compiled for this machine, which a consumer's `jive-library` runs. */
interface Launch {
  readonly cmd: ReadonlyArray<string>;
  readonly argv0: string;
}
const FROM_SOURCE: Launch = { cmd: ["bun", ENTRYPOINT, "cicd", "audit"], argv0: "bun" };
const maybeCompiled = pipe(
  Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch),
  Option.map((platform) => resolve(PACKAGE_ROOT, OUTDIR, platform.id, platformBinaryFile(platform))),
  Option.filter((binary) => existsSync(binary)),
);
const isBaseBuildTarget = Option.exists(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => target.trim() === BASE_PACKAGE_DIR);
if (Option.isNone(maybeCompiled) && "CI" in process.env && !isBaseBuildTarget) {
  throw new Error(`${resolve(PACKAGE_ROOT, OUTDIR)} holds no ${CLI_CMD_NAME} for ${process.platform}-${process.arch}: CI runs the build before this test`);
}

/** This package's own dependencies, which give the package under audit its `tsc` and Bun's types. */
const NODE_MODULES = resolve(PACKAGE_ROOT, NODE_MODULES_DIR);

/** The shared tsconfig, by path, since the package under audit can't reach this package by its name. */
const SHARED_TSCONFIG = resolve(PACKAGE_ROOT, TSCONFIG_FILE);

/** GitHub's run history as the fake API serves it: the commit the last passed run tested, if any. */
let maybeLastPassedCommit = Option.none<string>();
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () =>
    Response.json({
      workflow_runs: Option.toArray(maybeLastPassedCommit).map((head_sha) => ({ head_sha, html_url: "https://github.com/o/r/actions/runs/1" })),
    }),
});
const packageDirs: string[] = [];
afterAll(async () => {
  await api.stop(true);
  packageDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string> }): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...input.args], { cwd: input.cwd });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const BASE_LIBRARY_MANIFEST = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "sample",
  version: "1.0.0",
  license: "MIT",
  type: "module",
  scripts: {
    "jive:cicd:build:plan": "jive-library cicd build-plan",
    "jive:cicd:build": "jive-library cicd build",
    "jive:cicd:audit": "jive-library cicd audit",
    "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
    "jive:cicd:deploy": "jive-library cicd deploy",
  },
  jive: {
    library: {
      copy: [] as const,
    },
  },
};

async function writeFreshPackageSchema(dir: string): Promise<void> {
  const copyablePaths = await Effect.runPromise(pipe(listCopyablePaths({ rootDir: dir, extraReservedPaths: [] }), Effect.provide(BunFileSystem.layer)));
  writeFileSync(join(dir, PACKAGE_SCHEMA_FILE), renderPackageSchema(makePackageJsonSchema({ copyablePaths })));
}

/**
 * A package whose `a.test.ts` imports `a.ts` and `b.test.ts` imports `b.ts`, committed, then a second commit changing
 * `a.ts`. Returns its folder and the first commit.
 */
async function makePackage(): Promise<{ readonly dir: string; readonly firstCommit: string }> {
  const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
  packageDirs.push(dir);
  mkdirSync(join(dir, "src"));
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  writeFileSync(join(dir, ".gitignore"), `node_modules\n${PACKAGE_SCHEMA_FILE}\n`);
  writeFileSync(join(dir, "package.json"), jsonFileText(BASE_LIBRARY_MANIFEST));
  writeFileSync(join(dir, RENOVATE_CONFIG_FILE), `${JSON.stringify({ extends: [RENOVATE_PRESET] })}\n`);
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: SHARED_TSCONFIG, include: ["src"] }));
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = 1;\n");
  writeFileSync(join(dir, "src", "b.ts"), "export const b: number = 2;\n");
  writeFileSync(
    join(dir, "src", "a.test.ts"),
    `import { expect, test } from "bun:test";\nimport { a } from "./a";\n\ntest("a is positive", () => {\n  expect(a).toBeGreaterThan(0);\n});\n`,
  );
  writeFileSync(
    join(dir, "src", "b.test.ts"),
    `import { expect, test } from "bun:test";\nimport { b } from "./b";\n\ntest("b is positive", () => {\n  expect(b).toBeGreaterThan(0);\n});\n`,
  );
  await writeFreshPackageSchema(dir);
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "first"] });
  const firstCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = 3;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "second"] });
  return { dir, firstCommit };
}

/** Runs the `audit` hook in `dir` as a GitHub Actions push run of `main` would, with the fake API as GitHub's. */
async function audit(input: { readonly dir: string; readonly launch: Launch }, envOverrides: Readonly<Record<string, string>> = {}) {
  // Async spawn: the fake API is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn([...input.launch.cmd], {
    argv0: input.launch.argv0,
    cwd: input.dir,
    env: {
      ...pipe(currentEnvironment(), Record.remove(BUILD_TARGET_ENV_VAR_NAME), Record.remove(DELEGATED_AUDIT_ENV)),
      GITHUB_TOKEN: "run-token",
      // tsc otherwise leaves a compile cache in the temporary folder.
      NODE_DISABLE_COMPILE_CACHE: "1",
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: "main",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_WORKFLOW_REF: "o/r/.github/workflows/pipeline.yml@refs/heads/main",
      GITHUB_API_URL: api.url.origin,
      ...envOverrides,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { output: `${stdout}\n${stderr}`, exitCode };
}

test("runs only the tests that import a file changed since the last passed run", async () => {
  const { dir, firstCommit } = await makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`1 file(s) changed since ${firstCommit}, which the last passed run https://github.com/o/r/actions/runs/1 tested:\n  src/a.ts`);
  expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
  expect(output).toContain("Ran 1 test across 1 file.");
}, 60_000);

test("on a pull request, compares against the base branch's last passed push run and runs only affected tests", async () => {
  const { dir, firstCommit } = await makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  const { output, exitCode } = await audit(
    { dir, launch: FROM_SOURCE },
    {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REF_NAME: "12/merge",
      GITHUB_BASE_REF: "main",
      GITHUB_HEAD_REF: "feature/a",
    },
  );
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`1 file(s) changed since ${firstCommit}, which the last passed run https://github.com/o/r/actions/runs/1 tested:\n  src/a.ts`);
  expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
  expect(output).toContain("Ran 1 test across 1 file.");
}, 60_000);

test("runs every test, with git's reason, when the last passed run's commit is gone from origin", async () => {
  const { dir } = await makePackage();
  const gone = "0123456789abcdef0123456789abcdef01234567";
  maybeLastPassedCommit = Option.some(gone);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`git fetch origin ${gone} exited 128:\n`);
  expect(output).toContain(`Running every test file: ${gone}, which the last passed run https://github.com/o/r/actions/runs/1 tested, can't be fetched`);
}, 60_000);

test("runs every test when no run has passed on the branch", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Running every test file: there is no passed run to compare with: no push run of pipeline.yml has passed on main in o/r");
  expect(output).toContain("Ran 2 tests across 2 files.");
}, 60_000);

test("refuses a package that has code and no test file, saying how much code", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  rmSync(join(dir, "src", "a.test.ts"));
  rmSync(join(dir, "src", "b.test.ts"));
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain(
    "✗ The package has code and no test file: add tests beside what they test, in files named *.test.ts, which bun test runs. Its code is 2 file(s), such as src/a.ts, src/b.ts",
  );
}, 60_000);

test("refuses a setting of the jive block that the package's schema doesn't know, naming the one meant", async () => {
  const manifest = JSON.stringify({ jive: { library: { copy: [], cop: [] } } });
  const { output, exitCode } = await audit({ dir: await makePackageOf({ "package.json": manifest }), launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("package.json's jive.library.cop is not a setting: did you mean jive.library.copy?");
}, 60_000);

const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));

/** A package that git tracks, holding only `files`, by path (without default package.json / package.schema.json). */
function makeRawPackageOf(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
  packageDirs.push(dir);
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  for (const [path, text] of Object.entries({
    ".gitignore": `node_modules\n${PACKAGE_SCHEMA_FILE}\n`,
    [RENOVATE_CONFIG_FILE]: `${JSON.stringify({ extends: [RENOVATE_PRESET] })}\n`,
    ...files,
  })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  return dir;
}

/** A valid library package that git tracks, holding `files` plus a valid `package.json` and fresh `package.schema.json`. */
async function makePackageOf(files: Readonly<Record<string, string>>): Promise<string> {
  const maybeCustomManifest = Option.fromUndefinedOr(files["package.json"]);
  const manifestText = Option.isSome(maybeCustomManifest)
    ? jsonFileText({ ...BASE_LIBRARY_MANIFEST, ...Schema.decodeUnknownSync(JsonObject)(maybeCustomManifest.value) })
    : jsonFileText(BASE_LIBRARY_MANIFEST);
  const dir = makeRawPackageOf({ ...files, "package.json": manifestText });
  await writeFreshPackageSchema(dir);
  return dir;
}
const COVERS_SRC = JSON.stringify({ extends: SHARED_TSCONFIG, compilerOptions: { types: [] }, include: ["src"] });

test.each([
  { holding: "no code at all", files: { "README.md": "# Text\n" }, said: ["Nothing to lint or format: the package has no JavaScript or TypeScript file"] },
  { holding: "no code and a tsconfig.json", files: { "tsconfig.json": COVERS_SRC }, said: ["Nothing to lint or format"] },
  {
    holding: "only the code Convex generates",
    files: { "convex/_generated/api.js": "export const api = {};\n" },
    said: ["Nothing to lint or format: the package has no JavaScript or TypeScript file"],
  },
])(
  "passes a package with $holding, saying what there was nothing to check",
  async ({ files, said }) => {
    const { output, exitCode } = await audit({ dir: await makePackageOf(files), launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    for (const text of ["Nothing to type-check: the package has no TypeScript file", "Nothing to test: the package has no code", ...said]) {
      expect(output).toContain(text);
    }
    expect(output).not.toContain("error");
  },
  60_000,
);

test.each([
  { way: "covers none of it", files: { "tsconfig.json": COVERS_SRC }, said: "TS18003" },
  { way: "isn't there", files: {}, said: "TS5058" },
])(
  "fails a package with TypeScript when its tsconfig.json $way",
  async ({ files, said }) => {
    const { output, exitCode } = await audit({ dir: await makePackageOf({ ...files, "lib/index.ts": "export const answer = 42;\n" }), launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(said);
    expect(output).toMatch(/✗ tsc exited \d/);
  },
  60_000,
);

const FIXTURE = '{ "name": "fixture", "dependencies": { "third-party": "1.0.0" } }';
/** One file that tsconfig.json reads, and one or more for each reason it leaves others out, each clean for the lint. */
const PARTLY_READ = {
  "tsconfig.json": COVERS_SRC,
  "src/index.ts": 'export { helper } from "../lib/imported";\n',
  "lib/imported.ts": "export const helper = 1;\n",
  "src/view.ts": "export const view = 1;\n",
  "src/view.tsx": "export const view = 1;\n",
  "src/types.d.ts": "declare const VERSION: string;\n",
  "test/hooks.ts": "export const hooks = [VERSION];\n",
  "test/fakes/api.ts": "export const api = 1;\n",
  "tsconfig.tools.json": '{ "extends": "./tsconfig.json", "include": ["tools"] }',
  "tools/run.ts": "export const run = 1;\n",
  "design/tsconfig.json": '{ "extends": "../tsconfig.json", "include": ["."] }',
  "design/page.ts": "export const page = 1;\n",
  // In JavaScript, which needs no types of Bun's, as tsconfig.json gives none.
  "test/sum.test.js": 'import { expect, test } from "bun:test";\n\ntest("adds", () => {\n  expect(1 + 1).toBe(2);\n});\n',
};
const failuresIn = (output: string): ReadonlyArray<string> => output.split("\n").filter((line) => line.startsWith("✗ "));
const LEFT_OUT = "✗ the type check of files that tsconfig.json leaves out exited 2, with the options of";

test("type-checks what tsconfig.json leaves out too, and says how much", async () => {
  const dir = await makePackageOf(PARTLY_READ);
  writeFileSync(join(dir, "test", "untracked.ts"), 'export const untracked: number = "one";\n');
  rmSync(join(dir, "test", "fakes", "api.ts"));
  await writeFreshPackageSchema(dir);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output.split("\n").filter((line) => line.includes("TypeScript file(s)"))).toEqual([
    "Type-checking 1 TypeScript file(s) more with the options of design/tsconfig.json",
    "Type-checking 3 TypeScript file(s) more with the options of tsconfig.json",
  ]);
}, 60_000);

test("fails explicitly on a fixture whose dependencies aren't installed, catches type errors in it, and passes once installed", async () => {
  const uninstalled = {
    ...PARTLY_READ,
    "fixture/package.json": FIXTURE,
    "fixture/index.ts": 'export { third } from "third-party";\nexport const wrong: number = "one";\n',
    "fixture/theme.ts": "export const theme = 1;\n",
  };
  const failed = await audit({ dir: await makePackageOf(uninstalled), launch: FROM_SOURCE });
  expect({ exitCode: failed.exitCode, output: failed.output }).toMatchObject({ exitCode: 1 });
  expect(Bun.stripANSI(failed.output)).toContain("fixture/index.ts:2:14 - error TS2322");
  expect(failed.output).toContain(
    "✗ 1 TypeScript file(s) in fixture can't be type-checked: they import what isn't there (third-party):\n  fixture/index.ts\nInstall the dependencies of fixture",
  );
  // A sibling file in the same folder without missing imports is still checked normally.
  const siblingError = await audit({
    dir: await makePackageOf({ ...uninstalled, "fixture/theme.ts": 'export const theme: number = "one";\n' }),
    launch: FROM_SOURCE,
  });
  expect(siblingError.exitCode).toBe(1);
  expect(Bun.stripANSI(siblingError.output)).toContain("fixture/theme.ts:1:14 - error TS2322");

  // Once the fixture's dependency is installed and its code is correctly typed, the audit passes.
  const installed = {
    ...PARTLY_READ,
    "fixture/package.json": FIXTURE,
    "fixture/node_modules/third-party/package.json": '{ "name": "third-party", "types": "index.d.ts" }',
    "fixture/node_modules/third-party/index.d.ts": "export const third: number;\n",
    "fixture/index.ts": 'export { third } from "third-party";\nexport const answer: number = 1;\n',
    "fixture/theme.ts": "export const theme = 1;\n",
  };
  const green = await audit({ dir: await makePackageOf(installed), launch: FROM_SOURCE });
  expect({ exitCode: green.exitCode, output: green.output }).toMatchObject({ exitCode: 0 });
}, 120_000);

test.each([
  { where: "a folder in no tsconfig", file: "test/hooks.ts", tsconfig: "tsconfig.json" },
  { where: "a folder only another tsconfig names", file: "tools/run.ts", tsconfig: "tsconfig.json" },
  { where: "a folder with a tsconfig.json of its own", file: "design/page.ts", tsconfig: "design/tsconfig.json" },
  { where: "a .tsx file beside a .ts file of its name", file: "src/view.tsx", tsconfig: "tsconfig.json" },
])(
  "fails on a type error in $where",
  async ({ file, tsconfig }) => {
    const dir = await makePackageOf({ ...PARTLY_READ, [file]: 'export const wrong: number = "one";\n' });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(Bun.stripANSI(output)).toContain(`${file}:1:14 - error TS2322`);
    expect(failuresIn(output)).toEqual([`${LEFT_OUT} ${tsconfig}`]);
  },
  60_000,
);

test("lists the failures of every part of the type check, and an error in a file two of them read once", async () => {
  const wrong = 'export const wrong: number = "one";\n';
  const files = { "src/index.ts": wrong, "test/hooks.ts": `export { wrong as other } from "../src/index";\n${wrong}`, "design/page.ts": wrong };
  const { output, exitCode } = await audit({ dir: await makePackageOf({ ...PARTLY_READ, ...files }), launch: FROM_SOURCE });
  expect(exitCode).toBe(1);
  expect(failuresIn(output)).toEqual(["✗ tsc exited 2", `${LEFT_OUT} design/tsconfig.json`, `${LEFT_OUT} tsconfig.json`]);
  expect([...Bun.stripANSI(output).matchAll(/^src\/index\.ts.*TS2322/gm)]).toHaveLength(1);
}, 60_000);

test("checks each file with the options nearest to it, whatever those say of the output", async () => {
  const withDom = {
    extends: "../tsconfig.json",
    compilerOptions: { lib: ["ESNext", "DOM"], composite: true, noEmit: false, outDir: "out", rootDir: "src" },
    include: ["src"],
  };
  // Kept whole, as unknown: where the options lack the DOM, the lint's no-unsafe-member-access refuses `document.title` too, as
  // "a type that cannot be resolved", and this is about the type check alone.
  const page = "export const page: unknown = document;\nexport const first = (names: ReadonlyArray<string>) => names;\n";
  const files = { ...PARTLY_READ, "design/tsconfig.json": JSON.stringify(withDom), "design/page.ts": page };
  expect(await audit({ dir: await makePackageOf(files), launch: FROM_SOURCE })).toMatchObject({ exitCode: 0 });
  const { output, exitCode } = await audit({ dir: await makePackageOf({ ...files, "test/hooks.ts": page }), launch: FROM_SOURCE });
  expect(exitCode).toBe(1);
  // Only design's options have the DOM.
  expect(failuresIn(output)).toEqual([`${LEFT_OUT} tsconfig.json`]);
  expect(output).toContain("Cannot find name 'document'");
}, 60_000);

test("finds the package's own name where the build left the package, by what that exports", async () => {
  const built = {
    "package.json": '{ "name": "acme-widgets" }',
    ".gitignore": "node_modules\ndist\n",
    "dist/notes.txt": "kept by a build",
    // The program for one platform, which a build names as the package itself.
    "dist/darwin-arm64/package.json": '{ "name": "acme-widgets", "files": ["multi-call-binary"] }',
    "dist/demo/package.json": '{ "name": "acme-demo" }',
    "dist/published/package.json": '{ "name": "acme-widgets", "exports": { "./config.js": { "types": "./src/config.ts" } } }',
    "dist/published/src/config.ts": "export type Size = number;\n",
    "example/tsconfig.json": '{ "extends": "../tsconfig.json", "include": ["."] }',
  };
  const using = (path: string, value: string) => ({
    ...PARTLY_READ,
    ...built,
    "example/app.ts": `import type { Size } from "acme-widgets/${path}";\nexport const own: Size = ${value};\n`,
  });
  expect(await audit({ dir: await makePackageOf(using("config.js", "1")), launch: FROM_SOURCE })).toMatchObject({ exitCode: 0 });
  const mistyped = await audit({ dir: await makePackageOf(using("config.js", '"one"')), launch: FROM_SOURCE });
  expect(Bun.stripANSI(mistyped.output)).toContain("example/app.ts:2:14 - error TS2322");
  const unexported = await audit({ dir: await makePackageOf(using("other.js", "1")), launch: FROM_SOURCE });
  expect(Bun.stripANSI(unexported.output)).toContain("example/app.ts:1:27 - error TS2307");
  expect(failuresIn(unexported.output)).toEqual([`${LEFT_OUT} example/tsconfig.json`]);
}, 120_000);

test("type-checks an abstract template that extends and imports the package's own built output, and fails before a build", async () => {
  const rootTsconfig = JSON.stringify({
    extends: SHARED_TSCONFIG,
    compilerOptions: { types: [] },
    include: ["src"],
    exclude: ["dist", "node_modules", "src/template"],
  });
  const template = (value: string) => ({
    ...PARTLY_READ,
    "tsconfig.json": rootTsconfig,
    "package.json": '{ "name": "acme-widgets" }',
    ".gitignore": "node_modules\ndist\n",
    "src/template/package.json": '{ "name": "example-widget", "dependencies": { "acme-widgets": "workspace:*" } }',
    "src/template/tsconfig.json": '{ "extends": "acme-widgets/tsconfig.package.json" }',
    "src/template/app.ts": `import { size } from "acme-widgets/config.js";\nexport const own: number = ${value};\nexport const total = size + own;\n`,
  });
  const built = {
    "dist/published/package.json": JSON.stringify({
      name: "acme-widgets",
      exports: { "./config.js": { types: "./src/config.ts" }, "./tsconfig.package.json": "./tsconfig.package.json" },
    }),
    "dist/published/tsconfig.package.json": JSON.stringify({ extends: SHARED_TSCONFIG, compilerOptions: { types: [] } }),
    "dist/published/src/config.ts": "export const size: number = 1;\n",
  };
  // Before a build, missing coverage fails explicitly and still surfaces a real type error via fallback options.
  const unbuilt = await audit({ dir: await makePackageOf(template('"one"')), launch: FROM_SOURCE });
  expect({ exitCode: unbuilt.exitCode, output: unbuilt.output }).toMatchObject({ exitCode: 1 });
  expect(Bun.stripANSI(unbuilt.output)).toContain("src/template/app.ts:2:14 - error TS2322");
  expect(unbuilt.output).toContain("src/template/app.ts");
  expect(unbuilt.output).toContain("Run the jive:cicd:build hook first");

  // Once built, a correctly typed template passes, and a type error in it fails.
  const green = await audit({ dir: await makePackageOf({ ...template("1"), ...built }), launch: FROM_SOURCE });
  expect({ exitCode: green.exitCode, output: green.output }).toMatchObject({ exitCode: 0 });
  const mistyped = await audit({ dir: await makePackageOf({ ...template('"one"'), ...built }), launch: FROM_SOURCE });
  expect({ exitCode: mistyped.exitCode, output: mistyped.output }).toMatchObject({ exitCode: 1 });
  expect(Bun.stripANSI(mistyped.output)).toContain("src/template/app.ts:2:14 - error TS2322");
}, 120_000);

test.each([
  { state: "there is no dist", left: {} },
  { state: "dist holds the program for one platform alone", left: { "dist/linux-x64/package.json": '{ "name": "acme-widgets" }' } },
])(
  "says to build first when a file imports the package by its own name and $state",
  async ({ left }) => {
    const files = {
      ...PARTLY_READ,
      ...left,
      "package.json": '{ "name": "acme-widgets" }',
      ".gitignore": "node_modules\ndist\n",
      "example/tsconfig.json": '{ "extends": "../tsconfig.json", "include": ["."] }',
      "example/app.ts": 'import type { Size } from "acme-widgets/config.js";\nexport const own: Size = 1;\n',
      "design/page.ts": 'export const wrong: number = "one";\n',
    };
    const { output, exitCode } = await audit({ dir: await makePackageOf(files), launch: FROM_SOURCE });
    expect(exitCode).toBe(1);
    // An error that no build would mend is only an error.
    expect(failuresIn(output)).toEqual([
      `${LEFT_OUT} design/tsconfig.json`,
      `${LEFT_OUT.replace("exited 2", "exited 3")} example/tsconfig.json. A file there imports this package by its name, and it isn't built: run the jive:cicd:build hook first`,
    ]);
  },
  60_000,
);

test("fails on a tsconfig.json of a folder that can't be read", async () => {
  const dir = await makePackageOf({ ...PARTLY_READ, "design/tsconfig.json": '{ "extends": "./gone.json" }' });
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("gone.json");
  expect(failuresIn(output)).toContain(`${LEFT_OUT} design/tsconfig.json`);
}, 60_000);

test("type-checks JavaScript that the tsconfig.json asks for", async () => {
  const tsconfig = JSON.stringify({ extends: SHARED_TSCONFIG, compilerOptions: { types: [], checkJs: true }, include: ["src"] });
  const { output, exitCode } = await audit({
    dir: await makePackageOf({ "tsconfig.json": tsconfig, "src/index.js": "export const answer = 42 * {};\n" }),
    launch: FROM_SOURCE,
  });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ tsc exited 2");
}, 60_000);

const RELAXED = "type-checks less than jive-abstract-library/tsconfig.json, with what it extends:";
/** A package whose one file passes every option of the shared tsconfig, with `tsconfig` as its own. */
/** A package with code has a test: in JavaScript, which needs no types of Bun's, as these tsconfig.json files give none. */
const ANSWER_TEST = 'import { expect, test } from "bun:test";\n\ntest("answers", () => {\n  expect(40 + 2).toBe(42);\n});\n';
const checkedWith = (tsconfig: object, files: Readonly<Record<string, string>>) =>
  makePackageOf({
    "tsconfig.json": JSON.stringify({ include: ["src"], ...tsconfig }),
    "src/index.ts": "export const answer = 42;\n",
    "test/answer.test.js": ANSWER_TEST,
    ...files,
  });

test.each([
  {
    way: "turns one off",
    tsconfig: { extends: SHARED_TSCONFIG, compilerOptions: { noImplicitReturns: false } },
    files: {},
    said: ["noImplicitReturns is false in tsconfig.json, where jive-abstract-library/tsconfig.json has true"],
  },
  {
    way: "extends a config that turns one off",
    tsconfig: { extends: "./configs/base.json" },
    files: {
      "configs/base.json": JSON.stringify({ extends: SHARED_TSCONFIG, compilerOptions: { noFallthroughCasesInSwitch: false, allowUnreachableCode: true } }),
    },
    said: [
      "allowUnreachableCode is true in configs/base.json, where jive-abstract-library/tsconfig.json has false",
      "noFallthroughCasesInSwitch is false in configs/base.json, where jive-abstract-library/tsconfig.json has true",
    ],
  },
  {
    way: "extends nothing",
    tsconfig: { compilerOptions: { strict: true, noEmit: true, types: [] } },
    files: {},
    said: [
      "allowUnreachableCode is unset, where jive-abstract-library/tsconfig.json has false",
      "allowUnusedLabels is unset, where jive-abstract-library/tsconfig.json has false",
      "exactOptionalPropertyTypes is unset, where jive-abstract-library/tsconfig.json has true",
      "noFallthroughCasesInSwitch is unset, where jive-abstract-library/tsconfig.json has true",
      "noImplicitOverride is unset, where jive-abstract-library/tsconfig.json has true",
      "noImplicitReturns is unset, where jive-abstract-library/tsconfig.json has true",
      "noPropertyAccessFromIndexSignature is unset, where jive-abstract-library/tsconfig.json has true",
      "noUncheckedIndexedAccess is unset, where jive-abstract-library/tsconfig.json has true",
      "noUncheckedSideEffectImports is unset, where jive-abstract-library/tsconfig.json has true",
    ],
  },
  {
    way: "keeps strict and turns off what it turns on",
    tsconfig: { extends: SHARED_TSCONFIG, compilerOptions: { strict: true, strictNullChecks: false } },
    files: {},
    said: ["strictNullChecks is false in tsconfig.json, where jive-abstract-library/tsconfig.json has true"],
  },
  {
    way: "turns strict off",
    tsconfig: { extends: SHARED_TSCONFIG, compilerOptions: { strict: false, noImplicitAny: true } },
    files: {},
    said: ["strict is false in tsconfig.json, where jive-abstract-library/tsconfig.json has true"],
  },
])(
  "refuses a tsconfig.json that $way, naming each option, its value and the config that sets it",
  async ({ tsconfig, files, said }) => {
    const { output, exitCode } = await audit({ dir: await checkedWith(tsconfig, files), launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    const refusal = output.split("\n").findIndex((line) => line === `✗ tsconfig.json ${RELAXED}`);
    expect(refusal).toBeGreaterThan(-1);
    const lines = output.split("\n").slice(refusal + 1, refusal + 2 + said.length);
    expect(lines).toEqual([
      ...said.map((line) => `    ${line}`),
      "    Extend jive-abstract-library/tsconfig.json, or the tsconfig.json of the abstract the package is built with, and take out what turns these off",
    ]);
  },
  60_000,
);

test("refuses the tsconfig.json of a folder that type-checks less, as the package's own", async () => {
  const design = JSON.stringify({ extends: "../tsconfig.json", compilerOptions: { exactOptionalPropertyTypes: false }, include: ["."] });
  const { output, exitCode } = await audit({ dir: await makePackageOf({ ...PARTLY_READ, "design/tsconfig.json": design }), launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(failuresIn(output)).toEqual([`✗ design/tsconfig.json ${RELAXED}`]);
  expect(output).toContain("    exactOptionalPropertyTypes is false in design/tsconfig.json, where jive-abstract-library/tsconfig.json has true");
}, 60_000);

test("passes a tsconfig.json that turns off the checks of unused names, which the lint makes instead", async () => {
  const tsconfig = { extends: SHARED_TSCONFIG, compilerOptions: { types: [], noUnusedLocals: false, noUnusedParameters: false } };
  const { output, exitCode } = await audit({ dir: await checkedWith(tsconfig, {}), launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).not.toContain(RELAXED);
}, 60_000);

test("passes a tsconfig.json that only adds its own paths, types, libraries and JSX settings to the shared one", async () => {
  const tsconfig = {
    extends: SHARED_TSCONFIG,
    compilerOptions: { types: [], lib: ["ESNext", "DOM"], jsx: "react-jsx", jsxImportSource: "react", paths: { "@/*": ["./src/*"] } },
  };
  const { output, exitCode } = await audit({ dir: await checkedWith(tsconfig, {}), launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).not.toContain(RELAXED);
}, 60_000);

test("runs the tests without the token it reads the run history with", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  const test = `test("has no token", () => {\n  expect(Object.keys(process.env)).not.toContain("GITHUB_TOKEN");\n});\n`;
  writeFileSync(join(dir, "src", "token.test.ts"), `import { expect, test } from "bun:test";\n\n${test}`);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Ran 3 tests across 3 files.");
}, 60_000);

test("isolates bun test subprocesses from OIDC credentials and disables CI telemetry", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  writeFileSync(
    join(dir, "src", "telemetry-env.test.ts"),
    [
      'import { expect, test } from "bun:test";',
      'import { Option } from "effect";',
      "",
      'test("has no OIDC or telemetry session vars and disables CI telemetry", () => {',
      '  expect(Object.keys(process.env)).not.toContain("GITHUB_TOKEN");',
      '  expect(Object.keys(process.env)).not.toContain("ACTIONS_ID_TOKEN_REQUEST_URL");',
      '  expect(Object.keys(process.env)).not.toContain("ACTIONS_ID_TOKEN_REQUEST_TOKEN");',
      '  expect(Object.keys(process.env)).not.toContain("JIVE_CI_STEP_TIMINGS_FILE");',
      '  expect(Object.keys(process.env)).not.toContain("JIVE_CI_TELEMETRY_ACTIVE");',
      '  expect(Option.fromUndefinedOr(process.env["JIVE_CI_TELEMETRY_DISABLED"])).toEqual(Option.some("1"));',
      "});",
      "",
    ].join("\n"),
  );
  const { output, exitCode } = await audit(
    { dir, launch: FROM_SOURCE },
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/test",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-test-token",
      JIVE_CI_STEP_TIMINGS_FILE: "/tmp/test-timings.jsonl",
      JIVE_CI_TELEMETRY_ACTIVE: "1",
      JIVE_CI_TELEMETRY_DISABLED: "0",
    },
  );
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Ran 3 tests across 3 files.");
}, 60_000);

test("fails when every test runs and one fails", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ bun test exited 1");
}, 60_000);

test("runs every check when each finds something, and lists the failures together at the end", async () => {
  const { dir, firstCommit } = await makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  writeFileSync(join(dir, "src", "b.ts"), "export const b: number = \"two\";\nexport const c = null\nexport const d = [['a'][0]];\n");
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("TS2322");
  expect(output).toContain("(fail) a is positive");
  expect(output).toContain("null is banned");
  expect(output).toContain("no-inferred-nullish");
  const failures = output
    .split("\n")
    .filter((line) => line.startsWith("✗ "))
    .map((line) => line.replace(/:.*/, ""));
  expect(failures).toEqual(["✗ tsc exited 2", "✗ bun test exited 1", "✗ bun lint failed", "✗ type-aware rules failed", "✗ bun fmt failed"]);
}, 60_000);

test("fails when a selected test fails", async () => {
  const { dir, firstCommit } = await makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "third"] });
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ bun test exited 1");
}, 60_000);

test("lints and checks the formatting when no test depends on a change", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.some(git({ cwd: dir, args: ["rev-parse", "HEAD"] }));
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("None of the 2 test files depends on a changed file, so no test runs");
  expect(output).toContain("No problems in 4 files");
  expect(output).toContain("Running bun fmt");
}, 60_000);

test("runs 0 tests and skips tsc when only package.json version changed since the last passed run", async () => {
  const { dir } = await makePackage();
  const baseCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });

  writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_LIBRARY_MANIFEST, version: "1.1.0" }));
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "bump version"] });

  maybeLastPassedCommit = Option.some(baseCommit);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("package.json changed only metadata field(s): version — 0 files marked dirty");
  expect(output).toContain("None of the 2 test files depends on a changed file, so no test runs");
  expect(output).toContain(`Skipping type-check: no TypeScript, JavaScript, config, or dependency inputs changed since ${baseCommit}`);
  expect(output).not.toContain("Ran ");
}, 60_000);

test("runs only the test importing an upgraded dependency in package.json and bun.lock", async () => {
  const { dir } = await makePackage();
  writeFileSync(join(dir, "src", "a.ts"), 'import { Option } from "effect";\nexport const a: number = Option.getOrElse(Option.some(1), () => 0);\n');
  writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_LIBRARY_MANIFEST, dependencies: { effect: "^4.0.0" } }));
  const lockV1 = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "sample", "dependencies": { "effect": "^4.0.0" } } },
  "packages": { "effect": ["effect@4.0.0", "", {}, "sha512-v1"] }
}
`;
  const lockV2 = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "sample", "dependencies": { "effect": "^4.2.2" } } },
  "packages": { "effect": ["effect@4.2.2", "", {}, "sha512-v2"] }
}
`;
  writeFileSync(join(dir, "bun.lock"), lockV1);
  await writeFreshPackageSchema(dir);
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "add effect import"] });
  const baseCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });

  writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_LIBRARY_MANIFEST, dependencies: { effect: "^4.2.2" } }));
  writeFileSync(join(dir, "bun.lock"), lockV2);
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "upgrade effect"] });

  maybeLastPassedCommit = Option.some(baseCommit);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
  expect(output).toContain("Ran 1 test across 1 file.");
}, 60_000);

test("fails when renovate.json is missing", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();
  rmSync(join(dir, RENOVATE_CONFIG_FILE));
  await writeFreshPackageSchema(dir);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain(`✗ ${RENOVATE_CONFIG_FILE} is missing`);
}, 60_000);

test("fails with actionable guidance when package.schema.json is missing or stale, or package.json is invalid", async () => {
  const { dir } = await makePackage();
  maybeLastPassedCommit = Option.none();

  // Missing package.schema.json
  rmSync(join(dir, PACKAGE_SCHEMA_FILE));
  const missing = await audit({ dir, launch: FROM_SOURCE });
  expect(missing.exitCode).toBe(1);
  expect(missing.output).toContain(`${PACKAGE_SCHEMA_FILE} is missing`);
  expect(missing.output).toContain("bun run jive:cicd:build");

  // Stale package.schema.json
  writeFileSync(join(dir, PACKAGE_SCHEMA_FILE), '{"$schema":"http://json-schema.org/draft-07/schema#"}\n');
  const stale = await audit({ dir, launch: FROM_SOURCE });
  expect(stale.exitCode).toBe(1);
  expect(stale.output).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);
  expect(stale.output).toContain("bun run jive:cicd:build");

  // Invalid jive.library.copy
  await writeFreshPackageSchema(dir);
  writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_LIBRARY_MANIFEST, jive: { library: { copy: ["MISSING.md"] } } }));
  const badCopy = await audit({ dir, launch: FROM_SOURCE });
  expect(badCopy.exitCode).toBe(1);
  expect(badCopy.output).toContain('"MISSING.md" does not exist');

  // Wrong $schema value
  writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_LIBRARY_MANIFEST, $schema: "./wrong.schema.json" }));
  const wrongSchema = await audit({ dir, launch: FROM_SOURCE });
  expect(wrongSchema.exitCode).toBe(1);
  expect(wrongSchema.output).toContain(`"$schema": "${PACKAGE_SCHEMA_REF}"`);

  // Delegated audit (JIVE_DELEGATED_AUDIT=1) skips library manifest/schema check for other abstracts
  writeFileSync(join(dir, "package.json"), jsonFileText({ name: "non-library-pkg", version: "1.0.0", jive: {} }));
  rmSync(join(dir, PACKAGE_SCHEMA_FILE));
  const delegated = await audit({ dir, launch: FROM_SOURCE }, { [DELEGATED_AUDIT_ENV]: "1" });
  expect({ exitCode: delegated.exitCode, output: delegated.output }).toMatchObject({ exitCode: 0 });
}, 60_000);

test("on platform JIVE_BUILD_TARGET legs, audit verifies the compiled platform artifact and smoke-tests native binaries", async () => {
  const hostPlatform = Option.getOrThrow(Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch));
  const foreignPlatform = Option.getOrThrow(Arr.findFirst(PLATFORMS, (platform) => platform.id !== hostPlatform.id && platform.os !== "win32"));
  const foreignBinary = platformBinaryFile(foreignPlatform);
  const hostBinary = platformBinaryFile(hostPlatform);
  const validNativeScript = "#!/bin/sh\necho 'Unknown acme-cli command \"multi-call-binary\". Expected one of: demo' >&2\nexit 1\n";
  const brokenNativeScript = "#!/bin/sh\necho broken >&2\nexit 70\n";

  const dir = makeRawPackageOf({
    // Deliberately missing package.json, package.schema.json, tsconfig.json, and renovate.json: a platform leg verifies only dist/<target>/.
    [`dist/${foreignPlatform.id}/package.json`]: JSON.stringify({
      name: "acme-cli",
      version: `1.0.0-local-${foreignPlatform.id}`,
      os: [foreignPlatform.os],
      cpu: [foreignPlatform.cpu],
      files: [foreignBinary],
    }),
    [`dist/${foreignPlatform.id}/${foreignBinary}`]: "binary-bytes",
    "dist/windows-x64/package.json": JSON.stringify({
      name: "acme-cli",
      version: "1.0.0-local-windows-x64",
      os: ["win32"],
      cpu: ["x64"],
      files: ["multi-call-binary.exe"],
    }),
    "dist/windows-x64/multi-call-binary.exe": "win-binary-bytes",
    [`dist/${hostPlatform.id}/package.json`]: JSON.stringify({
      name: "acme-cli",
      version: `1.0.0-local-${hostPlatform.id}`,
      os: [hostPlatform.os],
      cpu: [hostPlatform.cpu],
      files: [hostBinary],
    }),
    [`dist/${hostPlatform.id}/${hostBinary}`]: validNativeScript,
  });
  chmodSync(join(dir, "dist", foreignPlatform.id, foreignBinary), 0o755);
  if (process.platform !== "win32") {
    chmodSync(join(dir, "dist", hostPlatform.id, hostBinary), 0o755);
  }

  const foreign = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: foreignPlatform.id });
  expect({ exitCode: foreign.exitCode, output: foreign.output }).toMatchObject({ exitCode: 0 });
  expect(foreign.output).toContain(`Verified compiled platform package dist/${foreignPlatform.id} (${foreignBinary}, 12 bytes)`);
  expect(foreign.output).not.toContain("Running bun lint");

  if (process.platform !== "win32") {
    const windows = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode: windows.exitCode, output: windows.output }).toMatchObject({ exitCode: 0 });
    expect(windows.output).toContain("Verified compiled platform package dist/windows-x64 (multi-call-binary.exe, 16 bytes)");

    // Native host leg actually executes the binary and passes when dispatcher responds cleanly.
    const nativeOk = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: hostPlatform.id });
    expect({ exitCode: nativeOk.exitCode, output: nativeOk.output }).toMatchObject({ exitCode: 0 });
    expect(nativeOk.output).toContain(`Native binary smoke-test passed for dist/${hostPlatform.id}/${hostBinary}`);
    expect(nativeOk.output).not.toContain("Running bun lint");

    // Broken native binary fails the smoke-test loudly.
    writeFileSync(join(dir, "dist", hostPlatform.id, hostBinary), brokenNativeScript);
    chmodSync(join(dir, "dist", hostPlatform.id, hostBinary), 0o755);
    const nativeBroken = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: hostPlatform.id });
    expect(nativeBroken.exitCode).toBe(1);
    expect(nativeBroken.output).toContain(`Native binary smoke-test failed for dist/${hostPlatform.id}/${hostBinary}`);
  }

  // Empty binary fails.
  writeFileSync(join(dir, "dist", foreignPlatform.id, foreignBinary), "");
  chmodSync(join(dir, "dist", foreignPlatform.id, foreignBinary), 0o755);
  const emptyBin = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: foreignPlatform.id });
  expect(emptyBin.exitCode).toBe(1);
  expect(emptyBin.output).toContain(`dist/${foreignPlatform.id}/${foreignBinary} is empty (0 bytes)`);

  // Missing platform dir fails.
  const missingPlatform = Option.getOrThrow(
    Arr.findFirst(PLATFORMS, (platform) => platform.id !== hostPlatform.id && platform.id !== foreignPlatform.id && platform.id !== "windows-x64"),
  );
  const missing = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: missingPlatform.id });
  expect(missing.exitCode).toBe(1);
  expect(missing.output).toContain(`dist/${missingPlatform.id}/package.json is missing or unreadable`);

  // Unknown JIVE_BUILD_TARGET fails.
  const unknown = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "plan9-mips" });
  expect(unknown.exitCode).toBe(1);
  expect(unknown.output).toContain('Unknown JIVE_BUILD_TARGET "plan9-mips"');
}, 60_000);

const maybeHostPlatform = Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch);
const DISPATCHER_NOTICE = 'Unknown acme-cli command "multi-call-binary". Expected one of: demo';

/**
 * A package whose host platform leg holds `binary` as its compiled program, and whose one command, demo, is built with
 * `Cli`, so the audit runs `demo --version` and `demo --help`. Returns its folder with links followed, which is the path
 * the audit sees as its working directory and so the path a binary built there would read.
 */
function makeNativeLeg(input: { readonly binary: (dir: string) => string; readonly files: Readonly<Record<string, string>> }): string {
  const platform = Option.getOrThrow(maybeHostPlatform);
  const binaryFile = platformBinaryFile(platform);
  const dir = realpathSync(
    makeRawPackageOf({
      // Answers the probe that finds the commands built with Cli.
      [`src/entrypoints/demo.ts`]: 'if (process.argv[2] === "--completion-protocol") console.log("1");\n',
      [`dist/${platform.id}/package.json`]: JSON.stringify({
        name: "acme-cli",
        version: `1.0.0-local-${platform.id}`,
        os: [platform.os],
        cpu: [platform.cpu],
        files: [binaryFile],
      }),
      ...input.files,
    }),
  );
  writeFileSync(join(dir, "dist", platform.id, binaryFile), input.binary(dir));
  chmodSync(join(dir, "dist", platform.id, binaryFile), 0o755);
  return dir;
}

/** A program that answers as the multi-call binary does, and first runs `beforeCommand` for every command it runs. */
const scriptBinary = (beforeCommand: string) =>
  `#!/bin/sh\ncase "$0" in */multi-call-binary) echo '${DISPATCHER_NOTICE}' >&2; exit 1 ;; esac\n${beforeCommand}\necho "demo 1.0.0"\n`;

function expectCheckoutBack(dir: string): void {
  expect(existsSync(join(dir, ".gitignore"))).toBe(true);
  expect(existsSync(`${dir}${OUT_OF_REACH_SUFFIX}`)).toBe(false);
}

test.skipIf(Option.isNone(maybeHostPlatform) || process.platform === "win32")(
  "runs each compiled command with the checkout out of its reach, passes one that reads nothing from it, and moves the checkout back",
  async () => {
    const dir = makeNativeLeg({ binary: () => scriptBinary(":"), files: {} });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: Option.getOrThrow(maybeHostPlatform).id });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain(`Moved ${dir} out of reach while the compiled commands run`);
    expect(output).toContain(`Moved ${dir} back`);
    expect(output).toContain(`Native binary smoke-test passed for dist/${Option.getOrThrow(maybeHostPlatform).id}/multi-call-binary (demo)`);
    expectCheckoutBack(dir);
  },
  60_000,
);

test.skipIf(Option.isNone(maybeHostPlatform) || process.platform === "win32")(
  "leaves the checkout where it is outside GitHub Actions, where other programs may be using it",
  async () => {
    const dir = makeNativeLeg({ binary: (built) => scriptBinary(`cat '${built}/build-data.txt' || exit 70`), files: { "build-data.txt": "data\n" } });
    const { output, exitCode } = await audit(
      { dir, launch: FROM_SOURCE },
      { JIVE_BUILD_TARGET: Option.getOrThrow(maybeHostPlatform).id, GITHUB_ACTIONS: "false" },
    );
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain(`Running the compiled commands with ${dir} still in their reach: it is moved only on a GitHub Actions runner`);
    expect(output).not.toContain("out of reach while the compiled commands run");
  },
  60_000,
);

test.skipIf(Option.isNone(maybeHostPlatform) || process.platform === "win32")(
  "fails a compiled command that reads a file from where it was built, naming the command, the file and what to do, and moves the checkout back",
  async () => {
    const dir = makeNativeLeg({ binary: (built) => scriptBinary(`cat '${built}/build-data.txt' || exit 70`), files: { "build-data.txt": "data\n" } });
    const platform = Option.getOrThrow(maybeHostPlatform);
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: platform.id });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(
      `"demo --version" (dist/${platform.id}/multi-call-binary) fails when ${dir} and the node_modules folders above it are out of its reach,` +
        ` and passes when they are back: it reads a file from where it was built, which no install has. It looked for ${dir}/build-data.txt.` +
        " Find the code that reads it",
    );
    expect(output).toContain(`Moved ${dir} back`);
    expectCheckoutBack(dir);
  },
  60_000,
);

test.skipIf(Option.isNone(maybeHostPlatform) || process.platform === "win32")(
  "fails a binary compiled from a dependency that reads its own package.json through __dirname, as Bun fixes __dirname to the build path",
  async () => {
    const platform = Option.getOrThrow(maybeHostPlatform);
    const dir = makeNativeLeg({
      binary: () => "",
      files: {
        "vendor/node_modules/reads-own-files/package.json": JSON.stringify({ name: "reads-own-files", version: "9.9.9", main: "index.js" }),
        "vendor/node_modules/reads-own-files/index.js": 'module.exports = require(require("path").join(__dirname, "package.json")).version;\n',
        "vendor/entry.ts": `import version from "reads-own-files";\nconsole.error(${JSON.stringify(DISPATCHER_NOTICE)}, version);\nprocess.exit(1);\n`,
      },
    });
    const compiled = Bun.spawnSync(["bun", "build", "--compile", "vendor/entry.ts", "--outfile", join("dist", platform.id, "multi-call-binary")], { cwd: dir });
    expect({ exitCode: compiled.exitCode, stderr: compiled.stderr.toString() }).toMatchObject({ exitCode: 0 });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: platform.id });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(
      `"multi-call-binary" (dist/${platform.id}/multi-call-binary) fails when ${dir} and the node_modules folders above it are out of its reach,` +
        ` and passes when they are back: it reads a file from where it was built, which no install has.` +
        ` It looked for ${dir}/vendor/node_modules/reads-own-files/package.json.`,
    );
    expectCheckoutBack(dir);
  },
  60_000,
);

test.skipIf(Option.isNone(maybeHostPlatform) || process.platform === "win32")(
  "moves the checkout back when the audit is stopped while a compiled command runs",
  async () => {
    const started = join(mkdtempSync(join(tmpdir(), "audit-test-started-")), "started");
    packageDirs.push(dirname(started));
    const dir = makeNativeLeg({ binary: () => scriptBinary(`touch '${started}'\nexec sleep 30`), files: {} });
    const child = Bun.spawn([...FROM_SOURCE.cmd], {
      argv0: FROM_SOURCE.argv0,
      cwd: dir,
      env: {
        ...pipe(currentEnvironment(), Record.remove(DELEGATED_AUDIT_ENV)),
        GITHUB_ACTIONS: "true",
        JIVE_BUILD_TARGET: Option.getOrThrow(maybeHostPlatform).id,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]).then((texts) => texts.join("\n"));
    const deadline = Date.now() + 30_000;
    while (!existsSync(started) && Date.now() < deadline) await Bun.sleep(50);
    expect(existsSync(started)).toBe(true);
    expect(existsSync(`${dir}${OUT_OF_REACH_SUFFIX}`)).toBe(true);
    child.kill("SIGTERM");
    const exitCode = await child.exited;
    expect(exitCode).not.toBe(0);
    expect(await output).toContain(`Moved ${dir} back`);
    expectCheckoutBack(dir);
  },
  60_000,
);

const WINDOWS_DISPATCHER = `if (basename(process.execPath).toLowerCase() === "multi-call-binary.exe") {
  console.error(${JSON.stringify(DISPATCHER_NOTICE)});
  process.exit(1);
}`;

function compileWindowsLeg(dir: string): void {
  const compiled = Bun.spawnSync(["bun", "build", "--compile", "vendor/entry.ts", "--outfile", join("dist", "windows-x64", "multi-call-binary.exe")], {
    cwd: dir,
  });
  if (compiled.exitCode !== 0) throw new Error(`bun build --compile exited ${compiled.exitCode}: ${compiled.stderr.toString()}`);
}

/** A real Windows command with the build path embedded at compile time, as in a bundled dependency. */
function makeWindowsReader(): string {
  const dir = makeNativeLeg({ binary: () => "", files: { "build-data.txt": "demo 1.0.0", "vendor/entry.ts": "" } });
  writeFileSync(
    join(dir, "vendor", "entry.ts"),
    [
      'import { readFileSync } from "node:fs";',
      'import { basename } from "node:path";',
      WINDOWS_DISPATCHER,
      `console.log(readFileSync(${JSON.stringify(join(dir, "build-data.txt"))}, "utf8"));`,
    ].join("\n"),
  );
  compileWindowsLeg(dir);
  return dir;
}

function expectWindowsCheckoutBack(dir: string, entries: ReadonlyArray<string>): void {
  expectCheckoutBack(dir);
  expect(readdirSync(dir).sort()).toEqual([...entries]);
  expect(realpathSync(join(dir, NODE_MODULES_DIR))).toBe(realpathSync(NODE_MODULES));
  expect(existsSync(join(dir, "dist", "windows-x64", "multi-call-binary.exe"))).toBe(true);
}

test.skipIf(process.platform !== "win32")(
  "on Windows, rejects a compiled command that reads its build path, then restores the checkout",
  async () => {
    const dir = makeWindowsReader();
    const entries = readdirSync(dir).sort();
    const data = join(dir, "build-data.txt");
    const local = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64", GITHUB_ACTIONS: "false" });
    expect(local).toMatchObject({ exitCode: 0 });
    expectWindowsCheckoutBack(dir, entries);

    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain('"demo --version" (dist/windows-x64/multi-call-binary.exe) fails when');
    expect(output).toContain(`and passes when they are back: it reads a file from where it was built, which no install has. It looked for ${data}.`);
    expect(readFileSync(data, "utf8")).toBe("demo 1.0.0");
    expectWindowsCheckoutBack(dir, entries);
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, hides files beside the running audit executable and restores them after a successful smoke test",
  async () => {
    const dir = makeNativeLeg({ binary: () => "", files: { "tools/bin/data.txt": "original", "vendor/entry.ts": "" } });
    const command = join(dir, "tools", "bin", `${CLI_CMD_NAME}.exe`);
    copyFileSync(Option.getOrThrow(maybeCompiled), command);
    const entries = readdirSync(dir).sort();
    writeFileSync(
      join(dir, "vendor", "entry.ts"),
      [
        'import { readdirSync } from "node:fs";',
        'import { basename } from "node:path";',
        `if (readdirSync(${JSON.stringify(dir)}).join() !== "tools") process.exit(5);`,
        `if (readdirSync(${JSON.stringify(dirname(command))}).join() !== ${JSON.stringify(basename(command))}) process.exit(6);`,
        WINDOWS_DISPATCHER,
        'console.log("demo 1.0.0");',
      ].join("\n"),
    );
    compileWindowsLeg(dir);
    const launch = { cmd: [command, "cicd", "audit"], argv0: CLI_CMD_NAME };
    const { output, exitCode } = await audit({ dir, launch }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("Native binary smoke-test passed for dist/windows-x64/multi-call-binary.exe (demo)");
    expect(readFileSync(join(dir, "tools", "bin", "data.txt"), "utf8")).toBe("original");
    expectWindowsCheckoutBack(dir, entries);
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, refuses to reuse a backup left by an interrupted audit",
  async () => {
    const dir = makeWindowsReader();
    const entries = readdirSync(dir).sort();
    const backup = `${dir}${OUT_OF_REACH_SUFFIX}`;
    mkdirSync(backup);
    packageDirs.push(backup);
    writeFileSync(join(backup, "build-data.txt"), "previous");
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    // The runner may expand its temporary folder from an 8.3 alias to the full path.
    expect(output).toContain("Cannot create ");
    expect(output).toContain(`${basename(backup)}:`);
    expect(readdirSync(dir).sort()).toEqual(entries);
    expect(readFileSync(join(dir, "build-data.txt"), "utf8")).toBe("demo 1.0.0");
    expect(readFileSync(join(backup, "build-data.txt"), "utf8")).toBe("previous");
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, restores earlier moves and refuses to run the binary when a checkout directory stays locked",
  async () => {
    const dir = makeWindowsReader();
    const locked = join(dir, "zz-held");
    mkdirSync(locked);
    const entries = readdirSync(dir).sort();
    const observe = [
      'const fs = require("node:fs");',
      'fs.writeFileSync("ready", "");',
      'const timer = setInterval(() => { if (!fs.existsSync("../build-data.txt")) { fs.writeFileSync("moved", ""); clearInterval(timer); } }, 50);',
      "setTimeout(() => process.exit(0), 60_000);",
    ].join("\n");
    const holder = spawn("bun", ["-e", observe], {
      cwd: locked,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    const exited = once(holder, "exit");
    try {
      const ready = join(locked, "ready");
      const deadline = Date.now() + 20_000;
      while (!existsSync(ready) && Date.now() < deadline) await Bun.sleep(50);
      expect(existsSync(ready)).toBe(true);
      const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
      expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
      expect(output).toContain("Cannot move ");
      expect(output).toContain(`${join(basename(dir), basename(locked))} out of the compiled commands' reach`);
      expect(output).toContain("still so after trying for 10s");
      expect(output).not.toContain("out of reach while the compiled commands run");
      expect(existsSync(join(locked, "moved"))).toBe(true);
      expect(readFileSync(join(dir, "build-data.txt"), "utf8")).toBe("demo 1.0.0");
      expectWindowsCheckoutBack(dir, entries);
    } finally {
      holder.kill();
      await exited;
    }
  },
  90_000,
);

/** What `demo --help` leaves running that keeps the folder it ran from from being removed. */
type Holder = "a copy of itself" | "another program";

/**
 * A windows-x64 leg whose one command, demo, is built with `Cli` and is a real compiled program: `demo --help` leaves
 * `holder` running for `holdSeconds`, and `maybeFailingFlag` makes that run exit 3. Windows deletes neither a program
 * a process runs nor a folder a process works in, which is how the other program holds the folder; `demo --help` waits
 * until it does.
 */
function makeWindowsLeg(input: { readonly holder: Holder; readonly holdSeconds: number; readonly maybeFailingFlag: Option.Option<string> }): string {
  const holdFolder = `require("node:fs").writeFileSync("held", ""); setTimeout(() => {}, ${input.holdSeconds * 1000});`;
  const starts: Record<Holder, string> = {
    "a copy of itself": 'spawn(process.execPath, ["--hold"], { detached: true, stdio: "ignore", windowsHide: true }).unref();',
    "another program": [
      "const folder = dirname(process.execPath);",
      `spawn("bun", ["-e", ${JSON.stringify(holdFolder)}], { cwd: folder, detached: true, stdio: "ignore", windowsHide: true }).unref();`,
      "const deadline = Date.now() + 20_000;",
      'while (!existsSync(join(folder, "held"))) { if (Date.now() > deadline) { console.error("nothing holds the folder"); process.exit(4); } Bun.sleepSync(50); }',
    ].join(" "),
  };
  const dir = makeNativeLeg({
    binary: () => "",
    files: {
      "vendor/entry.ts": [
        'import { spawn } from "node:child_process";',
        'import { existsSync } from "node:fs";',
        'import { basename, dirname, join } from "node:path";',
        'const flag = process.argv.length > 2 ? process.argv[2] : "";',
        WINDOWS_DISPATCHER,
        `if (flag === "--hold") setTimeout(() => {}, ${input.holdSeconds * 1000});`,
        "else {",
        `  if (flag === "--help") { ${starts[input.holder]} }`,
        `  if (flag === ${JSON.stringify(Option.getOrElse(input.maybeFailingFlag, () => ""))}) { console.error("demo broke"); process.exit(3); }`,
        '  console.log("demo 1.0.0");',
        "}",
      ].join("\n"),
    },
  });
  compileWindowsLeg(dir);
  return dir;
}

test.skipIf(process.platform !== "win32")(
  "on Windows, ends what a compiled command left running from its folder, then removes the folder",
  async () => {
    const dir = makeWindowsLeg({ holder: "a copy of itself", holdSeconds: 60, maybeFailingFlag: Option.none() });
    const entries = readdirSync(dir).sort();
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("out of reach while the compiled commands run");
    expectWindowsCheckoutBack(dir, entries);
    expect(output).toContain("Ended the processes still running from");
    expect(output).toContain("Native binary smoke-test passed for dist/windows-x64/multi-call-binary.exe (demo)");
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, removes the folder the compiled commands ran from once a short lock on it lets go",
  async () => {
    const dir = makeWindowsLeg({ holder: "another program", holdSeconds: 7, maybeFailingFlag: Option.none() });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("Native binary smoke-test passed for dist/windows-x64/multi-call-binary.exe (demo)");
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, fails when a lock on the folder the compiled commands ran from lasts, naming the folder",
  async () => {
    const dir = makeWindowsLeg({ holder: "another program", holdSeconds: 60, maybeFailingFlag: Option.none() });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toMatch(
      /Cannot remove \S*jive-smoke-\w+, the folder the compiled commands ran from: .*, still so after trying for 10s: another process probably holds it, or a file in it/,
    );
  },
  90_000,
);

test.skipIf(process.platform !== "win32")(
  "on Windows, reports a compiled command's failure and then the failure to remove its folder",
  async () => {
    const dir = makeWindowsLeg({ holder: "another program", holdSeconds: 60, maybeFailingFlag: Option.some("--help") });
    const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE }, { JIVE_BUILD_TARGET: "windows-x64" });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toMatch(
      /Native binary smoke-test failed for "demo --help" \(dist\/windows-x64\/multi-call-binary\.exe\): exit 3:\r?\ndemo broke\r?\n✗ Cannot remove \S*jive-smoke-\w+, the folder the compiled commands ran from: /,
    );
  },
  90_000,
);

test.skipIf(Option.isNone(maybeCompiled))(
  "the binary the build compiled, which a consumer runs, runs only the tests a change affects",
  async () => {
    const { dir, firstCommit } = await makePackage();
    maybeLastPassedCommit = Option.some(firstCommit);
    // Where an install links the command: in the package's bin, beside the settings the audit lints with. In this repo's
    // .scratch, so it can be linked rather than copied.
    const scratch = resolve(PACKAGE_ROOT, ".scratch");
    mkdirSync(scratch, { recursive: true });
    const installed = mkdtempSync(join(scratch, "audit-test-"));
    packageDirs.push(installed);
    const command = join(installed, BIN_DIR, CLI_CMD_NAME);
    mkdirSync(join(installed, BIN_DIR));
    linkSync(Option.getOrThrow(maybeCompiled), command);
    const distBunfig = resolve(PACKAGE_ROOT, OUTDIR, BASE_PACKAGE_DIR, BUNFIG_FILE);
    copyFileSync(existsSync(distBunfig) ? distBunfig : resolve(PACKAGE_ROOT, BUNFIG_FILE), join(installed, BUNFIG_FILE));
    // And the shared tsconfig beside them, which the type check compares the package's with.
    copyFileSync(SHARED_TSCONFIG, join(installed, TSCONFIG_FILE));
    // The multi-call binary runs the command it is invoked as.
    const { output, exitCode } = await audit({ dir, launch: { cmd: [command, "cicd", "audit"], argv0: CLI_CMD_NAME } });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
    expect(output).toContain("Ran 1 test across 1 file.");
  },
  60_000,
);
