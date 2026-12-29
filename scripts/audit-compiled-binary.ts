/**
 * Runs this library's compiled-binary integration test suites on the `linux-x64` CI matrix leg.
 *
 * The `base` matrix leg runs the full unit, type-check, lint, and format audit without compiling a platform
 * binary, while `linux-x64` compiles the native Bun 1.5 AOT binary (`dist/linux-x64/multi-call-binary`) without
 * writing `dist/base/`. Running these two test files here ensures every compiled-binary test executes in CI
 * against the real AOT binary while keeping `dist/` free of `dist/base/` collisions during artifact merge.
 */
import { Effect, Option, Record, Result, pipe } from "effect";
import { resolve } from "node:path";
import { checkEnvironment, environmentVariable } from "../src/internal/common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";

const ROOT = resolve(import.meta.dir, "..");
const COMPILED_TEST_TARGET = "linux-x64";
const COMPILED_TEST_FILES = ["./src/internal/modules/source-checks/impl.test.ts", "./src/internal/commands/cicd/audit.test.ts"] as const;

const runCompiledTests = Effect.gen(function* () {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (!Option.exists(maybeTarget, (target) => target.trim() === COMPILED_TEST_TARGET)) {
    return;
  }

  const child = yield* Effect.sync(() =>
    Bun.spawnSync(["bun", "test", ...COMPILED_TEST_FILES], {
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
