import { Option, Schema } from "effect";

const ARTIFACT_UNSAFE_PATTERN = /[/\\:"<>|*?\s]/;

const RunsOnLabels = Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.NonEmptyString)]);

const RunnerGroup = Schema.Struct({
  group: Schema.optionalKey(Schema.NonEmptyString),
  labels: Schema.optionalKey(RunsOnLabels),
}).check(
  Schema.makeFilter((value) =>
    Option.isSome(Option.fromUndefinedOr(value.group)) || Option.isSome(Option.fromUndefinedOr(value.labels))
      ? true
      : "runsOn object must specify at least one of group or labels",
  ),
);

/** Runner selector matching GitHub Actions `runs-on`: a non-empty label, non-empty label array, or `{ group, labels }`. */
export const RunsOn = Schema.Union([RunsOnLabels, RunnerGroup]);
export type RunsOn = typeof RunsOn.Type;

/** Concurrency mode for matrix build or deploy plans (`"parallel"` or `"sequential"`). */
export const PlanOrdering = Schema.Literals(["parallel", "sequential"]);
export type PlanOrdering = typeof PlanOrdering.Type;

const BuildTaskId = Schema.NonEmptyString.check(
  Schema.makeFilter((id: string) =>
    ARTIFACT_UNSAFE_PATTERN.test(id) ? `build task id "${id}" must not contain whitespace or artifact-unsafe characters (/ \\ : " < > | * ?)` : true,
  ),
);

const RequiredSecrets = Schema.optionalKey(Schema.Array(Schema.NonEmptyString));

/** One matrix leg in `jive:cicd:build:plan` stdout. */
export const BuildPlanTask = Schema.Struct({
  id: BuildTaskId,
  runsOn: RunsOn,
  requiredSecrets: RequiredSecrets,
});
export type BuildPlanTask = typeof BuildPlanTask.Type;

/** Post-matrix `assemble` job configuration in `jive:cicd:build:plan` stdout. */
export const AssembleConfig = Schema.Struct({
  runsOn: RunsOn,
  requiredSecrets: RequiredSecrets,
});
export type AssembleConfig = typeof AssembleConfig.Type;

/**
 * What the `jive:cicd:build:plan` hook prints on stdout: the matrix of build targets, whether they run in
 * parallel or sequentially, and the post-matrix `assemble` runner configuration (required whenever `tasks`
 * is non-empty).
 *
 * Exported so every abstract prints the exact shape Jive's reusable pipeline validates (`CICD_API.md`).
 */
export const BuildPlan = Schema.Struct({
  tasks: Schema.Array(BuildPlanTask).check(
    Schema.makeFilter((tasks) => {
      const seen = new Set<string>();
      for (const task of tasks) {
        if (seen.has(task.id)) return `duplicate build task id "${task.id}"`;
        seen.add(task.id);
      }
      return true;
    }),
  ),
  ordering: PlanOrdering,
  assemble: Schema.optionalKey(AssembleConfig),
}).check(
  Schema.makeFilter((plan) =>
    plan.tasks.length === 0 || Option.isSome(Option.fromUndefinedOr(plan.assemble)) ? true : "assemble is required when tasks is non-empty",
  ),
);
export type BuildPlan = typeof BuildPlan.Type;
