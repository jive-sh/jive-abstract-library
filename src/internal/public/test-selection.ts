import { Data, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import { environmentVariable } from "../modules/os-platform/environment";
import { libraryModules, type LibraryModules } from "../modules";

/**
 * Shared change-detection and incremental test-selection building blocks, exported so extending abstracts
 * (such as `jive-abstract-abstraction`, `jive-abstract-connector`, and `jive-abstract-app-expo`) reuse this
 * package's pipeline history, local git diff, structural manifest/lockfile diffing, and dependency graph
 * instead of reimplementing them.
 */

/** Set to `"1"` or `"true"` (or pass `--all` to `cicd audit`) to bypass affected-file scoping and run every check. */
export const AUDIT_FULL_ENV = "JIVE_AUDIT_FULL";
/** Optional git ref or commit SHA used as the local audit comparison baseline outside GitHub Actions. */
export const AUDIT_BASE_ENV = "JIVE_AUDIT_BASE";

/** Whether `JIVE_AUDIT_FULL` explicitly requests a full (unscoped) audit run. */
export function isFullAuditRequested(): boolean {
  return Option.exists(environmentVariable(AUDIT_FULL_ENV), (value) => {
    const normalized = value.trim().toLowerCase();
    return normalized === "1" || normalized === "true";
  });
}

export const Git = libraryModules.Git;
export { GitImpl } from "../modules/git/impl";
export { ChangesSince, LocalBaseCommit, type IGit, type Remote } from "../modules/git/interface";

export const PipelineHistory = libraryModules.PipelineHistory;
export { GitHubActionsPipelineHistoryImpl } from "../modules/pipeline-history/impl";
export { LastPassedRun, type IPipelineHistory } from "../modules/pipeline-history/interface";

export const TestSelector = libraryModules.TestSelection;
export { EVERY_TEST_INPUT, TestSelectionImpl } from "../modules/test-selection/impl";
export { AffectedFiles } from "../modules/test-selection/affected-files";
export { ChangeImpact, TestSelection, type ITestSelection } from "../modules/test-selection/interface";
export {
  DependencyDiffResult,
  GLOBAL_TOOLCHAIN_PACKAGES,
  PACKAGE_JSON_DEPENDENCY_FIELDS,
  PACKAGE_JSON_METADATA_FIELDS,
  barePackageName,
  diffBunLock,
  diffPackageJson,
  expandTypePackageNames,
  isGlobalToolchainPackage,
} from "../modules/test-selection/dependency-diff";
export { TEST_FILE } from "../modules/test-selection/test-files";

/** What changed since the newest passed pipeline run (CI) or local base branch (local dev), if one can be compared. */
export type ChangedFiles = Data.TaggedEnum<{
  Compared: { readonly commitSha: string; readonly runUrl: string; readonly files: ReadonlyArray<string> };
  Unavailable: { readonly reason: string };
}>;
export const ChangedFiles = Data.taggedEnum<ChangedFiles>();

/**
 * Finds the files changed since the last passed pipeline run on GitHub Actions, or locally against the merge-base
 * with `JIVE_AUDIT_BASE` / `origin/main` / `origin/master` (including staged, unstaged, and untracked files).
 * Returns `Unavailable` when `JIVE_AUDIT_FULL=1` is set or when no baseline can be resolved so the caller falls
 * back conservatively to running every check.
 */
export function* findChangedFiles(): EffectGen<ChangedFiles, string, LibraryModules.PipelineHistory | LibraryModules.Git> {
  if (isFullAuditRequested()) {
    return ChangedFiles.Unavailable({ reason: `${AUDIT_FULL_ENV} is set` });
  }
  const git = yield* libraryModules.Git;
  const lastPassedRun = yield* (yield* libraryModules.PipelineHistory).findLastPassedRun();
  if (lastPassedRun._tag === "Found") {
    const { commitSha, url } = lastPassedRun;
    const changes = yield* git.listFilesChangedSince(commitSha);
    if (changes._tag === "CommitUnavailable") {
      yield* Effect.logWarning(changes.reason);
      return ChangedFiles.Unavailable({ reason: `${commitSha}, which the last passed run ${url} tested, can't be fetched` });
    }
    const changedFiles = changes.files;
    yield* Effect.log(
      `${changedFiles.length} file(s) changed since ${commitSha}, which the last passed run ${url} tested` +
        (changedFiles.length > 0 ? `:\n  ${changedFiles.join("\n  ")}` : ""),
    );
    return ChangedFiles.Compared({ commitSha, runUrl: url, files: changedFiles });
  }

  const isNotGitHubActions = lastPassedRun.reason === "this is not a GitHub Actions run" || !Option.contains(environmentVariable("GITHUB_ACTIONS"), "true");
  if (!isNotGitHubActions) {
    return ChangedFiles.Unavailable({ reason: `there is no passed run to compare with: ${lastPassedRun.reason}` });
  }

  const localBase = yield* git.findLocalBaseCommit({ maybeExplicitBase: environmentVariable(AUDIT_BASE_ENV) });
  if (localBase._tag === "NotFound") {
    return ChangedFiles.Unavailable({ reason: `there is no passed run to compare with: ${lastPassedRun.reason} (${localBase.reason})` });
  }
  const { commitSha, refName } = localBase;
  const localChanges = yield* git.listWorkingTreeChangesSince(commitSha);
  if (localChanges._tag === "CommitUnavailable") {
    yield* Effect.logWarning(localChanges.reason);
    return ChangedFiles.Unavailable({ reason: `${commitSha} (${refName}) is not available locally` });
  }
  const changedFiles = localChanges.files;
  yield* Effect.log(
    `${changedFiles.length} file(s) changed locally since ${commitSha} (${refName})` + (changedFiles.length > 0 ? `:\n  ${changedFiles.join("\n  ")}` : ""),
  );
  return ChangedFiles.Compared({ commitSha, runUrl: `local:${refName}`, files: changedFiles });
}
