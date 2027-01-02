import { Array as Arr, Effect, FileSystem, Layer, Option, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { DELEGATED_AUDIT_ENV, OUTDIR, PACKAGE_SCHEMA_FILE } from "../common/constants";
import { makeCicdCommandFactory, type CicdCommand } from "./cicd-command";
import { environmentVariable } from "../modules/os-platform/environment";
import { layerLive } from "../modules/layer";
import { BUILD_TARGET_ENV_VAR_NAME } from "./pipeline-context";
import { libraryModules, type LibraryModules } from "../modules";
import { BASE_PACKAGE_DIR, PLATFORMS, isPlatformTarget } from "../modules/builder/interface";
import type { AuditManifestConfig } from "./audit";
import { withCiStepTiming } from "./ci-step-timing";
import { packageRootDir } from "./daemons";
import { buildPackageManifest, checkPackageManifest, packageSchemaSource, writePackageSchema } from "./package-schema";

/** What an abstract's `finishBase` step is given. */
export interface FinishBaseInput {
  /** Absolute path of `dist/base/`, the base package the compile just wrote and the local install will pack. */
  readonly basePackageDir: string;
}

/** Configuration for creating an abstract's `cicd build` CLI command via `defineBuildCommand`. */
export interface DefineBuildCommandInput<A, I, R = never, E = never> {
  /** Exact package name of the abstract owning this build command (used on CI telemetry metrics). */
  readonly abstraction: string;
  /** Help text for the `cicd build` subcommand. */
  readonly description: string;
  /** Additional Effect layer needed by `finishBase` (`Layer.empty` when none). */
  readonly layer: Layer.Layer<R, E, never>;
  /**
   * The manifest `defineAuditCommand` is given. Every leg checks `package.json` against it and runs its `validate`
   * before the compile; a leg that writes `dist/base/` also writes its schema to `package.schema.json`, before the compile
   * and again after the local install, and leaves it there when the build fails. `None` checks and writes nothing.
   */
  readonly maybeManifest: Option.Option<AuditManifestConfig<A, I>>;
  /**
   * The abstract's own additions to the base package, such as a template. Runs on every build that writes
   * `dist/base/`, after the compile and before the local install, so the installed copy matches the published one;
   * never on a platform leg. Its failure fails the build with nothing installed.
   */
  readonly finishBase: (input: FinishBaseInput) => Effect.Effect<void, string, R>;
}

/**
 * Checks package.json, builds the package folders under dist/, writes package.schema.json, finishes the base package,
 * then installs the result on this machine.
 *
 * - When `JIVE_BUILD_TARGET` is unset (local build), compiles `dist/base/` and the current host platform only
 *   (`localOnly: true`), since Bun 1.5 `--aot` builds natively per runner and does not cross-compile.
 * - When `JIVE_BUILD_TARGET` names a platform target (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`,
 *   `windows-x64`), checks package.json, builds only `dist/<target>/` and skips `package.schema.json`, `finishBase`
 *   and local install.
 * - When `JIVE_BUILD_TARGET=base`, builds `dist/base/` without wiping pre-existing platform folders and installs
 *   locally only when no platform binary is needed or the host platform folder is already present.
 */
export function* buildAndInstall<A, I, R>(
  input: Pick<DefineBuildCommandInput<A, I, R>, "maybeManifest" | "finishBase">,
): EffectGen<void, string, LibraryModules.Builder | LibraryModules.Deployer | FileSystem.FileSystem | R> {
  const builder = yield* libraryModules.Builder;
  const deployer = yield* libraryModules.Deployer;
  const rootDir = yield* packageRootDir;
  const maybeTarget = yield* Effect.sync(() => environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
  const isPlatformLeg = Option.exists(maybeTarget, (target) => isPlatformTarget(target.trim()));
  // Run for another abstract by its runLibraryHook("build"), this build leaves package.json's check and package.schema.json
  // to that abstract, whose schema knows its own block of jive; the builder still checks jive.library.copy.
  const isForAnotherAbstract = Option.isSome(yield* Effect.sync(() => environmentVariable(DELEGATED_AUDIT_ENV)));
  const maybeCheck = Option.filter(
    Option.map(input.maybeManifest, (manifest) => ({ rootDir, ...manifest })),
    () => !isForAnotherAbstract,
  );
  const writeSchema = Effect.gen(function* () {
    if (Option.isSome(maybeCheck) && (yield* writePackageSchema({ rootDir, schema: packageSchemaSource(maybeCheck.value) }))) {
      yield* Effect.log(`Updated ${PACKAGE_SCHEMA_FILE}`);
    }
  });
  const compile = withCiStepTiming(
    "build:compile",
    Effect.gen(() => builder.build({ localOnly: Option.isNone(maybeTarget), maybeTarget })),
  );

  if (isPlatformLeg) {
    if (Option.isSome(maybeCheck)) yield* checkPackageManifest(maybeCheck.value, maybeCheck.value.validate);
    yield* compile;
    yield* Effect.log(`Build complete (${Option.getOrElse(maybeTarget, () => "").trim()})`);
    return;
  }

  if (Option.isSome(maybeCheck)) yield* buildPackageManifest(maybeCheck.value, maybeCheck.value.validate);

  yield* pipe(
    Effect.gen(function* () {
      const result = yield* compile;
      yield* input.finishBase({ basePackageDir: resolve(rootDir, OUTDIR, BASE_PACKAGE_DIR) });

      const isBaseTarget = Option.exists(maybeTarget, (target) => target.trim() === BASE_PACKAGE_DIR);
      const maybeHostPlatform = Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch);
      const canInstallHost = !result.hasCommands || Option.exists(maybeHostPlatform, (host) => result.platforms.includes(host.id));

      if (isBaseTarget && !canInstallHost) {
        yield* Effect.log(
          `Skipping local install during ${BASE_PACKAGE_DIR} build (host platform ${process.platform}-${process.arch} is not present in dist/)`,
        );
        return;
      }

      // Installing here means a later audit sees the package exactly as a consumer machine would.
      yield* withCiStepTiming(
        "build:install-local",
        Effect.gen(() => deployer.installLocally()),
      );
      // Refresh package.schema.json if local installation added workspace files (such as under a local HOME scratch folder).
      yield* writeSchema;
    }),
    // A local install that fails part way can already have added the files the write after it is for.
    Effect.onError(() => Effect.ignore(writeSchema)),
  );
  yield* Effect.log("Build complete");
}

/**
 * Builds an abstract's `cicd build` CLI command on `jive-abstract-library`'s own build: the compile, the target and
 * platform-leg dispatch and the decision to install locally stay this library's, the abstract's manifest (the one its
 * audit checks) is checked and written to `package.schema.json`, and the abstract adds to `dist/base/` in `finishBase`
 * before anything is installed.
 */
export function defineBuildCommand<A, I, R = never, E = never>(input: DefineBuildCommandInput<A, I, R, E>): CicdCommand {
  const { makeCicdCommand } = makeCicdCommandFactory(Layer.mergeAll(layerLive, BunFileSystem.layer, input.layer), { abstraction: input.abstraction });
  return makeCicdCommand("build", input.description, () => buildAndInstall({ maybeManifest: input.maybeManifest, finishBase: input.finishBase }));
}
