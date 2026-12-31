import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Data, Effect, FileSystem, Layer, Option, Record, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { DELEGATED_AUDIT_ENV, MULTI_CALL_BINARY, OUTDIR, PACKAGE_JSON_FILE, PACKAGE_SCHEMA_FILE, WINDOWS_EXECUTABLE_SUFFIX } from "../common/constants";
import { runWithLayer } from "../common/command";
import { checkEnvironment, environmentVariable } from "../common/environment";
import { parseJson } from "../common/json";
import { layerLive } from "../common/layer";
import { BUILD_TARGET_ENV_VAR_NAME } from "../common/pipeline-context";
// import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME } from "../common/pipeline-context";
import { runEvery } from "../common/run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, cannotFollowLinks, readTsconfig, typeScriptCompiler } from "../common/typescript";
import { checkLeftOutFiles } from "../commands/cicd/left-out-files";
import { checkRenovateConfig } from "../commands/cicd/renovate-config";
import { libraryModules, type LibraryModules } from "../modules";
import { platformBinaryFile } from "../modules/builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS, findPlatformById, type Platform } from "../modules/builder/interface";
import { SPAWN_PROCESS_DEFAULTS } from "../modules/os-platform/interface";
import {
  AffectedFiles,
  listExistingPackageFiles,
  resolveAffectedFiles,
  selectCandidatesFromGraph,
  selectTestsFromGraph,
  type PackageDependencyGraph,
} from "../modules/test-selection/affected-files";
import { ChangeImpact, TestSelection } from "../modules/test-selection/interface";
import { TEST_FILE, hasTestFile } from "../modules/test-selection/test-files";
import { withCiStepTiming } from "./ci-step-timing";
// import { withCiCommandTelemetry } from "./ci-telemetry";
import type { CliError } from "./cli/run";
import { command, flag, type BooleanFlag, type Command } from "./cli/tree";
import { runLibraryHookWithEnv } from "./library-hook";
import { auditPackageManifest, type PackageJsonSchemaSource, type PackageManifestValidator } from "./package-schema";
import { AUDIT_BASE_ENV, AUDIT_FULL_ENV, ChangedFiles, findChangedFiles, isFullAuditRequested } from "./test-selection";

/** Files whose modification alone cannot affect TypeScript type-checking (e.g. documentation or Renovate config). */
const NON_TYPECHECK_FILE = /^(?:renovate\.json|.*\.md)$/i;

const SMOKE_TEST_TIMEOUT_MS = 30_000;

const PlatformManifest = Schema.Struct({
  name: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  os: Schema.Array(Schema.NonEmptyString),
  cpu: Schema.Array(Schema.NonEmptyString),
  files: Schema.Array(Schema.NonEmptyString),
});

/** Flags accepted by an audit CLI command created via `defineAuditCommand`. */
export type AuditCommandFlags = {
  readonly all: BooleanFlag;
};

/** A `cicd audit` CLI command with an `--all` flag for forcing a full audit locally or in CI. */
export type AuditCommand = Command<AuditCommandFlags, CliError, never>;

/**
 * Shared change-detection, affected-graph, scratch-directory, and timing context computed once per audit run
 * and inherited by every phase and lint extension across `jive-abstract-library`, `jive-abstract-abstraction`,
 * and downstream `jive-abstract-*` packages.
 */
export interface AuditContext {
  /** Absolute path to the package root directory being audited. */
  readonly rootDir: string;
  /** Non-ignored package files currently on disk (`/`-separated paths from `rootDir`). */
  readonly trackedFiles: ReadonlyArray<string>;
  /** Raw change-detection baseline (`Compared` against CI passed run or local base branch, or `Unavailable`). */
  readonly changed: ChangedFiles;
  /** Structural change impact (`Everything` or `Scoped` with dirty files/packages). */
  readonly impact: ChangeImpact;
  /** Directly changed files (`/`-separated from `rootDir`); empty when no comparison baseline exists. */
  readonly changedFiles: ReadonlyArray<string>;
  /** Reverse-dependency closure (including `import type` edges), or `None` when `isFullAudit` is true. */
  readonly maybeAffectedFiles: Option.Option<ReadonlyArray<string>>;
  /** All `trackedFiles` when `isFullAudit` is true; otherwise the scoped affected files. */
  readonly affectedFiles: ReadonlyArray<string>;
  /** `true` when every check must run (no baseline, global config/toolchain edit, `--all`, or `JIVE_AUDIT_FULL=1`). */
  readonly isFullAudit: boolean;
  /** Reason full audit is active (`Some(reason)` when `isFullAudit`, `None` when scoped). */
  readonly maybeFullAuditReason: Option.Option<string>;
  /** Selects which of `candidateFiles` depend on the current change using the shared runtime import & string-literal graph. */
  readonly selectAffected: (candidateFiles: ReadonlyArray<string>) => TestSelection;
  /** Allocates a temporary directory outside `dist/` and guarantees removal on success, failure, or interruption. */
  readonly withScratchDir: <A, R>(name: string, use: (dir: string) => Effect.Effect<A, string, R>) => Effect.Effect<A, string, R>;
  /** Records wall-clock duration for a named audit sub-step under `JIVE_CI_STEP_TIMINGS_FILE`. */
  readonly withCiStepTiming: typeof withCiStepTiming;
}

