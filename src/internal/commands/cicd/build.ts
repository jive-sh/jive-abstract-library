import { Array as Arr, Effect, Option } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import type { EffectGen } from "effective-modules";
import { PACKAGE_SCHEMA_FILE } from "../../common/constants";
import { environmentVariable } from "../../common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../common/pipeline-context";
import { withCiStepTiming } from "../../public/ci-step-timing";
import { packageRootDir } from "../../public/daemons";
import { genPackageJsonSchema } from "../../public/dev-server";
import { libraryModules, type LibraryModules } from "../../modules";
import { BASE_PACKAGE_DIR, PLATFORMS, isPlatformTarget } from "../../modules/builder/interface";
import { makeCicdCommand } from "../../common/command";

/**
 * Builds the package folders under dist/, writes package.schema.json, then installs the result on this machine.
 *
 * - When `JIVE_BUILD_TARGET` is unset (local build), compiles `dist/base/` and the current host platform only
 *   (`localOnly: true`), since Bun 1.5 `--aot` builds natively per runner and does not cross-compile.
 * - When `JIVE_BUILD_TARGET` names a platform target (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`,
 *   `windows-x64`), builds only `dist/<target>/` and skips `package.schema.json` and local install.
 * - When `JIVE_BUILD_TARGET=base`, builds `dist/base/` without wiping pre-existing platform folders and installs
 *   locally only when no platform binary is needed or the host platform folder is already present.
 */
export function* buildAndInstall(): EffectGen<void, string, LibraryModules.Builder | LibraryModules.JsonSchema | LibraryModules.Deployer> {
  const builder = yield* libraryModules.Builder;
  const deployer = yield* libraryModules.Deployer;
  const jsonSchema = yield* libraryModules.JsonSchema;
  const maybeTarget = yield* Effect.sync(() => environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
  const isPlatformLeg = Option.exists(maybeTarget, (target) => isPlatformTarget(target.trim()));

  // On non-platform builds, write package.schema.json before compiling so the editor immediately shows schema
  // errors even when manifest validation fails during build.
  if (!isPlatformLeg) {
    if (yield* jsonSchema.writePackageSchema(yield* packageRootDir, yield* Effect.provide(genPackageJsonSchema, BunFileSystem.layer))) {
      yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
    }
  }

  const result = yield* withCiStepTiming(
    "build:compile",
    Effect.gen(() => builder.build({ localOnly: Option.isNone(maybeTarget), maybeTarget })),
  );

  if (isPlatformLeg) {
    yield* Effect.log(`Build complete (${Option.getOrElse(maybeTarget, () => "").trim()})`);
    return;
  }

  const isBaseTarget = Option.exists(maybeTarget, (target) => target.trim() === BASE_PACKAGE_DIR);
  const maybeHostPlatform = Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch);
  const canInstallHost = !result.hasCommands || Option.exists(maybeHostPlatform, (host) => result.platforms.includes(host.id));

  if (isBaseTarget && !canInstallHost) {
    yield* Effect.log(`Skipping local install during ${BASE_PACKAGE_DIR} build (host platform ${process.platform}-${process.arch} is not present in dist/)`);
    yield* Effect.log("Build complete");
    return;
  }

  // Installing here means a later audit sees the package exactly as a consumer machine would.
  yield* withCiStepTiming(
    "build:install-local",
    Effect.gen(() => deployer.installLocally()),
  );
  // Refresh package.schema.json if local installation added workspace files (such as under a local HOME scratch folder).
  if (yield* jsonSchema.writePackageSchema(yield* packageRootDir, yield* Effect.provide(genPackageJsonSchema, BunFileSystem.layer))) {
    yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
  }
  yield* Effect.log("Build complete");
}

export const build = makeCicdCommand(
  "build",
  "build the package folders under dist/, write package.schema.json, and install the result locally",
  buildAndInstall,
);
