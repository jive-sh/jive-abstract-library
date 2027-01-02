/**
 * The public surface of this abstract.
 *
 * What lives here: the shape a package.json must have to be built by this abstract, the release helpers a
 * package's own deploy script may need, the dev server, daemon registration, upgrades, and the pieces every
 * other abstract builds its own CLI from: `makeCicdCommandFactory` (the six hooks' input reading, output printing
 * and exit handling), `defineBuildCommand` (this package's build, with the abstract's own step before the local
 * install), `runLibraryHook` (one of this package's own hooks, run as a step of that abstract's),
 * `makeJivePackageJsonSchema` (the fields every Jive package has, plus that abstract's own block),
 * `discoverLibrarySchema` and `resolveCopyEntries` (the `library` block narrowed to a package's files, and the build's
 * check of `jive.library.copy`, each taking the paths the extending abstract's own build writes) and `loadPackageJson`. An abstract imports these rather than restating them. A package's own modules run host
 * processes through `OSPlatform`, and a CLI built with `Cli` logs through `Cli.terminalLogger`.
 */

export { ensureNpm, planNpmRelease, publishPackage, releaseDistTag, releaseVersion, type ReleaseTarget } from "./internal/public/release";
export { PREVIEW_BRANCH_TAG_PREFIX, branchPreviewIdentifier, previewBranchTag } from "./internal/public/preview-branch";
export type { PlanReleaseInput } from "./internal/modules/npm/interface";

export {
  CicdSchema,
  GENERATED_PACKAGE_JSON_FIELDS,
  JivePackageConfig,
  LATEST_ENVIRONMENT,
  LOCAL_ENVIRONMENT,
  LibrarySchema,
  PREVIEW_ENVIRONMENT,
  PackageJsonSchema,
  REQUIRED_SCRIPTS,
  RESERVED_ENVIRONMENTS,
  isEnvironment,
  makeJivePackageJsonSchema,
  makeLibrarySchema,
  makePackageJsonSchema,
  type CicdConfig,
  type LibraryConfig,
  type LibrarySchemaInput,
  type PackageJson,
} from "./internal/public/manifest";

export { loadPackageJson, loadPackageJsonIn, type LoadPackageJsonInput } from "./internal/public/package-json";
export {
  DELEGATED_AUDIT_ENV,
  PACKAGE_SCHEMA_FILE,
  PACKAGE_SCHEMA_REF,
  auditPackageManifest,
  buildPackageManifest,
  renderPackageSchema,
  verifyPackageSchema,
  writePackageSchema,
  type PackageJsonSchemaInput,
  type PackageJsonSchemaSource,
  type PackageManifestCheckInput,
  type PackageManifestValidator,
} from "./internal/public/package-schema";
export { isPlatformTarget } from "./internal/modules/builder/interface";

export { BuildPlan, BuildPlanTask, PlanOrdering, RunsOn } from "./internal/public/build-plan";
export { DeployPlan, UnifiedDeployPlan, UnifiedDeployPlanTask } from "./internal/public/deploy-plan";

export { makeCicdCommandFactory, type CicdCommand, type CicdCommandFactory, type CicdCommandFactoryOptions } from "./internal/public/cicd-command";
export { readOptionalPipelineContext, type PipelineContext } from "./internal/public/pipeline-context";

