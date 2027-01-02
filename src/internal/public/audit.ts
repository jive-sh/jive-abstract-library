import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Data, Effect, FileSystem, Layer, Option, Record, Result, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { basename, resolve } from "node:path";
import { LOCK_RETRY_BUDGET, retryWhileBrieflyLocked } from "../modules/os-platform/briefly-locked";
import { acquireUseCleanUp } from "../modules/os-platform/clean-up";
import { DELEGATED_AUDIT_ENV, MULTI_CALL_BINARY, OUTDIR, PACKAGE_JSON_FILE, PACKAGE_SCHEMA_FILE, WINDOWS_EXECUTABLE_SUFFIX } from "../common/constants";
import { runWithLayer } from "./cicd-command";
import { checkEnvironment, environmentVariable } from "../modules/os-platform/environment";
import { parseJson } from "../modules/package/json";
import { layerLive } from "../modules/layer";
import { BUILD_TARGET_ENV_VAR_NAME } from "./pipeline-context";
// import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME } from "./pipeline-context";
import { runEvery } from "./run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, cannotFollowLinks, readTsconfig, typeScriptCompiler } from "../modules/typescript/tsconfig";
import { checkLeftOutFiles } from "../commands/cicd/left-out-files";
import { checkRenovateConfig } from "../commands/cicd/renovate-config";
import { checkSingleCopies } from "../commands/cicd/single-copy-packages";
import { libraryModules, type LibraryModules } from "../modules";
import { platformBinaryFile } from "../modules/builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS, findPlatformById, type Platform } from "../modules/builder/interface";
import { SPAWN_PROCESS_DEFAULTS, type ProcessResult } from "../modules/os-platform/interface";
import { listCodeFiles } from "../modules/source-checks/code-files";
import { refuseRelaxedOptions } from "../modules/source-checks/strict-options";
import {
  AffectedFiles,
  listExistingPackageFiles,
  resolveAffectedFiles,
  selectCandidatesFromGraph,
  type PackageDependencyGraph,
} from "../modules/test-selection/affected-files";
import { DEFAULT_TARGET_ID, DEFAULT_UNIT_TARGET, type PlanResult } from "../modules/selection-plan/plan-types";
import { formatDecisionLines } from "../modules/selection-plan/report";
import { readGlobalToolingConfig } from "../modules/test-selection/impl";
import { ChangeImpact, TestSelection } from "../modules/test-selection/interface";
import { TEST_FILE, hasTestFile } from "../modules/test-selection/test-files";
import { withBuildCheckoutOutOfReach } from "./build-checkout";
import { withCiStepTiming } from "./ci-step-timing";
// import { withCiCommandTelemetry } from "./ci-telemetry";
import type { CliError } from "./cli/run";
import { command, flag, type BooleanFlag, type Command } from "./cli/tree";
import { runLibraryHookWithEnv } from "./library-hook";
import { auditPackageManifest, type PackageJsonSchemaSource, type PackageManifestValidator } from "./package-schema";
import { Baseline, EntryPoint, type RunnableUnit, type SelectionPlan, type UnitTarget } from "./selection";
import { AUDIT_BASE_ENV, AUDIT_FULL_ENV, ChangedFiles, findChangedFiles, isFullAuditRequested } from "./test-selection";

/** Files whose modification alone cannot affect TypeScript type-checking (e.g. documentation or Renovate config). */
const NON_TYPECHECK_FILE = /^(?:renovate\.json|.*\.md)$/i;

const SMOKE_TEST_TIMEOUT_MS = 30_000;
/** The start of the name of the folder the smoke test runs the compiled commands from; the rest is random. */
const SMOKE_FOLDER_PREFIX = "jive-smoke-";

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

/** Targets and runnable units registered by an abstract for compiler-resolved selection. */
export interface RegisteredUnits {
  readonly targets: ReadonlyArray<UnitTarget>;
  readonly units: ReadonlyArray<RunnableUnit>;
}