/** Input trigger deciding whether a registered `AuditPhase` runs or logs a skip on a scoped audit. */
export type AuditPhaseTrigger = Data.TaggedEnum<{
  /** Always run on every audit (for example, fast manifest or invariant checks). */
  Always: {};
  /** Run when `isFullAudit` is true or any file in `affectedFiles` matches `match`, passing matched files. */
  OnAffectedFiles: { readonly match: (path: string) => boolean };
  /** Run when `isFullAudit` is true or any file in `changedFiles` matches `match`, passing matched files. */
  OnChangedFiles: { readonly match: (path: string) => boolean };
  /** Select affected candidates via `context.selectAffected(candidates(trackedFiles))` and run when any candidate is affected. */
  OnAffectedCandidates: { readonly candidates: (trackedFiles: ReadonlyArray<string>) => ReadonlyArray<string> };
}>;
export const AuditPhaseTrigger = Data.taggedEnum<AuditPhaseTrigger>();

/** A domain-specific audit phase registered by an abstract on top of the inherited base audit. */
export interface AuditPhase<R = never> {
  /** Human-readable identifier used in skip/run logs (for example `"template-integrity"`). */
  readonly id: string;
  /** Telemetry step name recorded via `withCiStepTiming` (for example `"audit:template-integrity"`). */
  readonly timingStep: string;
  /** Input trigger determining whether this phase runs on a scoped change. */
  readonly trigger: AuditPhaseTrigger;
  /** Runs the phase with the shared `AuditContext` and matched/selected files. */
  readonly run: (input: { readonly context: AuditContext; readonly matchedFiles: ReadonlyArray<string> }) => Effect.Effect<void, string, R>;
}

/** A domain-specific lint extension registered by an abstract, automatically scoped to matching affected files. */
export interface AuditLintExtension<R = never> {
  /** Human-readable identifier used in skip/run logs (for example `"convex-scans"`). */
  readonly id: string;
  /** Telemetry step name recorded via `withCiStepTiming` (for example `"audit:convex-scans"`). */
  readonly timingStep: string;
  /** Selects which repo files this linter inspects. */
  readonly match: (path: string) => boolean;
  /** Runs the linter on `maybeFiles` (`Some(affectedMatchingFiles)` on a scoped audit, `None` on a full audit). */
  readonly run: (input: { readonly context: AuditContext; readonly maybeFiles: Option.Option<ReadonlyArray<string>> }) => Effect.Effect<void, string, R>;
}

/** How `JIVE_BUILD_TARGET` is dispatched before running source audit checks. */
export type AuditBuildTargetMode = Data.TaggedEnum<{
  /** Verify and smoke-test compiled platform binaries on platform targets (`darwin-*`, `linux-*`, `windows-*`). */
  LibraryDefault: {};
  /** Delegate target dispatch to a custom handler; returning `"handled"` finishes early, `"continue"` runs source audit. */
  Custom: {
    readonly handle: (target: string) => Effect.Effect<"handled" | "continue", string>;
  };
}>;
export const AuditBuildTargetMode = Data.taggedEnum<AuditBuildTargetMode>();

/** How `jive-abstract-library`'s core checks (typecheck, affected tests, renovate, lint, format) are executed. */
export type BaseAuditMode = Data.TaggedEnum<{
  /** Run all core library checks in-process against the single computed `AuditContext`. */
  InProcess: {};
  /**
   * Delegate core library checks to the installed `jive-library cicd audit` CLI (preserving the version-pinning
   * boundary between an abstract and its `jive-abstract-library` dependency) while forwarding `--all` / `JIVE_AUDIT_FULL`.
   */
  DelegateToLibraryCli: {};
}>;
export const BaseAuditMode = Data.taggedEnum<BaseAuditMode>();

