import { afterAll, expect, test } from "bun:test";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Array as Arr, Option, pipe } from "effect";
import { BIN_DIR, BUNFIG_FILE, CLI_CMD_NAME, NODE_MODULES_DIR, OUTDIR } from "../../common/constants";
import { currentEnvironment } from "../../common/environment";
import { platformBinaryFile } from "../../modules/builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS } from "../../modules/builder/interface";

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
if (Option.isNone(maybeCompiled) && "CI" in process.env) {
  throw new Error(`${resolve(PACKAGE_ROOT, OUTDIR)} holds no ${CLI_CMD_NAME} for ${process.platform}-${process.arch}: CI runs the build before this test`);
}

/** This package's own dependencies, which give the package under audit its `tsc` and Bun's types. */
const NODE_MODULES = resolve(PACKAGE_ROOT, NODE_MODULES_DIR);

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
afterAll(() => {
  api.stop(true);
  packageDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string> }): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...input.args], { cwd: input.cwd });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/**
 * A package whose `a.test.ts` imports `a.ts` and `b.test.ts` imports `b.ts`, committed, then a second commit changing
 * `a.ts`. Returns its folder and the first commit.
 */
function makePackage(): { readonly dir: string; readonly firstCommit: string } {
  const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
  packageDirs.push(dir);
  mkdirSync(join(dir, "src"));
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  writeFileSync(join(dir, ".gitignore"), "node_modules\n");
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true, strict: true, skipLibCheck: true, types: ["bun"] },
      include: ["src"],
    }),
  );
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
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "first"] });
  const firstCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = 3;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "second"] });
  return { dir, firstCommit };
}

/** Runs the `audit` hook in `dir` as a GitHub Actions push run of `main` would, with the fake API as GitHub's. */
async function audit(input: { readonly dir: string; readonly launch: Launch }) {
  // Async spawn: the fake API is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn([...input.launch.cmd], {
    argv0: input.launch.argv0,
    cwd: input.dir,
    env: {
      ...currentEnvironment(),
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
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { output: `${stdout}\n${stderr}`, exitCode };
}

test("runs only the tests that import a file changed since the last passed run", async () => {
  const { dir, firstCommit } = makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`1 file(s) changed since ${firstCommit}, which the last passed run https://github.com/o/r/actions/runs/1 tested:\n  src/a.ts`);
  expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
  expect(output).toContain("Ran 1 test across 1 file.");
}, 60_000);

test("runs every test, with git's reason, when the last passed run's commit is gone from origin", async () => {
  const { dir } = makePackage();
  const gone = "0123456789abcdef0123456789abcdef01234567";
  maybeLastPassedCommit = Option.some(gone);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`git fetch origin ${gone} exited 128:\n`);
  expect(output).toContain(`Running every test file: ${gone}, which the last passed run https://github.com/o/r/actions/runs/1 tested, can't be fetched`);
}, 60_000);

test("runs every test when no run has passed on the branch", async () => {
  const { dir } = makePackage();
  maybeLastPassedCommit = Option.none();
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Running every test file: there is no passed run to compare with: no push run of pipeline.yml has passed on main in o/r");
  expect(output).toContain("Ran 2 tests across 2 files.");
}, 60_000);

test("passes a package that has no test files, saying so and printing no error", async () => {
  const { dir } = makePackage();
  maybeLastPassedCommit = Option.none();
  rmSync(join(dir, "src", "a.test.ts"));
  rmSync(join(dir, "src", "b.test.ts"));
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Nothing to test: the package has no test file");
  expect(output).not.toContain("error:");
}, 60_000);

/** A package that git tracks, holding only `files`, by path. */
function makePackageOf(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "audit-test-"));
  packageDirs.push(dir);
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  for (const [path, text] of Object.entries({ ".gitignore": "node_modules\n", ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  return dir;
}
const COVERS_SRC = JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, include: ["src"] });