/** Callback registering custom targets and runnable units from the package's tracked files. */
export type RegisterUnits<R = never> = (trackedFiles: ReadonlyArray<string>) => Effect.Effect<RegisteredUnits, string, R>;

/**
 * Shared change-detection, compiler-resolved selection plan, scratch-directory, and timing context computed once per
 * audit run and inherited by every phase, custom build target handler, and lint extension across
 * `jive-abstract-library`, `jive-abstract-abstraction`, and downstream `jive-abstract-*` packages.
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
  /** Compiler-resolved selection plan across all registered targets and units. */
  readonly selection: SelectionPlan;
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
  /** Selects which of `candidateFiles` depend on the current change, delegating to `selection` for planned units. */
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
  /** Delegate target dispatch to a custom handler receiving `{ target, context }`; returning `"handled"` finishes early, `"continue"` runs source audit. */
  Custom: {
    readonly handle: (input: { readonly target: string; readonly context: AuditContext }) => Effect.Effect<"handled" | "continue", string>;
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

interface RunAuditInputBase<A, I, R = never> {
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

/** Configuration for executing an extensible audit suite via `runAuditSuite`. */
export type RunAuditInput<A, I, R = never> =
  | RunAuditInputBase<A, I, R>
  | (RunAuditInputBase<A, I, R> & {
      /** Registers custom targets and runnable units (defaults to ordinary test files on target `"base"`). */
      readonly registerUnits: RegisterUnits<R>;
    });

interface DefineAuditCommandInputBase<A, I, R = never, E = never> {
  /** Exact package name of the abstract owning this audit command (used on CI telemetry metrics). */
  readonly abstraction: string;
  /** Help text for the `cicd audit` subcommand. */
  readonly description: string;
  /** Additional Effect layer needed by custom `lintExtensions`, `phases`, or `registerUnits` (`Layer.empty` when none). */
  readonly layer: Layer.Layer<R, E, never>;
  readonly maybeManifest: Option.Option<AuditManifestConfig<A, I>>;
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
  readonly lintExtensions: ReadonlyArray<AuditLintExtension<R>>;
  readonly phases: ReadonlyArray<AuditPhase<R>>;
  readonly buildTargetMode: AuditBuildTargetMode;
  readonly baseAuditMode: BaseAuditMode;
}

/** Configuration for creating an abstract's `cicd audit` CLI command via `defineAuditCommand`. */
export type DefineAuditCommandInput<A, I, R = never, E = never> =
  | DefineAuditCommandInputBase<A, I, R, E>
  | (DefineAuditCommandInputBase<A, I, R, E> & {
      /** Registers custom targets and runnable units (defaults to ordinary test files on target `"base"`). */
      readonly registerUnits: RegisterUnits<R>;
    });

type AuditCoreModules =
  | LibraryModules.OSPlatform
  | LibraryModules.Git
  | LibraryModules.PipelineHistory
  | LibraryModules.TestSelection
  | LibraryModules.SourceChecks
  | LibraryModules.Builder
  | LibraryModules.SelectionPlan
  | FileSystem.FileSystem;

interface ResolvedAuditState {
  readonly context: AuditContext;
  readonly affected: AffectedFiles;
  readonly maybeGraph: Option.Option<PackageDependencyGraph>;
  readonly planResult: PlanResult;
}

type ResolveAuditContextInput<R = never> =
  | {
      readonly forceFullAudit: boolean;
      readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
    }
  | {
      readonly forceFullAudit: boolean;
      readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
      readonly registerUnits: RegisterUnits<R>;
    };

/**
 * Computes the shared `AuditContext` once for the current working directory, combining CI pipeline history or local
 * git baseline detection, structural `package.json`/`bun.lock` diffing, custom `globalInputMatchers`, lint-scoping
 * reverse dependencies, and the compiler-resolved `SelectionPlan`.
 */
export function resolveAuditContext<R = never>(
  input: ResolveAuditContextInput<R>,
): Effect.Effect<
  AuditContext,
  string,
  | LibraryModules.OSPlatform
  | LibraryModules.Git
  | LibraryModules.PipelineHistory
  | LibraryModules.TestSelection
  | LibraryModules.SelectionPlan
  | FileSystem.FileSystem
  | R
> {
  const maybeRegisterUnits = "registerUnits" in input ? Option.some(input.registerUnits) : Option.none<RegisterUnits<R>>();
  return Effect.map(
    resolveAuditState({
      forceFullAudit: input.forceFullAudit,
      globalInputMatchers: input.globalInputMatchers,
      maybeRegisterUnits,
    }),
    ({ context }) => context,
  );
}

const baselineFromChanged = (changed: ChangedFiles): Baseline => {
  if (changed._tag === "Unavailable") return Baseline.Missing({ reason: changed.reason });
  if (changed.runUrl.startsWith("local:")) {
    return Baseline.LocalBase({ commitSha: changed.commitSha, refName: changed.runUrl.slice("local:".length) });
  }
  return Baseline.PassedRun({ commitSha: changed.commitSha, runUrl: changed.runUrl });
};

function selectFromPlan(input: {
  readonly planResult: PlanResult;
  readonly affected: AffectedFiles;
  readonly maybeGraph: Option.Option<PackageDependencyGraph>;
  readonly candidateFiles: ReadonlyArray<string>;
}): TestSelection {
  const { planResult, affected, maybeGraph, candidateFiles } = input;
  if (Option.isSome(planResult.maybeFullRunReason)) {
    return TestSelection.Everything({ reason: planResult.maybeFullRunReason.value });
  }
  if (candidateFiles.length === 0) {
    return TestSelection.Affected({ testFiles: [], total: 0 });
  }
  const plannedRuns = new Map<string, boolean>();
  for (const targetPlan of planResult.plan.targets) {
    for (const decision of targetPlan.decisions) {
      const previous = Option.getOrElse(Option.fromUndefinedOr(plannedRuns.get(decision.unit.id)), () => false);
      plannedRuns.set(decision.unit.id, previous || decision._tag === "Run");
    }
  }
  const unknown = candidateFiles.filter((file) => !plannedRuns.has(file));
  if (unknown.length === 0) {
    return TestSelection.Affected({
      testFiles: candidateFiles.filter((file) => Option.contains(Option.fromUndefinedOr(plannedRuns.get(file)), true)),
      total: candidateFiles.length,
    });
  }
  const fallback = selectCandidatesFromGraph({ affected, maybeGraph, candidateFiles: unknown });
  if (fallback._tag === "Everything") return fallback;
  const fallbackSet = new Set(fallback.testFiles);
  return TestSelection.Affected({
    testFiles: candidateFiles.filter((file) => Option.contains(Option.fromUndefinedOr(plannedRuns.get(file)), true) || fallbackSet.has(file)),
    total: candidateFiles.length,
  });
}

function resolveAuditState<R = never>(input: {
  readonly forceFullAudit: boolean;
  readonly globalInputMatchers: ReadonlyArray<(path: string) => boolean>;
  readonly maybeRegisterUnits: Option.Option<RegisterUnits<R>>;
}): Effect.Effect<
  ResolvedAuditState,
  string,
  | LibraryModules.OSPlatform
  | LibraryModules.Git
  | LibraryModules.PipelineHistory
  | LibraryModules.TestSelection
  | LibraryModules.SelectionPlan
  | FileSystem.FileSystem
  | R
> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const osPlatform = yield* libraryModules.OSPlatform;
    const git = yield* libraryModules.Git;
    const selectionPlanService = yield* libraryModules.SelectionPlan;
    const rootDir = yield* osPlatform.getCurrentDirectory();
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

    const baseline = baselineFromChanged(changed);
    const headResult = yield* Effect.result(
      Effect.gen(() =>
        osPlatform.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "git",
          args: ["rev-parse", "HEAD"],
        }),
      ),
    );
    const candidateCommitSha = Result.isSuccess(headResult) && headResult.success.exitCode === 0 ? headResult.success.stdout.trim() : "";
    let workingTreeFiles: ReadonlyArray<string> = [];
    if (baseline._tag === "LocalBase") {
      const workingResult = yield* Effect.result(Effect.gen(() => git.listWorkingTreeChangesSince("HEAD")));
      if (Result.isSuccess(workingResult) && workingResult.success._tag === "Listed") {
        workingTreeFiles = workingResult.success.files;
      }
    }
    const candidate = { commitSha: candidateCommitSha, workingTreeFiles };

    const toolingResult = yield* Effect.result(Effect.gen(() => readGlobalToolingConfig(rootDir)));
    const preloads = toolingResult._tag === "Success" ? [...toolingResult.success.localPreloadFiles].map((file) => EntryPoint.Module({ file })) : [];
    const allTestFiles = trackedFiles.filter((file) => TEST_FILE.test(file));
    const defaultUnits: ReadonlyArray<RunnableUnit> = allTestFiles.map((file) => ({
      id: file,
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Module({ file }), ...preloads],
      extraDependencies: [],
    }));

    let targets: ReadonlyArray<UnitTarget> = [DEFAULT_UNIT_TARGET];
    let units: ReadonlyArray<RunnableUnit> = defaultUnits;
    if (Option.isSome(input.maybeRegisterUnits)) {
      const registered = yield* input.maybeRegisterUnits.value(trackedFiles);
      const hasBaseTarget = registered.targets.some((target) => target.id === DEFAULT_TARGET_ID);
      if (hasBaseTarget || allTestFiles.length === 0) {
        targets = registered.targets;
        units = registered.units;
      } else {
        targets = [DEFAULT_UNIT_TARGET, ...registered.targets];
        units = [...defaultUnits, ...registered.units];
      }
    }

    const planResult: PlanResult =
      changed._tag === "Compared" && impact._tag === "Scoped"
        ? yield* withCiStepTiming(
            "audit:select",
            Effect.gen(() =>
              selectionPlanService.plan({
                rootDir,
                candidateFiles: trackedFiles,
                // package.json and bun.lock are settled by their structural comparison: a version bump changes nothing, a dependency names its package.
                changedFiles: impact.dirtyFiles,
                baseline,
                candidate,
                readBaselineFile: (path) => Effect.gen(() => git.readFileAtCommit({ commit: changed.commitSha, path })),
                changedPackages: impact.dirtyPackages,
                targets,
                units,
              }),
            ),
          )
        : yield* selectionPlanService.plan({
            rootDir,
            candidateFiles: trackedFiles,
            changedFiles: [],
            baseline: Baseline.Missing({ reason: impact._tag === "Everything" ? impact.reason : changed._tag === "Unavailable" ? changed.reason : "" }),
            candidate,
            readBaselineFile: () => Effect.succeed(Option.none()),
            changedPackages: [],
            targets,
            units,
          });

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
      selection: planResult.plan,
      changedFiles,
      maybeAffectedFiles,
      affectedFiles,
      isFullAudit,
      maybeFullAuditReason,
      selectAffected: (candidateFiles) => selectFromPlan({ planResult, affected, maybeGraph, candidateFiles }),
      withScratchDir: <A, R2>(name: string, use: (dir: string) => Effect.Effect<A, string, R2>) => {
        const acquire = fsOp(fs.makeTempDirectory({ prefix: `jive-audit-${name}-` }));
        const release = (dir: string) => fsOp(fs.remove(dir, { recursive: true, force: true }));
        return Effect.acquireUseRelease(acquire, use, release);
      },
      withCiStepTiming,
    };

    return { context, affected, maybeGraph, planResult };
  });
}

