import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CMD_NAME } from "../common/constants";

/**
 * runLibraryHook as an abstract's hook calls it: a hook made with makeCicdCommandFactory, run as its own process, since
 * what is under test is which stream the library's hook reaches. A script stands in for the installed `jive-library`.
 */

// Tests here start several processes, which on a busy machine wait for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "library-hook-")));
const installedBin = join(scratch, "bin");
const emptyBin = join(scratch, "empty");
mkdirSync(installedBin);
mkdirSync(emptyBin);
const installedCli = join(installedBin, CLI_CMD_NAME);
writeFileSync(installedCli, `#!/bin/sh\necho "answer to $*"\necho "log in $(pwd) with $LIBRARY_HOOK_TEST" >&2\nexit "$HOOK_EXIT_CODE"\n`);
chmodSync(installedCli, 0o755);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PROGRAM = `import { Effect, Layer } from "effect";
import { BunRuntime } from "@effect/platform-bun";
import { makeCicdCommandFactory, runLibraryHook } from ${JSON.stringify(join(import.meta.dir, "../../index.ts"))};
const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty);
const audit = makeCicdCommand("audit", "the library's audit", function* () { yield* runLibraryHook("audit"); });
BunRuntime.runMain(Effect.gen(() => audit.run({ flags: {}, args: [] })));`;

async function runAbstractsAudit(input: { readonly binFolder: string; readonly hookExitCode: number }) {
  // The interpreter by its path, so PATH holds only the test's folder and the system's commands.
  const child = Bun.spawn([process.execPath, "-e", PROGRAM], {
    cwd: import.meta.dir,
    env: { ...process.env, PATH: `${input.binFolder}:/usr/bin:/bin`, LIBRARY_HOOK_TEST: "this environment", HOOK_EXIT_CODE: String(input.hookExitCode) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

test("runs the installed CLI's hook here, with this environment, and only the hook's own output on stdout", async () => {
  const { stdout, stderr, exitCode } = await runAbstractsAudit({ binFolder: installedBin, hookExitCode: 0 });
  expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
  expect(stdout).toBe("answer to cicd audit\n");
  expect(stderr).toContain(`Running jive-abstract-library's audit hook: ${installedCli} cicd audit`);
  expect(stderr).toContain(`log in ${import.meta.dir} with this environment`);
});

test("fails the calling hook when the library's hook fails", async () => {
  const { stderr, exitCode } = await runAbstractsAudit({ binFolder: installedBin, hookExitCode: 3 });
  expect(exitCode).toBe(1);
  expect(stderr).toContain(`✗ ${CLI_CMD_NAME} cicd audit exited 3`);
});

test("fails, saying how to run it, when the CLI is not on PATH", async () => {
  const { stdout, stderr, exitCode } = await runAbstractsAudit({ binFolder: emptyBin, hookExitCode: 0 });
  expect({ stdout, exitCode }).toEqual({ stdout: "", exitCode: 1 });
  expect(stderr).toContain(`✗ ${CLI_CMD_NAME} is not on PATH`);
  expect(stderr).toContain("bun run jive:cicd:<hook>");
});
