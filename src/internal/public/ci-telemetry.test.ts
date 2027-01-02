import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Option, Record as Rec, Schema } from "effect";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkEnvironment, currentEnvironment } from "../modules/os-platform/environment";
import { CI_STEP_TIMINGS_ENV } from "./ci-step-timing";
import {
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  CI_TELEMETRY_SPOOL_FILE_ENV,
  buildCiCommandTelemetryPayload,
  buildCiTelemetryBatchFromSpool,
  buildCiTelemetryCliCommand,
  buildCiTelemetryCliEnv,
  classifyCiRefCategory,
  emitCiCommandTelemetry,
  flushCiCommandTelemetry,
  isCiEnvironment,
  parseCiStepTimings,
  parseCiTelemetrySpool,
  redactCiTelemetryText,
  resolveCiJob,
  resolveCiOrganization,
  resolveCiRepository,
  resolveCiTelemetrySpoolFile,
  spoolCiCommandTelemetry,
  type CiTelemetryCliRequest,
} from "./ci-telemetry";

setDefaultTimeout(60_000);

const SCRATCH = resolve(import.meta.dir, "../../../.scratch/ci-telemetry-test");
const INDEX_PATH = resolve(import.meta.dir, "../../index.ts");
const ENTRYPOINT_PATH = resolve(import.meta.dir, "../../entrypoints/jive-library.ts");

const githubJob = {
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
  GITHUB_REPOSITORY_ID: "84001723",
  GITHUB_JOB: "build",
  GITHUB_RUN_ID: "530500001",
  GITHUB_RUN_ATTEMPT: "2",
};

const SentPayload = Schema.fromJsonString(
  Schema.Struct({
    metrics: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        unit: Schema.String,
        samples: Schema.Array(
          Schema.Struct({
            timestamp: Schema.Number,
            value: Schema.Number,
            kind: Schema.Literals(["gauge", "counter", "histogram"]),
            attributes: Schema.Record(Schema.String, Schema.String),
          }),
        ),
      }),
    ),
  }),
);

const attr = (sample: { readonly attributes: Readonly<Record<string, string>> }, key: string): Option.Option<string> => Rec.get(sample.attributes, key);

const InvocationRecord = Schema.fromJsonString(
  Schema.Struct({
    args: Schema.Array(Schema.String),
    stdin: Schema.String,
    hasNpmToken: Schema.Boolean,
    hasGithubToken: Schema.Boolean,
    ci: Schema.String,
    job: Schema.Record(Schema.String, Schema.String),
    jiveHome: Schema.String,
    jiveHomeExists: Schema.Boolean,
    jiveHomeIsEmpty: Schema.Boolean,
    jiveHomeHasSession: Schema.Boolean,
  }),
);

