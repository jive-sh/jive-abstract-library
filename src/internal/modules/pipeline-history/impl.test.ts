import { afterAll, describe, expect, test } from "bun:test";
import { Effect, Layer, Option, Record, pipe } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { GitHubActionsPipelineHistoryImpl } from "./impl";
import { LastPassedRun } from "./interface";

const RUN_URL = "https://github.com/jive-sh/example/actions/runs/1";
const COMMIT = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

/** The requests the fake API was sent, and what it answers each with: `status` and `body` as set by a test. */
const requests: Array<{ readonly url: URL; readonly maybeAuthorization: Option.Option<string> }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: { workflow_runs: [] } };
const api = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    requests.push({ url: new URL(request.url), maybeAuthorization: Option.fromNullOr(request.headers.get("authorization")) });
    return Response.json(answer.body, { status: answer.status });
  },
});
afterAll(async () => {
  await api.stop(true);
});

/** The variables a GitHub Actions step running for a push to the `feature/x` branch has. */
const PUSH_RUN = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF_TYPE: "branch",
  GITHUB_REF_NAME: "feature/x",
  GITHUB_REPOSITORY: "jive-sh/example",
  GITHUB_WORKFLOW_REF: "jive-sh/example/.github/workflows/pipeline.yml@refs/heads/feature/x",
  GITHUB_API_URL: api.url.origin,
};

const findLastPassedRun = (env: Readonly<Record<string, string>>): Promise<LastPassedRun> => findLastPassedRunThrough(FetchHttpClient.layer, env);

async function findLastPassedRunThrough(httpClient: Layer.Layer<HttpClient.HttpClient>, env: Readonly<Record<string, string>>): Promise<LastPassedRun> {
  requests.length = 0;
  const osPlatform = OSPlatformImpl.mockLayer({
    *readEnv(name: string) {
      // As the real one: unset and empty are both none.
      return Option.filter(Record.get(env, name), (value) => value !== "");
    },
  });
  return Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* (yield* libraryModules.PipelineHistory).findLastPassedRun();
      })(),
      Effect.provide(pipe(GitHubActionsPipelineHistoryImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(httpClient))),
    ),
  );
}

test("is the newest passed push run of this run's workflow on its branch", async () => {
  answer = { status: 200, body: { total_count: 1, workflow_runs: [{ id: 1, head_sha: COMMIT, html_url: RUN_URL, event: "push" }] } };
  expect(await findLastPassedRun(PUSH_RUN)).toEqual(LastPassedRun.Found({ commitSha: COMMIT, url: RUN_URL }));
  expect(requests.map(({ url }) => ({ path: url.pathname, query: Object.fromEntries(url.searchParams) }))).toEqual([
    {
      path: "/repos/jive-sh/example/actions/workflows/pipeline.yml/runs",
      query: { branch: "feature/x", event: "push", status: "success", per_page: "1" },
    },
  ]);
});

test("asks with the run's token when the step has one, and without any otherwise", async () => {
  answer = { status: 200, body: { workflow_runs: [{ head_sha: COMMIT, html_url: RUN_URL }] } };
  await findLastPassedRun({ ...PUSH_RUN, GITHUB_TOKEN: "run-token" });
  expect(requests.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.some("Bearer run-token")]);
  await findLastPassedRun(PUSH_RUN);
  expect(requests.map(({ maybeAuthorization }) => maybeAuthorization)).toEqual([Option.none()]);
});

test("looks one up for a manual run of a branch too", async () => {
  answer = { status: 200, body: { workflow_runs: [{ head_sha: COMMIT, html_url: RUN_URL }] } };
  expect(await findLastPassedRun({ ...PUSH_RUN, GITHUB_EVENT_NAME: "workflow_dispatch" })).toEqual(LastPassedRun.Found({ commitSha: COMMIT, url: RUN_URL }));
});

test("looks up the base branch's newest passed push run for a pull request", async () => {
  answer = { status: 200, body: { workflow_runs: [{ head_sha: COMMIT, html_url: RUN_URL }] } };
  const prRun = {
    ...PUSH_RUN,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF_NAME: "42/merge",
    GITHUB_BASE_REF: "main",
    GITHUB_HEAD_REF: "feature/x",
  };
  expect(await findLastPassedRun(prRun)).toEqual(LastPassedRun.Found({ commitSha: COMMIT, url: RUN_URL }));
  expect(requests.map(({ url }) => ({ path: url.pathname, query: Object.fromEntries(url.searchParams) }))).toEqual([
    {
      path: "/repos/jive-sh/example/actions/workflows/pipeline.yml/runs",
      query: { branch: "main", event: "push", status: "success", per_page: "1" },
    },
  ]);
});

describe("is not found, with why, and asks nothing", () => {
  test.each([
    { name: "outside GitHub Actions", env: { ...PUSH_RUN, GITHUB_ACTIONS: "" }, reason: "this is not a GitHub Actions run" },
    {
      name: "for an unsupported event such as schedule",
      env: { ...PUSH_RUN, GITHUB_EVENT_NAME: "schedule" },
      reason: "this is a schedule run, and only a push, pull request or manual run compares with a branch's passed run",
    },
    {
      name: "for a pull request without GITHUB_BASE_REF",
      env: { ...PUSH_RUN, GITHUB_EVENT_NAME: "pull_request", GITHUB_BASE_REF: "" },
      reason: "GITHUB_BASE_REF, GITHUB_REPOSITORY or GITHUB_WORKFLOW_REF is not set",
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
  const url = `${api.url.origin}/repos/jive-sh/example/actions/workflows/pipeline.yml/runs`;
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

  test("refuses with a body that breaks off, which is not the same as refusing without a reason", async () => {
    const brokenOff = new ReadableStream({
      start: (controller) => {
        controller.error(new Error("the connection broke off"));
      },
    });
    const refusing = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => Effect.succeed(HttpClientResponse.fromWeb(request, new Response(brokenOff, { status: 403 })))),
    );
    expect(await findLastPassedRunThrough(refusing, PUSH_RUN)).toEqual(
      LastPassedRun.NotFound({
        reason: expect.stringMatching(/^GET \S+ answered 403 with a body that can't be read: ./),
      }),
    );
  });

  test("answers with an unexpected body", async () => {
    answer = { status: 200, body: { runs: [] } };
    const result = await findLastPassedRun(PUSH_RUN);
    expect(result._tag === "NotFound" && result.reason.startsWith(`GET ${url} answered with an unexpected body: `)).toBe(true);
  });
});