/** Manifest and `package.schema.json` validation config passed into `runAuditSuite` / `defineAuditCommand`. */
export interface AuditManifestConfig<A, I> {
  readonly schema: Schema.Codec<A, I, never, never>;
  readonly maybeJsonSchema: Option.Option<PackageJsonSchemaSource>;
  readonly validate: PackageManifestValidator<A>;
}

/** Configuration for executing an extensible audit suite via `runAuditSuite`. */
export interface RunAuditInput<A, I, R = never> {
  /** Manifest and `package.schema.json` check, or `None` to skip manifest validation (for example when delegated). */
  readonly maybeManifest: Option.Option<AuditManifestConfig<A, I>>;
  /** Extra file matchers that force a full audit whenever any changed file matches. */
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
  /** Domain-specific lint extensions run alongside base lint/format checks. */
  readonly lintExtensions: ReadonlyArray<AuditLintExtension<R>>;
  /** Domain-specific audit phases run with the shared `AuditContext`. */
  readonly phases: ReadonlyArray<AuditPhase<R>>;
  /** How `JIVE_BUILD_TARGET` is handled. */
  readonly buildTargetMode: AuditBuildTargetMode;
  /** Whether to run base library checks in-process or via the installed `jive-library` CLI. */
  readonly baseAuditMode: BaseAuditMode;
  /** Forces full audit regardless of git diff (same as `--all` or `JIVE_AUDIT_FULL=1`). */
  readonly forceFullAudit: boolean;
}

/** Configuration for creating an abstract's `cicd audit` CLI command via `defineAuditCommand`. */
export interface DefineAuditCommandInput<A, I, R = never, E = never> {
  /** Exact package name of the abstract owning this audit command (used on CI telemetry metrics). */
  readonly abstraction: string;
  /** Help text for the `cicd audit` subcommand. */
  readonly description: string;
  /** Additional Effect layer needed by custom `lintExtensions` or `phases` (`Layer.empty` when none). */
  readonly layer: Layer.Layer<R, E, never>;
  readonly maybeManifest: Option.Option<AuditManifestConfig<A, I>>;
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
  readonly lintExtensions: ReadonlyArray<AuditLintExtension<R>>;
  readonly phases: ReadonlyArray<AuditPhase<R>>;
  readonly buildTargetMode: AuditBuildTargetMode;
  readonly baseAuditMode: BaseAuditMode;
}

type AuditCoreModules =
  | LibraryModules.OSPlatform
  | LibraryModules.Git
  | LibraryModules.PipelineHistory
  | LibraryModules.TestSelection
  | LibraryModules.SourceChecks
  | LibraryModules.Builder
  | FileSystem.FileSystem;

interface ResolvedAuditState {
  readonly context: AuditContext;
  readonly affected: AffectedFiles;
  readonly maybeGraph: Option.Option<PackageDependencyGraph>;
}

/**
 * Computes the shared `AuditContext` once for the current working directory, combining CI pipeline history or local
 * git baseline detection, structural `package.json`/`bun.lock` diffing, custom `globalInputMatchers`, and the single
 * runtime + type-aware import graph.
 */
export function resolveAuditContext(input: {
  readonly forceFullAudit: boolean;
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
}): Effect.Effect<
  AuditContext,
  string,
  LibraryModules.OSPlatform | LibraryModules.Git | LibraryModules.PipelineHistory | LibraryModules.TestSelection | FileSystem.FileSystem
> {
  return Effect.map(resolveAuditState(input), ({ context }) => context);
}