/**
 * Verifies a platform leg's compiled package under `dist/<platform.id>/`, and when running on that platform's
 * native OS/arch, executes the compiled AOT binary to confirm it boots cleanly (plus `--version` and `--help`
 * for every `Cli` entrypoint). It runs copies of the binary from a temporary folder. On a GitHub Actions runner the
 * checkout, and every node_modules folder above it or above that folder, are out of reach meanwhile
 * (`withBuildCheckoutOutOfReach`), so a binary that reads a file from its build path fails here instead of on every
 * install. They stay in reach outside GitHub Actions (`findWhyCheckoutStaysInReach`). It then removes
 * that folder (on Windows after ending what still runs from it), trying again while Windows briefly locks it; a
 * lasting lock fails the audit after any command's own failure (`acquireUseCleanUp`).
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

/** Why the smoke test must not move the checkout out of the compiled commands' reach, when it must not. */
function findWhyCheckoutStaysInReach(): Option.Option<string> {
  if (!Option.contains(environmentVariable("GITHUB_ACTIONS"), "true")) {
    return Option.some("it is moved only on a GitHub Actions runner, since other programs may be using it, or a node_modules folder above it, on this machine");
  }
  return Option.none();
}

/** One run of a compiled binary in the smoke test, and what it must do to pass. */
interface SmokeRun {
  /** The run as typed: the command and its flag, or the binary's own name for the dispatcher. */
  readonly label: string;
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly passes: (result: ProcessResult) => boolean;
  /** Why a run that fails with the checkout in reach as well failed. */
  readonly describeFailure: (result: ProcessResult) => string;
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
  const artifact = `${OUTDIR}/${input.platform.id}/${input.binaryFile}`;
  // Read from the checkout, so before it is moved out of reach.
  const cliCommands = yield* builder.listCompletionCommands(input.rootDir);

