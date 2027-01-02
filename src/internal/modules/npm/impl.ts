import { tmpdir } from "node:os";
import { Array as Arr, Effect, FileSystem, Option, Result, Schema, String as Str, pipe } from "effect";
import { HttpClient } from "effect/http";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { NPM_PACKAGE_SPEC, NPM_WEBSITE_URL } from "../../common/constants";
import { currentEnvironment, environmentVariable } from "../os-platform/environment";
import { privatePackageLine } from "../package/manifest-file";
import type { DeployPlan } from "../../public/deploy-plan";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import {
  Availability,
  type INpm,
  type InstallTarballInput,
  type PackedTarball,
  type PlanReleaseInput,
  type PublishInput,
  type SetupPackageRegistryInput,
} from "./interface";
import {
  DEFAULT_PACKAGE_REGISTRY_SETUP_TIMEOUT_MS,
  buildPackageRegistrySetupCommand,
  buildPackageRegistrySetupEnv,
  redactPackageRegistrySetupText,
  resolvePackageRegistrySetupContext,
} from "./package-registry-setup";
import {
  EXPECTED_PUBLISH_REGISTRY_ENV,
  configuredNpmRegistry,
  registryAuthPrefix,
  resolvePublishDestination,
  verifyStandInRegistryDestination,
} from "./registry-destination";

const TARBALL_REQUEST_TIMEOUT = "30 seconds";

/** `npm pack --json` for one package directory: one entry, naming the tarball it wrote. */
const PackOutput = Schema.fromJsonString(Schema.Tuple([Schema.Struct({ filename: Schema.NonEmptyString, integrity: Schema.NonEmptyString })]));

/** npm asks its configured registry unless told the one a package publishes to. */
const registryArgs = (maybeRegistry: Option.Option<string>): ReadonlyArray<string> =>
  Option.match(maybeRegistry, { onNone: () => [], onSome: (url) => ["--registry", url] });