export { runLibraryHook, runLibraryHookWithEnv, type LibraryHook } from "./internal/public/library-hook";
export {
  AuditBuildTargetMode,
  AuditPhaseTrigger,
  BaseAuditMode,
  defineAuditCommand,
  resolveAuditContext,
  runAuditSuite,
  verifyPlatformArtifact,
  type AuditCommand,
  type AuditCommandFlags,
  type AuditContext,
  type AuditLintExtension,
  type AuditManifestConfig,
  type AuditPhase,
  type DefineAuditCommandInput,
  type RegisterUnits,
  type RegisteredUnits,
  type RunAuditInput,
} from "./internal/public/audit";
export {
  Baseline,
  ChangeKind,
  EntryPoint,
  InputChange,
  SelectionReason,
  UnitDecision,
  type DeclarationChange,
  type DeclarationId,
  type RunnableUnit,
  type SelectionCandidate,
  type SelectionPlan,
  type SelectionTargetPlan,
  type UnitTarget,
} from "./internal/public/selection";
export { defineBuildCommand, type DefineBuildCommandInput, type FinishBaseInput } from "./internal/public/build";
export { CI_STEP_TIMINGS_ENV, recordCiStepTiming, withCiStepTiming, type CiStepOutcome, type CiStepTiming } from "./internal/public/ci-step-timing";
export {
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  CI_TELEMETRY_SPOOL_FILE_ENV,
  DEFAULT_CI_TELEMETRY_TIMEOUT_MS,
  TELEMETRY_ACTION,
  TELEMETRY_NAMESPACE,
  TELEMETRY_RESOURCE_TARGET,
  UNKNOWN_ABSTRACTION,
  buildCiCommandTelemetryPayload,
  buildCiTelemetryBatchFromSpool,
  buildCiTelemetryCliCommand,
  buildCiTelemetryCliEnv,
  classifyCiRefCategory,
  emitCiCommandTelemetry,
  flushCiCommandTelemetry,
  isCiEnvironment,
  normalizeCiAbstraction,
  normalizeCiEventName,
  normalizeCiStepName,
  parseCiStepTimings,
  parseCiTelemetrySpool,
  redactCiTelemetryText,
  resolveCiJob,
  resolveCiOrganization,
  resolveCiRepository,
  resolveCiTelemetrySpoolFile,
  runCiTelemetryCli,
  spoolCiCommandTelemetry,
  withCiCommandTelemetry,
  type BuildCiCommandTelemetryPayloadInput,
  type CiCommandTelemetryEmitOptions,
  type CiCommandTelemetryFlushOptions,
  type CiCommandTelemetryInput,
  type CiCommandTelemetryRecord,
  type CiCommandTelemetrySpoolOptions,
  type CiEventCategory,
  type CiIngestBatchInput,
  type CiMetricBatchItem,
  type CiMetricKind,
  type CiMetricSample,
  type CiRefCategory,
  type CiSpooledMetricSample,
  type CiStepTimingEntry,
  type CiTelemetryCliRequest,
  type CiTelemetryCliResponse,
  type CiTelemetryCliRunner,
  type EmitCiCommandTelemetryResult,
  type FlushCiCommandTelemetryResult,
  type SpoolCiCommandTelemetryResult,
  type TrackedCiJob,
} from "./internal/public/ci-telemetry";

export { discoverDaemonNames, packageRootDir } from "./internal/public/daemons";

export {
  RESERVED_COPY_PATHS,
  listCopyableEntries,
  listCopyablePaths,
  resolveCopyEntries,
  type CheckCopyInput,
  type CopyEntry,
  type CopyKind,
  type CopyablePathsInput,
} from "./internal/public/copy";

export {
  discoverLibrarySchema,
  genPackageJsonSchema,
  runDevServer,
  type DiscoverLibrarySchemaInput,
  type DevServerConfig,
  type PackageJsonSchemaGenerator,
} from "./internal/public/dev-server";

export { daemonStatuses, exitWhenUninstalled, repairDaemonRecords } from "./internal/public/daemon";

export { upgrade, type UpgradeOptions } from "./internal/public/upgrade";
export { autoUpgrade } from "./internal/public/auto-upgrade";

export { DAEMON_ID_PREFIX } from "./internal/common/constants";
export type { DaemonRegistration, DaemonStatus, DaemonUnitKind } from "./internal/modules/daemon/interface";

export * as Cli from "./internal/public/cli";

export { currentEnvironment } from "./internal/modules/os-platform/environment";
export {
  OSPlatform,
  OSPlatformImpl,
  SPAWN_PROCESS_DEFAULTS,
  type IOSPlatform,
  type ProcessResult,
  type ProcessStdio,
  type SpawnProcessInput,
  type SpawnProcessSettings,
} from "./internal/public/os-platform";

export {
  AUDIT_BASE_ENV,
  AUDIT_FULL_ENV,
  AffectedFiles,
  ChangeImpact,
  ChangedFiles,
  ChangesSince,
  DependencyDiffResult,
  EVERY_TEST_INPUT,
  GLOBAL_TOOLCHAIN_PACKAGES,
  Git,
  GitHubActionsPipelineHistoryImpl,
  GitImpl,
  LastPassedRun,
  LocalBaseCommit,
  PACKAGE_JSON_DEPENDENCY_FIELDS,
  PACKAGE_JSON_METADATA_FIELDS,
  PipelineHistory,
  TEST_FILE,
  TestSelection,
  TestSelectionImpl,
  TestSelector,
  barePackageName,
  diffBunLock,
  diffPackageJson,
  expandTypePackageNames,
  findChangedFiles,
  isFullAuditRequested,
  isGlobalToolchainPackage,
  type IGit,
  type IPipelineHistory,
  type ITestSelection,
  type Remote,
} from "./internal/public/test-selection";
export { findConvexScanProblems, printFinding, type Finding } from "./internal/public/convex-scans";