  const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
    pipe(
      effect,
      Effect.mapError((e) => e.message),
    );
  const copyBinary = (path: string) =>
    Effect.gen(function* () {
      yield* fsOp(fs.copyFile(input.binaryPath, path));
      if (input.platform.os !== "win32") yield* fsOp(fs.chmod(path, 0o755));
    });

  yield* acquireUseCleanUp(
    fsOp(fs.makeTempDirectory({ prefix: SMOKE_FOLDER_PREFIX })),
    (smokeDir) =>
      Effect.gen(function* () {
        // Every run is of a copy outside the checkout: an install has the binary and nothing beside it.
        const dispatcherPath = resolve(smokeDir, input.binaryFile);
        yield* copyBinary(dispatcherPath);
        const expectedNotice = `Unknown ${input.packageName} command "${MULTI_CALL_BINARY}"`;
        const runs: Array<SmokeRun> = [
          {
            label: input.binaryFile,
            executable: dispatcherPath,
            args: [],
            passes: (result) => result.exitCode === 1 && outputOf(result).includes(expectedNotice),
            describeFailure: (result) =>
              `Native binary smoke-test failed for ${artifact}: expected exit 1 with "${expectedNotice}", got exit ${result.exitCode}${printedOutput(result)}`,
          },
        ];
        for (const cmd of cliCommands) {
          const cmdPath = resolve(smokeDir, input.platform.os === "win32" ? `${cmd}${WINDOWS_EXECUTABLE_SUFFIX}` : cmd);
          yield* copyBinary(cmdPath);
          for (const flagName of ["--version", "--help"] as const) {
            runs.push({
              label: `${cmd} ${flagName}`,
              executable: cmdPath,
              args: [flagName],
              passes: (result) => result.exitCode === 0 && result.stdout.trim().length > 0,
              describeFailure: (result) =>
                `Native binary smoke-test failed for "${cmd} ${flagName}" (${artifact}): exit ${result.exitCode}${printedOutput(result)}`,
            });
          }
        }

        const runOnce = (run: SmokeRun) =>
          Effect.gen(() =>
            osPlatform.spawnProcess({
              ...SPAWN_PROCESS_DEFAULTS,
              command: run.executable,
              args: run.args,
              maybeCwd: Option.some(smokeDir),
              maybeEnv: Option.some(env),
              maybeTimeoutMs: Option.some(SMOKE_TEST_TIMEOUT_MS),
            }),
          );
        const findFirstFailure = Effect.gen(function* () {
          for (const run of runs) {
            const result = yield* runOnce(run);
            if (!run.passes(result)) return Option.some({ run, result });
          }
          return Option.none<{ readonly run: SmokeRun; readonly result: ProcessResult }>();
        });

        const maybeWhyInReach = findWhyCheckoutStaysInReach();
        if (Option.isSome(maybeWhyInReach)) {
          yield* Effect.log(`Running the compiled commands with ${input.rootDir} still in their reach: ${maybeWhyInReach.value}`);
          const maybeFailure = yield* findFirstFailure;
          if (Option.isSome(maybeFailure)) return yield* Effect.fail(maybeFailure.value.run.describeFailure(maybeFailure.value.result));
          return;
        }

        const { maybeFailure, outOfReach } = yield* withBuildCheckoutOutOfReach({ checkout: input.rootDir, commandDir: smokeDir }, (outOfReach) =>
          Effect.map(findFirstFailure, (maybeFailure) => ({ maybeFailure, outOfReach })),
        );
        if (Option.isNone(maybeFailure)) return;
        const { run, result } = maybeFailure.value;
        // The checkout is back: a run that passes now failed only because it reads from the checkout.
        if (!run.passes(yield* runOnce(run))) return yield* Effect.fail(run.describeFailure(result));
        const looked = pathsNamedIn({ output: outputOf(result), folders: outOfReach.paths });
        return yield* Effect.fail(
          `"${run.label}" (${artifact}) fails when ${input.rootDir} and the node_modules folders above it are out of its reach, and passes` +
            ` when they are back: it reads a file from where it was built, which no install has.` +
            (looked.length > 0 ? ` It looked for ${looked.join(", ")}.` : " Its output doesn't say what it looked for.") +
            ` Find the code that reads it (often a dependency reading its own files through __dirname, which the compile fixes to the` +
            ` build machine's path), and import the file so the compile embeds it, or load that code only when a command needs it.` +
            printedOutput(result),
        );
      }),
    (smokeDir) =>
      Effect.gen(function* () {
        if (input.platform.os === "win32") yield* endProcessesRunningFrom(smokeDir);
        yield* retryWhileBrieflyLocked({
          operation: fs.remove(smokeDir, { recursive: true, force: true }),
          describe: (reason) => `Cannot remove ${smokeDir}, the folder the compiled commands ran from: ${reason}`,
          budget: LOCK_RETRY_BUDGET,
        });
      }),
  );

