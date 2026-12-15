import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ENTRYPOINT = resolve(import.meta.dir, "../../../entrypoints/jive-library.ts");
/** This package's own dependencies, which give the package under audit its `tsc` and Bun's types. */
const NODE_MODULES = resolve(import.meta.dir, "../../../../node_modules");

/** GitHub's run history as the fake API serves it: the commit the last passed run tested, if any. */
let lastPassedCommit: string | null = null;
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () => Response.json({
    workflow_runs: lastPassedCommit === null ? [] : [{ head_sha: lastPassedCommit, html_url: "https://github.com/o/r/actions/runs/1" }],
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
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true, strict: true, skipLibCheck: true, types: ["bun"] },
    include: ["src"],
  }));
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = 1;\n");
  writeFileSync(join(dir, "src", "b.ts"), "export const b: number = 2;\n");
  writeFileSync(join(dir, "src", "a.test.ts"), `import { expect, test } from "bun:test";\nimport { a } from "./a";\ntest("a is positive", () => { expect(a).toBeGreaterThan(0); });\n`);
  writeFileSync(join(dir, "src", "b.test.ts"), `import { expect, test } from "bun:test";\nimport { b } from "./b";\ntest("b is positive", () => { expect(b).toBeGreaterThan(0); });\n`);
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "first"] });
  const firstCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = 3;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "second"] });
  return { dir, firstCommit };
}

/** Runs the `audit` hook in `dir` as a GitHub Actions push run of `main` would, with the fake API as GitHub's. */
async function audit(dir: string) {
  const { GITHUB_TOKEN: _token, ...env } = process.env;
  // Async spawn: the fake API is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", "audit"], {
    cwd: dir,
    env: {
      ...env,
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF_TYPE: "branch",
      GITHUB_REF_NAME: "main",
      GITHUB_REPOSITORY: "o/r",
      GITHUB_WORKFLOW_REF: "o/r/.github/workflows/pipeline.yml@refs/heads/main",
      GITHUB_API_URL: `http://127.0.0.1:${api.port}`,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { output: `${stdout}\n${stderr}`, exitCode };
}

test("runs only the tests that import a file changed since the last passed run", async () => {
  const { dir, firstCommit } = makePackage();
  lastPassedCommit = firstCommit;
  const { output, exitCode } = await audit(dir);
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain(`1 file(s) changed since ${firstCommit}, which the last passed run https://github.com/o/r/actions/runs/1 tested:\n  src/a.ts`);
  expect(output).toContain("Running the 1 of 2 test files that depend on a changed file:\n  src/a.test.ts");
  expect(output).toContain("Ran 1 test across 1 file.");
}, 60_000);

test("runs every test when no run has passed on the branch", async () => {
  const { dir } = makePackage();
  lastPassedCommit = null;
  const { output, exitCode } = await audit(dir);
  expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
  expect(output).toContain("Running every test file: there is no passed run to compare with: no push run of pipeline.yml has passed on main in o/r");
  expect(output).toContain("Ran 2 tests across 2 files.");
}, 60_000);

test("fails on a type error before running any test", async () => {
  const { dir, firstCommit } = makePackage();
  lastPassedCommit = firstCommit;
  writeFileSync(join(dir, "src", "b.ts"), "export const b: number = \"two\";\n");
  const { output, exitCode } = await audit(dir);
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ tsc exited");
  expect(output).not.toContain("Running");
}, 60_000);

test("fails when a selected test fails", async () => {
  const { dir, firstCommit } = makePackage();
  lastPassedCommit = firstCommit;
  writeFileSync(join(dir, "src", "a.ts"), "export const a: number = -1;\n");
  git({ cwd: dir, args: ["commit", "--quiet", "-am", "third"] });
  const { output, exitCode } = await audit(dir);
  expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
  expect(output).toContain("✗ bun test exited 1");
}, 60_000);
