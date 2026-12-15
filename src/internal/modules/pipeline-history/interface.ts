import { Data } from "effect";
import type { EffectGen } from "effective-modules";

/** The last run of this pipeline that passed on the branch this run builds, from the CI provider's run history. */
export type LastPassedRun = Data.TaggedEnum<{
  /** `commitSha` is the commit that run built and tested; `url` is the run's page. */
  Found: { readonly commitSha: string; readonly url: string };
  /** `reason` says why there is none to compare with: no run has passed yet, a pull request run, the API refusing. */
  NotFound: { readonly reason: string };
}>;
export const LastPassedRun = Data.taggedEnum<LastPassedRun>();

export interface IPipelineHistory {
  /**
   * The last run of this run's own pipeline that passed on the branch it builds, read from the run history of the CI
   * provider this process runs in. Only push runs count, since only they build the branch's own commit (a pull request
   * run builds a merge commit), and only a push or manual run of a branch looks one up. Every failure is reported as
   * not found, with its reason, since the caller then tests everything.
   */
  findLastPassedRun(): EffectGen<LastPassedRun>;
}