function resolveAuditState(input: {
  readonly forceFullAudit: boolean;
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
}): Effect.Effect<
  ResolvedAuditState,
  string,
  LibraryModules.OSPlatform | LibraryModules.Git | LibraryModules.PipelineHistory | LibraryModules.TestSelection | FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
    const filesResult = yield* Effect.result(Effect.gen(listExistingPackageFiles));
    const trackedFiles: ReadonlyArray<string> = filesResult._tag === "Success" ? filesResult.success : [];

    const changed =
      filesResult._tag === "Failure"
        ? ChangedFiles.Unavailable({ reason: filesResult.failure })
        : input.forceFullAudit
          ? ChangedFiles.Unavailable({ reason: "--all was passed" })
          : isFullAuditRequested()
            ? ChangedFiles.Unavailable({ reason: `${AUDIT_FULL_ENV} is set` })
            : yield* findChangedFiles();

    const changedFiles = changed._tag === "Compared" ? changed.files : [];

    let impact: ChangeImpact;
    if (changed._tag === "Unavailable") {
      impact = ChangeImpact.Everything({ reason: changed.reason });
    } else {
      const maybeGlobalMatch = Arr.findFirst(changed.files, (file) => input.globalInputMatchers.some((matcher) => matcher(file)));
      if (Option.isSome(maybeGlobalMatch)) {
        impact = ChangeImpact.Everything({ reason: `global audit input ${maybeGlobalMatch.value} changed` });
      } else {
        impact = yield* (yield* libraryModules.TestSelection).analyzeChanges({
          changedFiles: changed.files,
          maybeBaseCommit: Option.some(changed.commitSha),
        });
      }
    }

    const { affected, maybeGraph } = yield* resolveAffectedFiles({ trackedFiles, impact });
    const isFullAudit = affected._tag === "Everything";
    const maybeFullAuditReason = affected._tag === "Everything" ? Option.some(affected.reason) : Option.none<string>();
    const maybeAffectedFiles = affected._tag === "Scoped" ? Option.some(affected.affectedFiles) : Option.none<ReadonlyArray<string>>();
    const affectedFiles = affected._tag === "Scoped" ? affected.affectedFiles : trackedFiles;

    const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
      pipe(
        effect,
        Effect.mapError((e) => e.message),
      );

    const context: AuditContext = {
      rootDir,
      trackedFiles,
      changed,
      impact,
      changedFiles,
      maybeAffectedFiles,
      affectedFiles,
      isFullAudit,
      maybeFullAuditReason,
      selectAffected: (candidateFiles) => selectCandidatesFromGraph({ affected, maybeGraph, candidateFiles }),
      withScratchDir: <A, R>(name: string, use: (dir: string) => Effect.Effect<A, string, R>) => {
        const acquire = fsOp(fs.makeTempDirectory({ prefix: `jive-audit-${name}-` }));
        const release = (dir: string) => fsOp(fs.remove(dir, { recursive: true, force: true }));
        return Effect.acquireUseRelease(acquire, use, release);
      },
      withCiStepTiming,
    };

    return { context, affected, maybeGraph };
  });
}

/**
 * Verifies a platform leg's compiled package under `dist/<platform.id>/`, and when running on that platform's
 * native OS/arch, executes the compiled AOT binary to confirm it boots cleanly (plus `--version` and `--help`
 * for every `Cli` entrypoint).
 */
