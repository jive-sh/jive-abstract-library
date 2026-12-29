import { Data, Effect } from "effect";
import type { EffectGen } from "effective-modules";
import { libraryModules, type LibraryModules } from "../modules";

/**
 * Shared change-detection and incremental test-selection building blocks, exported so extending abstracts
 * (such as `jive-abstract-app-expo`) reuse this package's pipeline history, git diff and dependency graph
 * instead of reimplementing them.
 */

export const Git = libraryModules.Git;
export { GitImpl } from "../modules/git/impl";
export { ChangesSince, type IGit, type Remote } from "../modules/git/interface";

export const PipelineHistory = libraryModules.PipelineHistory;
export { GitHubActionsPipelineHistoryImpl } from "../modules/pipeline-history/impl";
export { LastPassedRun, type IPipelineHistory } from "../modules/pipeline-history/interface";

export const TestSelector = libraryModules.TestSelection;
export { EVERY_TEST_INPUT, TestSelectionImpl } from "../modules/test-selection/impl";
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

/** What changed since the newest passed pipeline run for this branch or pull request base branch, if one can be compared. */
export type ChangedFiles = Data.TaggedEnum<{
  Compared: { readonly commitSha: string; readonly runUrl: string; readonly files: ReadonlyArray<string> };
  Unavailable: { readonly reason: string };
}>;
export const ChangedFiles = Data.taggedEnum<ChangedFiles>();

/**
 * Finds the files changed since the last passed pipeline run on the current branch (push/manual) or target base branch
 * (pull request), logging the baseline and changed files. Returns `Unavailable` when no baseline can be fetched so the
 * caller can fall back conservatively to running every check.
 */
export function* findChangedFiles(): EffectGen<ChangedFiles, string, LibraryModules.PipelineHistory | LibraryModules.Git> {
  const lastPassedRun = yield* (yield* libraryModules.PipelineHistory).findLastPassedRun();
  if (lastPassedRun._tag === "NotFound") {
    return ChangedFiles.Unavailable({ reason: `there is no passed run to compare with: ${lastPassedRun.reason}` });
  }
  const { commitSha, url } = lastPassedRun;
  const changes = yield* (yield* libraryModules.Git).listFilesChangedSince(commitSha);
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
