import { Array as Arr, Clock, Effect, FileSystem, Option, Schema, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { isEnvironment, LOCAL_ENVIRONMENT } from "../../public/manifest";
import { LOCAL_ALIAS_SUFFIX, MULTI_CALL_BINARY, OUTDIR, POSTINSTALL_SCRIPT, REPAIR_ONLY_FLAG } from "../../common/constants";
import { isPrivateManifest, privatePackageLine, readManifestFile, updateManifestFile } from "../../common/manifest-file";
import type { Repository } from "../../common/pipeline-context";
import type { DeployPlan } from "../../public/deploy-plan";
import { withCiStepTiming } from "../../public/ci-step-timing";
import { libraryModules } from "../index";
import { BASE_PACKAGE_DIR, PLATFORMS, findPlatformById } from "../builder/interface";
import type { PackedTarball } from "../npm/interface";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import type { DeployInput, IDeployer, PlanInput } from "./interface";
import { baseDistTag, baseVersion, baseVersionOf, platformDistTag, platformVersion, prereleaseOf } from "./versions";
import { downloadTimesSummary, platformDownloadedLine, publishedBaseLine, publishingLine, type PlatformDownloadTime } from "./download-times";

/**
 * How long a release waits for the registry to serve each stage of the release, and how often it checks.
 */
const PLATFORM_PACKAGES_TIMEOUT_SECONDS = 900;
const PLATFORM_PACKAGES_CHECK_SECONDS = 10;

const PublishConfig = Schema.Struct({
  publishConfig: Schema.OptionFromOptionalKey(Schema.Struct({ registry: Schema.OptionFromOptionalKey(Schema.String) })),
});
const BuiltBase = Schema.Struct({ name: Schema.String, version: Schema.String });

interface PlatformPackage {
  readonly platform: string;
  readonly packageDir: string;
  readonly version: string;
  readonly distTag: string;
}

interface PackedPlatformPackage extends PlatformPackage {
  readonly tarball: PackedTarball;
}

/** The build under dist/, its platform packages stamped with the versions of one release. */
interface StampedBuild {
  readonly outDir: string;
  readonly name: string;
  /** The `X.Y.Z` the build was made from. */
  readonly version: string;
  /** The base package's version in this release; its manifest is stamped once the platform packages are known. */
  readonly stampedBase: string;
  readonly platformPackages: ReadonlyArray<PlatformPackage>;
}

export class DeployerImpl
  extends implementing(libraryModules.Deployer).uses(libraryModules.OSPlatform, libraryModules.Npm, FileSystem.FileSystem)
  implements IDeployer
{
  *plan({ environment, sourceCommitSha }: PlanInput): EffectGen<DeployPlan, string> {
    const outDir = resolve(yield* this.dependencies.OSPlatform.getCurrentDirectory(), OUTDIR);
    const { name, version, isPrivate } = yield* this.readBuiltBase(outDir);
    const stampedBase = baseVersion(version, prereleaseOf(environment, sourceCommitSha));
    const maybeRegistry = yield* this.readPublishRegistry(resolve(outDir, BASE_PACKAGE_DIR));
    yield* Effect.log(`Planning ${environment}: the base package's version there is ${stampedBase}`);
    const plan = yield* this.dependencies.Npm.planRelease({ name, version: stampedBase, registry: maybeRegistry, isPrivate });
    if (!plan.deploy && !isPrivate) yield* this.waitForBase(`${name}@${stampedBase}`, maybeRegistry, Option.none());
    return plan;
  }

  *deploy({ environment, sourceCommitSha, maybeJobSummaryPath, maybeRepository }: DeployInput): EffectGen<void, string> {
    const maybePrerelease = prereleaseOf(environment, sourceCommitSha);
    const commit = sourceCommitSha.slice(0, 8);
    if (isEnvironment(environment, LOCAL_ENVIRONMENT)) return yield* this.install({ maybePrerelease, commit });

    // The plan skips a private package's deploy. This holds even when a deploy is started without one.
    const built = yield* this.readBuiltBase(resolve(yield* this.dependencies.OSPlatform.getCurrentDirectory(), OUTDIR));
    if (built.isPrivate) return yield* Effect.fail(privatePackageLine(built.name));

    const build = yield* this.stampBuild(maybePrerelease);
    const { name, version, stampedBase, platformPackages } = build;
    const baseTag = baseDistTag(maybePrerelease);
    // Everything this run resolved, stated before any of it is acted on: the lines below arrive in
    // completion order, so the plan has to be readable on its own.
    yield* Effect.log(publishingLine(name));
    yield* Effect.log(`Commit ${commit}, built from version ${version} in ${OUTDIR}`);
    yield* Effect.log("Packages:");
    yield* Effect.log(publishedBaseLine({ version: stampedBase, distTag: baseTag }));
    for (const platformPackage of platformPackages) {
      yield* Effect.log(`  - ${platformPackage.platform}: ${platformPackage.version} (tag ${platformPackage.distTag})`);
    }
    yield* Effect.log(`Installing npm ${yield* this.dependencies.Npm.ensureAvailable()}`);
    yield* this.publishRelease({ build, environment, baseTag, maybeJobSummaryPath, maybeRepository });
  }

  *installLocally(): EffectGen<void, string> {
    yield* this.install({ maybePrerelease: Option.some(LOCAL_ENVIRONMENT), commit: "unknown" });
  }

  /** Stamps the platform packages with their versions in a release, and says what the whole release is. */
  private *stampBuild(maybePrerelease: Option.Option<string>): EffectGen<StampedBuild, string> {
    const outDir = resolve(yield* this.dependencies.OSPlatform.getCurrentDirectory(), OUTDIR);
    const { name, version } = yield* this.readBuiltBase(outDir);
    const platformPackages: PlatformPackage[] = [];
    for (const platform of yield* this.builtPlatforms(outDir)) {
      const stamped = platformVersion(version, maybePrerelease, platform);
      const packageDir = resolve(outDir, platform);
      // `name` is reset because the build's local install renames this folder to `<name>-<platform>`,
      // and the same dist/ is then published by CI: without the reset, the runner's own platform
      // published as a separate package (`<name>-linux-x64`) instead of a version of `<name>`.
      yield* this.updateManifest(packageDir, { name, version: stamped });
      // Restore 0755 on non-Windows binaries before packing: GitHub Actions artifact zipping strips POSIX mode bits.
      if (Option.exists(findPlatformById(platform), (entry) => entry.os !== "win32")) {
        const binaryPath = resolve(packageDir, MULTI_CALL_BINARY);
        const fs = this.getDependency(FileSystem.FileSystem);
        const exists = yield* pipe(
          fs.exists(binaryPath),
          Effect.mapError((e) => e.message),
        );
        if (exists) {
          yield* pipe(
            fs.chmod(binaryPath, 0o755),
            Effect.mapError((e) => e.message),
          );
        }
      }
      platformPackages.push({
        platform,
        packageDir,
        version: stamped,
        distTag: platformDistTag(maybePrerelease, platform),
      });
    }
    return { outDir, name, version, stampedBase: baseVersion(version, maybePrerelease), platformPackages };
  }

  /**
   * A release publishes the platform packages first, sequentially: the base package's optional
   * dependencies name their exact versions, so none of them may be missing once the base is
   * installable. npm accepts a publish minutes before it serves it, and serves a small base package
   * sooner than large platform packages, so the base is published only once every platform package
   * downloads. Packing has no such ordering, so all of it happens at once.
   *
   * A release can be run again after an earlier run of it stopped partway (cancelled by a newer push, or
   * failed). A listed version cannot be replaced. Check that its tarball downloads before treating the
   * release as complete, and skip platform packages with this build's bytes (see `platformPackagesToPublish`).
   */
  private *publishRelease(input: {
    readonly build: StampedBuild;
    readonly environment: string;
    readonly baseTag: string;
    readonly maybeJobSummaryPath: Option.Option<string>;
    readonly maybeRepository: Option.Option<Repository>;
  }): EffectGen<void, string> {
    const { environment, baseTag, maybeJobSummaryPath, maybeRepository } = input;
    const { outDir, name, stampedBase, platformPackages } = input.build;

    const baseDir = resolve(outDir, BASE_PACKAGE_DIR);
    const maybeRegistry = yield* this.readPublishRegistry(baseDir);
    const registryName = Option.getOrElse(maybeRegistry, () => "npm's registry");

    yield* this.updateManifest(baseDir, {
      version: stampedBase,
      ...(platformPackages.length > 0
        ? {
            optionalDependencies: Object.fromEntries(
              platformPackages.map((platformPackage) => [`${name}-${platformPackage.platform}`, `npm:${name}@${platformPackage.version}`]),
            ),
          }
        : {}),
    });

    yield* Effect.log(`Packing ${platformPackages.length + 1} packages in parallel`);
    const packOne = effunct(this.packOne.bind(this));
    const packed = yield* withCiStepTiming(
      "deploy:pack",
      Effect.all(
        {
          baseTarball: packOne(outDir, BASE_PACKAGE_DIR, baseDir),
          platformPackages: Effect.forEach(
            platformPackages,
            (p) => Effect.map(packOne(outDir, p.platform, p.packageDir), (tarball): PackedPlatformPackage => ({ ...p, tarball })),
            { concurrency: "unbounded" },
          ),
        },
        { concurrency: "unbounded" },
      ),
    );

    // `plan` asked the same question when the build ran; an earlier run of this release may have finished since.
    if (yield* this.dependencies.Npm.versionExists({ spec: `${name}@${stampedBase}`, registry: maybeRegistry })) {
      yield* this.waitForBase(`${name}@${stampedBase}`, maybeRegistry, Option.some(packed.baseTarball.integrity));
      yield* Effect.log(`${name}@${stampedBase} is already on ${registryName}, so an earlier run released it and there is nothing to publish`);
      return;
    }

    const unpublished = yield* this.platformPackagesToPublish({ name, registry: maybeRegistry, platformPackages: packed.platformPackages });

    // Best-effort, fail-open npm trusted publishing setup once for this package name before any tarball is published.
    yield* this.dependencies.Npm.setupPackageRegistry({
      packageName: name,
      maybeEnvironment: Option.some(environment),
      maybeRepository,
    });

    // Platform packages publish under the base package's own name, told apart by version. Publishing
    // multiple tarballs to the same package name concurrently triggers npm packument staging races
    // (409 "Cannot publish over previously staged version"), so they publish sequentially. When the
    // package does not exist yet, the first publish creates it and we wait until the registry shows it
    // before publishing the remaining platforms.
    if (Arr.isReadonlyArrayNonEmpty(unpublished)) {
      const [first, ...rest] = unpublished;
      const exists = yield* this.dependencies.Npm.packageExists(name);
      if (!exists) {
        yield* Effect.log(`${name} does not exist on the registry yet, so ${first.platform} publishes first to create it`);
        yield* this.publishOne(first.platform, first.tarball.path, first.distTag);
        yield* this.waitUntilVisible(name);
      }
      const remaining = exists ? unpublished : rest;
      if (remaining.length > 0) {
        yield* Effect.log(`Publishing ${remaining.length} platform package(s) sequentially`);
        for (const p of remaining) {
          yield* this.publishOne(p.platform, p.tarball.path, p.distTag);
        }
      }
    }

    if (platformPackages.length > 0) {
      yield* withCiStepTiming(
        "deploy:wait-npm",
        Effect.gen(() => this.waitUntilDownloadable({ name, version: stampedBase, registry: maybeRegistry, platformPackages, maybeJobSummaryPath })),
      );
    }

    yield* Effect.log("Publishing base package");
    yield* this.publishOne(BASE_PACKAGE_DIR, packed.baseTarball.path, baseTag);
    yield* this.waitForBase(`${name}@${stampedBase}`, maybeRegistry, Option.some(packed.baseTarball.integrity));
    yield* Effect.log(`Published ${unpublished.length + 1} packages`);
  }

  /**
   * The platform packages this release still has to publish. One the registry already lists at its version was
   * published by an earlier run of this release that stopped before the base package, and npm refuses to publish
   * over it. It is skipped when its `dist.integrity` matches the tarball this run packed: the same bytes, so that
   * run's publish stands in for this one's. Any other integrity means that version holds a different build, and
   * the release fails here, before anything is published, since only a new version can release
   * this build.
   */
  private *platformPackagesToPublish(input: {
    readonly name: string;
    readonly registry: Option.Option<string>;
    readonly platformPackages: ReadonlyArray<PackedPlatformPackage>;
  }): EffectGen<ReadonlyArray<PackedPlatformPackage>, string> {
    const { name, registry, platformPackages } = input;
    const npm = this.dependencies.Npm;
    const registryName = Option.getOrElse(registry, () => "npm's registry");
    const checked = yield* Effect.forEach(
      platformPackages,
      (platformPackage) =>
        Effect.map(effunct(npm.publishedIntegrity.bind(npm))({ spec: `${name}@${platformPackage.version}`, registry }), (maybePublishedIntegrity) => ({
          platformPackage,
          maybePublishedIntegrity,
        })),
      { concurrency: "unbounded" },
    );

    const unpublished: PackedPlatformPackage[] = [];
    const differing: string[] = [];
    for (const { platformPackage, maybePublishedIntegrity } of checked) {
      const builtIntegrity = platformPackage.tarball.integrity;
      if (Option.isNone(maybePublishedIntegrity)) {
        unpublished.push(platformPackage);
      } else if (maybePublishedIntegrity.value === builtIntegrity) {
        yield* Effect.log(`  - ${platformPackage.platform} is already on ${registryName} with this build's contents, so it is not published again`);
      } else {
        differing.push(
          `${platformPackage.platform} (${name}@${platformPackage.version}): ${registryName} has ${maybePublishedIntegrity.value}, this build is ${builtIntegrity}`,
        );
      }
    }
    if (differing.length > 0) {
      return yield* Effect.fail(
        `${registryName} already lists ${differing.length} of this release's platform packages with contents other than this build's,` +
          ` so nothing was published: ${differing.join("; ")}.` +
          " npm never replaces a published version, so release this build under a new version in package.json.",
      );
    }
    return unpublished;
  }

  /**
   * Checks every platform package until each downloads from the registry the package publishes to, and
   * fails, leaving the base package unpublished, if any still does not after the timeout. A base package
   * published before its platform packages download is installed without one: package managers skip an
   * optional dependency they cannot fetch, and its commands then have no binary. Either way, it writes the
   * download times it saw to the job summary.
   */
  private *waitUntilDownloadable(input: {
    name: string;
    version: string;
    registry: Option.Option<string>;
    platformPackages: ReadonlyArray<PlatformPackage>;
    maybeJobSummaryPath: Option.Option<string>;
  }): EffectGen<void, string> {
    const { name, version, registry, platformPackages, maybeJobSummaryPath } = input;
    const npm = this.dependencies.Npm;

    yield* Effect.log(
      `Waiting for ${Option.getOrElse(registry, () => "npm's registry")} to serve all ${platformPackages.length} platform packages` +
        ` before publishing the base package (checking every ${PLATFORM_PACKAGES_CHECK_SECONDS} seconds,` +
        ` for up to ${PLATFORM_PACKAGES_TIMEOUT_SECONDS / 60} minutes)`,
    );
    const startedAt = yield* Clock.currentTimeMillis;
    const downloads: PlatformDownloadTime[] = [];
    const writeSummary = (notDownloadable: ReadonlyArray<string>) =>
      this.appendJobSummary(
        maybeJobSummaryPath,
        downloadTimesSummary({
          packageName: name,
          version,
          downloads,
          notDownloadable,
          checkSeconds: PLATFORM_PACKAGES_CHECK_SECONDS,
          timeoutSeconds: PLATFORM_PACKAGES_TIMEOUT_SECONDS,
        }),
      );
    const check = effunct(npm.availability.bind(npm));
    let pending = platformPackages;
    while (true) {
      const checks = yield* Effect.forEach(
        pending,
        (platformPackage) =>
          Effect.map(check({ spec: `${name}@${platformPackage.version}`, registry }, { kind: "platform" }), (availability) => ({
            platformPackage,
            availability,
          })),
        { concurrency: "unbounded" },
      );
      const waitedSeconds = Math.round((Number(yield* Clock.currentTimeMillis) - Number(startedAt)) / 1000);
      const stillPending: Array<{ platformPackage: PlatformPackage; reason: string }> = [];
      for (const { platformPackage, availability } of checks) {
        if (availability._tag === "Downloadable") {
          downloads.push({ platform: platformPackage.platform, seconds: waitedSeconds });
          yield* Effect.log(platformDownloadedLine({ platform: platformPackage.platform, seconds: waitedSeconds, tarballUrl: availability.tarballUrl }));
        } else {
          stillPending.push({ platformPackage, reason: availability.reason });
        }
      }
      if (stillPending.length === 0) {
        yield* writeSummary([]);
        return;
      }

      const missing = stillPending
        .map(({ platformPackage, reason }) => `${platformPackage.platform} (${name}@${platformPackage.version}): ${reason}`)
        .join("; ");
      if (waitedSeconds + PLATFORM_PACKAGES_CHECK_SECONDS > PLATFORM_PACKAGES_TIMEOUT_SECONDS) {
        yield* writeSummary(stillPending.map(({ platformPackage }) => platformPackage.platform));
        return yield* Effect.fail(
          `After ${PLATFORM_PACKAGES_TIMEOUT_SECONDS / 60} minutes the registry still does not serve every platform package,` +
            ` so the base package was not published: ${missing}`,
        );
      }
      yield* Effect.log(`  Still waiting after ${waitedSeconds}s for ${missing}`);
      yield* Effect.sleep(`${PLATFORM_PACKAGES_CHECK_SECONDS} seconds`);
      pending = stillPending.map(({ platformPackage }) => platformPackage);
    }
  }

  /** A listed version cannot be published again, even while its tarball is still propagating. */
  private *waitForBase(spec: string, maybeRegistry: Option.Option<string>, maybeExpectedIntegrity: Option.Option<string>): EffectGen<void, string> {
    const startedAt = yield* Clock.currentTimeMillis;
    while (true) {
      const availability = yield* this.dependencies.Npm.availability({ spec, registry: maybeRegistry }, { kind: "base", maybeExpectedIntegrity });
      if (availability._tag === "Downloadable") return;
      const elapsedMs = Number(yield* Clock.currentTimeMillis) - Number(startedAt);
      if (elapsedMs + PLATFORM_PACKAGES_CHECK_SECONDS * 1_000 > PLATFORM_PACKAGES_TIMEOUT_SECONDS * 1_000) {
        return yield* Effect.fail(`The registry accepted ${spec} but its base tarball is still unavailable. Retry this release without changing its version.`);
      }
      yield* Effect.log(`Waiting for the registry to serve the base package ${spec}.`);
      yield* Effect.sleep(`${PLATFORM_PACKAGES_CHECK_SECONDS} seconds`);
    }
  }

  /** The registry the package in `baseDir` publishes to, when its manifest names one rather than using npm's configured registry. */
  private *readPublishRegistry(baseDir: string): EffectGen<Option.Option<string>, string> {
    const manifest = yield* pipe(
      Schema.decodeUnknownEffect(PublishConfig)(yield* this.readManifest(baseDir)),
      Effect.mapError((e) => `${baseDir}/package.json has an invalid publishConfig: ${e.message}`),
    );
    return Option.flatMap(manifest.publishConfig, ({ registry }) => registry);
  }

  /** Appends markdown to the job summary file, when the job has one. */
  private *appendJobSummary(maybeJobSummaryPath: Option.Option<string>, markdown: string): EffectGen<void, string> {
    if (Option.isNone(maybeJobSummaryPath)) return;
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).writeFileString(maybeJobSummaryPath.value, markdown, { flag: "a" }),
      Effect.mapError((e) => `Cannot write the job summary ${maybeJobSummaryPath.value}: ${e.message}`),
    );
  }

  /** Polls until the registry reports the package, so the publishes that follow are updates. */
  private *waitUntilVisible(name: string): EffectGen<void, string> {
    for (let attempt = 1; attempt <= 20; attempt++) {
      if (yield* this.dependencies.Npm.packageExists(name)) {
        yield* Effect.log(`Registry shows ${name} (check ${attempt})`);
        return;
      }
      yield* Effect.log(`Registry does not show ${name} yet (check ${attempt} of 20), retrying in 3 seconds`);
      yield* Effect.sleep("3 seconds");
    }
    return yield* Effect.fail(`${name} was published but the registry still does not show it after 60 seconds`);
  }

  private *packOne(outDir: string, label: string, packageDir: string): EffectGen<PackedTarball, string> {
    const tarball = yield* this.dependencies.Npm.pack(packageDir, outDir);
    yield* Effect.log(`  - ${label} packed`);
    return tarball;
  }

  private *publishOne(label: string, tarballPath: string, distTag: string): EffectGen<void, string> {
    yield* withCiStepTiming(
      `deploy:publish:${label}`,
      Effect.gen(() => this.dependencies.Npm.publish({ tarballPath, tag: distTag })),
    );
    yield* Effect.log(`  - ${label} published`);
  }

  /**
   * The local environment installs instead of publishing, and only this machine's platform package
   * is worth packing. Its tarball path goes into the base manifest, so it must exist before the base
   * package is stamped — which is why these two pack in sequence.
   */
  private *install(input: { readonly maybePrerelease: Option.Option<string>; readonly commit: string }): EffectGen<void, string> {
    const { outDir, name, version, stampedBase, platformPackages } = yield* this.stampBuild(input.maybePrerelease);
    yield* Effect.log(`Installing ${name}`);
    yield* Effect.log(`Commit ${input.commit}, built from version ${version} in ${OUTDIR}`);
    yield* Effect.log("Packages (local-only, no tags):");
    yield* Effect.log(`  - ${BASE_PACKAGE_DIR}: ${stampedBase}`);
    const local = yield* this.localOnly(platformPackages);
    for (const platformPackage of local) yield* Effect.log(`  - ${platformPackage.platform}: ${platformPackage.version}`);
    yield* Effect.log(`Installing npm ${yield* this.dependencies.Npm.ensureAvailable()}`);

    // The platform package is referenced as a folder, not a tarball: the base tarball is deleted once this
    // install finishes, and a tarball reference would leave anything that later installs this package
    // resolving a file that is gone.
    //
    // It also has to be *renamed* first. A published platform package keeps the base package's name and is
    // told apart by its version, with the base aliasing it (`npm:<name>@<version>`) — but `file:` has no
    // alias form, so a folder still calling itself `<name>` is installed under a key nothing can resolve.
    // The launcher then fails with "Could not resolve optional platform package <name>-<platform>", which
    // is true: no package of that name existed. Only the local path renames; publishing must not.
    for (const platformPackage of local) {
      yield* this.updateManifest(platformPackage.packageDir, {
        name: `${name}-${platformPackage.platform}`,
      });
    }

    const optionalDependencies = Object.fromEntries(
      local.map((platformPackage) => [`${name}-${platformPackage.platform}`, `file:${platformPackage.packageDir}`]),
    );

    yield* Effect.log("Packing 1 package");

    const baseDir = resolve(outDir, BASE_PACKAGE_DIR);
    yield* this.updateManifest(baseDir, {
      version: stampedBase,
      ...(local.length > 0 ? { optionalDependencies } : {}),
    });
    const baseTarball = yield* this.packOne(outDir, BASE_PACKAGE_DIR, baseDir);

    const alias = `${name}${LOCAL_ALIAS_SUFFIX}`;
    yield* this.dependencies.Npm.installTarball({ alias, tarballPath: baseTarball.path });
    yield* Effect.log(`Installed ${alias}@${stampedBase} locally`);

    // The platform package has to be installed here too, not only referenced by the base manifest.
    //
    // A base package installed from a folder — globally, or as a `file:` dependency — is a symlink into
    // this checkout, and module resolution starts from the real path. So the launcher looks for its
    // platform package in *this* package's node_modules and never in the tree it was installed into.
    // Without this, a local install produces commands that resolve nothing.
    for (const platformPackage of local) {
      yield* this.dependencies.Npm.installTarball({
        alias: `${name}-${platformPackage.platform}`,
        tarballPath: platformPackage.packageDir,
      });
      yield* Effect.log(`Installed ${name}-${platformPackage.platform} locally`);
    }

    yield* this.runInstallScript(alias);

    yield* pipe(
      this.getDependency(FileSystem.FileSystem).remove(baseTarball.path, { force: true }),
      Effect.mapError((e) => `Cannot remove ${baseTarball.path}: ${e.message}`),
    );
  }

  /**
   * Runs the installed package's own install script, which npm would have run as a postinstall hook.
   *
   * Bun, which is what performs the install here, refuses lifecycle scripts for any package not named in
   * `trustedDependencies` — reasonably, since a postinstall hook is arbitrary code. That leaves the local
   * install with launchers that have not been linked to a binary and daemons that have not been
   * registered, which is the whole point of installing locally. This package's own installer is not
   * untrusted code, so run it directly.
   *
   * Repair only. This install exists so the launcher can resolve its platform package from the building
   * package's own tree — it is not a copy anyone chose to install, and treating it as one registered a
   * second daemon for every package that has any: one here, one from wherever the build output was
   * actually installed. Repair-only also deregisters, so a copy registered under the old behaviour is
   * cleaned up by the next build.
   */
  private *runInstallScript(alias: string): EffectGen<void, string> {
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const scriptPath = resolve(rootDir, "node_modules", alias, POSTINSTALL_SCRIPT);
    if (
      !(yield* pipe(
        this.getDependency(FileSystem.FileSystem).exists(scriptPath),
        Effect.mapError((e) => e.message),
      ))
    )
      return;

    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "node",
      args: [scriptPath, REPAIR_ONLY_FLAG],
      maybeCwd: Option.some(rootDir),
      stdout: "inherit",
      stderr: "inherit",
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`${POSTINSTALL_SCRIPT} failed with exit code ${result.exitCode}`);
    }
  }

  /** The one platform package this machine can actually install, if the build produced it. */
  private *localOnly(platformPackages: ReadonlyArray<PlatformPackage>): EffectGen<ReadonlyArray<PlatformPackage>, string> {
    if (platformPackages.length === 0) return [];
    const { os, cpu } = yield* this.dependencies.OSPlatform.getCurrentPlatform();
    const maybeBuilt = pipe(
      Arr.findFirst(PLATFORMS, (candidate) => candidate.os === os && candidate.cpu === cpu),
      Option.flatMap(({ id }) => Arr.findFirst(platformPackages, (candidate) => candidate.platform === id)),
    );
    if (Option.isNone(maybeBuilt)) {
      return yield* Effect.fail(`No platform package was built for this machine (${os}-${cpu}) — nothing to install`);
    }
    return [maybeBuilt.value];
  }

  /** Recovers the name and clean X.Y.Z the build stamped, failing loudly if dist/ is not a build. */
  private *readBuiltBase(outDir: string): EffectGen<{ name: string; version: string; isPrivate: boolean }, string> {
    const manifest = yield* this.readManifest(resolve(outDir, BASE_PACKAGE_DIR));
    const { name, version: stamped } = yield* pipe(
      Schema.decodeUnknownEffect(BuiltBase)(manifest),
      Effect.mapError(() => `${OUTDIR}/${BASE_PACKAGE_DIR}/package.json has no name or version — run the build first`),
    );
    const maybeVersion = baseVersionOf(stamped);
    if (Option.isNone(maybeVersion)) {
      return yield* Effect.fail(`${OUTDIR}/${BASE_PACKAGE_DIR}/package.json version "${stamped}" is not a local build — run the build first`);
    }
    return { name, version: maybeVersion.value, isPrivate: isPrivateManifest(manifest) };
  }

  private *builtPlatforms(outDir: string): EffectGen<ReadonlyArray<string>, string> {
    const children = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readDirectory(outDir),
      Effect.mapError((e) => `Cannot read ${OUTDIR}: ${e.message}`),
    );
    const known = new Set<string>(PLATFORMS.map((platform) => platform.id));
    return children.filter((child) => known.has(child)).sort();
  }

  private readManifest(packageDir: string) {
    return this.onFiles(readManifestFile(resolve(packageDir, "package.json")));
  }

  private updateManifest(packageDir: string, fields: Record<string, unknown>) {
    return this.onFiles(updateManifestFile(resolve(packageDir, "package.json"), fields));
  }

  private onFiles<A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>): Effect.Effect<A, string> {
    return Effect.provideService(effect, FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem));
  }
}
