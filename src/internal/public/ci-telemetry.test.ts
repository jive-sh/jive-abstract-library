import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Option, Record as Rec, Schema } from "effect";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkEnvironment, currentEnvironment } from "../common/environment";
import { CI_STEP_TIMINGS_ENV } from "./ci-step-timing";
import {
  CI_TELEMETRY_ACTIVE_ENV,
  CI_TELEMETRY_DISABLED_ENV,
  buildCiCommandTelemetryPayload,
  buildCiTelemetryCliCommand,
  buildCiTelemetryCliEnv,
  classifyCiRefCategory,
  emitCiCommandTelemetry,
  isCiEnvironment,
  parseCiStepTimings,
  redactCiTelemetryText,
  resolveCiJob,
  resolveCiOrganization,
  resolveCiRepository,
  type CiTelemetryCliRequest,
} from "./ci-telemetry";

setDefaultTimeout(60_000);

const SCRATCH = resolve(import.meta.dir, "../../../.scratch/ci-telemetry-test");
const INDEX_PATH = resolve(import.meta.dir, "../../index.ts");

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
    jiveHome: Schema.String,
    jiveHomeExists: Schema.Boolean,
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
        PATH: "/usr/bin",
        HOME: "/home/runner",
        JIVE_HOME: "/stale/jive-home",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      },
      Option.some("/runner-temp/jive-ci-telemetry-home-abc"),
    );
    expect(isolatedWithEmptyHome).toEqual({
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
        'import { appendFileSync, existsSync } from "node:fs";',
        'import { join } from "node:path";',
        `const stdin = await new Response(Bun.stdin.stream()).text();`,
        'const jiveHome = process.env.JIVE_HOME ?? "";',
        `appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args: process.argv.slice(2), stdin, hasNpmToken: "NPM_TOKEN" in process.env, hasGithubToken: "GITHUB_TOKEN" in process.env, ci: process.env.CI ?? "", jiveHome, jiveHomeExists: jiveHome !== "" && existsSync(jiveHome), jiveHomeHasSession: jiveHome !== "" && existsSync(join(jiveHome, "session.json")) }) + "\\n");`,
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
    Reflect.deleteProperty(base, CI_STEP_TIMINGS_ENV);
    Reflect.deleteProperty(base, "CI");
    Reflect.deleteProperty(base, "GITHUB_ACTIONS");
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

  test("isolates JIVE_HOME to a fresh empty directory and cleans it up so stale session.json never hijacks CI OIDC", async () => {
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
});
