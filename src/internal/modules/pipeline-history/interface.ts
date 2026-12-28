import { Data } from "effect";
import type { EffectGen } from "effective-modules";

/** The last run of this pipeline that passed on the branch this run builds or targets, from the CI provider's run history. */
export type LastPassedRun = Data.TaggedEnum<{
  /** `commitSha` is the commit that run built and tested; `url` is the run's page. */
  Found: { readonly commitSha: string; readonly url: string };
  /** `reason` says why there is none to compare with: no run has passed yet, an unsupported event, the API refusing. */
  NotFound: { readonly reason: string };
}>;
export const LastPassedRun = Data.taggedEnum<LastPassedRun>();

export interface IPipelineHistory {
  /**
   * The last run of this run's own pipeline that passed on the branch it builds or targets, read from the run history
   * of the CI provider this process runs in. Push and manual runs compare against the newest passed push run on their
   * own branch (`GITHUB_REF_NAME`). Pull request runs compare against the newest passed push run on the PR's base
   * branch (`GITHUB_BASE_REF`), since a pull request checkout is the merge of the PR onto that base branch and only
   * base-branch push commits are guaranteed reachable in origin (including for fork PRs). Every failure is reported as
   * not found, with its reason, since the caller then tests everything.
   */
  findLastPassedRun(): EffectGen<LastPassedRun>;
}
