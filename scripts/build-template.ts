/**
 * Runs `jive-abstract-abstraction`'s `buildTemplate` step against `dist/base/` for this package.
 *
 * Skips cleanly when `JIVE_BUILD_TARGET` is a cross-compile-only platform leg (which compiles only
 * `dist/<platform>/` without `dist/base/`). Invokes `buildTemplate` in a child Bun process so TypeScript
 * never type-checks `jive-abstract-abstraction`'s bundled source (which depends on an earlier release of
 * this library).
 */
import { Effect, Option, Result, Schema, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { resolve } from "node:path";
import { environmentVariable } from "../src/internal/common/environment";
import { readManifestFile } from "../src/internal/common/manifest-file";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";
import { isCrossCompileOnlyTarget } from "../src/internal/modules/builder/interface";

const ROOT = resolve(import.meta.dir, "..");
const MANIFEST = resolve(ROOT, "package.json");

const AbstractManifest = Schema.Struct({
  jive: Schema.Struct({
    abstract: Schema.Struct({
      replacements: Schema.Record(Schema.String, Schema.NonEmptyString),
    }),
  }),
});

const runTemplateBuild = Effect.gen(function* () {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (Option.isSome(maybeTarget) && isCrossCompileOnlyTarget(maybeTarget.value.trim())) {
    yield* Effect.log(`Skipping template build for cross-compile target ${maybeTarget.value.trim()}`);
    return;
  }

  const {
    jive: { abstract },
  } = yield* pipe(
    Schema.decodeUnknownEffect(AbstractManifest)(yield* readManifestFile(MANIFEST)),
    Effect.mapError((e) => `${MANIFEST} has an invalid jive.abstract block: ${e.message}`),
  );

  const runner = `
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Result, pipe } from "effect";
import { buildTemplate } from "jive-abstract-abstraction";
const result = await Effect.runPromise(
  pipe(
    buildTemplate({ rootDir: ${JSON.stringify(ROOT)}, abstract: ${JSON.stringify(abstract)} }),
    Effect.provide(BunFileSystem.layer),
    Effect.result,
  ),
);
if (Result.isFailure(result)) {
  process.stderr.write("✗ " + result.failure + "\\n");
  process.exit(1);
}
`;
  const child = yield* Effect.sync(() =>
    Bun.spawnSync([process.execPath, "-e", runner], {
      cwd: ROOT,
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (child.exitCode !== 0) {
    return yield* Effect.fail(`buildTemplate exited with code ${child.exitCode}`);
  }
});

const result = await Effect.runPromise(pipe(runTemplateBuild, Effect.provide(BunFileSystem.layer), Effect.result));
if (Result.isFailure(result)) {
  process.stderr.write(`✗ ${result.failure}\n`);
  process.exit(1);
}