export function* verifyPlatformArtifact(
  platform: Platform,
): EffectGen<void, string, LibraryModules.OSPlatform | LibraryModules.Builder | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const osPlatform = yield* libraryModules.OSPlatform;
  const rootDir = yield* osPlatform.getCurrentDirectory();
  const packageDir = resolve(rootDir, OUTDIR, platform.id);
  const manifestPath = resolve(packageDir, PACKAGE_JSON_FILE);
  const binaryFile = platformBinaryFile(platform);
  const binaryPath = resolve(packageDir, binaryFile);

  const manifestText = yield* pipe(
    fs.readFileString(manifestPath),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} is missing or unreadable: ${e.message}`),
  );
  const parsed = yield* parseJson({ subject: `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE}`, text: manifestText });
  const manifest = yield* pipe(
    Schema.decodeUnknownEffect(PlatformManifest)(parsed),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} is invalid: ${e.message}`),
  );

  if (!manifest.os.includes(platform.os) || !manifest.cpu.includes(platform.cpu)) {
    return yield* Effect.fail(
      `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} has os=${JSON.stringify(manifest.os)}, cpu=${JSON.stringify(manifest.cpu)} (expected os=["${platform.os}"], cpu=["${platform.cpu}"])`,
    );
  }
  if (!manifest.files.includes(binaryFile)) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} files list does not include "${binaryFile}"`);
  }

  const stat = yield* pipe(
    fs.stat(binaryPath),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${binaryFile} is missing or unreadable: ${e.message}`),
  );
  if (stat.type !== "File") {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is not a regular file (found ${stat.type})`);
  }
  if (Number(stat.size) <= 0) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is empty (0 bytes)`);
  }
  if (process.platform !== "win32" && platform.os !== "win32" && (stat.mode & 0o111) === 0) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is not executable (mode ${(stat.mode & 0o777).toString(8)})`);
  }

  const host = yield* osPlatform.getCurrentPlatform();
  if (host.os === platform.os && host.cpu === platform.cpu) {
    yield* smokeTestNativeBinary({
      platform,
      packageName: manifest.name,
      binaryPath,
      binaryFile,
      rootDir,
    });
  } else {
    yield* Effect.log(`Skipping native execution smoke-test for ${platform.id} on host ${host.os}-${host.cpu}`);
  }

  yield* Effect.log(`Verified compiled platform package ${OUTDIR}/${platform.id} (${binaryFile}, ${Number(stat.size)} bytes)`);
}

function* smokeTestNativeBinary(input: {
  readonly platform: Platform;
  readonly packageName: string;
  readonly binaryPath: string;
  readonly binaryFile: string;
  readonly rootDir: string;
}): EffectGen<void, string, LibraryModules.OSPlatform | LibraryModules.Builder | FileSystem.FileSystem> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const builder = yield* libraryModules.Builder;
  const fs = yield* FileSystem.FileSystem;
  const env = yield* Effect.sync(auditSubprocessEnvironment);

  const direct = yield* osPlatform.spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: input.binaryPath,
    args: [],
    maybeEnv: Option.some(env),
    maybeTimeoutMs: Option.some(SMOKE_TEST_TIMEOUT_MS),
  });
  const directOutput = [direct.stdout, direct.stderr].join("\n").trim();
  const expectedNotice = `Unknown ${input.packageName} command "${MULTI_CALL_BINARY}"`;
  if (direct.exitCode !== 1 || !directOutput.includes(expectedNotice)) {
    return yield* Effect.fail(
      `Native binary smoke-test failed for ${OUTDIR}/${input.platform.id}/${input.binaryFile}:` +
        ` expected exit 1 with "${expectedNotice}", got exit ${direct.exitCode}${directOutput.length > 0 ? `:\n${directOutput}` : " (no output)"}`,
    );
  }

  const cliCommands = yield* builder.listCompletionCommands(input.rootDir);
  if (cliCommands.length === 0) {
    yield* Effect.log(`Native binary smoke-test passed for ${OUTDIR}/${input.platform.id}/${input.binaryFile} (dispatcher verified)`);
    return;
  }

  const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
    pipe(
      effect,
      Effect.mapError((e) => e.message),
    );

  yield* Effect.acquireUseRelease(
    fsOp(fs.makeTempDirectory({ prefix: "jive-smoke-" })),
    (smokeDir) =>
      Effect.gen(function* () {
        for (const cmd of cliCommands) {
          const executableName = input.platform.os === "win32" ? `${cmd}${WINDOWS_EXECUTABLE_SUFFIX}` : cmd;
          const cmdPath = resolve(smokeDir, executableName);
          yield* fsOp(fs.copyFile(input.binaryPath, cmdPath));
          if (input.platform.os !== "win32") {
            yield* fsOp(fs.chmod(cmdPath, 0o755));
          }
          for (const flagName of ["--version", "--help"] as const) {
            const ran = yield* osPlatform.spawnProcess({
              ...SPAWN_PROCESS_DEFAULTS,
              command: cmdPath,
              args: [flagName],
              maybeCwd: Option.some(smokeDir),
              maybeEnv: Option.some(env),
              maybeTimeoutMs: Option.some(SMOKE_TEST_TIMEOUT_MS),
            });
            const output = [ran.stdout, ran.stderr].join("\n").trim();
            if (ran.exitCode !== 0 || ran.stdout.trim().length === 0) {
              return yield* Effect.fail(
                `Native binary smoke-test failed for "${cmd} ${flagName}" (${OUTDIR}/${input.platform.id}/${input.binaryFile}):` +
                  ` exit ${ran.exitCode}${output.length > 0 ? `:\n${output}` : " (no output)"}`,
              );
            }
          }
        }
      }),
    (smokeDir) => fsOp(fs.remove(smokeDir, { recursive: true, force: true })),
  );

  yield* Effect.log(`Native binary smoke-test passed for ${OUTDIR}/${input.platform.id}/${input.binaryFile} (${cliCommands.join(", ")})`);
}

/** Strips audit scope overrides alongside CI tokens so nested test subprocesses start clean. */
function auditSubprocessEnvironment(): Record<string, string> {
  return pipe(checkEnvironment(), Record.remove(AUDIT_FULL_ENV), Record.remove(AUDIT_BASE_ENV));
}

function* runCheck(input: { readonly command: string; readonly args: ReadonlyArray<string> }): EffectGen<number, string, LibraryModules.OSPlatform> {
  const { exitCode } = yield* (yield* libraryModules.OSPlatform).spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    ...input,
    maybeEnv: Option.some(yield* Effect.sync(auditSubprocessEnvironment)),
    stdout: "inherit",
    stderr: "inherit",
  });
  return exitCode;
}

function* typeCheck(context: AuditContext): EffectGen<void, string, AuditCoreModules> {
  const maybeTsconfig = yield* readTsconfig(context.rootDir);
  if (!context.trackedFiles.some((file) => TYPESCRIPT_FILE.test(file)) && !Option.exists(maybeTsconfig, ({ fileNames }) => fileNames.length > 0)) {
    yield* Effect.log("Nothing to type-check: the package has no TypeScript file");
    return;
  }
  if (
    context.changed._tag === "Compared" &&
    context.impact._tag === "Scoped" &&
    context.impact.dirtyPackages.length === 0 &&
    context.impact.dirtyFiles.every((file) => NON_TYPECHECK_FILE.test(file))
  ) {
    yield* Effect.log(`Skipping type-check: no TypeScript, JavaScript, config, or dependency inputs changed since ${context.changed.commitSha}`);
    return;
  }
  if (yield* cannotFollowLinks(context.rootDir)) {
    return yield* Effect.fail(
      `Bun's isolated install links each dependency to a store, and TypeScript finds what a dependency itself depends on only by following` +
        ` the link. Turn that on in ${TSCONFIG_FILE}: "compilerOptions": { "preserveSymlinks": false }`,
    );
  }
  const { command: tscCommand, args } = yield* typeScriptCompiler(context.rootDir);
  const typeChecking = [...args, "--noEmit", "-p", TSCONFIG_FILE];
  yield* Effect.log(`Type-checking with ${typeChecking.join(" ")}`);
  const included = Effect.gen(function* () {
    const exitCode = yield* runCheck({ command: tscCommand, args: typeChecking });
    if (exitCode !== 0) return yield* Effect.fail(`tsc exited ${exitCode}`);
  });
  yield* runEvery([included, ...(Option.isSome(maybeTsconfig) ? [Effect.gen(checkLeftOutFiles)] : [])]);
}

