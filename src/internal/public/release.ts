import { Effect, Layer, Option, Schema, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { effunct } from "effective-modules";
import type { DeployPlan } from "./deploy-plan";
import { resolve } from "node:path";
import { environmentVariable } from "../modules/os-platform/environment";
import { isPrivateManifest, privatePackageLine, readManifestFile, updateManifestFile } from "../modules/package/manifest-file";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME } from "./pipeline-context";
import { libraryModules } from "../modules";
import { NpmImpl } from "../modules/npm/impl";
import type { PlanReleaseInput } from "../modules/npm/interface";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import { baseDistTag, baseVersion, prereleaseOf } from "../modules/deployer/versions";
import { isEnvironment, LOCAL_ENVIRONMENT } from "./manifest";

const PackageName = Schema.Struct({ name: Schema.NonEmptyString });
const PublishConfig = Schema.Struct({
  publishConfig: Schema.OptionFromOptionalKey(Schema.Struct({ registry: Schema.OptionFromOptionalKey(Schema.String) })),
});

/**
 * Packaging and publishing for any package built by a Jive template, not just this one. A template
 * whose build produces its own package — a generated API client, say — uses these rather than
 * restating the version rules and the npm invocations.
 */

const layer = pipe(
  NpmImpl.Layer,
  Layer.provideMerge(OSPlatformImpl.Layer),
  Layer.provideMerge(BunFileSystem.layer),
  Layer.provideMerge(FetchHttpClient.layer),
) satisfies Layer.Layer<never, unknown, never>;

export interface ReleaseTarget {
  /** Directory holding the package to publish, containing its package.json. */
  readonly packageDir: string;
  /** Directory the tarball is written to before publishing. */
  readonly outDir: string;
  /** The package's released version, usually from {@link releaseVersion}. */
  readonly version: string;
  /** npm dist-tag to publish under, usually from {@link releaseDistTag}. */
  readonly distTag: string;
}

/** The version a package takes for this environment: bare on `latest`, prereleased otherwise. */
export function releaseVersion(version: string, environment: string, sourceCommitSha: string): string {
  return baseVersion(version, prereleaseOf(environment, sourceCommitSha));
}

/** The npm dist-tag for this environment, which always mirrors the prerelease. */
export function releaseDistTag(environment: string, sourceCommitSha: string): string {
  return baseDistTag(prereleaseOf(environment, sourceCommitSha));
}

/** Resolves the pinned npm release once, so parallel packs do not race to install it. */
export function ensureNpm(): Effect.Effect<string, string> {
  return pipe(
    effunct(function* () {
      return yield* (yield* libraryModules.Npm).ensureAvailable();
    })(),
    Effect.provide(layer),
  );
}

/**
 * The `deploy-plan` hook's answer for a package whose deploy publishes `<name>@<version>` to npm: nothing to
 * deploy when that package is private, or when `registry` (the package's `publishConfig.registry`; none means npm's
 * configured registry) already lists that version, else a deploy to the version's npm page. The same check this
 * abstract's own plan makes.
 */
export function planNpmRelease(input: PlanReleaseInput): Effect.Effect<DeployPlan, string> {
  return pipe(
    effunct(function* () {
      return yield* (yield* libraryModules.Npm).planRelease(input);
    })(),
    Effect.provide(layer),
  );
}

/**
 * Stamps the package's version into its manifest, packs it, and publishes it under its dist-tag. Fails on a package
 * whose manifest says it is private, whatever was planned.
 */
export function publishPackage(target: ReleaseTarget): Effect.Effect<void, string> {
  return pipe(
    effunct(function* () {
      const npm = yield* libraryModules.Npm;
      const manifestPath = resolve(target.packageDir, "package.json");
      const manifest = yield* readManifestFile(manifestPath);
      if (isPrivateManifest(manifest)) return yield* Effect.fail(privatePackageLine(`The package in ${target.packageDir}`));

      yield* updateManifestFile(manifestPath, { version: target.version });
      yield* Effect.log(`Packing ${target.version}`);
      const tarball = yield* npm.pack(target.packageDir, target.outDir);
      const maybePackageName = Option.map(Schema.decodeUnknownOption(PackageName)(manifest), ({ name }) => name);
      if (Option.isSome(maybePackageName)) {
        const maybeEnvironment = yield* Effect.sync(() =>
          Option.filter(environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME), (env) => !isEnvironment(env, LOCAL_ENVIRONMENT)),
        );
        yield* npm.setupPackageRegistry({
          packageName: maybePackageName.value,
          maybeEnvironment,
          maybeRepository: Option.none(),
        });
      }
      const maybeRegistry = Option.flatMap(Schema.decodeUnknownOption(PublishConfig)(manifest), ({ publishConfig }) =>
        Option.flatMap(publishConfig, ({ registry }) => registry),
      );
      yield* Effect.log(`Publishing ${target.version} under ${target.distTag}`);
      yield* npm.publish({ tarballPath: tarball.path, tag: target.distTag, registry: maybeRegistry });
      yield* Effect.log(`Published ${target.version}`);
    })(),
    Effect.provide(layer),
  );
}
