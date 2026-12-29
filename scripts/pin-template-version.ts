/**
 * The last step of this library's build: makes the built template depend on the version it ships in, so a package made from
 * it installs whatever the sample in src/template/ says. The sample says `workspace:*`, a version that can't go stale.
 *
 * `jive create` pins the package it makes to the version it took the template from as well. This covers everything else
 * that renders or reads the template. Skips cleanly on cross-compile-only `JIVE_BUILD_TARGET` legs where `dist/base/` is not built.
 */
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, Result, Schema, pipe } from "effect";
import { resolve } from "node:path";
import { name, version } from "../package.json";
import { environmentVariable } from "../src/internal/common/environment";
import { readManifestFile, updateManifestFile } from "../src/internal/common/manifest-file";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";
import { isCrossCompileOnlyTarget } from "../src/internal/modules/builder/interface";

/** Still JSON: the template's tags are inside its strings. */
const MANIFEST = resolve(import.meta.dir, "../dist/base/template/package.json.ejs");
const TemplateManifest = Schema.Struct({ devDependencies: Schema.Record(Schema.String, Schema.String) });

const pinVersion = Effect.gen(function* () {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (Option.isSome(maybeTarget) && isCrossCompileOnlyTarget(maybeTarget.value.trim())) {
    yield* Effect.log(`Skipping template version pinning for cross-compile target ${maybeTarget.value.trim()}`);
    return;
  }

  const { devDependencies } = yield* pipe(
    Schema.decodeUnknownEffect(TemplateManifest)(yield* readManifestFile(MANIFEST)),
    Effect.mapError((e) => `${MANIFEST} has no devDependencies: ${e.message}`),
  );
  if (!(name in devDependencies)) return yield* Effect.fail(`${MANIFEST} does not depend on ${name}`);
  yield* updateManifestFile(MANIFEST, { devDependencies: { ...devDependencies, [name]: version } });
  yield* Effect.log(`The template depends on ${name} ${version}`);
});

const result = await Effect.runPromise(pipe(pinVersion, Effect.provide(BunFileSystem.layer), Effect.result));
if (Result.isFailure(result)) {
  process.stderr.write(`✗ ${result.failure}\n`);
  process.exit(1);
}