function* testChanges(state: ResolvedAuditState): EffectGen<void, string, AuditCoreModules> {
  const { context, affected, maybeGraph } = state;
  if (!(yield* hasTestFile(context.rootDir))) {
    yield* Effect.log("Nothing to test: the package has no test file");
    return;
  }
  if (affected._tag === "Scoped") {
    for (const note of affected.notes) yield* Effect.log(note);
  }
  const allTestFiles = context.trackedFiles.filter((file) => TEST_FILE.test(file));
  const selection = selectTestsFromGraph({ affected, maybeGraph, trackedFiles: context.trackedFiles });
  if (selection._tag === "Affected" && selection.testFiles.length === 0) {
    yield* Effect.log(`None of the ${selection.total} test files depends on a changed file, so no test runs`);
    return;
  }
  if (selection._tag === "Everything") {
    yield* Effect.log(`Running every test file: ${selection.reason}`);
  } else {
    const selectedSet = new Set(selection.testFiles);
    const skipped = allTestFiles.filter((file) => !selectedSet.has(file));
    yield* Effect.log(
      `Running the ${selection.testFiles.length} of ${selection.total} test files that depend on a changed file:\n  ${selection.testFiles.join("\n  ")}`,
    );
    if (skipped.length > 0) {
      yield* Effect.log(`Skipped ${skipped.length} unaffected test file(s): ${skipped.join(", ")}`);
    }
  }
  // Passing explicit non-ignored test paths even on full audit prevents `bun test` from scanning compiled `.test.js` files under `dist/`.
  const filesToRun = selection._tag === "Everything" ? allTestFiles : selection.testFiles;
  const exitCode = yield* runCheck({
    command: "bun",
    args: ["test", ...filesToRun.map((file) => `./${file}`)],
  });
  if (exitCode !== 0) return yield* Effect.fail(`bun test exited ${exitCode}`);
}