describe("CI command telemetry unit helpers", () => {
  test("detects CI environment and respects disable flag", () => {
    expect(isCiEnvironment({})).toBe(false);
    expect(isCiEnvironment({ CI: "false" })).toBe(false);
    expect(isCiEnvironment({ CI: "true" })).toBe(true);
    expect(isCiEnvironment({ CI: "1" })).toBe(true);
    expect(isCiEnvironment({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(isCiEnvironment({ CI: "true", [CI_TELEMETRY_DISABLED_ENV]: "1" })).toBe(false);
    expect(isCiEnvironment({ GITHUB_ACTIONS: "true", [CI_TELEMETRY_DISABLED_ENV]: "true" })).toBe(false);
  });

  test("resolves job, organization, repository, and ref category with low cardinality", () => {
    expect(resolveCiJob({ command: "get-config", maybeGithubJob: Option.none() })).toBe("context");
    expect(resolveCiJob({ command: "build-plan", maybeGithubJob: Option.none() })).toBe("context");
    expect(resolveCiJob({ command: "build:plan", maybeGithubJob: Option.none() })).toBe("context");
    expect(resolveCiJob({ command: "build", maybeGithubJob: Option.none() })).toBe("build");
    expect(resolveCiJob({ command: "audit", maybeGithubJob: Option.none() })).toBe("build");
    expect(resolveCiJob({ command: "deploy-plan", maybeGithubJob: Option.none() })).toBe("build");
    expect(resolveCiJob({ command: "upload-artifacts", maybeGithubJob: Option.none() })).toBe("build");
    expect(resolveCiJob({ command: "deploy", maybeGithubJob: Option.none() })).toBe("deploy");
    expect(resolveCiJob({ command: "audit", maybeGithubJob: Option.some("deploy") })).toBe("deploy");
    expect(resolveCiJob({ command: "custom-step", maybeGithubJob: Option.some("arbitrary-job-name") })).toBe("other");

    const ctx = JSON.stringify({ repository: { owner: "Jive-SH", name: "example-lib" } });
    expect(
      resolveCiOrganization({
        maybeExplicitOrganization: Option.some("Custom-Org"),
        maybeRepositoryOwner: Option.some("jive-sh"),
        maybePipelineContext: Option.some(ctx),
      }),
    ).toEqual(Option.some("custom-org"));
    expect(
      resolveCiOrganization({
        maybeExplicitOrganization: Option.none(),
        maybeRepositoryOwner: Option.some("Jive-SH"),
        maybePipelineContext: Option.none(),
      }),
    ).toEqual(Option.some("jive-sh"));
    expect(
      resolveCiOrganization({
        maybeExplicitOrganization: Option.none(),
        maybeRepositoryOwner: Option.none(),
        maybePipelineContext: Option.some(ctx),
      }),
    ).toEqual(Option.some("jive-sh"));
    expect(
      resolveCiOrganization({
        maybeExplicitOrganization: Option.some("invalid org!"),
        maybeRepositoryOwner: Option.none(),
        maybePipelineContext: Option.none(),
      }),
    ).toEqual(Option.none());

    expect(resolveCiRepository({ maybeGithubRepository: Option.some("jive-sh/jive-abstract-library"), maybePipelineContext: Option.none() })).toBe(
      "jive-sh/jive-abstract-library",
    );
    expect(resolveCiRepository({ maybeGithubRepository: Option.none(), maybePipelineContext: Option.some(ctx) })).toBe("Jive-SH/example-lib");
    expect(resolveCiRepository({ maybeGithubRepository: Option.none(), maybePipelineContext: Option.none() })).toBe("unknown");

    expect(
      classifyCiRefCategory({
        maybeEventName: Option.some("push"),
        maybeRef: Option.some("refs/heads/main"),
        maybeDefaultBranch: Option.some("main"),
      }),
    ).toBe("default_branch");
    expect(
      classifyCiRefCategory({
        maybeEventName: Option.some("push"),
        maybeRef: Option.some("refs/heads/master"),
        maybeDefaultBranch: Option.some("master"),
      }),
    ).toBe("default_branch");
    expect(
      classifyCiRefCategory({
        maybeEventName: Option.some("push"),
        maybeRef: Option.some("refs/heads/feat/telemetry"),
        maybeDefaultBranch: Option.some("main"),
      }),
    ).toBe("branch");
    expect(
      classifyCiRefCategory({
        maybeEventName: Option.some("pull_request"),
        maybeRef: Option.some("refs/pull/42/merge"),
        maybeDefaultBranch: Option.some("main"),
      }),
    ).toBe("pull_request");
    expect(
      classifyCiRefCategory({
        maybeEventName: Option.some("push"),
        maybeRef: Option.some("refs/tags/v0.30.0"),
        maybeDefaultBranch: Option.some("main"),
      }),
    ).toBe("tag");
  });

  test("builds low-cardinality ingestBatch payload with command and sub-step metrics and unique timestamps", () => {
    const subSteps = parseCiStepTimings(
      [
        JSON.stringify({ step: "audit:tsc", startedAtMs: 1_735_200_001_000, durationMs: 420, outcome: "success" }),
        JSON.stringify({ step: "audit:test", startedAtMs: 1_735_200_001_500, durationMs: 800, outcome: "success" }),
        JSON.stringify({ step: "audit:e2e-native", startedAtMs: 1_735_200_002_000, durationMs: 100, outcome: "success" }),
        JSON.stringify({ step: "audit:e2e-native", startedAtMs: 1_735_200_002_000, durationMs: 100, outcome: "success" }),
        "not valid json",
        JSON.stringify({ step: "bad!step", startedAtMs: 1_735_200_002_000, durationMs: 100, outcome: "success" }),
      ].join("\n"),
    );
    expect(subSteps).toHaveLength(4);

    const payload = buildCiCommandTelemetryPayload({
      repository: "jive-sh/jive-abstract-library",
      abstraction: "jive-abstract-library",
      job: "build",
      command: "audit",
      outcome: "success",
      startedAtMs: 1_735_200_000_000,
      durationMs: 3_000,
      maybeEventName: Option.some("push"),
      maybeRef: Option.some("refs/heads/main"),
      maybeDefaultBranch: Option.some("main"),
      maybeEnvironment: Option.none(),
      nowMs: 1_735_200_003_000,
      subStepTimings: subSteps,
    });

    expect(payload.metrics.map((m) => ({ name: m.name, unit: m.unit }))).toEqual([
      { name: "ci.step.runs", unit: "1" },
      { name: "ci.step.duration", unit: "ms" },
    ]);

    const runs = Option.getOrThrow(Option.fromUndefinedOr(payload.metrics[0]));
    const durations = Option.getOrThrow(Option.fromUndefinedOr(payload.metrics[1]));
    expect(runs.samples).toHaveLength(5);
    expect(durations.samples).toHaveLength(5);
    expect(runs.samples.map((s) => Option.getOrThrow(attr(s, "step")))).toEqual(["audit", "audit:tsc", "audit:test", "audit:e2e-native", "audit:e2e-native"]);
    expect(durations.samples.map((s) => s.value)).toEqual([3_000, 420, 800, 100, 100]);

    for (const sample of [...runs.samples, ...durations.samples]) {
      expect(attr(sample, "abstraction")).toEqual(Option.some("jive-abstract-library"));
      expect(attr(sample, "repository")).toEqual(Option.some("jive-sh/jive-abstract-library"));
      expect(attr(sample, "job")).toEqual(Option.some("build"));
      expect(attr(sample, "event")).toEqual(Option.some("push"));
      expect(attr(sample, "ref_category")).toEqual(Option.some("default_branch"));
      expect("environment" in sample.attributes).toBe(false);
    }

    // Duplicate (step, outcome) entries get strictly increasing timestamps.
    const dupRunTs = runs.samples.filter((s) => Option.contains(attr(s, "step"), "audit:e2e-native")).map((s) => s.timestamp);
    expect(Option.getOrThrow(Option.fromUndefinedOr(dupRunTs[1]))).toBeGreaterThan(Option.getOrThrow(Option.fromUndefinedOr(dupRunTs[0])));
    const dupDurTs = durations.samples.filter((s) => Option.contains(attr(s, "step"), "audit:e2e-native")).map((s) => s.timestamp);
    expect(Option.getOrThrow(Option.fromUndefinedOr(dupDurTs[1]))).toBeGreaterThan(Option.getOrThrow(Option.fromUndefinedOr(dupDurTs[0])));
  });

  test("builds CLI command, isolates secrets from subprocess env, and redacts sensitive tokens", () => {
    expect(buildCiTelemetryCliCommand({ organization: "jive-sh", maybeJiveBin: Option.some("/usr/local/bin/jive") })).toEqual([
      "/usr/local/bin/jive",
      "org",
      "jive-sh",
      "on",
      "observability.metric",
      "ingestBatch",
      "--id",
      "cicd",
      "--input",
      "-",
    ]);
    expect(buildCiTelemetryCliCommand({ organization: "jive-sh", maybeJiveBin: Option.none() })).toEqual([
      "bunx",
      "@jive-sh/jive",
      "org",
      "jive-sh",
      "on",
      "observability.metric",
      "ingestBatch",
      "--id",
      "cicd",
      "--input",
      "-",
    ]);

    const isolated = buildCiTelemetryCliEnv({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      JIVE_HOME: "/stale/jive-home",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      NPM_TOKEN: "npm_secret",
      GITHUB_TOKEN: "ghs_secret",
      CONVEX_DEPLOY_KEY: "prod:secret",
    });
    expect(isolated).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      CI: "true",
    });

    const isolatedWithEmptyHome = buildCiTelemetryCliEnv(
      {
        ...githubJob,
        RUNNER_TEMP: "/runner-temp",
        PATH: "/usr/bin",
        HOME: "/home/runner",
        JIVE_HOME: "/stale/jive-home",
        JIVE_SESSION_TOKEN: "must-not-leak",
        GITHUB_TOKEN: "must-not-leak",
        NPM_TOKEN: "must-not-leak",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      },
      Option.some("/runner-temp/jive-ci-telemetry-home-abc"),
    );
    expect(isolatedWithEmptyHome).toEqual({
      ...githubJob,
      RUNNER_TEMP: "/runner-temp",
      PATH: "/usr/bin",
      HOME: "/home/runner",
      JIVE_HOME: "/runner-temp/jive-ci-telemetry-home-abc",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      CI: "true",
    });

    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlMTIz";
    const scrubbed = redactCiTelemetryText(`failed Bearer abc.def+123 ${jwt} token=my-secret-value`, ["my-secret-value"]);
    expect(scrubbed).toBe("failed Bearer [redacted] [redacted-jwt] token=[redacted]");
  });

  test("emitCiCommandTelemetry fails open without invoking CLI when OIDC is missing and scrubs CLI errors", async () => {
    let calls = 0;
    const baseRecord = {
      abstraction: "jive-abstract-library",
      command: "build",
      outcome: "success" as const,
      startedAtMs: 1_735_200_000_000,
      durationMs: 500,
      maybeEnvironment: Option.none<string>(),
    };

    const skippedNoOidc = await emitCiCommandTelemetry(baseRecord, {
      env: { CI: "true", GITHUB_REPOSITORY: "jive-sh/jive-abstract-library", GITHUB_REPOSITORY_OWNER: "jive-sh" },
      nowMs: 1_735_200_000_500,
      maybeJiveBin: Option.some("jive"),
      timeoutMs: 5_000,
      runner: async () => {
        calls += 1;
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeDefaultBranch: Option.some("main"),
      maybeSubStepTimingsText: Option.none(),
    });
    expect(skippedNoOidc.status).toBe("skipped");
    expect(calls).toBe(0);

    const oidcToken = "secret-oidc-token-xyz";
    const oidcUrl = "https://token.actions.githubusercontent.com/?sig=verysecret";
    const capturedRequests: Array<CiTelemetryCliRequest> = [];
    const failedCli = await emitCiCommandTelemetry(baseRecord, {
      env: {
        CI: "true",
        GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        ACTIONS_ID_TOKEN_REQUEST_URL: oidcUrl,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
      },
      nowMs: 1_735_200_000_500,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async (req) => {
        capturedRequests.push(req);
        return { exitCode: 1, stderr: `denied for ${oidcToken} at ${oidcUrl}`, timedOut: false };
      },
      maybeDefaultBranch: Option.some("main"),
      maybeSubStepTimingsText: Option.none(),
    });
    expect(capturedRequests).toHaveLength(1);
    expect(failedCli.status).toBe("skipped");
    expect(failedCli.message).not.toContain(oidcToken);
    expect(failedCli.message).not.toContain(oidcUrl);
    expect(failedCli.message).toContain("[redacted]");

    const timedOutCli = await emitCiCommandTelemetry(baseRecord, {
      env: {
        CI: "true",
        GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        ACTIONS_ID_TOKEN_REQUEST_URL: oidcUrl,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
      },
      nowMs: 1_735_200_000_500,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 2_500,
      runner: async () => ({ exitCode: 137, stderr: "", timedOut: true }),
      maybeDefaultBranch: Option.some("main"),
      maybeSubStepTimingsText: Option.none(),
    });
    expect(timedOutCli).toEqual({
      status: "skipped",
      message: "jive telemetry: skipped for build (CLI timed out after 2500ms)",
    });
  });

  test("checkEnvironment strips OIDC request credentials, GITHUB_TOKEN, and telemetry session vars, and disables CI telemetry", () => {
    const strippedKeys = [
      "GITHUB_TOKEN",
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      CI_STEP_TIMINGS_ENV,
      CI_TELEMETRY_ACTIVE_ENV,
      CI_TELEMETRY_SPOOL_FILE_ENV,
    ] as const;
    const allKeys = [...strippedKeys, CI_TELEMETRY_DISABLED_ENV] as const;
    const saved = new Map<string, Option.Option<string>>();
    for (const key of allKeys) {
      saved.set(key, Option.fromUndefinedOr(process.env[key]));
    }
    for (const key of strippedKeys) {
      process.env[key] = `test-value-${key}`;
    }
    process.env[CI_TELEMETRY_DISABLED_ENV] = "0";
    try {
      const checked = checkEnvironment();
      for (const key of strippedKeys) {
        expect(key in checked).toBe(false);
      }
      expect(Rec.get(checked, CI_TELEMETRY_DISABLED_ENV)).toEqual(Option.some("1"));
    } finally {
      for (const key of allKeys) {
        const maybePrev = Option.flatten(Option.fromUndefinedOr(saved.get(key)));
        if (Option.isSome(maybePrev)) {
          process.env[key] = maybePrev.value;
        } else {
          Reflect.deleteProperty(process.env, key);
        }
      }
    }
  });

  test("resolveCiTelemetrySpoolFile prefers explicit path and derives sanitized path under RUNNER_TEMP", () => {
    expect(
      resolveCiTelemetrySpoolFile({
        [CI_TELEMETRY_SPOOL_FILE_ENV]: "/custom/job-spool.jsonl",
        RUNNER_TEMP: "/runner/temp",
        GITHUB_RUN_ID: "12345",
        GITHUB_JOB: "build",
      }),
    ).toEqual(Option.some("/custom/job-spool.jsonl"));

    expect(
      resolveCiTelemetrySpoolFile({
        RUNNER_TEMP: "/runner/temp",
        GITHUB_RUN_ID: "987654",
        GITHUB_JOB: "build",
      }),
    ).toEqual(Option.some(join("/runner/temp", "jive-ci-telemetry-987654-build.jsonl")));

    expect(
      resolveCiTelemetrySpoolFile({
        RUNNER_TEMP: "/runner/temp",
        GITHUB_RUN_ID: "987654",
        GITHUB_RUN_ATTEMPT: "2",
        GITHUB_JOB: "deploy",
      }),
    ).toEqual(Option.some(join("/runner/temp", "jive-ci-telemetry-987654-2-deploy.jsonl")));

    expect(
      resolveCiTelemetrySpoolFile({
        RUNNER_TEMP: "/runner/temp",
        GITHUB_RUN_ID: "987654",
        GITHUB_JOB: "../build (linux-x64)",
      }),
    ).toEqual(Option.some(join("/runner/temp", "jive-ci-telemetry-987654-build_linux-x64.jsonl")));

    expect(resolveCiTelemetrySpoolFile({ RUNNER_TEMP: "/runner/temp", GITHUB_JOB: "build" })).toEqual(Option.none());
    expect(resolveCiTelemetrySpoolFile({ RUNNER_TEMP: "/runner/temp", GITHUB_RUN_ID: "987654" })).toEqual(Option.none());
    expect(resolveCiTelemetrySpoolFile({ GITHUB_RUN_ID: "987654", GITHUB_JOB: "build" })).toEqual(Option.none());
  });

  test("spoolCiCommandTelemetry appends atomic JSONL samples across multiple steps with 0600 permissions and merges cleanly", () => {
    const dir = join(SCRATCH, "unit-spool");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const spoolFile = join(dir, "nested", "job.jsonl");

    const baseEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_JOB: "build",
      [CI_TELEMETRY_SPOOL_FILE_ENV]: spoolFile,
    };

    const buildRes = spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "build",
        outcome: "success",
        startedAtMs: 1_735_200_000_000,
        durationMs: 1_200,
        maybeEnvironment: Option.none(),
      },
      {
        env: baseEnv,
        nowMs: 1_735_200_001_200,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.some(JSON.stringify({ step: "build:compile", startedAtMs: 1_735_200_000_100, durationMs: 900, outcome: "success" })),
        maybeSpoolFile: Option.none(),
      },
    );
    expect(buildRes).toEqual({
      status: "spooled",
      spoolFile,
      sampleCount: 4,
      message: "jive telemetry: spooled 4 sample(s) for build (success)",
    });

    const auditRes = spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "audit",
        outcome: "failure",
        startedAtMs: 1_735_200_002_000,
        durationMs: 2_500,
        maybeEnvironment: Option.none(),
      },
      {
        env: baseEnv,
        nowMs: 1_735_200_004_500,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.some(
          [
            JSON.stringify({ step: "audit:tsc", startedAtMs: 1_735_200_002_100, durationMs: 600, outcome: "success" }),
            JSON.stringify({ step: "audit:test", startedAtMs: 1_735_200_002_800, durationMs: 1_500, outcome: "failure" }),
          ].join("\n"),
        ),
        maybeSpoolFile: Option.none(),
      },
    );
    expect(auditRes).toEqual({
      status: "spooled",
      spoolFile,
      sampleCount: 6,
      message: "jive telemetry: spooled 6 sample(s) for audit (failure)",
    });

    // Repeat same step at identical timestamp to verify monotonic bump during merge.
    const dupRes = spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "build",
        outcome: "success",
        startedAtMs: 1_735_200_000_000,
        durationMs: 1_200,
        maybeEnvironment: Option.none(),
      },
      {
        env: baseEnv,
        nowMs: 1_735_200_001_200,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.none(),
        maybeSpoolFile: Option.none(),
      },
    );
    expect(dupRes.status).toBe("spooled");

    if (process.platform !== "win32") {
      expect(statSync(spoolFile).mode & 0o777).toBe(0o600);
    }

    const corruptLine = JSON.stringify({ name: "", unit: "1", timestamp: 1, value: 1, kind: "counter", attributes: {} });
    const parsed = parseCiTelemetrySpool(`${readFileSync(spoolFile, "utf8")}\nnot-valid-json\n${corruptLine}\n`);
    expect(parsed).toHaveLength(12);

    const merged = buildCiTelemetryBatchFromSpool(parsed);
    expect(merged.metrics.map((metric) => ({ name: metric.name, unit: metric.unit, count: metric.samples.length }))).toEqual([
      { name: "ci.step.runs", unit: "1", count: 6 },
      { name: "ci.step.duration", unit: "ms", count: 6 },
    ]);

    const runSamples = Option.getOrThrow(Option.fromUndefinedOr(merged.metrics[0])).samples;
    expect(runSamples.map((s) => Option.getOrThrow(attr(s, "step")))).toEqual(["build", "build:compile", "audit", "audit:tsc", "audit:test", "build"]);
    const buildRunTimestamps = runSamples.filter((sample) => Option.contains(attr(sample, "step"), "build")).map((sample) => sample.timestamp);
    expect(Option.getOrThrow(Option.fromUndefinedOr(buildRunTimestamps[1]))).toBeGreaterThan(Option.getOrThrow(Option.fromUndefinedOr(buildRunTimestamps[0])));

    // Disabled flag and non-CI skip spooling without touching disk.
    const disabledFile = join(dir, "disabled.jsonl");
    const disabledRes = spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "build",
        outcome: "success",
        startedAtMs: 1_735_200_000_000,
        durationMs: 100,
        maybeEnvironment: Option.none(),
      },
      {
        env: { ...baseEnv, [CI_TELEMETRY_DISABLED_ENV]: "1" },
        nowMs: 1_735_200_000_100,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.none(),
        maybeSpoolFile: Option.some(disabledFile),
      },
    );
    expect(disabledRes.status).toBe("skipped");
    expect(existsSync(disabledFile)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  test("flushCiCommandTelemetry sends one batch, cleans up spool, and fails open on empty, disabled, or missing connector", async () => {
    const dir = join(SCRATCH, "unit-flush");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });

    const oidcToken = "secret-flush-oidc-token";
    const oidcUrl = "https://token.actions.githubusercontent.com/?sig=flushsecret";
    const baseEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_JOB: "build",
      ACTIONS_ID_TOKEN_REQUEST_URL: oidcUrl,
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
    };

    const writeTwoSteps = (spoolFile: string) => {
      spoolCiCommandTelemetry(
        {
          abstraction: "jive-abstract-library",
          command: "build",
          outcome: "success",
          startedAtMs: 1_735_200_000_000,
          durationMs: 500,
          maybeEnvironment: Option.none(),
        },
        {
          env: baseEnv,
          nowMs: 1_735_200_000_500,
          maybeDefaultBranch: Option.some("main"),
          maybeSubStepTimingsText: Option.none(),
          maybeSpoolFile: Option.some(spoolFile),
        },
      );
      spoolCiCommandTelemetry(
        {
          abstraction: "jive-abstract-library",
          command: "audit",
          outcome: "success",
          startedAtMs: 1_735_200_001_000,
          durationMs: 900,
          maybeEnvironment: Option.none(),
        },
        {
          env: baseEnv,
          nowMs: 1_735_200_001_900,
          maybeDefaultBranch: Option.some("main"),
          maybeSubStepTimingsText: Option.none(),
          maybeSpoolFile: Option.some(spoolFile),
        },
      );
    };

    // 1. Happy path: single batch flush + spool file deletion.
    const happySpool = join(dir, "happy.jsonl");
    writeTwoSteps(happySpool);
    const capturedRequests: Array<CiTelemetryCliRequest> = [];
    const flushed = await flushCiCommandTelemetry({
      env: baseEnv,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async (req) => {
        capturedRequests.push(req);
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeSpoolFile: Option.some(happySpool),
    });
    expect(flushed).toEqual({
      status: "flushed",
      organization: "jive-sh",
      sampleCount: 4,
      spoolFile: happySpool,
      message: "jive telemetry: flushed 4 sample(s) to jive-sh",
    });
    expect(capturedRequests).toHaveLength(1);
    expect(existsSync(happySpool)).toBe(false);
    const sentPayload = Schema.decodeSync(SentPayload)(Option.getOrThrow(Option.fromUndefinedOr(capturedRequests[0])).stdin);
    expect(sentPayload.metrics.map((metric) => metric.samples.length)).toEqual([2, 2]);

    // 2. Missing spool file is a silent no-op with zero CLI calls.
    let noOpCalls = 0;
    const missingResult = await flushCiCommandTelemetry({
      env: baseEnv,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => {
        noOpCalls += 1;
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeSpoolFile: Option.some(happySpool),
    });
    expect(missingResult).toEqual({
      status: "skipped",
      message: "jive telemetry: skipped flush (no spooled samples)",
    });
    expect(noOpCalls).toBe(0);

    // 3. Empty/corrupt spool file skips with zero CLI calls and deletes the spool file.
    const emptySpool = join(dir, "empty.jsonl");
    writeFileSync(emptySpool, "\nnot-json\n");
    const emptyResult = await flushCiCommandTelemetry({
      env: baseEnv,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => {
        noOpCalls += 1;
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeSpoolFile: Option.some(emptySpool),
    });
    expect(emptyResult).toEqual({
      status: "skipped",
      message: "jive telemetry: skipped flush (no valid spooled samples)",
    });
    expect(noOpCalls).toBe(0);
    expect(existsSync(emptySpool)).toBe(false);

    // 4. JIVE_CI_TELEMETRY_DISABLED skips with zero CLI calls.
    const disabledSpool = join(dir, "disabled.jsonl");
    writeTwoSteps(disabledSpool);
    const disabledResult = await flushCiCommandTelemetry({
      env: { ...baseEnv, [CI_TELEMETRY_DISABLED_ENV]: "1" },
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => {
        noOpCalls += 1;
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeSpoolFile: Option.some(disabledSpool),
    });
    expect(disabledResult).toEqual({
      status: "skipped",
      message: `jive telemetry: skipped flush (disabled via ${CI_TELEMETRY_DISABLED_ENV})`,
    });
    expect(noOpCalls).toBe(0);

    // 5. No observability connector installed fails open cleanly and deletes spool file.
    const noConnSpool = join(dir, "no-connector.jsonl");
    writeTwoSteps(noConnSpool);
    const noConnResult = await flushCiCommandTelemetry({
      env: baseEnv,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => ({
        exitCode: 1,
        stderr: "Error: no observability connector installed for organization jive-sh\n",
        timedOut: false,
      }),
      maybeSpoolFile: Option.some(noConnSpool),
    });
    expect(noConnResult).toEqual({
      status: "skipped",
      message: "jive telemetry: skipped flush for jive-sh (no observability connector installed)",
    });
    expect(existsSync(noConnSpool)).toBe(false);

    // 6. Generic CLI failure redacts secrets and still deletes spool file.
    const errSpool = join(dir, "error.jsonl");
    writeTwoSteps(errSpool);
    const errResult = await flushCiCommandTelemetry({
      env: baseEnv,
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => ({
        exitCode: 1,
        stderr: `denied for ${oidcToken} at ${oidcUrl}`,
        timedOut: false,
      }),
      maybeSpoolFile: Option.some(errSpool),
    });
    expect(errResult.status).toBe("skipped");
    expect(errResult.message).not.toContain(oidcToken);
    expect(errResult.message).not.toContain(oidcUrl);
    expect(errResult.message).toContain("[redacted]");
    expect(existsSync(errSpool)).toBe(false);

    // 7. Missing OIDC fails open with zero CLI calls and cleans up spool file.
    const noOidcSpool = join(dir, "no-oidc.jsonl");
    writeTwoSteps(noOidcSpool);
    const noOidcResult = await flushCiCommandTelemetry({
      env: { CI: "true", GITHUB_REPOSITORY: "jive-sh/jive-abstract-library", GITHUB_REPOSITORY_OWNER: "jive-sh" },
      maybeJiveBin: Option.some("/bin/jive"),
      timeoutMs: 5_000,
      runner: async () => {
        noOpCalls += 1;
        return { exitCode: 0, stderr: "", timedOut: false };
      },
      maybeSpoolFile: Option.some(noOidcSpool),
    });
    expect(noOidcResult.status).toBe("skipped");
    expect(noOpCalls).toBe(0);
    expect(existsSync(noOidcSpool)).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  });
});

