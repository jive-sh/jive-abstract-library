/** This library's integration tests run after the ordinary platform audit. No fixture becomes part of its dist/ artifact. */
import { Effect, Option, Record, Result, pipe } from "effect";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkEnvironment, environmentVariable } from "../src/internal/common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";

const ROOT = resolve(import.meta.dir, "..");
const AUDIT_TEST_FILE = "./src/internal/commands/cicd/audit.test.ts";
/** The Windows tests in audit.test.ts start with "on Windows". */
const TEST_ARGS_BY_TARGET: Readonly<Record<string, ReadonlyArray<string>>> = {
  "linux-x64": ["./src/internal/modules/source-checks/impl.test.ts", AUDIT_TEST_FILE],
  "windows-x64": [AUDIT_TEST_FILE, "--test-name-pattern", "^on Windows"],
};

const runCompiledTests = Effect.gen(function* () {
  const maybeTestArgs = Option.flatMap(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => Record.get(TEST_ARGS_BY_TARGET, target.trim()));
  if (Option.isNone(maybeTestArgs)) return;

  const child = yield* Effect.sync(() =>
    Bun.spawnSync(["bun", "test", ...maybeTestArgs.value], {
      cwd: ROOT,
      env: Record.remove(checkEnvironment(), BUILD_TARGET_ENV_VAR_NAME),
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (child.exitCode !== 0) {
    return yield* Effect.fail(`compiled-binary tests exited with code ${child.exitCode}`);
  }
});

const runInstallTests = Effect.gen(function* () {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (Option.isNone(maybeTarget)) return;
  const target = maybeTarget.value.trim();
  if (!["darwin-arm64", "darwin-x64", "windows-x64"].includes(target)) return;
  const exitCode = yield* Effect.sync(() => {
    const root = mkdtempSync(join(tmpdir(), "library-install-"));
    try {
      const home = realpathSync(root);
      const cwd = join(home, "fixture");
      mkdirSync(cwd);
      const system = Record.getSomes({
        PATH: environmentVariable("PATH"),
        SystemRoot: environmentVariable("SystemRoot"),
        COMSPEC: environmentVariable("COMSPEC"),
        PATHEXT: environmentVariable("PATHEXT"),
      });
      return Bun.spawnSync([process.execPath, resolve(ROOT, "scripts/audit-package-install.ts"), target], {
        cwd,
        env: { ...system, CI: "1", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home },
        stdout: "inherit",
        stderr: "inherit",
      }).exitCode;
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  if (exitCode !== 0) return yield* Effect.fail(`package install tests exited with code ${exitCode}`);
});

const result = await Effect.runPromise(pipe(runCompiledTests, Effect.andThen(runInstallTests), Effect.result));
if (Result.isFailure(result)) {
  process.stderr.write(`✗ ${result.failure}\n`);
  process.exit(1);
}
