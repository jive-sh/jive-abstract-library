import { Effect, Option, Schema, SchemaIssue, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { CLI_CMD_NAME } from "../common/constants";
import { environmentVariable } from "../modules/os-platform/environment";
import { parseJson } from "../modules/package/json";

/**
 * JIVE_BUILD_TARGET is a bare string passed to jive:cicd:build and jive:cicd:audit in plan mode
 * JIVE_DEPLOY_ENVIRONMENT is a string passed to jive:cicd:deploy (and legacy jive:cicd:deploy:plan)
 * JIVE_PIPELINE_CONTEXT is a JSON passed to jive:cicd:build:plan, build, audit, deploy:plan, upload-artifacts, and deploy
 */

export const BUILD_TARGET_ENV_VAR_NAME = "JIVE_BUILD_TARGET";
export const DEPLOY_ENVIRONMENT_ENV_VAR_NAME = "JIVE_DEPLOY_ENVIRONMENT";
export const PIPELINE_CONTEXT_ENV_VAR_NAME = "JIVE_PIPELINE_CONTEXT";

const CicdProvider = Schema.Literals(["Github", "Gitlab"]);
export type CicdProvider = typeof CicdProvider.Type;

const Repository = Schema.Struct({
  owner: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
});
export type Repository = typeof Repository.Type;

const CicdEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("PULL_REQUEST"),
    id: Schema.NonEmptyString,
    destinationBranch: Schema.NonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal("COMMIT"),
  }),
  Schema.Struct({
    type: Schema.Literal("DIRECT_WORKFLOW_RUN"),
  }),
]);
export type CicdEvent = typeof CicdEvent.Type;

export const PipelineContextSchema = Schema.Struct({
  provider: CicdProvider,
  repository: Repository,
  sourceBranch: Schema.NonEmptyString,
  sourceCommitSha: Schema.NonEmptyString,
  event: CicdEvent,
});
export type PipelineContext = typeof PipelineContextSchema.Type;

/** Example shown on failure; pipeline-context.test.ts decodes it so the docs cannot drift. */
export const PIPELINE_CONTEXT_EXAMPLE: PipelineContext = {
  provider: "Github",
  repository: { owner: "jive-sh", name: "jive-abstract-library" },
  sourceBranch: "main",
  sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
  event: { type: "COMMIT" },
};

function usage(command: string): string {
  return [
    ``,
    `${PIPELINE_CONTEXT_ENV_VAR_NAME} must be a JSON object of this shape:`,
    ``,
    `  {`,
    `    "provider": "Github" | "Gitlab",`,
    `    "repository": { "owner": string, "name": string },`,
    `    "sourceBranch": string,        // the branch the commit is on, or a PR's source branch`,
    `    "sourceCommitSha": string,     // the commit being built, never a synthesized merge commit`,
    `    "event":`,
    `        { "type": "PULL_REQUEST", "id": string, "destinationBranch": string }`,
    `      | { "type": "COMMIT" }`,
    `      | { "type": "DIRECT_WORKFLOW_RUN" }`,
    `  }`,
    ``,
    `Jive's reusable pipeline sets this for you. To run this hook by hand:`,
    ``,
    `  ${PIPELINE_CONTEXT_ENV_VAR_NAME}='${JSON.stringify(PIPELINE_CONTEXT_EXAMPLE)}' \\`,
    `    ${CLI_CMD_NAME} cicd ${command}`,
    ``,
    `See @jive-sh/jive's CICD_API.md for the full contract.`,
  ].join("\n");
}

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** The run this hook is part of; none when it runs by hand, outside the pipeline. */
export function* readOptionalPipelineContext(command: string): EffectGen<Option.Option<PipelineContext>, string> {
  const maybeText = yield* Effect.sync(() => environmentVariable(PIPELINE_CONTEXT_ENV_VAR_NAME));
  if (Option.isNone(maybeText)) return Option.none();

  const parsed = yield* pipe(
    parseJson({ subject: PIPELINE_CONTEXT_ENV_VAR_NAME, text: maybeText.value }),
    Effect.mapError((message) => `${message}\n${usage(command)}`),
  );
  const decoded = yield* pipe(
    Schema.decodeUnknownEffect(PipelineContextSchema, { onExcessProperty: "ignore" })(parsed),
    Effect.mapError((e) => `${PIPELINE_CONTEXT_ENV_VAR_NAME} is malformed:\n${formatSchemaError(e.issue)}\n${usage(command)}`),
  );
  return Option.some(decoded);
}

export function* readPipelineContext(command: string): EffectGen<PipelineContext, string> {
  const maybeContext = yield* readOptionalPipelineContext(command);
  if (Option.isNone(maybeContext)) {
    return yield* Effect.fail(`${PIPELINE_CONTEXT_ENV_VAR_NAME} is not set — this command is invoked by Jive's pipeline.\n${usage(command)}`);
  }
  return maybeContext.value;
}

export function* readDeployEnvironment(command: string): EffectGen<string, string> {
  const maybeEnvironment = yield* Effect.sync(() => environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME));
  if (Option.isNone(maybeEnvironment)) {
    return yield* Effect.fail(
      `${DEPLOY_ENVIRONMENT_ENV_VAR_NAME} is not set — it names the deploy target, e.g. "latest".\n` +
        `Jive's reusable pipeline sets it for deploy hooks. To run this one by hand:\n\n` +
        `  ${DEPLOY_ENVIRONMENT_ENV_VAR_NAME}=latest ${CLI_CMD_NAME} cicd ${command}`,
    );
  }
  return maybeEnvironment.value;
}