test.each([
  { holding: "no code at all", files: { "README.md": "# Text\n" }, said: ["Nothing to lint or format: the package has no JavaScript or TypeScript file"] },
  { holding: "no code and a tsconfig.json", files: { "tsconfig.json": COVERS_SRC }, said: ["Nothing to lint or format"] },
  {
    holding: "only JavaScript",
    files: { "tsconfig.json": COVERS_SRC, "src/index.js": "export const answer = 42;\n" },
    said: ["No problems in 1 file", "Nothing for these rules to check: no TypeScript file whose types are known"],
  },
])(
  "passes a package with $holding, saying what there was nothing to check",
  async ({ files, said }) => {
    const { output, exitCode } = await audit({ dir: makePackageOf(files), launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    for (const text of ["Nothing to type-check: the package has no TypeScript file", "Nothing to test: the package has no test file", ...said]) {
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
    const { output, exitCode } = await audit({ dir: makePackageOf({ ...files, "lib/index.ts": "export const answer = 42;\n" }), launch: FROM_SOURCE });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(said);
    expect(output).toMatch(/✗ tsc exited \d/);
  },
  60_000,
);

const FIXTURE = '{ "name": "fixture", "dependencies": { "third-party": "1.0.0" } }';
/** One file that the type check reads, and one or more for each reason it doesn't read others, each clean for the lint. */
const PARTLY_READ = {
  "tsconfig.json": COVERS_SRC,
  "src/index.ts": 'export { helper } from "../lib/imported";\n',
  "lib/imported.ts": "export const helper = 1;\n",
  "src/view.ts": "export const view = 1;\n",
  "src/view.tsx": "export const view = 1;\n",
  "src/types.d.ts": "declare const VERSION: string;\n",
  "lib/types.d.ts": "declare const OTHER: string;\n",
  "test/hooks.ts": "export const hooks = 1;\n",
  "test/fakes/api.ts": "export const api = 1;\n",
  "tsconfig.tools.json": '{ "extends": "./tsconfig.json", "include": ["tools"] }',
  "tools/run.ts": "export const run = 1;\n",
  "design/tsconfig.json": '{ "extends": "../tsconfig.json", "include": ["."] }',
  "design/page.ts": "export const page = 1;\n",
  "fixture/package.json": FIXTURE,
  "fixture/index.ts": 'export { third } from "third-party";\n',
  "fixture/theme.ts": "export const theme = 1;\n",
};

test("lists the TypeScript that git tracks and the type check doesn't read, last, and passes", async () => {
  const dir = makePackageOf(PARTLY_READ);
  writeFileSync(join(dir, "test", "untracked.ts"), "export const untracked = 1;\n");
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output.slice(output.indexOf("The type check doesn't read")).trim()).toBe(
    [
      "The type check doesn't read 5 of the 10 TypeScript files git tracks, so a type error in one passes. A later version of jive-abstract-library will fail on it:",
      '  2 in no tsconfig. Add their folders to "include" in tsconfig.json, or take them out of its "exclude":',
      "    test/: fakes/api.ts, hooks.ts",
      "  1 only in another tsconfig, which this audit doesn't run. Add them to tsconfig.json as well, or, if they need other options, move that config to tsconfig.json in their folder:",
      "    tsconfig.tools.json: 1 in tools/",
      "  1 in a tsconfig.json of their own folder, which that version reads: nothing to set up:",
      "    design/tsconfig.json: 1 in design/",
      "  1 skipped, since TypeScript reads one of two files whose names differ only in extension. Rename one:",
      "    src/view.tsx, beside src/view.ts",
      "  2 more can't be checked, as the dependencies of fixture aren't installed",
    ].join("\n"),
  );
}, 60_000);

test("keeps the failures after that list, and drops from it what the package then covers", async () => {
  const dir = makePackageOf({ ...PARTLY_READ, "test/hooks.ts": 'export const hooks: number = "one";\n' });
  const missed = await audit({ dir, launch: FROM_SOURCE });
  expect(missed.exitCode).toBe(0);
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, include: ["src", "test", "tools"] }));
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("test/hooks.ts(1,14): error TS2322");
  expect(output).toContain("The type check doesn't read 2 of the 10 TypeScript files git tracks");
  expect(output.trim()).toEndWith("\n✗ tsc exited 2");
}, 60_000);

test("prints no such list when the type check reads everything, or reads nothing and fails", async () => {
  const whole = await audit({ dir: makePackageOf({ "tsconfig.json": COVERS_SRC, "src/index.ts": "export const answer = 42;\n" }), launch: FROM_SOURCE });
  expect(whole).toMatchObject({ exitCode: 0 });
  expect(whole.output).not.toContain("doesn't read");
  const nothing = await audit({ dir: makePackageOf({ "tsconfig.json": COVERS_SRC, "lib/index.ts": "export const answer = 42;\n" }), launch: FROM_SOURCE });
  expect(nothing).toMatchObject({ exitCode: 1 });
  expect(nothing.output).not.toContain("doesn't read");
}, 60_000);

test("type-checks JavaScript that the tsconfig.json asks for", async () => {
  const tsconfig = JSON.stringify({ compilerOptions: { noEmit: true, types: [], checkJs: true }, include: ["src"] });
  const { output, exitCode } = await audit({
    dir: makePackageOf({ "tsconfig.json": tsconfig, "src/index.js": "export const answer = 42 * {};\n" }),
    launch: FROM_SOURCE,
  });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ tsc exited 2");
}, 60_000);

test("runs the tests without the token it reads the run history with", async () => {
  const { dir } = makePackage();
  maybeLastPassedCommit = Option.none();
  const test = `test("has no token", () => {\n  expect(Object.keys(process.env)).not.toContain("GITHUB_TOKEN");\n});\n`;
  writeFileSync(join(dir, "src", "token.test.ts"), `import { expect, test } from "bun:test";\n\n${test}`);
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Ran 3 tests across 3 files.");
}, 60_000);

test("fails when every test runs and one fails", async () => {
  const { dir } = makePackage();
  maybeLastPassedCommit = Option.none();
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ bun test exited 1");
}, 60_000);

test("runs every check when each finds something, and lists the failures together at the end", async () => {
  const { dir, firstCommit } = makePackage();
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
  const { dir, firstCommit } = makePackage();
  maybeLastPassedCommit = Option.some(firstCommit);
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "third"] });
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ bun test exited 1");
}, 60_000);

test("lints and checks the formatting when no test depends on a change", async () => {
  const { dir } = makePackage();
  maybeLastPassedCommit = Option.some(git({ cwd: dir, args: ["rev-parse", "HEAD"] }));
  const { output, exitCode } = await audit({ dir, launch: FROM_SOURCE });
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("None of the 2 test files depends on a changed file, so no test runs");
  expect(output).toContain("No problems in 4 files");
  expect(output).toContain("Running bun fmt");
}, 60_000);

test.skipIf(Option.isNone(maybeCompiled))(
  "the binary the build compiled, which a consumer runs, runs only the tests a change affects",
  async () => {
    const { dir, firstCommit } = makePackage();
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
    copyFileSync(resolve(PACKAGE_ROOT, OUTDIR, BASE_PACKAGE_DIR, BUNFIG_FILE), join(installed, BUNFIG_FILE));
    // The multi-call binary runs the command it is invoked as.
    const { output, exitCode } = await audit({ dir, launch: { cmd: [command, "cicd", "audit"], argv0: CLI_CMD_NAME } });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
    expect(output).toContain("Ran 1 test across 1 file.");
  },
  60_000,
);
