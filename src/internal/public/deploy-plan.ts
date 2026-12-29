import { Schema } from "effect";
import { PlanOrdering, RunsOn } from "./build-plan";

const HttpUrl = Schema.String.check(
  Schema.makeFilter((url: string) =>
    URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol) && !/\s/.test(url) ? true : `"${url}" is not an absolute HTTP(S) URL`,
  ),
);

/**
 * What the legacy per-environment `jive:cicd:deploy:plan` hook prints when `JIVE_DEPLOY_ENVIRONMENT` is set:
 * whether this run has anything to deploy there and, when it does, the URL the deployment will be reachable at.
 *
 * Exported so every abstract prints the same shape the pipeline validates.
 */
export const DeployPlan = Schema.Union([Schema.Struct({ deploy: Schema.Literal(false) }), Schema.Struct({ deploy: Schema.Literal(true), url: HttpUrl })]);
export type DeployPlan = typeof DeployPlan.Type;

/** One deploy task in unified `jive:cicd:deploy:plan` stdout (`CICD_API.md`). */
export const UnifiedDeployPlanTask = Schema.Struct({
  name: Schema.NonEmptyString,
  environment: Schema.NonEmptyString,
  url: HttpUrl,
  runsOn: RunsOn,
  requiredSecrets: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
});
export type UnifiedDeployPlanTask = typeof UnifiedDeployPlanTask.Type;

/**
 * What unified `jive:cicd:deploy:plan` prints on stdout (with `JIVE_DEPLOY_ENVIRONMENT` unset): every
 * deployment this run should execute, each with its runner and required secrets, and whether they run in
 * parallel or sequentially.
 */
export const UnifiedDeployPlan = Schema.Struct({
  tasks: Schema.Array(UnifiedDeployPlanTask),
  ordering: PlanOrdering,
});
export type UnifiedDeployPlan = typeof UnifiedDeployPlan.Type;
