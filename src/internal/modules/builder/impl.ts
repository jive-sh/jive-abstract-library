import { Array as Arr, Effect, FileSystem, Option, Record, Schema, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { basename, dirname, relative, resolve } from "node:path";
import { resolveCopyEntries, type CopyEntry } from "../../public/copy";
import type { PackageJson } from "../../public/manifest";
import {
  BIN_DIR,
  COMMANDS_DIR,
  DAEMON_SOURCE_DIR,
  ENTRYPOINT_SOURCE_DIR,
  MULTI_CALL_BINARY,
  OUTDIR,
  PACKAGE_JSON_FILE,
  POSTINSTALL_SCRIPT,
  SOURCE_DIR,
  WINDOWS_EXECUTABLE_SUFFIX,
  WORKDIR,
} from "../../common/constants";
import { jsonFileText } from "../../common/json";
import { COMMAND_LAUNCHER_SOURCE, POSTINSTALL_SOURCE } from "../../common/postinstall-script";
import { typeScriptDir } from "../../common/typescript";
import { COMPLETION_PROTOCOL, COMPLETION_PROTOCOL_FLAG } from "../../public/cli/parse";
import { withCiStepTiming } from "../../public/ci-step-timing";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../common/pipeline-context";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import {
  BASE_PACKAGE_DIR,
  PLATFORMS,
  PRIMARY_PLATFORM_TARGET,
  findPlatformById,
  type BuildInput,
  type BuildResult,
  type IBuilder,
  type Platform,
} from "./interface";
import { LOCAL_ENVIRONMENT } from "../../public/manifest";
import { compiledArtifactsPresent, computeBuildFingerprint, readBuildManifest, writeBuildManifest, type BuildFingerprint } from "./build-cache";
import emitSourceText from "./emit-source.cjs" with { type: "text" };

/** Embedded as text because the published CLI is a compiled binary with no source files on disk for `node` to run. */
const EMIT_SOURCE = Schema.decodeUnknownSync(Schema.String)(emitSourceText);

/**
 * Source package layout the builder reads:
 *   src/index.ts        Optional library entrypoint; when present, dist/index.js is emitted and exported.
 *   src/entrypoints/*   Command entrypoints compiled into the multi-call binary.
 *   src/daemons/*      Daemon entrypoints — long-lived background processes — compiled into the same
 *                       binary. Named daemons, not agents: Jive runs AI agents, and a compiled background
 *                       process is not one of those.
 *
 * Only src/index.ts and its emit reach the published package. Everything else — internals,
 * entrypoints, daemons — exists in the compiled binary alone, so there is no private subpath for
 * a consumer to import and no unreachable JS shipped alongside the public entrypoint.
 */

const COMMAND_SOURCE_DIRS = [ENTRYPOINT_SOURCE_DIR, DAEMON_SOURCE_DIR] as const;
const SOURCE_ENTRYPOINT = "src/index.ts";
const EMITTED_ENTRYPOINT = "index.js";
const SOURCE_SUFFIX = ".ts";
const COMPLETION_PROBE_TIMEOUT_MS = 30_000;
/** A test beside the source it tests, as written, as emitted and its source map. None ships. */
const TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)(?:\.map)?$/;
/** What tsc compiles, declaration files included; every other file under src is copied into the emitted JS unchanged. */
const TYPESCRIPT_SUFFIXES = [".ts", ".tsx", ".mts", ".cts"] as const;

interface CommandSource {
  readonly command: string;
  readonly sourcePath: string;
}

/** Everything resolved once at the start of a build and shared by every step that follows. */
interface BuildContext {
  readonly rootDir: string;
  readonly outDir: string;
  readonly workDir: string;
  readonly packageJson: PackageJson;
  readonly repositoryUrl: Option.Option<string>;
  readonly commandSources: ReadonlyArray<CommandSource>;
  /** Daemon entries found in src/daemons/, which the manifest must list exactly. */
  readonly daemons: ReadonlyArray<string>;
  /**
   * The commands built with `Cli` from this library, found by asking each one for Tab completion; after an install,
   * postinstall.cjs asks each to set up completion in the user's shell when it is missing.
   */
  readonly completionCommands: ReadonlyArray<string>;
  /** `jive.library.copy`, checked against the package's files: what the base package gets verbatim. */
  readonly copyEntries: ReadonlyArray<CopyEntry>;
  readonly hasSourceEntrypoint: boolean;
  readonly platforms: ReadonlyArray<Platform>;
  readonly localOnly: boolean;
}