  yield* Effect.log(`Native binary smoke-test passed for ${artifact} (${cliCommands.length === 0 ? "dispatcher verified" : cliCommands.join(", ")})`);
}

/**
 * Ends every process still running a program from `folder`, the copies the smoke test ran and whatever they started
 * from themselves, and waits for each to exit: Windows deletes no program a process runs. Windows only, through
 * PowerShell, which every Windows has; a process running another program with `folder` as its working directory is not
 * found, and the removal after this names the folder if it stays locked.
 */
function* endProcessesRunningFrom(folder: string): EffectGen<void, never, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  // Matched by the folder's own name, which is random: the temporary folder's path may be written in short 8.3 form,
  // where a process's program path never is.
  const script = [
    "$running = @(Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -like ('*\\' + $env:JIVE_SMOKE_FOLDER + '\\*') })",
    "$running | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "$running | ForEach-Object { Wait-Process -Id $_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }",
    "$running | ForEach-Object { '' + $_.ProcessId + ' ' + $_.ExecutablePath }",
  ].join("\n");
  const ended = yield* Effect.result(
    Effect.gen(() =>
      osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "powershell",
        args: ["-NoProfile", "-NonInteractive", "-Command", script],
        maybeEnv: Option.some({ ...auditSubprocessEnvironment(), JIVE_SMOKE_FOLDER: basename(folder) }),
        maybeTimeoutMs: Option.some(SMOKE_TEST_TIMEOUT_MS),
      }),
    ),
  );
  if (Result.isFailure(ended) || ended.success.exitCode !== 0) {
    const why = Result.isFailure(ended) ? ended.failure : `exit ${ended.success.exitCode}${printedOutput(ended.success)}`;
    yield* Effect.logWarning(`Cannot end the processes still running from ${folder}: ${why}`);
    return;
  }
  const lines = ended.success.stdout.trim();
  if (lines.length > 0) yield* Effect.log(`Ended the processes still running from ${folder}:\n${lines}`);
}