describe("CI command telemetry subprocess integration", () => {
  beforeAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
    mkdirSync(SCRATCH, { recursive: true });
  });

  afterAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  function setupFakeJive(dir: string, exitCode: number, stderrText: string) {
    const binDir = join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const logFile = join(dir, "jive-invocations.jsonl");
    const fakeJive = join(binDir, "jive");
    writeFileSync(
      fakeJive,
      [
        "#!/usr/bin/env bun",
        'import { appendFileSync, existsSync, readdirSync } from "node:fs";',
        'import { join } from "node:path";',
        `const stdin = await new Response(Bun.stdin.stream()).text();`,
        'const jiveHome = process.env.JIVE_HOME ?? "";',
        'const jiveHomeExists = jiveHome !== "" && existsSync(jiveHome);',
        "const job = {",
        "  GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,",
        "  GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,",
        "  GITHUB_REPOSITORY_ID: process.env.GITHUB_REPOSITORY_ID,",
        "  GITHUB_JOB: process.env.GITHUB_JOB,",
        "  GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,",
        "  GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,",
        "  RUNNER_TEMP: process.env.RUNNER_TEMP,",
        "};",
        `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({`,
        '  args: process.argv.slice(2), stdin, ci: process.env.CI ?? "", job,',
        '  hasNpmToken: "NPM_TOKEN" in process.env, hasGithubToken: "GITHUB_TOKEN" in process.env,',
        "  jiveHome, jiveHomeExists, jiveHomeIsEmpty: jiveHomeExists && readdirSync(jiveHome).length === 0,",
        '  jiveHomeHasSession: jiveHomeExists && existsSync(join(jiveHome, "session.json")),',
        '}) + "\\n");',
        stderrText !== "" ? `process.stderr.write(${JSON.stringify(stderrText)});` : "",
        `process.exit(${exitCode});`,
      ].join("\n"),
    );
    chmodSync(fakeJive, 0o755);
    return { binDir, logFile };
  }

  function cleanCiBaseEnv(binDir: string, extra: Readonly<Record<string, string>>): Record<string, string> {
    const base: Record<string, string> = { ...currentEnvironment() };
    Reflect.deleteProperty(base, CI_TELEMETRY_ACTIVE_ENV);
    Reflect.deleteProperty(base, CI_TELEMETRY_DISABLED_ENV);
    Reflect.deleteProperty(base, CI_TELEMETRY_SPOOL_FILE_ENV);
    Reflect.deleteProperty(base, CI_STEP_TIMINGS_ENV);
    Reflect.deleteProperty(base, "CI");
    Reflect.deleteProperty(base, "GITHUB_ACTIONS");
    Reflect.deleteProperty(base, "GITHUB_REPOSITORY_ID");
    Reflect.deleteProperty(base, "GITHUB_JOB");
    Reflect.deleteProperty(base, "GITHUB_RUN_ID");
    Reflect.deleteProperty(base, "GITHUB_RUN_ATTEMPT");
    Reflect.deleteProperty(base, "RUNNER_TEMP");
    Reflect.deleteProperty(base, "JIVE_DEPLOY_ENVIRONMENT");
    Reflect.deleteProperty(base, "JIVE_ORGANIZATION");
    return {
      ...base,
      PATH: [binDir, ...Option.toArray(Option.fromUndefinedOr(process.env["PATH"]))].join(":"),
      ...extra,
    };
  }

  test("preserves stdout purity on get-config and deploy-plan while emitting exact abstraction telemetry", async () => {
    const dir = join(SCRATCH, "stdout-purity");
    mkdirSync(dir, { recursive: true });
    const { binDir, logFile } = setupFakeJive(dir, 0, "");
    const script = join(dir, "hook.ts");
    writeFileSync(
      script,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { makeCicdCommandFactory, withCiCommandTelemetry } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand, makeDeployPlanCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const getConfig = makeCicdCommand("get-config", "print config", function* () { process.stdout.write(\'{"ok":true}\\n\'); });',
        'const deployPlan = makeDeployPlanCommand("deploy-plan", "plan deploy", function* () { return { deploy: false }; });',
        'const commandName = process.argv[2] === "deploy-plan" ? "deploy-plan" : "get-config";',
        'const target = commandName === "deploy-plan" ? deployPlan : getConfig;',
        'const maybeEnvironment = Option.filter(Option.fromUndefinedOr(process.env["JIVE_DEPLOY_ENVIRONMENT"]), (v) => v !== "");',
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-library", command: commandName, maybeEnvironment },',
        "    Effect.gen(() => target.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const sharedCiEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "jive-sh/example-lib",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_JOB: "context",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token-1234",
      NPM_TOKEN: "should-not-leak",
      GITHUB_TOKEN: "gh-should-not-leak",
    };

    const getConfigRun = Bun.spawn([process.execPath, script, "get-config"], {
      env: cleanCiBaseEnv(binDir, sharedCiEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [gcStdout, gcStderr, gcExit] = await Promise.all([
      new Response(getConfigRun.stdout).text(),
      new Response(getConfigRun.stderr).text(),
      getConfigRun.exited,
    ]);
    expect(gcExit).toBe(0);
    expect(gcStdout).toBe('{"ok":true}\n');
    expect(gcStderr).toContain("jive telemetry: emitted 2 sample(s) for get-config (success) to jive-sh");

    const deployPlanRun = Bun.spawn([process.execPath, script, "deploy-plan"], {
      env: cleanCiBaseEnv(binDir, {
        ...sharedCiEnv,
        GITHUB_JOB: "build",
        JIVE_DEPLOY_ENVIRONMENT: "latest",
        JIVE_PIPELINE_CONTEXT: JSON.stringify({
          provider: "Github",
          repository: { owner: "jive-sh", name: "example-lib" },
          sourceBranch: "main",
          sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          event: { type: "COMMIT" },
        }),
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [dpStdout, dpStderr, dpExit] = await Promise.all([
      new Response(deployPlanRun.stdout).text(),
      new Response(deployPlanRun.stderr).text(),
      deployPlanRun.exited,
    ]);
    expect(dpExit).toBe(0);
    expect(dpStdout).toBe('{"deploy":false}\n');
    expect(dpStderr).toContain("jive telemetry: emitted 2 sample(s) for deploy-plan (success) to jive-sh");

    const invocations = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => Schema.decodeSync(InvocationRecord)(line));
    expect(invocations).toHaveLength(2);

    const first = Option.getOrThrow(Option.fromUndefinedOr(invocations[0]));
    expect(first.args).toEqual(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "cicd", "--input", "-"]);
    expect(first.hasNpmToken).toBe(false);
    expect(first.hasGithubToken).toBe(false);
    expect(first.ci).toBe("true");
    const firstSample = (payload: typeof SentPayload.Type) =>
      Option.getOrThrow(Option.flatMap(Option.fromUndefinedOr(payload.metrics[0]), (metric) => Option.fromUndefinedOr(metric.samples[0])));

    const firstPayload = Schema.decodeSync(SentPayload)(first.stdin);
    expect(firstPayload.metrics.map((m) => m.name)).toEqual(["ci.step.runs", "ci.step.duration"]);
    expect(firstSample(firstPayload).attributes).toEqual({
      repository: "jive-sh/example-lib",
      abstraction: "jive-abstract-library",
      job: "context",
      step: "get-config",
      outcome: "success",
      event: "push",
      ref_category: "default_branch",
    });

    const second = Option.getOrThrow(Option.fromUndefinedOr(invocations[1]));
    const secondPayload = Schema.decodeSync(SentPayload)(second.stdin);
    expect(firstSample(secondPayload).attributes).toEqual({
      repository: "jive-sh/example-lib",
      abstraction: "jive-abstract-library",
      job: "build",
      step: "deploy-plan",
      outcome: "success",
      event: "push",
      ref_category: "default_branch",
      environment: "latest",
    });
  });

  test("aggregates delegated child hook sub-steps into a single batch tagged with the outer abstract", async () => {
    const dir = join(SCRATCH, "nested-delegation");
    mkdirSync(dir, { recursive: true });
    const { binDir, logFile } = setupFakeJive(dir, 0, "");

    const innerScript = join(dir, "inner-library-audit.ts");
    writeFileSync(
      innerScript,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { makeCicdCommandFactory, withCiCommandTelemetry, withCiStepTiming } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const audit = makeCicdCommand("audit", "inner library audit", function* () {',
        '  yield* withCiStepTiming("audit:tsc", Effect.void);',
        '  yield* withCiStepTiming("audit:lint", Effect.void);',
        "});",
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-library", command: "audit", maybeEnvironment: Option.none() },',
        "    Effect.gen(() => audit.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const outerScript = join(dir, "outer-provider-audit.ts");
    writeFileSync(
      outerScript,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { currentEnvironment, makeCicdCommandFactory, withCiCommandTelemetry, withCiStepTiming } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-resource-provider" });',
        'const audit = makeCicdCommand("audit", "outer provider audit", function* () {',
        `  const res = Bun.spawnSync([process.execPath, ${JSON.stringify(innerScript)}], { env: currentEnvironment(), stdout: "inherit", stderr: "inherit" });`,
        '  if (res.exitCode !== 0) return yield* Effect.fail("inner failed");',
        '  yield* withCiStepTiming("audit:validate-provider", Effect.void);',
        "});",
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-resource-provider", command: "audit", maybeEnvironment: Option.none() },',
        "    Effect.gen(() => audit.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const run = Bun.spawn([process.execPath, outerScript], {
      env: cleanCiBaseEnv(binDir, {
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: "jive-sh/jive-resource-provider-observability",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        GITHUB_EVENT_NAME: "pull_request",
        GITHUB_REF: "refs/pull/12/merge",
        GITHUB_JOB: "build",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-token-nested",
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(exitCode).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toContain("jive telemetry: emitted 8 sample(s) for audit (success) to jive-sh");

    const invocations = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => Schema.decodeSync(InvocationRecord)(line));
    // Critically: emitted ONCE by the outer abstract, never double-emitted by the inner library hook.
    expect(invocations).toHaveLength(1);

    const payload = Schema.decodeSync(SentPayload)(Option.getOrThrow(Option.fromUndefinedOr(invocations[0])).stdin);
    const runSamples = Option.getOrThrow(Option.fromUndefinedOr(payload.metrics[0])).samples;
    expect(runSamples.map((s) => Option.getOrThrow(attr(s, "step")))).toEqual(["audit", "audit:tsc", "audit:lint", "audit:validate-provider"]);
    for (const sample of runSamples) {
      expect(attr(sample, "abstraction")).toEqual(Option.some("jive-abstract-resource-provider"));
      expect(attr(sample, "ref_category")).toEqual(Option.some("pull_request"));
    }
  });

  test("preserves hook failure exit code while emitting failure telemetry, and fails open on CLI errors", async () => {
    const dir = join(SCRATCH, "failure-and-fail-open");
    mkdirSync(dir, { recursive: true });
    const oidcToken = "super-secret-oidc-token-9999";
    const { binDir: okBin, logFile: okLog } = setupFakeJive(dir, 0, "");
    const failDir = join(dir, "broken-cli");
    mkdirSync(failDir, { recursive: true });
    const { binDir: brokenBin } = setupFakeJive(failDir, 1, `missing grant (${oidcToken})\n`);

    const script = join(dir, "hook.ts");
    writeFileSync(
      script,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { makeCicdCommandFactory, withCiCommandTelemetry } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const failHook = makeCicdCommand("audit", "failing audit", function* () { return yield* Effect.fail("lint broke"); });',
        'const okHook = makeCicdCommand("build", "ok build", function* () { process.stdout.write("clean-out\\n"); });',
        'const commandName = process.argv[2] === "fail" ? "audit" : "build";',
        'const target = commandName === "audit" ? failHook : okHook;',
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-library", command: commandName, maybeEnvironment: Option.none() },',
        "    Effect.gen(() => target.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const ciEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_JOB: "build",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
    };

    // Failing hook still exits 1 and emits outcome=failure.
    const failedRun = Bun.spawn([process.execPath, script, "fail"], {
      env: cleanCiBaseEnv(okBin, ciEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, failStderr, failExit] = await Promise.all([new Response(failedRun.stdout).text(), new Response(failedRun.stderr).text(), failedRun.exited]);
    expect(failExit).toBe(1);
    expect(failStderr).toContain("✗ lint broke");
    expect(failStderr).toContain("jive telemetry: emitted 2 sample(s) for audit (failure) to jive-sh");
    const loggedFailure = Schema.decodeSync(SentPayload)(Schema.decodeSync(InvocationRecord)(readFileSync(okLog, "utf8").trim()).stdin);
    const loggedSample = Option.getOrThrow(
      Option.flatMap(Option.fromUndefinedOr(loggedFailure.metrics[0]), (metric) => Option.fromUndefinedOr(metric.samples[0])),
    );
    expect(attr(loggedSample, "outcome")).toEqual(Option.some("failure"));

    // Broken telemetry CLI still exits 0, keeps stdout clean, and scrubs OIDC token from stderr.
    const failOpenRun = Bun.spawn([process.execPath, script, "ok"], {
      env: cleanCiBaseEnv(brokenBin, ciEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [foStdout, foStderr, foExit] = await Promise.all([
      new Response(failOpenRun.stdout).text(),
      new Response(failOpenRun.stderr).text(),
      failOpenRun.exited,
    ]);
    expect(foExit).toBe(0);
    expect(foStdout).toBe("clean-out\n");
    expect(foStderr).toContain("jive telemetry: skipped for build (missing grant ([redacted]))");
    expect(foStderr).not.toContain(oidcToken);

    // Outside CI, jive CLI is never called and stderr is silent.
    const localDir = join(dir, "local-run");
    mkdirSync(localDir, { recursive: true });
    const { binDir: localBin, logFile: localLog } = setupFakeJive(localDir, 0, "");
    const localRun = Bun.spawn([process.execPath, script, "ok"], {
      env: cleanCiBaseEnv(localBin, {
        GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: oidcToken,
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [localStdout, localStderr, localExit] = await Promise.all([
      new Response(localRun.stdout).text(),
      new Response(localRun.stderr).text(),
      localRun.exited,
    ]);
    expect(localExit).toBe(0);
    expect(localStdout).toBe("clean-out\n");
    expect(localStderr).toBe("");
    expect(existsSync(localLog)).toBe(false);
  });

  test("isolates JIVE_HOME to a fresh empty directory and cleans it up so the CLI cannot reuse a personal session", async () => {
    const dir = join(SCRATCH, "isolated-jive-home");
    mkdirSync(dir, { recursive: true });
    const { binDir, logFile } = setupFakeJive(dir, 0, "");

    const staleJiveHome = join(dir, "stale-jive-home");
    mkdirSync(staleJiveHome, { recursive: true });
    writeFileSync(join(staleJiveHome, "session.json"), '{"token":"stale"}\n');

    const fakeUserHome = join(dir, "fake-home");
    mkdirSync(join(fakeUserHome, ".jive"), { recursive: true });
    writeFileSync(join(fakeUserHome, ".jive", "session.json"), '{"token":"stale-home"}\n');

    const runnerTemp = join(dir, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });

    const script = join(dir, "hook.ts");
    writeFileSync(
      script,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { makeCicdCommandFactory, withCiCommandTelemetry } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const deploy = makeCicdCommand("deploy", "deploy hook", function* () {});',
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-library", command: "deploy", maybeEnvironment: Option.none() },',
        "    Effect.gen(() => deploy.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const run = Bun.spawn([process.execPath, script], {
      env: cleanCiBaseEnv(binDir, {
        CI: "true",
        GITHUB_ACTIONS: "true",
        GITHUB_REPOSITORY: "jive-sh/organization",
        GITHUB_REPOSITORY_OWNER: "jive-sh",
        GITHUB_EVENT_NAME: "push",
        GITHUB_REF: "refs/heads/main",
        GITHUB_JOB: "deploy",
        HOME: fakeUserHome,
        JIVE_HOME: staleJiveHome,
        RUNNER_TEMP: runnerTemp,
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-token-isolated",
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("jive telemetry: emitted 2 sample(s) for deploy (success) to jive-sh");

    const record = Schema.decodeSync(InvocationRecord)(readFileSync(logFile, "utf8").trim());
    expect(record.jiveHome).not.toBe("");
    expect(record.jiveHome).not.toBe(staleJiveHome);
    expect(record.jiveHome.startsWith(runnerTemp)).toBe(true);
    expect(record.jiveHomeExists).toBe(true);
    expect(record.jiveHomeHasSession).toBe(false);
    // The isolated empty JIVE_HOME directory is cleaned up after the CLI exits.
    expect(existsSync(record.jiveHome)).toBe(false);
  });

  test("makeCicdCommandFactory and defineAuditCommand skip automatic CI telemetry emission while disabled", async () => {
    const dir = join(SCRATCH, "automatic-disabled");
    mkdirSync(dir, { recursive: true });
    const { binDir, logFile } = setupFakeJive(dir, 0, "");

    const script = join(dir, "hook.ts");
    writeFileSync(
      script,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { AuditBuildTargetMode, BaseAuditMode, defineAuditCommand, makeCicdCommandFactory } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const getConfig = makeCicdCommand("get-config", "print config", function* () { process.stdout.write(\'{"ok":true}\\n\'); });',
        "const audit = defineAuditCommand({",
        '  abstraction: "jive-abstract-library",',
        '  description: "noop audit",',
        "  layer: Layer.empty,",
        "  maybeManifest: Option.none(),",
        "  globalInputMatchers: [],",
        "  lintExtensions: [],",
        "  phases: [],",
        '  buildTargetMode: AuditBuildTargetMode.Custom({ handle: () => Effect.succeed("handled") }),',
        "  baseAuditMode: BaseAuditMode.InProcess(),",
        "});",
        'const run = process.argv[2] === "audit"',
        "  ? Effect.gen(() => audit.run({ flags: { all: false }, args: [] }))",
        "  : Effect.gen(() => getConfig.run({ flags: {}, args: [] }));",
        "BunRuntime.runMain(run);",
      ].join("\n"),
    );

    const ciEnv = {
      CI: "true",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      GITHUB_JOB: "build",
      JIVE_BUILD_TARGET: "custom-noop",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-token-disabled",
    };

    const getConfigRun = Bun.spawn([process.execPath, script, "get-config"], {
      env: cleanCiBaseEnv(binDir, ciEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [gcStdout, gcStderr, gcExit] = await Promise.all([
      new Response(getConfigRun.stdout).text(),
      new Response(getConfigRun.stderr).text(),
      getConfigRun.exited,
    ]);
    expect(gcExit).toBe(0);
    expect(gcStdout).toBe('{"ok":true}\n');
    expect(gcStderr).toBe("");

    const auditRun = Bun.spawn([process.execPath, script, "audit"], {
      env: cleanCiBaseEnv(binDir, ciEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [auditStdout, auditStderr, auditExit] = await Promise.all([
      new Response(auditRun.stdout).text(),
      new Response(auditRun.stderr).text(),
      auditRun.exited,
    ]);
    expect(auditExit).toBe(0);
    expect(auditStdout).toBe("");
    expect(auditStderr).toBe("");
    expect(existsSync(logFile)).toBe(false);
  });

  test("a refused job session skips the flush without a second login or personal fallback", async () => {
    const dir = join(SCRATCH, "flush-refused-job");
    const runnerTemp = join(dir, "runner-temp");
    const home = join(dir, "runner-home");
    mkdirSync(runnerTemp, { recursive: true });
    mkdirSync(home, { recursive: true });
    const personal = join(home, "session.json");
    const original = '{"token":"fake-personal-token"}';
    writeFileSync(personal, original);
    const refusal = "This job has no active CI session for the requested organization.";
    const { binDir, logFile } = setupFakeJive(dir, 1, refusal);
    const env = cleanCiBaseEnv(binDir, {
      ...githubJob,
      CI: "true",
      RUNNER_TEMP: runnerTemp,
      JIVE_HOME: home,
      JIVE_ORGANIZATION: "jive-sh",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fake-request-token",
    });
    const spooled = spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "audit",
        outcome: "failure",
        startedAtMs: 1_735_200_000_000,
        durationMs: 500,
        maybeEnvironment: Option.none(),
      },
      {
        env,
        nowMs: 1_735_200_000_500,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.none(),
        maybeSpoolFile: Option.none(),
      },
    );
    expect(spooled.status).toBe("spooled");
    const spool = Option.getOrThrow(resolveCiTelemetrySpoolFile(env));
    expect(existsSync(spool)).toBe(true);
    const flush = Bun.spawn([process.execPath, ENTRYPOINT_PATH, "cicd", "flush-telemetry"], { env, stdout: "pipe", stderr: "pipe" });
    const [out, err, exit] = await Promise.all([new Response(flush.stdout).text(), new Response(flush.stderr).text(), flush.exited]);
    expect(exit).toBe(0);
    expect(out).toBe("");
    expect(err).toContain("skipped flush for jive-sh");
    expect(err).toContain(refusal);
    expect(existsSync(spool)).toBe(false);
    expect(err).not.toContain("fake-personal-token");
    expect(err).not.toContain("fake-request-token");

    const invocations = readFileSync(logFile, "utf8").trim().split("\n");
    expect(invocations).toHaveLength(1);
    const call = Schema.decodeSync(InvocationRecord)(Option.getOrThrow(Option.fromUndefinedOr(invocations[0])));
    expect(call.args.slice(0, 4)).toEqual(["org", "jive-sh", "on", "observability.metric"]);
    expect(call.job).toEqual({ ...githubJob, RUNNER_TEMP: runnerTemp });
    expect(call.jiveHome).not.toBe(home);
    expect(call.jiveHomeIsEmpty).toBe(true);
    expect(existsSync(call.jiveHome)).toBe(false);
    expect(readFileSync(personal, "utf8")).toBe(original);
  });

  test("spools multiple CI steps with zero per-step CLI calls and flushes once via jive-library cicd flush-telemetry", async () => {
    const dir = join(SCRATCH, "spool-and-flush-cli");
    mkdirSync(dir, { recursive: true });
    const runnerTemp = join(dir, "runner-temp");
    mkdirSync(runnerTemp, { recursive: true });
    const { binDir, logFile } = setupFakeJive(dir, 0, "");

    const script = join(dir, "step.ts");
    writeFileSync(
      script,
      [
        'import { Effect, Layer, Option } from "effect";',
        'import { BunRuntime } from "@effect/platform-bun";',
        `import { makeCicdCommandFactory, withCiCommandTelemetry, withCiStepTiming } from ${JSON.stringify(INDEX_PATH)};`,
        'const { makeCicdCommand, makeDeployPlanCommand } = makeCicdCommandFactory(Layer.empty, { abstraction: "jive-abstract-library" });',
        'const buildHook = makeCicdCommand("build", "build", function* () { yield* withCiStepTiming("build:compile", Effect.void); });',
        'const auditHook = makeCicdCommand("audit", "failing audit", function* () { return yield* Effect.fail("audit broke"); });',
        'const deployPlanHook = makeDeployPlanCommand("deploy-plan", "plan", function* () { return { deploy: false }; });',
        'const commandName = process.argv[2] ?? "build";',
        'const target = commandName === "audit" ? auditHook : commandName === "deploy-plan" ? deployPlanHook : buildHook;',
        'const maybeEnvironment = Option.filter(Option.fromUndefinedOr(process.env["JIVE_DEPLOY_ENVIRONMENT"]), (v) => v !== "");',
        "BunRuntime.runMain(",
        "  withCiCommandTelemetry(",
        '    { abstraction: "jive-abstract-library", command: commandName, maybeEnvironment },',
        "    Effect.gen(() => target.run({ flags: {}, args: [] })),",
        "  ),",
        ");",
      ].join("\n"),
    );

    const jobEnv = {
      CI: "true",
      ...githubJob,
      GITHUB_REPOSITORY_OWNER: "jive-sh",
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/heads/main",
      RUNNER_TEMP: runnerTemp,
      JIVE_HOME: join(dir, "runner-home"),
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-token-batched",
      NPM_TOKEN: "npm-must-not-leak",
      GITHUB_TOKEN: "gh-must-not-leak",
    };

    const expectedSpoolFile = join(runnerTemp, "jive-ci-telemetry-530500001-2-build.jsonl");

    // Step 1: build (success + 1 sub-step) -> spooled locally, ZERO jive CLI calls.
    const buildRun = Bun.spawn([process.execPath, script, "build"], {
      env: cleanCiBaseEnv(binDir, jobEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [buildOut, buildErr, buildExit] = await Promise.all([new Response(buildRun.stdout).text(), new Response(buildRun.stderr).text(), buildRun.exited]);
    expect(buildExit).toBe(0);
    expect(buildOut).toBe("");
    expect(buildErr).toContain("jive telemetry: spooled 4 sample(s) for build (success)");
    expect(existsSync(logFile)).toBe(false);

    // Step 2: audit (failure) -> still spooled locally, ZERO jive CLI calls.
    const auditRun = Bun.spawn([process.execPath, script, "audit"], {
      env: cleanCiBaseEnv(binDir, jobEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, auditErr, auditExit] = await Promise.all([new Response(auditRun.stdout).text(), new Response(auditRun.stderr).text(), auditRun.exited]);
    expect(auditExit).toBe(1);
    expect(auditErr).toContain("jive telemetry: spooled 2 sample(s) for audit (failure)");
    expect(existsSync(logFile)).toBe(false);

    // Step 3: deploy-plan (stdout JSON must stay pure) -> spooled locally, ZERO jive CLI calls.
    const planRun = Bun.spawn([process.execPath, script, "deploy-plan"], {
      env: cleanCiBaseEnv(binDir, {
        ...jobEnv,
        JIVE_DEPLOY_ENVIRONMENT: "latest",
        JIVE_PIPELINE_CONTEXT: JSON.stringify({
          provider: "Github",
          repository: { owner: "jive-sh", name: "jive-abstract-library" },
          sourceBranch: "main",
          sourceCommitSha: "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
          event: { type: "COMMIT" },
        }),
      }),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [planOut, planErr, planExit] = await Promise.all([new Response(planRun.stdout).text(), new Response(planRun.stderr).text(), planRun.exited]);
    expect(planExit).toBe(0);
    expect(planOut).toBe('{"deploy":false}\n');
    expect(planErr).toContain("jive telemetry: spooled 2 sample(s) for deploy-plan (success)");
    expect(existsSync(logFile)).toBe(false);
    expect(existsSync(expectedSpoolFile)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(expectedSpoolFile).mode & 0o777).toBe(0o600);
    }

    // End-of-job flush via `jive-library cicd flush-telemetry`: sends EXACTLY ONE batch and deletes spool file.
    const flushRun = Bun.spawn([process.execPath, ENTRYPOINT_PATH, "cicd", "flush-telemetry"], {
      env: cleanCiBaseEnv(binDir, jobEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [flushOut, flushErr, flushExit] = await Promise.all([new Response(flushRun.stdout).text(), new Response(flushRun.stderr).text(), flushRun.exited]);
    expect(flushExit).toBe(0);
    expect(flushOut).toBe("");
    expect(flushErr).toContain("jive telemetry: flushed 8 sample(s) to jive-sh");
    expect(existsSync(expectedSpoolFile)).toBe(false);

    const invocations = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => Schema.decodeSync(InvocationRecord)(line));
    expect(invocations).toHaveLength(1);

    const single = Option.getOrThrow(Option.fromUndefinedOr(invocations[0]));
    expect(single.args).toEqual(["org", "jive-sh", "on", "observability.metric", "ingestBatch", "--id", "cicd", "--input", "-"]);
    expect(single.hasNpmToken).toBe(false);
    expect(single.hasGithubToken).toBe(false);
    expect(single.ci).toBe("true");
    expect(single.job).toEqual({ ...githubJob, RUNNER_TEMP: runnerTemp });
    expect(single.jiveHome).not.toBe(jobEnv.JIVE_HOME);
    expect(single.jiveHome).not.toBe(runnerTemp);
    expect(single.jiveHomeIsEmpty).toBe(true);
    expect(existsSync(single.jiveHome)).toBe(false);
    for (const secret of [jobEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN, jobEnv.ACTIONS_ID_TOKEN_REQUEST_URL, jobEnv.NPM_TOKEN, jobEnv.GITHUB_TOKEN]) {
      expect(flushErr).not.toContain(secret);
      expect(single.stdin).not.toContain(secret);
    }

    const payload = Schema.decodeSync(SentPayload)(single.stdin);
    expect(payload.metrics.map((metric) => metric.name)).toEqual(["ci.step.runs", "ci.step.duration"]);
    const runSamples = Option.getOrThrow(Option.fromUndefinedOr(payload.metrics[0])).samples;
    expect(runSamples.map((sample) => ({ step: Option.getOrThrow(attr(sample, "step")), outcome: Option.getOrThrow(attr(sample, "outcome")) }))).toEqual([
      { step: "build", outcome: "success" },
      { step: "build:compile", outcome: "success" },
      { step: "audit", outcome: "failure" },
      { step: "deploy-plan", outcome: "success" },
    ]);
    const deployPlanSample = Option.getOrThrow(Option.fromUndefinedOr(runSamples[3]));
    expect(attr(deployPlanSample, "environment")).toEqual(Option.some("latest"));

    // Second flush is a clean no-op with zero additional CLI calls.
    const secondFlush = Bun.spawn([process.execPath, ENTRYPOINT_PATH, "cicd", "flush-telemetry"], {
      env: cleanCiBaseEnv(binDir, jobEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [secondOut, secondErr, secondExit] = await Promise.all([
      new Response(secondFlush.stdout).text(),
      new Response(secondFlush.stderr).text(),
      secondFlush.exited,
    ]);
    expect(secondExit).toBe(0);
    expect(secondOut).toBe("");
    expect(secondErr).toContain("jive telemetry: skipped flush (no spooled samples)");
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toHaveLength(1);

    // Explicit --spool-file fails open when org has no observability connector installed and deletes spool file.
    const noConnDir = join(dir, "no-conn");
    mkdirSync(noConnDir, { recursive: true });
    const { binDir: noConnBin } = setupFakeJive(noConnDir, 1, "connector not found for observability.metric\n");
    const explicitSpool = join(noConnDir, "explicit.jsonl");
    spoolCiCommandTelemetry(
      {
        abstraction: "jive-abstract-library",
        command: "build",
        outcome: "success",
        startedAtMs: 1_735_200_000_000,
        durationMs: 250,
        maybeEnvironment: Option.none(),
      },
      {
        env: jobEnv,
        nowMs: 1_735_200_000_250,
        maybeDefaultBranch: Option.some("main"),
        maybeSubStepTimingsText: Option.none(),
        maybeSpoolFile: Option.some(explicitSpool),
      },
    );
    expect(existsSync(explicitSpool)).toBe(true);

    const noConnFlush = Bun.spawn([process.execPath, ENTRYPOINT_PATH, "cicd", "flush-telemetry", "--spool-file", explicitSpool], {
      env: cleanCiBaseEnv(noConnBin, jobEnv),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [noConnOut, noConnErr, noConnExit] = await Promise.all([
      new Response(noConnFlush.stdout).text(),
      new Response(noConnFlush.stderr).text(),
      noConnFlush.exited,
    ]);
    expect(noConnExit).toBe(0);
    expect(noConnOut).toBe("");
    expect(noConnErr).toContain("jive telemetry: skipped flush for jive-sh (no observability connector installed)");
    expect(existsSync(explicitSpool)).toBe(false);
  });
});