export class BuilderImpl
  extends implementing(libraryModules.Builder).uses(
    libraryModules.OSPlatform,
    libraryModules.Git,
    libraryModules.Package,
    libraryModules.Daemon,
    FileSystem.FileSystem,
  )
  implements IBuilder
{
  *build(input: BuildInput): EffectGen<BuildResult, string> {
    if (Option.isSome(input.maybeTarget)) {
      return yield* this.buildTarget(input.maybeTarget.value.trim());
    }

    const resolved = yield* this.resolveBuildPlan(input);
    const { context, fingerprint, maybeReusable } = resolved;
    const fs = this.getDependency(FileSystem.FileSystem);
    const platformIds = context.platforms.map((platform) => platform.id);

    if (Option.isSome(maybeReusable)) {
      const previous = maybeReusable.value;
      const packageDir = resolve(context.outDir, BASE_PACKAGE_DIR);
      if (previous.packageHash === fingerprint.packageHash) {
        // Rewrite local manifests in case a prior local install renamed the platform package.
        yield* this.writePackageJson(packageDir, this.generateBasePackageJson(context));
        for (const platform of context.platforms) {
          yield* this.writePackageJson(resolve(context.outDir, platform.id), this.generatePlatformPackageJson(context, platform));
        }
        yield* Effect.log("Build inputs unchanged — reusing existing dist/ artifacts");
        return { platforms: platformIds };
      }

      // Compiled source and platform binaries match: update only copied files and package manifests.
      for (const oldPath of previous.copiedPaths) {
        yield* this.fsOp(fs.remove(resolve(packageDir, oldPath), { recursive: true, force: true }));
      }
      for (const { path, kind } of context.copyEntries) {
        const to = resolve(packageDir, path);
        yield* this.fsOp(fs.makeDirectory(dirname(to), { recursive: true }));
        yield* this.fsOp(kind === "folder" ? fs.copy(resolve(context.rootDir, path), to) : fs.copyFile(resolve(context.rootDir, path), to));
      }
      yield* this.writePackageJson(packageDir, this.generateBasePackageJson(context));
      for (const platform of context.platforms) {
        yield* this.writePackageJson(resolve(context.outDir, platform.id), this.generatePlatformPackageJson(context, platform));
      }
      yield* Effect.provideService(
        Effect.gen(() =>
          writeBuildManifest(context.outDir, {
            schemaVersion: 1,
            compileHash: fingerprint.compileHash,
            packageHash: fingerprint.packageHash,
            completionCommands: [...context.completionCommands],
            copiedPaths: context.copyEntries.map(({ path }) => path),
            platforms: platformIds,
            hasSourceEntrypoint: context.hasSourceEntrypoint,
          }),
        ),
        FileSystem.FileSystem,
        fs,
      );
      yield* Effect.log("Compiled source and platform binaries unchanged — updated manifests and copied files only");
      return { platforms: platformIds };
    }

    yield* Effect.log(
      `Building ${context.packageJson.name} ${context.packageJson.version} into ${OUTDIR}:` +
        ` ${context.hasSourceEntrypoint ? "library entrypoint" : "no library entrypoint"},` +
        ` ${context.commandSources.length} command(s)` +
        `${context.commandSources.length > 0 ? ` (${context.commandSources.map((c) => c.command).join(", ")})` : ""},` +
        ` ${context.daemons.length} daemon(s)` +
        `${context.daemons.length > 0 ? ` (${context.daemons.join(", ")})` : ""},` +
        ` ${context.platforms.length} platform(s)`,
    );

    yield* this.fsOp(fs.remove(context.outDir, { recursive: true, force: true }));
    const result = yield* Effect.acquireUseRelease(
      this.fsOp(fs.makeDirectory(context.workDir, { recursive: true })),
      () => effunct(this.buildPackages.bind(this))(context),
      () => this.fsOp(fs.remove(context.workDir, { recursive: true, force: true })),
    );
    yield* Effect.provideService(
      Effect.gen(() =>
        writeBuildManifest(context.outDir, {
          schemaVersion: 1,
          compileHash: fingerprint.compileHash,
          packageHash: fingerprint.packageHash,
          completionCommands: [...context.completionCommands],
          copiedPaths: context.copyEntries.map(({ path }) => path),
          platforms: platformIds,
          hasSourceEntrypoint: context.hasSourceEntrypoint,
        }),
      ),
      FileSystem.FileSystem,
      fs,
    );
    return result;
  }

  private *buildTarget(target: string): EffectGen<BuildResult, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const packageJson = yield* this.dependencies.Package.load();
    const maybeRemote = yield* this.dependencies.Git.getRemoteOrigin();
    const commandSources = yield* this.collectCommandSources(rootDir);
    const daemons = yield* this.resolveDaemons(rootDir, packageJson);
    const outDir = resolve(rootDir, OUTDIR);
    const maybeRepositoryUrl = Option.map(maybeRemote, (remote) => remote.packageJsonUrl);
    const copyEntries = yield* Effect.provideService(
      resolveCopyEntries({ rootDir, copy: packageJson.jive.library.copy, extraReservedPaths: [] }),
      FileSystem.FileSystem,
      fs,
    );
    const hasSourceEntrypoint = yield* this.exists(resolve(rootDir, SOURCE_ENTRYPOINT));
    const entrypointDir = resolve(rootDir, ENTRYPOINT_SOURCE_DIR);
    const hasEntrypoints = commandSources.some(({ sourcePath }) => dirname(sourcePath) === entrypointDir);

    if (target === BASE_PACKAGE_DIR) {
      const existingPlatforms = yield* this.discoverExistingPlatforms(outDir);
      // GitHub Actions artifact zipping strips POSIX executable bits; restore 0755 on every non-Windows binary.
      for (const platform of existingPlatforms) {
        if (platform.os === "win32") continue;
        const binaryPath = resolve(outDir, platform.id, platformBinaryFile(platform));
        if (yield* this.exists(binaryPath)) {
          yield* this.fsOp(fs.chmod(binaryPath, 0o755));
        }
      }

      const completionCommands = hasEntrypoints
        ? yield* withCiStepTiming(
            "build:completions",
            Effect.gen(() => this.listCompletionCommands(rootDir)),
          )
        : yield* this.listCompletionCommands(rootDir);

      const basePlatforms = commandSources.length === 0 ? [] : existingPlatforms.length > 0 ? existingPlatforms : PLATFORMS;
      const context: BuildContext = {
        rootDir,
        daemons,
        completionCommands,
        outDir,
        workDir: resolve(outDir, WORKDIR),
        packageJson,
        repositoryUrl: maybeRepositoryUrl,
        commandSources,
        copyEntries,
        hasSourceEntrypoint,
        platforms: basePlatforms,
        localOnly: false,
      };

      yield* Effect.log(
        `Assembling ${context.packageJson.name} ${context.packageJson.version} (${BASE_PACKAGE_DIR}) into ${OUTDIR}:` +
          ` ${existingPlatforms.length} pre-built platform(s)` +
          `${existingPlatforms.length > 0 ? ` (${existingPlatforms.map((platform) => platform.id).join(", ")})` : ""}`,
      );

      // Rebuild dist/base/ in place without wiping pre-existing dist/<platform-id>/ directories downloaded from matrix legs.
      yield* this.fsOp(fs.remove(resolve(outDir, BASE_PACKAGE_DIR), { recursive: true, force: true }));
      yield* withCiStepTiming(
        "build:base",
        Effect.gen(() => this.buildBasePackage(context)),
      );
      const preservedIds = existingPlatforms.map((platform) => platform.id);
      yield* Effect.log(`Built ${BASE_PACKAGE_DIR}${preservedIds.length > 0 ? ` alongside ${preservedIds.join(", ")}` : ""}`);
      return { platforms: preservedIds };
    }

    const maybePlatform = findPlatformById(target);
    if (Option.isNone(maybePlatform)) {
      const valid = [BASE_PACKAGE_DIR, ...PLATFORMS.map((platform) => platform.id)].join(", ");
      return yield* Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected one of: ${valid}`);
    }
    const platform = maybePlatform.value;
    if (commandSources.length === 0) {
      return yield* Effect.fail(`Cannot build platform target "${platform.id}": this package has no entrypoints or daemons`);
    }

    const includeBase = platform.id === PRIMARY_PLATFORM_TARGET;
    const completionCommands = includeBase
      ? hasEntrypoints
        ? yield* withCiStepTiming(
            "build:completions",
            Effect.gen(() => this.listCompletionCommands(rootDir)),
          )
        : yield* this.listCompletionCommands(rootDir)
      : [];

    const context: BuildContext = {
      rootDir,
      daemons,
      completionCommands,
      outDir,
      workDir: resolve(outDir, WORKDIR),
      packageJson,
      repositoryUrl: maybeRepositoryUrl,
      commandSources,
      copyEntries,
      hasSourceEntrypoint,
      platforms: [platform],
      localOnly: false,
    };

    yield* Effect.log(
      `Building ${context.packageJson.name} ${context.packageJson.version} target ${platform.id}` +
        `${includeBase ? ` (with ${BASE_PACKAGE_DIR})` : " (platform binary only)"} into ${OUTDIR}`,
    );

    yield* this.fsOp(fs.remove(context.outDir, { recursive: true, force: true }));
    yield* Effect.acquireUseRelease(
      this.fsOp(fs.makeDirectory(context.workDir, { recursive: true })),
      () =>
        effunct(function* (self: BuilderImpl) {
          yield* self.fsOp(fs.writeFileString(multiCallEntrypointPath(context), generateMultiCallEntrypoint(context)));
          if (includeBase) {
            yield* withCiStepTiming(
              "build:base",
              Effect.gen(() => self.buildBasePackage(context)),
            );
          }
          yield* withCiStepTiming(
            `build:compile:${platform.id}`,
            Effect.gen(() => self.buildPlatformPackage(context, platform)),
          );
        })(this),
      () => this.fsOp(fs.remove(context.workDir, { recursive: true, force: true })),
    );

    yield* Effect.log(`Built ${includeBase ? `${BASE_PACKAGE_DIR} and ` : ""}${platform.id}`);
    return { platforms: [platform.id] };
  }

  private *discoverExistingPlatforms(outDir: string): EffectGen<ReadonlyArray<Platform>, string> {
    if (!(yield* this.exists(outDir))) return [];
    const fs = this.getDependency(FileSystem.FileSystem);
    const entries = yield* this.fsOp(fs.readDirectory(outDir));
    const entrySet = new Set(entries);
    const existing: Array<Platform> = [];
    for (const platform of PLATFORMS) {
      if (!entrySet.has(platform.id)) continue;
      const stat = yield* this.fsOp(fs.stat(resolve(outDir, platform.id)));
      if (stat.type === "Directory") existing.push(platform);
    }
    return existing;
  }

  private *buildPackages(context: BuildContext): EffectGen<BuildResult, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    if (context.commandSources.length > 0) {
      yield* this.fsOp(fs.writeFileString(multiCallEntrypointPath(context), generateMultiCallEntrypoint(context)));
    }

    yield* withCiStepTiming(
      "build:base",
      Effect.gen(() => this.buildBasePackage(context)),
    );
    for (const platform of context.platforms) {
      yield* withCiStepTiming(
        `build:compile:${platform.id}`,
        Effect.gen(() => this.buildPlatformPackage(context, platform)),
      );
    }

    const platforms = context.platforms.map((platform) => platform.id);
    yield* Effect.log(`Built ${BASE_PACKAGE_DIR}${platforms.length > 0 ? ` and ${platforms.join(", ")}` : ""}`);
    return { platforms };
  }

  private *resolveBuildPlan(input: BuildInput): EffectGen<
    {
      readonly context: BuildContext;
      readonly fingerprint: BuildFingerprint;
      readonly maybeReusable: Option.Option<{ readonly packageHash: string; readonly copiedPaths: ReadonlyArray<string> }>;
    },
    string
  > {
    const fs = this.getDependency(FileSystem.FileSystem);
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const packageJson = yield* this.dependencies.Package.load();
    const maybeRemote = yield* this.dependencies.Git.getRemoteOrigin();
    const commandSources = yield* this.collectCommandSources(rootDir);
    const daemons = yield* this.resolveDaemons(rootDir, packageJson);
    const outDir = resolve(rootDir, OUTDIR);
    const maybeRepositoryUrl = Option.map(maybeRemote, (remote) => remote.packageJsonUrl);
    const copyEntries = yield* Effect.provideService(
      resolveCopyEntries({ rootDir, copy: packageJson.jive.library.copy, extraReservedPaths: [] }),
      FileSystem.FileSystem,
      fs,
    );
    const hasSourceEntrypoint = yield* this.exists(resolve(rootDir, SOURCE_ENTRYPOINT));
    const platforms = commandSources.length === 0 ? [] : input.localOnly ? [yield* this.getLocalPlatform()] : PLATFORMS;

    const fingerprint = yield* Effect.provideService(
      Effect.gen(() =>
        computeBuildFingerprint({
          rootDir,
          packageJson,
          repositoryUrl: maybeRepositoryUrl,
          copyEntries,
          commandNames: commandSources.map(({ command }) => command),
          daemons,
          hasSourceEntrypoint,
          platforms,
          localOnly: input.localOnly,
        }),
      ),
      FileSystem.FileSystem,
      fs,
    );

    const maybePrevious = yield* Effect.provideService(
      Effect.gen(() => readBuildManifest(outDir)),
      FileSystem.FileSystem,
      fs,
    );
    const platformIds = platforms.map((p) => p.id);
    const canReusePrevious =
      Option.isSome(maybePrevious) &&
      maybePrevious.value.compileHash === fingerprint.compileHash &&
      maybePrevious.value.hasSourceEntrypoint === hasSourceEntrypoint &&
      maybePrevious.value.platforms.length === platformIds.length &&
      maybePrevious.value.platforms.every((id, index) => Option.contains(Arr.get(platformIds, index), id)) &&
      (yield* Effect.provideService(
        Effect.gen(() => compiledArtifactsPresent({ outDir, hasSourceEntrypoint, hasCommands: commandSources.length > 0, platforms })),
        FileSystem.FileSystem,
        fs,
      ));

    const entrypointDir = resolve(rootDir, ENTRYPOINT_SOURCE_DIR);
    const hasEntrypoints = commandSources.some(({ sourcePath }) => dirname(sourcePath) === entrypointDir);
    const completionCommands =
      canReusePrevious && Option.isSome(maybePrevious)
        ? maybePrevious.value.completionCommands
        : hasEntrypoints
          ? yield* withCiStepTiming(
              "build:completions",
              Effect.gen(() => this.listCompletionCommands(rootDir)),
            )
          : yield* this.listCompletionCommands(rootDir);

    const context: BuildContext = {
      rootDir,
      daemons,
      completionCommands,
      outDir,
      workDir: resolve(outDir, WORKDIR),
      packageJson,
      repositoryUrl: maybeRepositoryUrl,
      commandSources,
      copyEntries,
      hasSourceEntrypoint,
      platforms,
      localOnly: input.localOnly,
    };

    const maybeReusable =
      canReusePrevious && Option.isSome(maybePrevious)
        ? Option.some({ packageHash: maybePrevious.value.packageHash, copiedPaths: maybePrevious.value.copiedPaths })
        : Option.none();

    return { context, fingerprint, maybeReusable };
  }

  private *collectCommandSources(rootDir: string): EffectGen<ReadonlyArray<CommandSource>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const commands = new Map<string, CommandSource>();

    for (const sourceDir of COMMAND_SOURCE_DIRS) {
      const absoluteDir = resolve(rootDir, sourceDir);
      if (!(yield* this.exists(absoluteDir))) continue;

      const children = yield* this.fsOp(fs.readDirectory(absoluteDir));
      for (const child of [...children].sort()) {
        if (!child.endsWith(SOURCE_SUFFIX)) continue;

        const command = basename(child, SOURCE_SUFFIX);
        const sourcePath = resolve(absoluteDir, child);
        const maybeExisting = Option.fromUndefinedOr(commands.get(command));
        if (Option.isSome(maybeExisting)) {
          return yield* Effect.fail(`Duplicate command "${command}" in ${maybeExisting.value.sourcePath} and ${sourcePath}`);
        }
        commands.set(command, { command, sourcePath });
      }
    }

    return [...commands.values()].sort((a, b) => a.command.localeCompare(b.command));
  }

  *listCompletionCommands(rootDir: string): EffectGen<ReadonlyArray<string>, string> {
    const entrypointDir = resolve(rootDir, ENTRYPOINT_SOURCE_DIR);
    const found: Array<string> = [];
    for (const { command, sourcePath } of yield* this.collectCommandSources(rootDir)) {
      if (dirname(sourcePath) !== entrypointDir) continue;
      const result = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "bun",
        args: [sourcePath, COMPLETION_PROTOCOL_FLAG],
        maybeCwd: Option.some(rootDir),
        maybeTimeoutMs: Option.some(COMPLETION_PROBE_TIMEOUT_MS),
      });
      if (result.exitCode === 0 && result.stdout.trim() === COMPLETION_PROTOCOL) found.push(command);
    }
    yield* Effect.log(
      found.length === 0
        ? `Tab completion: no command speaks completion protocol ${COMPLETION_PROTOCOL} (Cli from jive-abstract-library 0.7.0 or later)`
        : `Tab completion: ${found.join(", ")} set it up after an install`,
    );
    return found;
  }

  private *getLocalPlatform(): EffectGen<Platform, string> {
    const { os, cpu } = yield* this.dependencies.OSPlatform.getCurrentPlatform();
    const maybePlatform = Arr.findFirst(PLATFORMS, (candidate) => candidate.os === os && candidate.cpu === cpu);
    return Option.isSome(maybePlatform) ? maybePlatform.value : yield* Effect.fail(`No supported build target for local platform ${os}-${cpu}`);
  }

  private *buildBasePackage(context: BuildContext): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packageDir = resolve(context.outDir, BASE_PACKAGE_DIR);
    yield* this.fsOp(fs.makeDirectory(packageDir, { recursive: true }));

    if (context.hasSourceEntrypoint) {
      yield* this.transpileLibrarySource(context, packageDir);
      // The whole source tree ships: the public entrypoint re-exports from internal modules, so
      // both its emitted JS and its types resolve only if those files are present. The `exports`
      // map is what keeps them unreachable as public subpaths.
      yield* this.fsOp(fs.copy(resolve(context.rootDir, SOURCE_DIR), resolve(packageDir, SOURCE_DIR)));
      yield* this.removeTests(resolve(packageDir, SOURCE_DIR));
      yield* this.removeTests(resolve(packageDir, OUTDIR));
    }
    if (context.commandSources.length > 0) {
      yield* this.writeCommandLaunchers(context, packageDir);
    }

    for (const { path, kind } of context.copyEntries) {
      const to = resolve(packageDir, path);
      yield* this.fsOp(fs.makeDirectory(dirname(to), { recursive: true }));
      yield* this.fsOp(kind === "folder" ? fs.copy(resolve(context.rootDir, path), to) : fs.copyFile(resolve(context.rootDir, path), to));
    }

    yield* this.writePackageJson(packageDir, this.generateBasePackageJson(context));
  }

  private *buildPlatformPackage(context: BuildContext, platform: Platform): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packageDir = resolve(context.outDir, platform.id);
    yield* this.fsOp(fs.makeDirectory(packageDir, { recursive: true }));

    const binaryPath = resolve(packageDir, platformBinaryFile(platform));
    yield* this.dependencies.OSPlatform.compileExecutable({
      entrypoint: multiCallEntrypointPath(context),
      outfile: binaryPath,
      target: platform.target,
      root: context.rootDir,
    });
    yield* this.fsOp(fs.chmod(binaryPath, 0o755));

    yield* this.writePackageJson(packageDir, this.generatePlatformPackageJson(context, platform));
  }

  private *transpileLibrarySource(context: BuildContext, packageDir: string): EffectGen<void, string> {
    const tsconfigPath = resolve(context.rootDir, "tsconfig.json");

    const sourceDir = resolve(context.rootDir, SOURCE_DIR);
    const typescript = yield* pipe(
      Effect.gen(() => typeScriptDir(context.rootDir)),
      Effect.provideService(libraryModules.OSPlatform, this.dependencies.OSPlatform),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );

    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "node",
      args: [
        "-e",
        EMIT_SOURCE,
        typescript,
        sourceDir,
        "--project",
        tsconfigPath,
        "--rootDir",
        sourceDir,
        "--outDir",
        resolve(packageDir, OUTDIR),
        "--pretty",
        "true",
        "--noEmit",
        "false",
        "--declaration",
        "false",
        "--declarationMap",
        "false",
        "--sourceMap",
        "--rewriteRelativeImportExtensions",
      ],
      stderr: "inherit",
    });
    if (result.exitCode !== 0) {
      // tsc reports diagnostics on stdout; a build invoked from get-config must keep stdout clean.
      return yield* Effect.fail(`tsc failed with exit code ${result.exitCode}:\n${result.stdout.trim()}`);
    }
    // tsc writes only what it compiles. A module's other files, such as the .cjs files postinstall-script.ts embeds as
    // text, must sit next to the emitted JS, unchanged, for the emitted JS to find them.
    yield* this.copyNonTypeScriptSource(sourceDir, resolve(packageDir, OUTDIR));
  }

  private *copyNonTypeScriptSource(fromDir: string, toDir: string): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    for (const child of yield* this.fsOp(fs.readDirectory(fromDir))) {
      const from = resolve(fromDir, child);
      const to = resolve(toDir, child);
      if ((yield* this.fsOp(fs.stat(from))).type === "Directory") {
        yield* this.copyNonTypeScriptSource(from, to);
      } else if (!TYPESCRIPT_SUFFIXES.some((suffix) => child.endsWith(suffix))) {
        yield* this.fsOp(fs.makeDirectory(toDir, { recursive: true }));
        yield* this.fsOp(fs.copyFile(from, to));
      }
    }
  }

  /**
   * Checks the manifest's daemon list against the files, and fails when they disagree.
   *
   * The files are what decide that a daemon exists, so the list adds no information — but it has to be
   * written down anyway, because a file dropped into `src/daemons/` would otherwise acquire a
   * start-at-login registration on every machine that installs the package without the manifest ever
   * saying so. Checking it here rather than at install time means the error reaches the author instead of
   * a user. The dev server makes the editor ask for the same thing while the file is being added; this is
   * the check that holds in CI, where no dev server is running.
   */
  private *resolveDaemons(rootDir: string, packageJson: PackageJson): EffectGen<ReadonlyArray<string>, string> {
    const discovered = yield* this.dependencies.Daemon.discoverNames(rootDir);
    const declared = packageJson.jive.library.daemons;

    const unlisted = discovered.filter((name) => !declared.includes(name));
    if (unlisted.length > 0) {
      return yield* Effect.fail(
        `jive.library.daemons does not list ${unlisted.map((name) => `"${name}"`).join(", ")},` +
          ` but ${unlisted.map((name) => `${DAEMON_SOURCE_DIR}/${name}.ts`).join(" and ")} exists.` +
          ` Every daemon has to be listed: installing the package registers it to start at login.`,
      );
    }

    const stale = declared.filter((name) => !discovered.includes(name));
    if (stale.length > 0) {
      return yield* Effect.fail(
        `jive.library.daemons lists ${stale.map((name) => `"${name}"`).join(", ")},` +
          ` but there is no ${stale.map((name) => `${DAEMON_SOURCE_DIR}/${name}.ts`).join(" or ")}.`,
      );
    }

    return discovered;
  }

  /** Tests are part of the repo, not of the package, and a shipped test file is also a test the
   * local runner would execute twice. */
  private *removeTests(dir: string): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    for (const child of yield* this.fsOp(fs.readDirectory(dir))) {
      const path = resolve(dir, child);
      if ((yield* this.fsOp(fs.stat(path))).type === "Directory") {
        yield* this.removeTests(path);
      } else if (TEST_FILE.test(child)) {
        yield* this.fsOp(fs.remove(path));
      }
    }
  }

  private *writeCommandLaunchers(context: BuildContext, packageDir: string): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    for (const folder of [COMMANDS_DIR, BIN_DIR]) {
      const dir = resolve(packageDir, folder);
      yield* this.fsOp(fs.makeDirectory(dir, { recursive: true }));
      for (const { command } of context.commandSources) {
        yield* this.fsOp(fs.writeFileString(resolve(dir, command), COMMAND_LAUNCHER_SOURCE, { mode: 0o755 }));
      }
      // Launchers are extensionless CommonJS files inside a package whose manifest may say "type": "module".
      // Node takes a file's module type from the nearest package.json, so this one makes the folder CommonJS.
      yield* this.fsOp(fs.writeFileString(resolve(dir, PACKAGE_JSON_FILE), `${JSON.stringify({ type: "commonjs" })}\n`));
    }
    yield* this.fsOp(fs.writeFileString(resolve(packageDir, POSTINSTALL_SCRIPT), POSTINSTALL_SOURCE));
  }

  private *writePackageJson(packageDir: string, value: Record<string, unknown>): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    yield* this.fsOp(fs.writeFileString(resolve(packageDir, PACKAGE_JSON_FILE), jsonFileText(value)));
  }

  private generateBasePackageJson(context: BuildContext): Record<string, unknown> {
    const { packageJson, hasSourceEntrypoint, commandSources } = context;
    const generated: Record<string, unknown> = {
      name: packageJson.name,
      version: localBaseVersion(context),
      license: packageJson.license,
      type: Option.getOrElse(packageJson.type, () => "module" as const),
      ...describedFields(context),
    };

    if (hasSourceEntrypoint) {
      generated["main"] = `./dist/${EMITTED_ENTRYPOINT}`;
      generated["module"] = `./dist/${EMITTED_ENTRYPOINT}`;
      generated["types"] = `./${SOURCE_ENTRYPOINT}`;
    }
    const exports = {
      ...(hasSourceEntrypoint ? { ".": { types: `./${SOURCE_ENTRYPOINT}`, import: `./dist/${EMITTED_ENTRYPOINT}` } } : {}),
      ...Object.fromEntries(context.copyEntries.map(({ path, kind }) => (kind === "folder" ? [`./${path}/*`, `./${path}/*`] : [`./${path}`, `./${path}`]))),
    };
    if (Object.keys(exports).length > 0) generated["exports"] = exports;

    const files = [
      ...context.copyEntries.map(({ path }) => path),
      ...(hasSourceEntrypoint ? [OUTDIR, SOURCE_DIR] : []),
      ...(commandSources.length > 0 ? [COMMANDS_DIR, BIN_DIR, POSTINSTALL_SCRIPT] : []),
    ];
    generated["files"] = files;

    if (commandSources.length > 0) {
      generated["scripts"] = { postinstall: `node ./${POSTINSTALL_SCRIPT}` };
      generated["bin"] = Object.fromEntries(commandSources.map(({ command }) => [command, `./${COMMANDS_DIR}/${command}`]));
      generated["optionalDependencies"] = Object.fromEntries(
        context.platforms.map((platform) => [platformAliasName(context, platform), localPlatformVersion(context, platform)]),
      );
      // What postinstall.cjs needs that package.json has no field for.
      generated["jive"] = { daemons: context.daemons, completionCommands: context.completionCommands };
    }

    const { dependencies, peerDependencies, peerDependenciesMeta } = packageJson;
    return { ...generated, ...Record.getSomes<string, unknown>({ dependencies, peerDependencies, peerDependenciesMeta }) };
  }

  private generatePlatformPackageJson(context: BuildContext, platform: Platform): Record<string, unknown> {
    const { packageJson } = context;
    return {
      name: packageJson.name,
      version: localPlatformVersion(context, platform),
      type: Option.getOrElse(packageJson.type, () => "module" as const),
      license: packageJson.license,
      os: [platform.os],
      cpu: [platform.cpu],
      files: [platformBinaryFile(platform)],
      ...describedFields(context),
    };
  }

  private *exists(path: string): EffectGen<boolean, string> {
    return yield* this.fsOp(this.getDependency(FileSystem.FileSystem).exists(path));
  }

  /** Filesystem errors carry a structured PlatformError; every caller here wants it as a message. */
  private fsOp<A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> {
    return pipe(
      effect,
      Effect.mapError((e) => e.message),
    );
  }
}

/** What every published manifest says of the package, each only when the package's own manifest or checkout says it. */
const describedFields = ({ packageJson, repositoryUrl }: BuildContext): Record<string, unknown> =>
  Record.getSomes<string, unknown>({
    description: packageJson.description,
    private: Option.filter(packageJson.private, (isPrivate) => isPrivate),
    repository: Option.map(repositoryUrl, (url) => ({ type: "git", url })),
    publishConfig: packageJson.publishConfig,
  });

function multiCallEntrypointPath(context: BuildContext): string {
  return resolve(context.workDir, "multi-call.ts");
}

function localBaseVersion(context: BuildContext): string {
  return `${context.packageJson.version}-${LOCAL_ENVIRONMENT}`;
}

function localPlatformVersion(context: BuildContext, platform: Platform): string {
  return `${localBaseVersion(context)}-${platform.id}`;
}

function platformAliasName(context: BuildContext, platform: Platform): string {
  return `${context.packageJson.name}-${platform.id}`;
}

export function platformBinaryFile(platform: Platform): string {
  return platform.os === "win32" ? `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}` : MULTI_CALL_BINARY;
}

function generateMultiCallEntrypoint(context: BuildContext): string {
  const dispatcherDir = dirname(multiCallEntrypointPath(context));
  const cases = context.commandSources.map(
    ({ command, sourcePath }) =>
      `  case ${JSON.stringify(command)}: await import(${JSON.stringify(toImportPath(relative(dispatcherDir, sourcePath)))}); break;`,
  );
  const commands = context.commandSources
    .map(({ command }) => command)
    .sort()
    .join(", ");

  return `import { basename } from "node:path";

const invokedName = basename(process.argv0);
const command = process.platform === "win32" ? invokedName.replace(/\\.exe$/i, "") : invokedName;

switch (command) {
${cases.join("\n")}
  default:
    console.error(\`Unknown ${context.packageJson.name} command "\${command}". Expected one of: \` + ${JSON.stringify(commands)});
    process.exit(1);
}
`;
}

function toImportPath(path: string): string {
  const normalized = path.split("\\").join("/");
  return normalized.startsWith(".") || normalized.startsWith("/") ? normalized : `./${normalized}`;
}
