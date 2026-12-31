import { Data, type Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { Repository } from "../../common/pipeline-context";
import type { DeployPlan } from "../../public/deploy-plan";

export interface PublishInput {
  readonly tarballPath: string;
  /** npm dist-tag the package is published under. */
  readonly tag: string;
}

export interface SetupPackageRegistryInput {
  /** npm package name being published (for example `"jive-abstract-library"` or `"@jive-sh/jive"`). */
  readonly packageName: string;
  /** Target deploy environment (for example `"latest"` or `"preview"`), when set. */
  readonly maybeEnvironment: Option.Option<string>;
  /** Repository `{ owner, name }` from the pipeline context, used when `GITHUB_REPOSITORY` is unset. */
  readonly maybeRepository: Option.Option<Repository>;
}

/** A tarball `pack` wrote, with the integrity npm computed for it: the same `sha512-…` value a registry lists as `dist.integrity` once it is published. */
export interface PackedTarball {
  readonly path: string;
  readonly integrity: string;
}

export interface InstallTarballInput {
  /** Name the tarball is installed under, so it can sit alongside the package it was built from. */
  readonly alias: string;
  readonly tarballPath: string;
}

/** A plan can check an already published tarball without having packed a local copy. */
export type TarballProbe = { readonly kind: "platform" } | { readonly kind: "base"; readonly maybeExpectedIntegrity: Option.Option<string> };

/** Whether a published version can be installed yet. */
export type Availability = Data.TaggedEnum<{
  Downloadable: { readonly tarballUrl: string };
  /** `reason` says which check failed: the registry not listing the version, or its tarball not downloading. */
  NotYet: { readonly reason: string };
}>;
export const Availability = Data.taggedEnum<Availability>();

/** The package a deploy would publish. */
export interface PlanReleaseInput {
  readonly name: string;
  readonly version: string;
  /** Where it is published; none means npm's configured registry. */
  readonly registry: Option.Option<string>;
  /** Whether the package is marked private, so that it is never published. */
  readonly isPrivate: boolean;
}

export interface INpm {
  /**
   * Resolves the pinned npm release and reports its version. Called once before any parallel work:
   * several concurrent resolutions of the same package race, and one of them loses.
   */
  ensureAvailable(): EffectGen<string, string>;
  /** Packs a package directory into a tarball in outDir, returning its absolute path and integrity. */
  pack(packageDir: string, outDir: string): EffectGen<PackedTarball, string>;
  /**
   * Best-effort, fail-open setup of npm trusted publishing via `jive org <org> on package-registry.package setup`
   * when running in CI with organization and repository context. Logs a concise warning and returns cleanly if
   * `jive` is absent, refuses, times out, or exits nonzero, so publishing proceeds.
   */
  setupPackageRegistry(input: SetupPackageRegistryInput): EffectGen<void>;
  publish(input: PublishInput): EffectGen<void, string>;
  /**
   * Check the configured registry unless the package names another one. Platform checks probe headers.
   * Base checks read the entire tarball and verify its integrity. Transport failures are retryable.
   * A conflicting registry integrity or a completed download with different bytes fails the release.
   */
  availability(input: { readonly spec: string; readonly registry: Option.Option<string> }, probe?: TarballProbe): EffectGen<Availability, string>;
  /**
   * Whether `registry` lists `spec` (`<name>@<version>`): the registry the package publishes to, or npm's
   * configured one when none is given. A missing package and a missing version are both false; anything but
   * found or 404 fails, since a wrong answer either republishes a version or skips a release.
   */
  versionExists(input: { readonly spec: string; readonly registry: Option.Option<string> }): EffectGen<boolean, string>;
  /**
   * The `dist.integrity` `registry` lists for `spec` (`<name>@<version>`), compared with a `PackedTarball`'s to
   * tell whether a published version holds the same bytes. None when the registry does not list the version;
   * anything but found or 404 fails, as for `versionExists`.
   */
  publishedIntegrity(input: { readonly spec: string; readonly registry: Option.Option<string> }): EffectGen<Option.Option<string>, string>;
  /**
   * What publishing `<name>@<version>` to `registry` would do: nothing for a private package, or when the registry
   * already lists that version, since npm refuses to publish over it; otherwise a deploy whose URL is the version's npm
   * page. Every package whose deploy publishes to npm plans with this, so a push without a version bump is skipped.
   */
  planRelease(input: PlanReleaseInput): EffectGen<DeployPlan, string>;
  /** Whether the registry has any version of this package. Fails on anything but found or 404. */
  packageExists(name: string): EffectGen<boolean, string>;
  /**
   * Installs a built tarball into the current workspace under an alias, without recording it in
   * package.json or the lockfile — a persisted file: dependency would break a fresh CI install,
   * which has no dist/ to resolve.
   */
  installTarball(input: InstallTarballInput): EffectGen<void, string>;
}