function runLintExtension<R>(extension: AuditLintExtension<R>, context: AuditContext): Effect.Effect<void, string, R> {
  return Effect.gen(function* () {
    if (context.isFullAudit) {
      yield* withCiStepTiming(extension.timingStep, extension.run({ context, maybeFiles: Option.none() }));
      return;
    }
    const matching = context.affectedFiles.filter(extension.match);
    if (matching.length === 0) {
      yield* Effect.log(`Skipping lint extension "${extension.id}": no matching affected files`);
      return;
    }
    yield* Effect.log(`Running lint extension "${extension.id}" on ${matching.length} affected file(s)`);
    yield* withCiStepTiming(extension.timingStep, extension.run({ context, maybeFiles: Option.some(matching) }));
  });
}

function runAuditPhase<R>(phase: AuditPhase<R>, context: AuditContext): Effect.Effect<void, string, R> {
  return Effect.gen(function* () {
    const trigger = phase.trigger;
    if (trigger._tag === "Always") {
      yield* withCiStepTiming(phase.timingStep, phase.run({ context, matchedFiles: context.trackedFiles }));
      return;
    }
    if (trigger._tag === "OnAffectedFiles") {
      const matched = context.affectedFiles.filter(trigger.match);
      if (!context.isFullAudit && matched.length === 0) {
        yield* Effect.log(`Skipping audit phase "${phase.id}": no matching affected files`);
        return;
      }
      yield* withCiStepTiming(phase.timingStep, phase.run({ context, matchedFiles: matched }));
      return;
    }
    if (trigger._tag === "OnChangedFiles") {
      const matched = context.isFullAudit ? context.trackedFiles.filter(trigger.match) : context.changedFiles.filter(trigger.match);
      if (!context.isFullAudit && matched.length === 0) {
        yield* Effect.log(`Skipping audit phase "${phase.id}": no matching changed files`);
        return;
      }
      yield* withCiStepTiming(phase.timingStep, phase.run({ context, matchedFiles: matched }));
      return;
    }
    const candidates = trigger.candidates(context.trackedFiles);
    if (candidates.length === 0) {
      yield* Effect.log(`Skipping audit phase "${phase.id}": no candidate files found`);
      return;
    }
    const selected = context.selectAffected(candidates);
    if (selected._tag === "Affected" && selected.testFiles.length === 0) {
      yield* Effect.log(`Skipping audit phase "${phase.id}": none of the ${selected.total} candidate file(s) depends on a changed file`);
      return;
    }
    const matchedFiles = selected._tag === "Everything" ? candidates : selected.testFiles;
    yield* withCiStepTiming(phase.timingStep, phase.run({ context, matchedFiles }));
  });
}

/**
 * Runs a complete, extensible audit suite: target dispatch, single-pass `AuditContext` resolution, manifest/schema
 * validation, core library checks (in-process or delegated to the installed `jive-library` CLI), registered
 * `lintExtensions`, and registered `phases`, reporting all failures together via `runEvery`.
 */