export class NpmImpl extends implementing(libraryModules.Npm).uses(libraryModules.OSPlatform, FileSystem.FileSystem, HttpClient.HttpClient) implements INpm {
  *ensureAvailable(): EffectGen<string, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bunx",
      args: [NPM_PACKAGE_SPEC, "--version"],
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`Cannot resolve ${NPM_PACKAGE_SPEC}:\n${[result.stdout, result.stderr].join("\n").trim()}`);
    }
    return pipe(result.stdout.trim(), Str.split("\n"), Arr.lastNonEmpty);
  }

  *pack(packageDir: string, outDir: string): EffectGen<PackedTarball, string> {
    // npm keeps a copy of every tarball it packs in its cache, and a pack always starts from freshly
    // stamped files so that copy is never reused. A throwaway cache keeps it out of dist/, which is
    // uploaded as the deploy artifact, and out of the user's own ~/.npm.
    const fs = this.getDependency(FileSystem.FileSystem);
    return yield* Effect.acquireUseRelease(
      pipe(
        fs.makeTempDirectory({ prefix: "jive-npm-cache-" }),
        Effect.mapError((e) => `Cannot create a temporary npm cache: ${e.message}`),
      ),
      (cacheDir) => effunct(this.packWithCache.bind(this))({ packageDir, outDir, cacheDir }),
      (cacheDir) =>
        pipe(
          fs.remove(cacheDir, { recursive: true, force: true }),
          Effect.catch((e) => Effect.logWarning(`Could not delete npm's temporary cache ${cacheDir}: ${e.message}`)),
        ),
    );
  }

  private *packWithCache({
    packageDir,
    outDir,
    cacheDir,
  }: {
    readonly packageDir: string;
    readonly outDir: string;
    readonly cacheDir: string;
  }): EffectGen<PackedTarball, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bunx",
      args: [NPM_PACKAGE_SPEC, "pack", packageDir, "--pack-destination", outDir, "--ignore-scripts", "--cache", cacheDir, "--loglevel", "error", "--json"],
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`npm pack failed for ${packageDir}:\n${result.stderr.trim()}`);
    }

    const maybePacked = Schema.decodeUnknownOption(PackOutput)(result.stdout.trim());
    if (Option.isNone(maybePacked)) {
      return yield* Effect.fail(`npm pack did not report one tarball with its integrity for ${packageDir}:\n${result.stdout.trim()}`);
    }
    const [{ filename, integrity }] = maybePacked.value;
    return { path: resolve(outDir, filename), integrity };
  }

  *setupPackageRegistry(input: SetupPackageRegistryInput): EffectGen<void> {
    const env = yield* Effect.sync(currentEnvironment);
    const maybeContext = resolvePackageRegistrySetupContext({ ...input, env });
    if (Option.isNone(maybeContext)) return;

    const context = maybeContext.value;
    const osPlatform = this.dependencies.OSPlatform;
    const fs = this.getDependency(FileSystem.FileSystem);
    const maybeJiveBin = yield* osPlatform.findExecutable("jive");
    const { command, args } = buildPackageRegistrySetupCommand({ context, maybeJiveBin });
    const maybeIsolatedJiveHome = yield* Effect.option(fs.makeTempDirectory({ prefix: "jive-package-registry-home-" }));
    const subprocessEnv = buildPackageRegistrySetupEnv(env, maybeIsolatedJiveHome);

    const cleanup = Option.match(maybeIsolatedJiveHome, {
      onNone: () => Effect.void,
      onSome: (dir) =>
        pipe(
          fs.remove(dir, { recursive: true, force: true }),
          Effect.catch(() => Effect.void),
        ),
    });

    const ran = yield* Effect.ensuring(
      Effect.result(
        effunct(osPlatform.spawnProcess.bind(osPlatform))({
          ...SPAWN_PROCESS_DEFAULTS,
          command,
          args,
          maybeEnv: Option.some(subprocessEnv),
          maybeTimeoutMs: Option.some(DEFAULT_PACKAGE_REGISTRY_SETUP_TIMEOUT_MS),
        }),
      ),
      cleanup,
    );

    if (Result.isFailure(ran)) {
      const detail = redactPackageRegistrySetupText(ran.failure, env);
      yield* Effect.logWarning(
        detail !== ""
          ? `Skipping npm trusted publishing setup for ${context.packageName}: ${detail}`
          : `Skipping npm trusted publishing setup for ${context.packageName}: CLI invocation failed`,
      );
      return;
    }

    if (ran.success.exitCode !== 0) {
      const rawOutput = ran.success.stderr.trim() !== "" ? ran.success.stderr : ran.success.stdout;
      const detail = redactPackageRegistrySetupText(rawOutput, env);
      yield* Effect.logWarning(
        detail !== ""
          ? `Skipping npm trusted publishing setup for ${context.packageName} (exit code ${ran.success.exitCode}): ${detail}`
          : `Skipping npm trusted publishing setup for ${context.packageName} (exit code ${ran.success.exitCode})`,
      );
      return;
    }

    yield* Effect.log(`Configured npm trusted publishing for ${context.packageName} via jive org ${context.organization}`);
  }

  /**
   * Publishes one tarball, authenticating from `NPM_TOKEN` when the environment supplies it.
   *
   * Nothing else writes npm credentials: a runner has no `~/.npmrc`, so without this every publish in
   * CI failed with `ENEEDAUTH` no matter which secret was set. The token goes into a temporary config
   * file passed with `--userconfig` rather than onto the command line, where it would be visible to
   * `ps` and echoed by any shell error. The file is deleted whether or not the publish succeeds. When it can't be,
   * that is logged with its path rather than failing a release that npm has already accepted.
   */
  *publish({ tarballPath, tag, registry }: PublishInput): EffectGen<void, string> {
    const maybeExpectedRegistry = yield* Effect.sync(() => environmentVariable(EXPECTED_PUBLISH_REGISTRY_ENV));
    if (Option.isSome(maybeExpectedRegistry)) {
      const maybeConfiguredRegistry = yield* Effect.sync(configuredNpmRegistry);
      const destination = resolvePublishDestination({
        maybeManifestRegistry: registry,
        maybeConfiguredRegistry,
      });
      const verified = yield* verifyStandInRegistryDestination({
        expectedRegistry: maybeExpectedRegistry.value,
        maybeResolvedRegistry: destination.maybeRegistry,
        source: destination.source,
      });
      yield* Effect.log(`Verified publish destination ${verified} (${destination.source}) matches stand-in test registry before writing ${tarballPath}`);
    }

    const maybeToken = yield* Effect.sync(() => environmentVariable("NPM_TOKEN"));
    const publishWith = (configArgs: ReadonlyArray<string>) => effunct(this.publishTarball.bind(this))({ tarballPath, tag, registry, configArgs });
    yield* Option.match(maybeToken, {
      onNone: () => publishWith([]),
      onSome: (token) =>
        Effect.acquireUseRelease(
          Effect.sync(() => resolve(tmpdir(), `jive-npmrc-${process.pid}-${Date.now()}`)),
          // Written here rather than acquired, so a file whose writing failed halfway is deleted too.
          (configPath) => Effect.andThen(effunct(this.writeNpmrc.bind(this))({ configPath, token, registry }), publishWith(["--userconfig", configPath])),
          (configPath) =>
            pipe(
              this.getDependency(FileSystem.FileSystem).remove(configPath, { force: true }),
              Effect.catch((e) => Effect.logError(`Could not delete ${configPath}, which holds NPM_TOKEN. Delete it: ${e.message}`)),
            ),
        ),
    });
  }

  private *publishTarball({ tarballPath, tag, registry, configArgs }: PublishInput & { readonly configArgs: ReadonlyArray<string> }): EffectGen<void, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bunx",
      args: [
        // Scoped packages default to private, which needs a paid plan: without this every publish
        // under a scope fails with 402 Payment Required.
        NPM_PACKAGE_SPEC,
        "publish",
        tarballPath,
        "--tag",
        tag,
        "--access",
        "public",
        ...registryArgs(registry),
        ...configArgs,
      ],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`npm publish failed for ${tarballPath} with exit code ${result.exitCode}`);
    }
  }

  *availability(input: { readonly spec: string; readonly registry: Option.Option<string> }): EffectGen<Availability> {
    const { spec, registry } = input;
    const osPlatform = this.dependencies.OSPlatform;
    const view = yield* Effect.result(
      effunct(osPlatform.spawnProcess.bind(osPlatform))({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "bunx",
        args: [NPM_PACKAGE_SPEC, "view", spec, "dist.tarball", "--json", ...registryArgs(registry)],
      }),
    );
    if (Result.isFailure(view)) return Availability.NotYet({ reason: view.failure });
    const output = [view.success.stdout, view.success.stderr].join(" ").trim().replace(/\s+/g, " ");
    if (view.success.exitCode !== 0) {
      return Availability.NotYet({
        reason: /\bE404\b/.test(output) ? "the registry does not list it yet" : `npm view exited with code ${view.success.exitCode}: ${output}`,
      });
    }
    const maybeTarballUrl = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyString))(view.success.stdout.trim());
    if (Option.isNone(maybeTarballUrl)) return Availability.NotYet({ reason: `npm view printed no tarball URL: ${output}` });

    const response = yield* Effect.result(pipe(this.getDependency(HttpClient.HttpClient).head(maybeTarballUrl.value), Effect.timeout(TARBALL_REQUEST_TIMEOUT)));
    if (Result.isFailure(response)) return Availability.NotYet({ reason: `requesting ${maybeTarballUrl.value} failed: ${String(response.failure)}` });
    if (response.success.status < 200 || response.success.status >= 300) {
      return Availability.NotYet({ reason: `the registry lists it, but ${maybeTarballUrl.value} answers ${response.success.status}` });
    }
    return Availability.Downloadable({ tarballUrl: maybeTarballUrl.value });
  }

  *versionExists(input: { readonly spec: string; readonly registry: Option.Option<string> }): EffectGen<boolean, string> {
    return Option.isSome(yield* this.viewField({ ...input, field: "version" }));
  }

  *publishedIntegrity(input: { readonly spec: string; readonly registry: Option.Option<string> }): EffectGen<Option.Option<string>, string> {
    return yield* this.viewField({ ...input, field: "dist.integrity" });
  }

  /** One string field of `spec`'s registry entry; none when the registry does not list `spec`. */
  private *viewField(input: {
    readonly spec: string;
    readonly field: string;
    readonly registry: Option.Option<string>;
  }): EffectGen<Option.Option<string>, string> {
    const { spec, field, registry } = input;
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bunx",
      args: [NPM_PACKAGE_SPEC, "view", spec, field, "--json", ...registryArgs(registry)],
    });
    const output = [result.stdout, result.stderr].join("\n").trim();
    if (result.exitCode !== 0) {
      if (/\bE404\b/.test(output)) return Option.none();
      return yield* Effect.fail(`npm view failed for ${spec}:\n${output}`);
    }
    const maybeValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.NonEmptyString))(result.stdout.trim());
    if (Option.isNone(maybeValue)) return yield* Effect.fail(`npm view printed no ${field} for ${spec}:\n${output}`);
    return maybeValue;
  }

  *planRelease(input: PlanReleaseInput): EffectGen<DeployPlan, string> {
    const { name, version, registry, isPrivate } = input;
    if (isPrivate) {
      yield* Effect.log(privatePackageLine(name));
      return { deploy: false };
    }
    const registryName = Option.getOrElse(registry, () => "npm's registry");
    if (yield* this.versionExists({ spec: `${name}@${version}`, registry })) {
      yield* Effect.log(`${name}@${version} is already on ${registryName}, so there is nothing to publish`);
      return { deploy: false };
    }
    yield* Effect.log(`${name}@${version} is not on ${registryName} yet, so it is published`);
    return { deploy: true, url: `${NPM_WEBSITE_URL}/package/${name}/v/${version}` };
  }

  *packageExists(input: { readonly name: string; readonly registry: Option.Option<string> }): EffectGen<boolean, string> {
    const { name, registry } = input;
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bunx",
      args: [NPM_PACKAGE_SPEC, "view", name, "name", "--json", ...registryArgs(registry)],
    });
    if (result.exitCode === 0) return true;
    if (/\bE404\b/.test(result.stderr) || /\bE404\b/.test(result.stdout)) return false;
    return yield* Effect.fail(`npm view failed for ${name}:\n${[result.stdout, result.stderr].join("\n").trim()}`);
  }

  private *writeNpmrc({
    configPath,
    token,
    registry,
  }: {
    readonly configPath: string;
    readonly token: string;
    readonly registry: Option.Option<string>;
  }): EffectGen<void, string> {
    const authPrefix = yield* Option.match(registry, {
      onNone: () => Effect.succeed("//registry.npmjs.org/"),
      onSome: (url) =>
        Option.match(registryAuthPrefix(url), {
          onNone: () => Effect.fail(`Invalid publish registry URL: ${url}`),
          onSome: (prefix) => Effect.succeed(prefix),
        }),
    });
    yield* pipe(
      this.getDependency(FileSystem.FileSystem).writeFileString(configPath, `${authPrefix}:_authToken=${token}\n`, { mode: 0o600 }),
      Effect.mapError((e) => `Cannot write ${configPath}: ${e.message}`),
    );
  }

  *installTarball({ alias, tarballPath }: InstallTarballInput): EffectGen<void, string> {
    // Captured rather than inherited: a hook whose stdout the pipeline parses must stay clean, and
    // `bun add` writes its progress there.
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["add", "--no-save", `${alias}@${tarballPath}`],
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`bun add failed for ${alias}:\n${[result.stdout, result.stderr].join("\n").trim()}`);
    }
  }
}