function outputOf(result: ProcessResult): string {
  return [result.stdout, result.stderr].join("\n").trim();
}

function printedOutput(result: ProcessResult): string {
  const output = outputOf(result);
  return output.length > 0 ? `:\n${output}` : " (no output)";
}

/** The paths at or under one of `folders` that `output` names, each once. */
function pathsNamedIn(input: { readonly output: string; readonly folders: ReadonlyArray<string> }): ReadonlyArray<string> {
  const pathEnd = `\\s'"\`:,)`;
  const named = input.folders.flatMap((folder) =>
    Array.from(input.output.matchAll(new RegExp(`${escapeRegExp(folder)}(?:[\\\\/][^${pathEnd}]*)?(?=[${pathEnd}]|$)`, "g")), (match) => match[0]),
  );
  return [...new Set(named)];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
  const strictness = Effect.gen(() => refuseRelaxedOptions({ rootDir: context.rootDir, tsconfig: resolve(context.rootDir, TSCONFIG_FILE) }));
  yield* runEvery([included, ...(Option.isSome(maybeTsconfig) ? [strictness, Effect.gen(checkLeftOutFiles)] : [])]);
}

function* testChanges(state: ResolvedAuditState): EffectGen<void, string, AuditCoreModules> {
  const { context, affected, planResult } = state;
  if (!(yield* hasTestFile(context.rootDir))) {
    const code = yield* listCodeFiles({ rootDir: context.rootDir, trackedFiles: context.trackedFiles });
    if (code.length > 0) {
      const shown = code.slice(0, 3).join(", ");
      return yield* Effect.fail(
        `The package has code and no test file: add tests beside what they test, in files named *.test.ts, which bun test runs. Its code is ${code.length} file(s), such as ${shown}`,
      );
    }
    yield* Effect.log("Nothing to test: the package has no code");
    return;
  }
  if (affected._tag === "Scoped") {
    for (const note of affected.notes) yield* Effect.log(note);
  }
  const allTestFiles = context.trackedFiles.filter((file) => TEST_FILE.test(file));
  const testFileSet = new Set(allTestFiles);
  let filesToRun: ReadonlyArray<string>;
  if (Option.isSome(planResult.maybeFullRunReason)) {
    yield* Effect.log(`Running every test file: ${planResult.maybeFullRunReason.value}`);
    filesToRun = allTestFiles;
  } else {
    const maybeBaseTarget = Arr.findFirst(context.selection.targets, ({ target }) => target.id === DEFAULT_TARGET_ID);
    const baseDecisions = Option.match(maybeBaseTarget, {
      onNone: () => [],
      onSome: ({ decisions }) => decisions.filter((decision) => testFileSet.has(decision.unit.id)),
    });
    const runDecisions = baseDecisions.filter((decision) => decision._tag === "Run");
    filesToRun = runDecisions.map((decision) => decision.unit.id);
    if (filesToRun.length === 0) {
      yield* Effect.log(`None of the ${allTestFiles.length} test files depends on a changed file, so no test runs`);
      return;
    }
    const reasonLines = formatDecisionLines({ plan: context.selection, decisions: runDecisions });
    yield* Effect.log(`Running ${filesToRun.length} of ${allTestFiles.length} test files:\n${reasonLines.join("\n")}`);
    const selectedSet = new Set(filesToRun);
    const skipped = allTestFiles.filter((file) => !selectedSet.has(file));
    if (skipped.length > 0) {
      yield* Effect.log(`Skipped ${skipped.length} unaffected test file(s): ${skipped.join(", ")}`);
    }
  }
  // Passing explicit non-ignored test paths even on full audit prevents `bun test` from scanning compiled `.test.js` files under `dist/`.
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
    const maybeRegisterUnits = "registerUnits" in input ? Option.some(input.registerUnits) : Option.none<RegisterUnits<R>>();
    let maybeResolvedState = Option.none<ResolvedAuditState>();
    const getAuditState = (): Effect.Effect<ResolvedAuditState, string, AuditCoreModules | R> =>
      Effect.gen(function* () {
        if (Option.isSome(maybeResolvedState)) return maybeResolvedState.value;
        const resolved = yield* resolveAuditState({
          forceFullAudit: input.forceFullAudit,
          globalInputMatchers: input.globalInputMatchers,
          maybeRegisterUnits,
        });
        maybeResolvedState = Option.some(resolved);
        return resolved;
      });

    const maybeTarget = yield* Effect.sync(() => environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
    if (Option.isSome(maybeTarget)) {
      const target = maybeTarget.value.trim();
      if (input.buildTargetMode._tag === "Custom") {
        const state = yield* getAuditState();
        const decision = yield* input.buildTargetMode.handle({ target, context: state.context });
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

      const needsContext = input.lintExtensions.length > 0 || input.phases.length > 0 || Option.isSome(maybeRegisterUnits);
      const delegatedCheck = runLibraryHookWithEnv({
        hook: "audit",
        extraEnv: input.forceFullAudit ? { [AUDIT_FULL_ENV]: "1" } : {},
      });

      if (!needsContext) {
        yield* delegatedCheck;
        return;
      }

      const state = yield* getAuditState();
      yield* runEvery([
        delegatedCheck,
        ...input.lintExtensions.map((extension) => runLintExtension(extension, state.context)),
        ...input.phases.map((phase) => runAuditPhase(phase, state.context)),
      ]);
      return;
    }

    const state = yield* getAuditState();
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
      withCiStepTiming("audit:single-copies", Effect.gen(checkSingleCopies)),
      Effect.gen(() => sourceChecks.checkSource()),
      ...input.lintExtensions.map((extension) => runLintExtension(extension, state.context)),
      ...input.phases.map((phase) => runAuditPhase(phase, state.context)),
    ]);
  });
}