export function runAuditSuite<A, I, R = never>(input: RunAuditInput<A, I, R>): Effect.Effect<void, string, AuditCoreModules | R> {
  return Effect.gen(function* () {
    const maybeTarget = yield* Effect.sync(() => environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
    if (Option.isSome(maybeTarget)) {
      const target = maybeTarget.value.trim();
      if (input.buildTargetMode._tag === "Custom") {
        const decision = yield* input.buildTargetMode.handle(target);
        if (decision === "handled") return;
      } else if (target !== BASE_PACKAGE_DIR) {
        const maybePlatform = findPlatformById(target);
        if (Option.isNone(maybePlatform)) {
          const valid = [BASE_PACKAGE_DIR, ...PLATFORMS.map((platform) => platform.id)].join(", ");
          return yield* Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected one of: ${valid}`);
        }
        if (input.baseAuditMode._tag === "DelegateToLibraryCli") {
          yield* runLibraryHookWithEnv({
            hook: "audit",
            extraEnv: input.forceFullAudit ? { [AUDIT_FULL_ENV]: "1" } : {},
          });
          return;
        }
        yield* withCiStepTiming(
          "audit:platform-artifact",
          Effect.gen(() => verifyPlatformArtifact(maybePlatform.value)),
        );
        return;
      }
    }

    const isDelegatedAudit = Option.isSome(yield* Effect.sync(() => environmentVariable(DELEGATED_AUDIT_ENV)));

    if (input.baseAuditMode._tag === "DelegateToLibraryCli") {
      // Manifest check runs before delegating so malformed manifests fail fast before spawning `jive-library`.
      if (Option.isSome(input.maybeManifest)) {
        const manifestConfig = input.maybeManifest.value;
        const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
        const manifestInput = { rootDir, schema: manifestConfig.schema, maybeJsonSchema: manifestConfig.maybeJsonSchema };
        yield* withCiStepTiming("audit:manifest", Effect.asVoid(auditPackageManifest(manifestInput, manifestConfig.validate)));
      }

      const needsContext = input.lintExtensions.length > 0 || input.phases.length > 0;
      const delegatedCheck = runLibraryHookWithEnv({
        hook: "audit",
        extraEnv: input.forceFullAudit ? { [AUDIT_FULL_ENV]: "1" } : {},
      });

      if (!needsContext) {
        yield* delegatedCheck;
        return;
      }

      const state = yield* resolveAuditState({
        forceFullAudit: input.forceFullAudit,
        globalInputMatchers: input.globalInputMatchers,
      });
      yield* runEvery([
        delegatedCheck,
        ...input.lintExtensions.map((extension) => runLintExtension(extension, state.context)),
        ...input.phases.map((phase) => runAuditPhase(phase, state.context)),
      ]);
      return;
    }

    const state = yield* resolveAuditState({
      forceFullAudit: input.forceFullAudit,
      globalInputMatchers: input.globalInputMatchers,
    });
    const sourceChecks = yield* libraryModules.SourceChecks;
    const manifestChecks: ReadonlyArray<Effect.Effect<void, string, AuditCoreModules | R>> =
      isDelegatedAudit || Option.isNone(input.maybeManifest)
        ? []
        : (() => {
            const manifestConfig = input.maybeManifest.value;
            return [
              withCiStepTiming(
                "audit:manifest",
                Effect.gen(function* () {
                  yield* auditPackageManifest(
                    {
                      rootDir: state.context.rootDir,
                      schema: manifestConfig.schema,
                      maybeJsonSchema: manifestConfig.maybeJsonSchema,
                    },
                    manifestConfig.validate,
                  );
                  yield* Effect.log(`Checked ${PACKAGE_JSON_FILE} and ${PACKAGE_SCHEMA_FILE}`);
                }),
              ),
            ];
          })();

    yield* runEvery([
      ...manifestChecks,
      withCiStepTiming(
        "audit:tsc",
        Effect.gen(() => typeCheck(state.context)),
      ),
      withCiStepTiming(
        "audit:test",
        Effect.gen(() => testChanges(state)),
      ),
      withCiStepTiming("audit:renovate", Effect.gen(checkRenovateConfig)),
      Effect.gen(() => sourceChecks.checkSource()),
      ...input.lintExtensions.map((extension) => runLintExtension(extension, state.context)),
      ...input.phases.map((phase) => runAuditPhase(phase, state.context)),
    ]);
  });
}

/**
 * Builds an abstract's `cicd audit` CLI command on top of `jive-abstract-library`'s shared audit engine,
 * automatically wiring `--all`, `JIVE_AUDIT_FULL=1`, change detection, manifest validation, core checks,
 * and the abstract's own lint extensions and audit phases (automatic CI command telemetry is temporarily
 * commented out pending `jive-sh/jive-abstract-organization#59`).
 */
export function defineAuditCommand<A, I, R = never, E = never>(input: DefineAuditCommandInput<A, I, R, E>): AuditCommand {
  const combinedLayer = Layer.mergeAll(layerLive, BunFileSystem.layer, input.layer);
  return command({
    description: input.description,
    flags: {
      all: flag.boolean({
        description: `Run every test, lint, format, type-check, and audit phase regardless of git diff (same as ${AUDIT_FULL_ENV}=1)`,
      }),
    },
    *run({ flags }): Effect.fn.Return<void, CliError> {
      const hook = runWithLayer(combinedLayer, function* () {
        yield* runAuditSuite({
          maybeManifest: input.maybeManifest,
          globalInputMatchers: input.globalInputMatchers,
          lintExtensions: input.lintExtensions,
          phases: input.phases,
          buildTargetMode: input.buildTargetMode,
          baseAuditMode: input.baseAuditMode,
          forceFullAudit: flags.all,
        });
      });
      // Temporarily disabled pending Convex DB read-budget / catalog caching work (jive-sh/jive-abstract-organization#59).
      // yield* withCiCommandTelemetry(
      //   {
      //     abstraction: input.abstraction,
      //     command: "audit",
      //     maybeEnvironment: environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME),
      //   },
      //   hook,
      // );
      yield* hook;
    },
  });
}
