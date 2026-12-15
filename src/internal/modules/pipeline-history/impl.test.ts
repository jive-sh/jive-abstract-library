import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { GitHubActionsPipelineHistoryImpl } from "./impl";
import { LastPassedRun } from "./interface";

const RUN_URL = "https://github.com/jive-sh/example/actions/runs/1";
const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** The requests the fake API was sent, and what it answers each with: `status` and `body` as set by a test. */
const requests: Array<{ readonly url: URL; readonly authorization: string | null }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: { workflow_runs: [] } };
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    requests.push({ url: new URL(request.url), authorization: request.headers.get("authorization") });
    return Response.json(answer.body, { status: answer.status });
  },
});
afterAll(() => { api.stop(true); });

/** The variables a GitHub Actions step running for a push to the `feature/x` branch has. */
const PUSH_RUN = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF_TYPE: "branch",
  GITHUB_REF_NAME: "feature/x",
  GITHUB_REPOSITORY: "jive-sh/example",
  GITHUB_WORKFLOW_REF: "jive-sh/example/.github/workflows/pipeline.yml@refs/heads/feature/x",
  GITHUB_API_URL: `http://127.0.0.1:${api.port}`,
};

async function findLastPassedRun(env: Readonly<Record<string, string>>): Promise<LastPassedRun> {
  requests.length = 0;
  const osPlatform = OSPlatformImpl.mockLayer({
    *readEnv(name: string) {
      // As the real one: unset and empty are both none.
      const value = env[name];
      return value ? Option.some(value) : Option.none();
    },
  });
  return Effect.runPromise(pipe(
    effunct(function* () {
      return yield* (yield* libraryModules.PipelineHistory).findLastPassedRun();
    })(),
    Effect.provide(pipe(GitHubActionsPipelineHistoryImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(FetchHttpClient.layer))),
  ));
}

test("is the newest passed push run of this run's workflow on its branch", async () => {
  answer = { status: 200, body: { total_count: 1, workflow_runs: [{ id: 1, head_sha: COMMIT, html_url: RUN_URL, event: "push" }] } };
  expect(await findLastPassedRun(PUSH_RUN)).toEqual(LastPassedRun.Found({ commitSha: COMMIT, url: RUN_URL }));
  expect(requests.map(({ url }) => ({ path: url.pathname, query: Object.fromEntries(url.searchParams) }))).toEqual([{
    path: "/repos/jive-sh/example/actions/workflows/pipeline.yml/runs",
    query: { branch: "feature/x", event: "push", status: "success", per_page: "1" },
  }]);
});

test("asks with the run's token when the step has one, and without any otherwise", async () => {
  answer = { status: 200, body: { workflow_runs: [{ head_sha: COMMIT, html_url: RUN_URL }] } };
  await findLastPassedRun({ ...PUSH_RUN, GITHUB_TOKEN: "run-token" });
  expect(requests.map(({ authorization }) => authorization)).toEqual(["Bearer run-token"]);
  await findLastPassedRun(PUSH_RUN);
  expect(requests.map(({ authorization }) => authorization)).toEqual([null]);
});

test("looks one up for a manual run of a branch too", async () => {
  answer = { status: 200, body: { workflow_runs: [{ head_sha: COMMIT, html_url: RUN_URL }] } };
  expect(await findLastPassedRun({ ...PUSH_RUN, GITHUB_EVENT_NAME: "workflow_dispatch" }))
    .toEqual(LastPassedRun.Found({ commitSha: COMMIT, url: RUN_URL }));
});

describe("is not found, with why, and asks nothing", () => {
  test.each([
    { name: "outside GitHub Actions", env: { ...PUSH_RUN, GITHUB_ACTIONS: "" }, reason: "this is not a GitHub Actions run" },
    {
      name: "for a pull request run, which builds a merge commit",
      env: { ...PUSH_RUN, GITHUB_EVENT_NAME: "pull_request" },
      reason: "this is a pull_request run, and only a push or manual run builds a branch's own commit",
    },
    { name: "for a tag", env: { ...PUSH_RUN, GITHUB_REF_TYPE: "tag" }, reason: "this run builds a tag, not a branch" },
    {
      name: "without the run's repository",
      env: { ...PUSH_RUN, GITHUB_REPOSITORY: "" },
      reason: "GITHUB_REF_NAME, GITHUB_REPOSITORY or GITHUB_WORKFLOW_REF is not set",
    },
  ])("$name", async ({ env, reason }) => {
    expect(await findLastPassedRun(env)).toEqual(LastPassedRun.NotFound({ reason }));
    expect(requests).toEqual([]);
  });
});

describe("is not found, with why, when GitHub", () => {
  const url = `http://127.0.0.1:${api.port}/repos/jive-sh/example/actions/workflows/pipeline.yml/runs`;
  test.each([
    {
      name: "lists no passed run",
      answer: { status: 200, body: { total_count: 0, workflow_runs: [] } },
      reason: "no push run of pipeline.yml has passed on feature/x in jive-sh/example",
    },
    {
      name: "refuses",
      answer: { status: 403, body: { message: "Resource not accessible by integration" } },
      reason: `GET ${url} answered 403: {"message":"Resource not accessible by integration"}`,
    },
  ])("$name", async ({ answer: given, reason }) => {
    answer = given;
    expect(await findLastPassedRun(PUSH_RUN)).toEqual(LastPassedRun.NotFound({ reason }));
  });

  test("answers with an unexpected body", async () => {
    answer = { status: 200, body: { runs: [] } };
    const result = await findLastPassedRun(PUSH_RUN);
    expect(result._tag === "NotFound" && result.reason.startsWith(`GET ${url} answered with an unexpected body: `)).toBe(true);
  });
});