/**
 * Builds an abstract's `cicd audit` CLI command on top of `jive-abstract-library`'s shared audit engine,
 * automatically wiring `--all`, `JIVE_AUDIT_FULL=1`, change detection, manifest validation, core checks,
 * and the abstract's own lint extensions and audit phases (automatic CI command telemetry remains commented
 * out until `jive-sh/jive-abstract-library#27` re-enablement after `jive-sh/jive-abstract-organization#64`;
 * once re-enabled, `withCiCommandTelemetry` spools per job per `jive-sh/jive-abstract-organization#59`).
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
        const baseInput = {
          maybeManifest: input.maybeManifest,
          globalInputMatchers: input.globalInputMatchers,
          lintExtensions: input.lintExtensions,
          phases: input.phases,
          buildTargetMode: input.buildTargetMode,
          baseAuditMode: input.baseAuditMode,
          forceFullAudit: flags.all,
        };
        yield* runAuditSuite("registerUnits" in input ? { ...baseInput, registerUnits: input.registerUnits } : baseInput);
      });
      // Kept disabled until jive-sh/jive-abstract-library#27 re-enablement after jive-sh/jive-abstract-organization#64 lands
      // (withCiCommandTelemetry now spools per-job JSONL for a single end-of-job flush per jive-sh/jive-abstract-organization#59).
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
