import { Array as Arr, Effect, Option, Result, Schema, String as Str, pipe } from "effect";
import { HttpClient, HttpClientRequest, HttpIncomingMessage } from "effect/http";
import { implementing, type EffectGen } from "effective-modules";
import { libraryModules } from "../index";
import { LastPassedRun, type IPipelineHistory } from "./interface";

const REQUEST_TIMEOUT = "30 seconds";
const DEFAULT_API_URL = "https://api.github.com";
/** The events whose runs build the branch's own commit, compared against that branch's last passed push run. */
const BRANCH_EVENTS = ["push", "workflow_dispatch"];
const PULL_REQUEST_EVENT = "pull_request";

/** GitHub's "list workflow runs" response, newest first: https://docs.github.com/en/rest/actions/workflow-runs */
const WorkflowRuns = Schema.Struct({
  workflow_runs: Schema.Array(Schema.Struct({ head_sha: Schema.NonEmptyString, html_url: Schema.NonEmptyString })),
});

/**
 * Reads GitHub Actions' run history through GitHub's REST API, with the variables every Actions step has
 * (https://docs.github.com/en/actions/reference/workflows-and-actions/variables) and the run's `GITHUB_TOKEN` when the
 * step is given one; without it, the API answers for a public repository only.
 */
export class GitHubActionsPipelineHistoryImpl
  extends implementing(libraryModules.PipelineHistory).uses(libraryModules.OSPlatform, HttpClient.HttpClient)
  implements IPipelineHistory
{
  *findLastPassedRun(): EffectGen<LastPassedRun> {
    const env = (name: string) => this.dependencies.OSPlatform.readEnv(name);
    if (!Option.contains(yield* env("GITHUB_ACTIONS"), "true")) {
      return LastPassedRun.NotFound({ reason: "this is not a GitHub Actions run" });
    }
    const event = Option.getOrElse(yield* env("GITHUB_EVENT_NAME"), () => "unknown");
    const isPullRequest = event === PULL_REQUEST_EVENT;
    if (!isPullRequest && !BRANCH_EVENTS.includes(event)) {
      return LastPassedRun.NotFound({ reason: `this is a ${event} run, and only a push, pull request or manual run compares with a branch's passed run` });
    }
    if (!isPullRequest) {
      const refType = Option.getOrElse(yield* env("GITHUB_REF_TYPE"), () => "unknown");
      if (refType !== "branch") return LastPassedRun.NotFound({ reason: `this run builds a ${refType}, not a branch` });
    }

    const branchVar = isPullRequest ? "GITHUB_BASE_REF" : "GITHUB_REF_NAME";
    const maybeRun = Option.all({
      branch: yield* env(branchVar),
      repository: yield* env("GITHUB_REPOSITORY"),
      // "<owner>/<repo>/.github/workflows/<file>@<ref>": the caller's workflow, also inside a reusable one.
      workflowRef: yield* env("GITHUB_WORKFLOW_REF"),
    });
    if (Option.isNone(maybeRun)) {
      return LastPassedRun.NotFound({ reason: `${branchVar}, GITHUB_REPOSITORY or GITHUB_WORKFLOW_REF is not set` });
    }
    const { branch, repository, workflowRef } = maybeRun.value;
    const workflowFile = pipe(workflowRef, Str.split("@"), Arr.headNonEmpty, Str.split("/"), Arr.lastNonEmpty);
    const apiUrl = Option.getOrElse(yield* env("GITHUB_API_URL"), () => DEFAULT_API_URL);
    const maybeToken = yield* env("GITHUB_TOKEN");

    const url = `${apiUrl}/repos/${repository}/actions/workflows/${encodeURIComponent(workflowFile)}/runs`;
    const unsigned = HttpClientRequest.get(url, {
      urlParams: { branch, event: "push", status: "success", per_page: "1" },
      headers: { "X-GitHub-Api-Version": "2022-11-28" },
      accept: "application/vnd.github+json",
    });
    const request = Option.match(maybeToken, {
      onNone: () => unsigned,
      onSome: (token) => HttpClientRequest.bearerToken(unsigned, token),
    });
    const response = yield* Effect.result(pipe(this.getDependency(HttpClient.HttpClient).execute(request), Effect.timeout(REQUEST_TIMEOUT)));
    if (Result.isFailure(response)) {
      return LastPassedRun.NotFound({ reason: `GET ${url} failed: ${response.failure.message}` });
    }
    if (response.success.status !== 200) {
      const body = Result.match(yield* Effect.result(response.success.text), {
        onFailure: (e) => ` with a body that can't be read: ${e.message}`,
        onSuccess: (text) => `: ${text.trim().slice(0, 500)}`,
      });
      return LastPassedRun.NotFound({ reason: `GET ${url} answered ${response.success.status}${body}` });
    }
    const runs = yield* Effect.result(HttpIncomingMessage.schemaBodyJson(WorkflowRuns)(response.success));
    if (Result.isFailure(runs)) {
      return LastPassedRun.NotFound({ reason: `GET ${url} answered with an unexpected body: ${runs.failure.message}` });
    }
    const maybeLast = Arr.head(runs.success.workflow_runs);
    if (Option.isNone(maybeLast)) {
      return LastPassedRun.NotFound({ reason: `no push run of ${workflowFile} has passed on ${branch} in ${repository}` });
    }
    return LastPassedRun.Found({ commitSha: maybeLast.value.head_sha, url: maybeLast.value.html_url });
  }
}
