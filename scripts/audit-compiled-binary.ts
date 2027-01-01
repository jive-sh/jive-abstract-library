/**
 * Runs this library's compiled-binary integration tests on the `linux-x64` and `windows-x64` CI matrix legs.
 *
 * The `base` matrix leg runs the full unit, type-check, lint, and format audit without compiling a platform
 * binary, while `linux-x64` compiles the native Bun 1.5 AOT binary (`dist/linux-x64/multi-call-binary`) without
 * writing `dist/base/`. Running these test files here ensures every compiled-binary test executes in CI
 * against the real AOT binary while keeping `dist/` free of `dist/base/` collisions during artifact merge.
 * `windows-x64` runs only the tests of what the audit does on Windows alone, which every other leg skips.
 */
import { Effect, Option, Record, Result, pipe } from "effect";
import { resolve } from "node:path";
import { checkEnvironment, environmentVariable } from "../src/internal/common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";

const ROOT = resolve(import.meta.dir, "..");
const AUDIT_TEST_FILE = "./src/internal/commands/cicd/audit.test.ts";
/** What each leg passes to `bun test`; the other legs run no test. The Windows tests' names start with "on Windows". */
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

const result = await Effect.runPromise(pipe(runCompiledTests, Effect.result));
if (Result.isFailure(result)) {
  process.stderr.write(`✗ ${result.failure}\n`);
  process.exit(1);
}
