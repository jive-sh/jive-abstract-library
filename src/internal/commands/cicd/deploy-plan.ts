import { Effect, Option, Schema, pipe } from "effect";
import { LATEST_ENVIRONMENT } from "../../public/manifest";
import { DeployPlan, UnifiedDeployPlan } from "../../public/deploy-plan";
import { libraryModules } from "../../modules";
import { makePipelineCommand } from "../../public/cicd-command";
import { environmentVariable } from "../../modules/os-platform/environment";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME, type PipelineContext } from "../../public/pipeline-context";

const DEFAULT_DEPLOY_RUNNER = "ubuntu-latest";
const MAIN_BRANCH = "main";
const NPM_TOKEN_SECRET = "NPM_TOKEN";

/** Returns whether this pipeline run is eligible to publish the `latest` npm dist-tag in unified plan mode. */
export function isEligibleForNpmPublish(context: PipelineContext): boolean {
  return (context.event.type === "COMMIT" || context.event.type === "DIRECT_WORKFLOW_RUN") && context.sourceBranch === MAIN_BRANCH;
}

/**
 * Formats a `DeployPlan` decision for `latest` into the unified `UnifiedDeployPlan` wire format expected
 * by Jive's `assemble` job (`CICD_API.md`).
 */
export function toUnifiedNpmDeployPlan(plan: DeployPlan): UnifiedDeployPlan {
  if (!plan.deploy) {
    return { tasks: [], ordering: "sequential" };
  }
  return {
    tasks: [
      {
        name: `Publish Tag ${LATEST_ENVIRONMENT}`,
        environment: LATEST_ENVIRONMENT,
        url: plan.url,
        runsOn: DEFAULT_DEPLOY_RUNNER,
        requiredSecrets: [NPM_TOKEN_SECRET],
      },
    ],
    ordering: "sequential",
  };
}

export const deployPlan = makePipelineCommand(
  "deploy-plan",
  "print the unified deploy plan (or, when JIVE_DEPLOY_ENVIRONMENT is set, the legacy per-environment deploy decision) as JSON",
  function* (context) {
    const deployer = yield* libraryModules.Deployer;
    const maybeEnvironment = yield* Effect.sync(() => environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME));

    if (Option.isSome(maybeEnvironment)) {
      const legacyPlan = yield* deployer.plan({ environment: maybeEnvironment.value, sourceCommitSha: context.sourceCommitSha });
      const encoded = yield* pipe(
        Schema.encodeUnknownEffect(DeployPlan, { onExcessProperty: "error" })(legacyPlan),
        Effect.mapError((e) => `deploy-plan produced an invalid plan: ${e.message}`),
      );
      process.stdout.write(`${JSON.stringify(encoded)}\n`);
      return;
    }

    const unifiedPlan: UnifiedDeployPlan = isEligibleForNpmPublish(context)
      ? toUnifiedNpmDeployPlan(yield* deployer.plan({ environment: LATEST_ENVIRONMENT, sourceCommitSha: context.sourceCommitSha }))
      : { tasks: [], ordering: "sequential" };

    if (!isEligibleForNpmPublish(context)) {
      yield* Effect.log(`Skipping npm publish: branch "${context.sourceBranch}" on event ${context.event.type} does not publish to npm`);
    }

    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(unifiedPlan),
      Effect.mapError((e) => `deploy-plan produced an invalid unified plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);
