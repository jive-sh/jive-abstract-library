/**
 * Emits low-cardinality CI command and sub-step telemetry metrics from Jive abstraction `cicd`
 * commands to an organization's bound observability connector via the vendor-agnostic CLI v2 command:
 *
 *   jive org <org> on observability.metric ingestBatch --id cicd --input -
 *
 * Relies solely on GitHub Actions CI OIDC (`id-token: write`) with zero GitHub Actions secrets,
 * zero direct HTTP calls, and zero vendor-specific names or endpoints. Telemetry emission runs only
 * in CI and is strictly fail-open so missing OIDC tokens, missing connectors, missing grants, or
 * transient CLI/network errors never pollute stdout or fail a hook.
 */

import { Array as Arr, Cause, Effect, Exit, Option, Record as Rec, Schema, pipe } from "effect";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV } from "../common/constants";
import { currentEnvironment } from "../common/environment";
import { CI_STEP_TIMINGS_ENV, type CiStepOutcome } from "./ci-step-timing";

export { CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV };
export const TELEMETRY_NAMESPACE = "cicd";
export const TELEMETRY_RESOURCE_TARGET = "observability.metric";
export const TELEMETRY_ACTION = "ingestBatch";
export const DEFAULT_CI_TELEMETRY_TIMEOUT_MS = 15_000;
export const UNKNOWN_ABSTRACTION = "unknown";

const NamedCiJob = Schema.Literals(["context", "build", "deploy"]);
export type TrackedCiJob = typeof NamedCiJob.Type | "other";

const ExecutedCiOutcome = Schema.Literals(["success", "failure", "cancelled"]);
const NamedCiEvent = Schema.Literals(["push", "pull_request", "workflow_dispatch"]);
export type CiEventCategory = typeof NamedCiEvent.Type | "other";
export type CiRefCategory = "default_branch" | "branch" | "pull_request" | "tag" | "other";
export type CiMetricKind = "gauge" | "counter" | "histogram";

/** Mirrors `MetricSample` in `jive-resource-provider-observability`. */
export interface CiMetricSample {
  readonly timestamp: number;
  readonly value: number;
  readonly kind: CiMetricKind;
  readonly attributes: Readonly<Record<string, string>>;
}

/** Mirrors `MetricBatchItem` in `jive-resource-provider-observability`. */
export interface CiMetricBatchItem {
  readonly name: string;
  readonly unit: string;
  readonly samples: ReadonlyArray<CiMetricSample>;
}

/** Stdin `--input -` payload for `observability.metric ingestBatch` (paired with `--id <namespace>`). */
export interface CiIngestBatchInput {
  readonly metrics: ReadonlyArray<CiMetricBatchItem>;
}

export interface CiStepTimingEntry {
  readonly step: string;
  readonly outcome: CiStepOutcome;
  readonly durationMs: number;
  readonly maybeStartedAtMs: Option.Option<number>;
}

export interface CiCommandTelemetryInput {
  /** Exact abstract package name supplied by the abstract itself (for example `"jive-abstract-library"`). */
  readonly abstraction: string;
  /** Command/hook name being executed (for example `"get-config"`, `"build"`, `"audit"`, `"deploy-plan"`, `"upload-artifacts"`, `"deploy"`). */
  readonly command: string;
  /** Target deploy environment when running a deploy or deploy-plan hook. */
  readonly maybeEnvironment: Option.Option<string>;
}

export interface CiCommandTelemetryRecord extends CiCommandTelemetryInput {
  readonly outcome: CiStepOutcome;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface CiTelemetryCliRequest {
  readonly command: ReadonlyArray<string>;
  readonly stdin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface CiTelemetryCliResponse {
  readonly exitCode: number;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export type CiTelemetryCliRunner = (request: CiTelemetryCliRequest) => Promise<CiTelemetryCliResponse>;

export interface CiCommandTelemetryEmitOptions {
  readonly env: Readonly<Record<string, string>>;
  readonly nowMs: number;
  readonly maybeJiveBin: Option.Option<string>;
  readonly timeoutMs: number;
  readonly runner: CiTelemetryCliRunner;
  readonly maybeDefaultBranch: Option.Option<string>;
  readonly maybeSubStepTimingsText: Option.Option<string>;
}

export type EmitCiCommandTelemetryResult =
  | { readonly status: "emitted"; readonly organization: string; readonly sampleCount: number; readonly message: string }
  | { readonly status: "skipped"; readonly message: string };

const ORGANIZATION_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const STEP_NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const ABSTRACTION_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;

const RawStepTiming = Schema.fromJsonString(
  Schema.Struct({
    step: Schema.String,
    durationMs: Schema.Number,
    outcome: Schema.String,
    startedAtMs: Schema.OptionFromOptionalKey(Schema.Number),
  }),
);

const PipelineContextRepository = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.Struct({
      owner: Schema.NonEmptyString,
      name: Schema.NonEmptyString,
    }),
  }),
);

const GithubEventDefaultBranch = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.OptionFromOptionalKey(
      Schema.Struct({
        default_branch: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
      }),
    ),
  }),
);

const trimmed = (maybeRaw: Option.Option<string>): Option.Option<string> =>
  pipe(
    maybeRaw,
    Option.map((raw) => raw.trim()),
    Option.filter((text) => text !== ""),
  );

const isTruthyFlag = (maybeRaw: Option.Option<string>): boolean =>
  Option.exists(trimmed(maybeRaw), (value) => {
    const lowered = value.toLowerCase();
    return lowered === "true" || lowered === "1";
  });

/** True when running inside a CI environment (GitHub Actions or `CI=true`/`CI=1`) and telemetry is not disabled. */
export function isCiEnvironment(env: Readonly<Record<string, string>>): boolean {
  if (isTruthyFlag(Rec.get(env, CI_TELEMETRY_DISABLED_ENV))) return false;
  return isTruthyFlag(Rec.get(env, "CI")) || isTruthyFlag(Rec.get(env, "GITHUB_ACTIONS"));
}

/** Normalizes an abstract package name; none when empty or invalid. */
export function normalizeCiAbstraction(maybeRaw: Option.Option<string>): Option.Option<string> {
  return pipe(
    trimmed(maybeRaw),
    Option.map((name) => name.toLowerCase()),
    Option.filter((name) => ABSTRACTION_PATTERN.test(name)),
  );
}

/** Normalizes a step or command name; none when empty or invalid. */
export function normalizeCiStepName(maybeRaw: Option.Option<string>): Option.Option<string> {
  return pipe(
    trimmed(maybeRaw),
    Option.map((name) => name.toLowerCase()),
    Option.filter((name) => STEP_NAME_PATTERN.test(name)),
  );
}

/** Resolves the low-cardinality pipeline job tag from `GITHUB_JOB` or the hook command name. */
export function resolveCiJob(input: { readonly command: string; readonly maybeGithubJob: Option.Option<string> }): TrackedCiJob {
  const maybeExplicit = pipe(
    trimmed(input.maybeGithubJob),
    Option.map((name) => name.toLowerCase()),
    Option.filter(Schema.is(NamedCiJob)),
  );
  if (Option.isSome(maybeExplicit)) return maybeExplicit.value;

  const command = input.command.trim().toLowerCase();
  switch (command) {
    case "get-config":
    case "build-plan":
    case "build:plan":
      return "context";
    case "build":
    case "audit":
    case "deploy-plan":
    case "deploy:plan":
    case "upload-artifacts":
      return "build";
    case "deploy":
      return "deploy";
    default:
      return "other";
  }
}

function pipelineContextRepo(maybePipelineContext: Option.Option<string>): Option.Option<{ readonly owner: string; readonly name: string }> {
  return pipe(
    trimmed(maybePipelineContext),
    Option.flatMap((text) => Schema.decodeUnknownOption(PipelineContextRepository, { onExcessProperty: "ignore" })(text)),
    Option.map(({ repository }) => repository),
  );
}

/** Resolves the target Jive organization from `JIVE_ORGANIZATION`, `GITHUB_REPOSITORY_OWNER`, or `JIVE_PIPELINE_CONTEXT`. */
export function resolveCiOrganization(input: {
  readonly maybeExplicitOrganization: Option.Option<string>;
  readonly maybeRepositoryOwner: Option.Option<string>;
  readonly maybePipelineContext: Option.Option<string>;
}): Option.Option<string> {
  return pipe(
    trimmed(input.maybeExplicitOrganization),
    Option.orElse(() => trimmed(input.maybeRepositoryOwner)),
    Option.orElse(() => Option.map(pipelineContextRepo(input.maybePipelineContext), ({ owner }) => owner)),
    Option.map((name) => name.toLowerCase()),
    Option.filter((name) => ORGANIZATION_PATTERN.test(name)),
  );
}

/** Resolves the `owner/name` repository tag from `GITHUB_REPOSITORY` or `JIVE_PIPELINE_CONTEXT`. */
export function resolveCiRepository(input: {
  readonly maybeGithubRepository: Option.Option<string>;
  readonly maybePipelineContext: Option.Option<string>;
}): string {
  return pipe(
    trimmed(input.maybeGithubRepository),
    Option.orElse(() => Option.map(pipelineContextRepo(input.maybePipelineContext), ({ owner, name }) => `${owner}/${name}`)),
    Option.getOrElse(() => "unknown"),
  );
}

export function normalizeCiEventName(maybeEventName: Option.Option<string>): CiEventCategory {
  return pipe(
    trimmed(maybeEventName),
    Option.map((name) => name.toLowerCase()),
    Option.filter(Schema.is(NamedCiEvent)),
    Option.getOrElse(() => "other" as const),
  );
}

export function classifyCiRefCategory(input: {
  readonly maybeEventName: Option.Option<string>;
  readonly maybeRef: Option.Option<string>;
  readonly maybeDefaultBranch: Option.Option<string>;
}): CiRefCategory {
  const maybeRef = trimmed(input.maybeRef);
  const refStartsWith = (prefix: string) => Option.exists(maybeRef, (ref) => ref.startsWith(prefix));
  if (normalizeCiEventName(input.maybeEventName) === "pull_request" || refStartsWith("refs/pull/")) {
    return "pull_request";
  }
  if (refStartsWith("refs/tags/")) {
    return "tag";
  }
  const defaultBranch = Option.getOrElse(trimmed(input.maybeDefaultBranch), () => "main");
  if (Option.contains(maybeRef, `refs/heads/${defaultBranch}`)) {
    return "default_branch";
  }
  if (refStartsWith("refs/heads/")) {
    return "branch";
  }
  return "other";
}

/**
 * Parses NDJSON step timing records written by `withCiStepTiming` / `recordCiStepTiming`, ignoring blank
 * or malformed lines so a partial or corrupted timing log never blocks telemetry emission.
 */
export function parseCiStepTimings(rawText: string): ReadonlyArray<CiStepTimingEntry> {
  const entries: Array<CiStepTimingEntry> = [];
  for (const line of rawText.split(/\r?\n/)) {
    const text = line.trim();
    if (text === "") continue;
    const maybeDecoded = Schema.decodeUnknownOption(RawStepTiming)(text);
    if (Option.isNone(maybeDecoded)) continue;
    const raw = maybeDecoded.value;
    const step = raw.step.trim().toLowerCase();
    const outcome = raw.outcome.trim().toLowerCase();
    if (!STEP_NAME_PATTERN.test(step) || !Schema.is(ExecutedCiOutcome)(outcome)) continue;
    if (!Number.isFinite(raw.durationMs) || raw.durationMs < 0) continue;
    const maybeStartedAtMs = pipe(
      raw.startedAtMs,
      Option.map(Math.round),
      Option.filter((moment) => Number.isSafeInteger(moment) && moment > 0),
    );
    entries.push({
      step,
      outcome,
      durationMs: Math.round(raw.durationMs),
      maybeStartedAtMs,
    });
  }
  return entries;
}

export interface BuildCiCommandTelemetryPayloadInput {
  readonly repository: string;
  readonly abstraction: string;
  readonly job: TrackedCiJob;
  readonly command: string;
  readonly outcome: CiStepOutcome;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly maybeEventName: Option.Option<string>;
  readonly maybeRef: Option.Option<string>;
  readonly maybeDefaultBranch: Option.Option<string>;
  readonly maybeEnvironment: Option.Option<string>;
  readonly nowMs: number;
  readonly subStepTimings: ReadonlyArray<CiStepTimingEntry>;
}

/**
 * Builds a low-cardinality `observability.metric` `ingestBatch` input matching
 * `jive-resource-provider-observability`'s `metricBatchItem` schema for one command and its sub-steps.
 */
export function buildCiCommandTelemetryPayload(input: BuildCiCommandTelemetryPayloadInput): CiIngestBatchInput {
  const timestamp = Number.isFinite(input.nowMs) && input.nowMs > 0 ? Math.round(input.nowMs) : Date.now();
  const repository = input.repository.trim() || "unknown";
  const abstraction = Option.getOrElse(normalizeCiAbstraction(Option.some(input.abstraction)), () => UNKNOWN_ABSTRACTION);
  const event = normalizeCiEventName(input.maybeEventName);
  const refCategory = classifyCiRefCategory({
    maybeEventName: input.maybeEventName,
    maybeRef: input.maybeRef,
    maybeDefaultBranch: input.maybeDefaultBranch,
  });
  const environmentAttribute: Readonly<Record<string, string>> = pipe(
    trimmed(input.maybeEnvironment),
    Option.filter((environment) => ENVIRONMENT_PATTERN.test(environment)),
    Option.match({ onNone: () => ({}), onSome: (environment) => ({ environment }) }),
  );

  const attributesOf = (step: string, outcome: CiStepOutcome): Readonly<Record<string, string>> => ({
    repository,
    abstraction,
    job: input.job,
    step,
    outcome,
    event,
    ref_category: refCategory,
    ...environmentAttribute,
  });

  const maybeCommandStep = normalizeCiStepName(Option.some(input.command));
  const commandEntries: ReadonlyArray<CiStepTimingEntry> = Option.match(maybeCommandStep, {
    onNone: () => [],
    onSome: (step) => [
      {
        step,
        outcome: input.outcome,
        durationMs: Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0)),
        maybeStartedAtMs:
          Number.isSafeInteger(Math.round(input.startedAtMs)) && input.startedAtMs > 0 ? Option.some(Math.round(input.startedAtMs)) : Option.none(),
      },
    ],
  });

  const allTimings: ReadonlyArray<CiStepTimingEntry> = [...commandEntries, ...input.subStepTimings];
  if (allTimings.length === 0) return { metrics: [] };

  const lastRunTsByKey = new Map<string, number>();
  const runSamples: ReadonlyArray<CiMetricSample> = allTimings.map(({ step, outcome, durationMs, maybeStartedAtMs }) => {
    const baseTs = Option.match(maybeStartedAtMs, {
      onNone: () => timestamp,
      onSome: (startedAtMs) => Math.min(timestamp, Math.max(startedAtMs, Math.round(startedAtMs + durationMs))),
    });
    const key = `${step}\0${outcome}`;
    const sampleTs = Option.match(Option.fromUndefinedOr(lastRunTsByKey.get(key)), {
      onNone: () => baseTs,
      onSome: (prev) => (baseTs <= prev ? prev + 1 : baseTs),
    });
    lastRunTsByKey.set(key, sampleTs);
    return {
      timestamp: sampleTs,
      value: 1,
      kind: "counter",
      attributes: attributesOf(step, outcome),
    };
  });

  const lastDurationTsByKey = new Map<string, number>();
  const durationSamples: ReadonlyArray<CiMetricSample> = allTimings.map(({ step, outcome, durationMs, maybeStartedAtMs }) => {
    const baseTs = Option.match(maybeStartedAtMs, {
      onNone: () => timestamp,
      onSome: (startedAtMs) => Math.min(timestamp, Math.max(startedAtMs, Math.round(startedAtMs + durationMs))),
    });
    const key = `${step}\0${outcome}`;
    const sampleTs = Option.match(Option.fromUndefinedOr(lastDurationTsByKey.get(key)), {
      onNone: () => baseTs,
      onSome: (prev) => (baseTs <= prev ? prev + 1 : baseTs),
    });
    lastDurationTsByKey.set(key, sampleTs);
    return {
      timestamp: sampleTs,
      value: durationMs,
      kind: "histogram",
      attributes: attributesOf(step, outcome),
    };
  });

  return {
    metrics: [
      {
        name: "ci.step.runs",
        unit: "1",
        samples: runSamples,
      },
      {
        name: "ci.step.duration",
        unit: "ms",
        samples: durationSamples,
      },
    ],
  };
}

/** Builds the exact vendor-agnostic CLI v2 command arguments for `observability.metric ingestBatch`, using `jive` on PATH or `bunx @jive-sh/jive`. */
export function buildCiTelemetryCliCommand(input: { readonly organization: string; readonly maybeJiveBin: Option.Option<string> }): ReadonlyArray<string> {
  return [
    ...Option.match(input.maybeJiveBin, { onNone: () => ["bunx", "@jive-sh/jive"], onSome: (jiveBin) => [jiveBin] }),
    "org",
    input.organization,
    "on",
    TELEMETRY_RESOURCE_TARGET,
    TELEMETRY_ACTION,
    "--id",
    TELEMETRY_NAMESPACE,
    "--input",
    "-",
  ];
}

/** Scrubs known credential values and JWT/bearer shapes before any diagnostic line is logged. */
export function redactCiTelemetryText(text: string, secrets: ReadonlyArray<string>): string {
  let scrubbed = text.replace(JWT_PATTERN, "[redacted-jwt]").replace(BEARER_PATTERN, "Bearer [redacted]");
  for (const secret of secrets) {
    if (secret.length >= 4) {
      scrubbed = scrubbed.split(secret).join("[redacted]");
    }
  }
  return scrubbed.replace(/\s+/g, " ").trim();
}

const CLI_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "RUNNER_TEMP",
  "RUNNER_TOOL_CACHE",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "BUN_INSTALL",
  "BUN_INSTALL_CACHE_DIR",
  "BUN_TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ACTIONS_ID_TOKEN_REQUEST_URL",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITHUB_ACTIONS",
  "GITHUB_REPOSITORY",
  "GITHUB_REPOSITORY_OWNER",
  "GITHUB_REF",
  "GITHUB_EVENT_NAME",
  "GITHUB_JOB",
  "JIVE_ORGANIZATION",
  "SYSTEMROOT",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "PATHEXT",
]);

/**
 * Selects only the runner, proxy, Bun, and GitHub OIDC variables the telemetry CLI needs so
 * deploy-phase secrets (such as `NPM_TOKEN` or `GITHUB_TOKEN`) and any runner-local `JIVE_HOME`
 * session state never enter the telemetry subprocess. When `maybeIsolatedJiveHome` is provided,
 * sets `JIVE_HOME` to that empty directory so the CLI authenticates via GitHub Actions OIDC
 * instead of reading `$HOME/.jive/session.json`.
 */
export function buildCiTelemetryCliEnv(
  sourceEnv: Readonly<Record<string, string>>,
  maybeIsolatedJiveHome: Option.Option<string> = Option.none(),
): Readonly<Record<string, string>> {
  const jiveHomeOverride: Readonly<Record<string, string>> = pipe(
    trimmed(maybeIsolatedJiveHome),
    Option.match({ onNone: () => ({}), onSome: (jiveHome) => ({ JIVE_HOME: jiveHome }) }),
  );
  return {
    ...Rec.filter(sourceEnv, (_, name) => CLI_ENV_ALLOWLIST.has(name)),
    ...jiveHomeOverride,
    // Ensure `CI=true` so package postinstall never attempts daemon registration on a runner.
    CI: "true",
  };
}

/** Runs the telemetry CLI with piped stdout/stderr, an isolated empty `JIVE_HOME`, and a bounded timeout. */
export async function runCiTelemetryCli(request: CiTelemetryCliRequest): Promise<CiTelemetryCliResponse> {
  const maybeIsolatedJiveHome = createSessionDir(request.env, "jive-ci-telemetry-home-");
  const env = buildCiTelemetryCliEnv(request.env, maybeIsolatedJiveHome);
  try {
    const child = Bun.spawn([...request.command], {
      env,
      stdin: new Blob([request.stdin]),
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Process already exited.
      }
    }, request.timeoutMs);

    try {
      const [, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { exitCode, stderr, timedOut };
    } finally {
      clearTimeout(timer);
    }
  } finally {
    if (Option.isSome(maybeIsolatedJiveHome)) {
      removeDirQuietly(maybeIsolatedJiveHome.value);
    }
  }
}

/**
 * Orchestrates fail-open CI command telemetry emission. Never throws and never includes OIDC request
 * tokens or JWTs in its returned diagnostic message.
 */
export async function emitCiCommandTelemetry(record: CiCommandTelemetryRecord, options: CiCommandTelemetryEmitOptions): Promise<EmitCiCommandTelemetryResult> {
  const maybeSet = (name: string) => Rec.get(options.env, name);
  const secretValues = Arr.getSomes([maybeSet("ACTIONS_ID_TOKEN_REQUEST_TOKEN"), maybeSet("ACTIONS_ID_TOKEN_REQUEST_URL")]);
  const label = Option.getOrElse(normalizeCiStepName(Option.some(record.command)), () => "unknown");

  if (!isCiEnvironment(options.env)) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${label} (not running in CI)`,
    };
  }

  if (Option.isNone(trimmed(maybeSet("ACTIONS_ID_TOKEN_REQUEST_URL"))) || Option.isNone(trimmed(maybeSet("ACTIONS_ID_TOKEN_REQUEST_TOKEN")))) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${label} (GitHub OIDC token endpoint is unavailable for this job)`,
    };
  }

  const maybePipelineContext = maybeSet("JIVE_PIPELINE_CONTEXT");
  const maybeOrganization = resolveCiOrganization({
    maybeExplicitOrganization: maybeSet("JIVE_ORGANIZATION"),
    maybeRepositoryOwner: maybeSet("GITHUB_REPOSITORY_OWNER"),
    maybePipelineContext,
  });
  if (Option.isNone(maybeOrganization)) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${label} (could not derive a valid Jive organization name)`,
    };
  }
  const organization = maybeOrganization.value;

  const subStepTimings = Option.match(options.maybeSubStepTimingsText, {
    onNone: () => [],
    onSome: parseCiStepTimings,
  });

  const payload = buildCiCommandTelemetryPayload({
    repository: resolveCiRepository({
      maybeGithubRepository: maybeSet("GITHUB_REPOSITORY"),
      maybePipelineContext,
    }),
    abstraction: record.abstraction,
    job: resolveCiJob({
      command: record.command,
      maybeGithubJob: maybeSet("GITHUB_JOB"),
    }),
    command: record.command,
    outcome: record.outcome,
    startedAtMs: record.startedAtMs,
    durationMs: record.durationMs,
    maybeEventName: maybeSet("GITHUB_EVENT_NAME"),
    maybeRef: maybeSet("GITHUB_REF"),
    maybeDefaultBranch: options.maybeDefaultBranch,
    maybeEnvironment: record.maybeEnvironment,
    nowMs: options.nowMs,
    subStepTimings,
  });

  const sampleCount = payload.metrics.reduce((sum, metric) => sum + metric.samples.length, 0);
  if (sampleCount === 0) {
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${label} (no valid metrics to emit)`,
    };
  }

  const command = buildCiTelemetryCliCommand({ organization, maybeJiveBin: options.maybeJiveBin });

  try {
    const response = await options.runner({
      command,
      stdin: JSON.stringify(payload),
      env: options.env,
      timeoutMs: options.timeoutMs,
    });
    if (response.timedOut) {
      return {
        status: "skipped",
        message: `jive telemetry: skipped for ${label} (CLI timed out after ${options.timeoutMs}ms)`,
      };
    }
    if (response.exitCode !== 0) {
      const detail = redactCiTelemetryText(response.stderr, secretValues).slice(0, 300);
      return {
        status: "skipped",
        message:
          detail !== ""
            ? `jive telemetry: skipped for ${label} (${detail})`
            : `jive telemetry: skipped for ${label} (CLI exited with status ${response.exitCode})`,
      };
    }
    return {
      status: "emitted",
      organization,
      sampleCount,
      message: `jive telemetry: emitted ${sampleCount} sample(s) for ${label} (${record.outcome}) to ${organization}`,
    };
  } catch (error) {
    const detail = redactCiTelemetryText(error instanceof Error ? error.message : String(error), secretValues).slice(0, 300);
    return {
      status: "skipped",
      message: `jive telemetry: skipped for ${label} (${detail || "CLI invocation failed"})`,
    };
  }
}

function readTextIfPresent(filePath: string): Option.Option<string> {
  if (filePath === "" || !existsSync(filePath)) return Option.none();
  try {
    return Option.some(readFileSync(filePath, "utf8"));
  } catch {
    return Option.none();
  }
}

function readDefaultBranchFromEventFile(eventPath: string): Option.Option<string> {
  return pipe(
    readTextIfPresent(eventPath),
    Option.flatMap((text) => Schema.decodeUnknownOption(GithubEventDefaultBranch, { onExcessProperty: "ignore" })(text)),
    Option.flatMap(({ repository }) => repository),
    Option.flatMap(({ default_branch }) => default_branch),
  );
}

function createSessionDir(env: Readonly<Record<string, string>>, prefix = "jive-ci-telemetry-"): Option.Option<string> {
  const baseTempDir = Option.getOrElse(trimmed(Rec.get(env, "RUNNER_TEMP")), tmpdir);
  try {
    return Option.some(mkdtempSync(join(baseTempDir, prefix)));
  } catch {
    return Option.none();
  }
}

function removeDirQuietly(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function restoreEnvVar(name: string, maybePreviousValue: Option.Option<string>): void {
  if (Option.isSome(maybePreviousValue)) {
    process.env[name] = maybePreviousValue.value;
  } else {
    Reflect.deleteProperty(process.env, name);
  }
}

/**
 * Wraps a CI hook effect so that when running in CI as the outermost abstraction hook:
 * 1. Creates a temporary `JIVE_CI_STEP_TIMINGS_FILE` and sets `JIVE_CI_TELEMETRY_ACTIVE=1` so in-process
 *    `withCiStepTiming` calls and delegated `runLibraryHook` child processes record sub-step timings into one batch.
 * 2. Measures the command's wall-clock duration and outcome (`success`, `failure`, `cancelled`).
 * 3. Emits `ci.step.runs` and `ci.step.duration` via `jive org <org> on observability.metric ingestBatch --id cicd --input -`
 *    strictly fail-open, writing zero bytes to stdout and preserving the wrapped effect's exact result or failure.
 *
 * Outside CI, or when already nested inside an outer `withCiCommandTelemetry` invocation, runs `effect` unchanged.
 */
export function withCiCommandTelemetry<A, E, R>(input: CiCommandTelemetryInput, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const envAtStart = currentEnvironment();
    if (!isCiEnvironment(envAtStart)) return effect;
    if (Option.isSome(trimmed(Rec.get(envAtStart, CI_TELEMETRY_ACTIVE_ENV)))) {
      return effect;
    }

    const maybePreviousActive = Rec.get(envAtStart, CI_TELEMETRY_ACTIVE_ENV);
    const maybePreviousTimingsFile = Rec.get(envAtStart, CI_STEP_TIMINGS_ENV);
    const maybeSessionDir = createSessionDir(envAtStart);
    const maybeTimingsFile = Option.map(maybeSessionDir, (dir) => join(dir, "timings.jsonl"));

    process.env[CI_TELEMETRY_ACTIVE_ENV] = "1";
    if (Option.isSome(maybeTimingsFile)) {
      process.env[CI_STEP_TIMINGS_ENV] = maybeTimingsFile.value;
    }

    const startedAtMs = Date.now();
    return Effect.onExit(effect, (exit) =>
      Effect.promise(async () => {
        const endedAtMs = Date.now();
        const durationMs = Math.max(0, endedAtMs - startedAtMs);
        const outcome: CiStepOutcome = Exit.isSuccess(exit) ? "success" : Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failure";

        const maybeSubStepTimingsText = Option.flatMap(maybeTimingsFile, readTextIfPresent);

        restoreEnvVar(CI_TELEMETRY_ACTIVE_ENV, maybePreviousActive);
        restoreEnvVar(CI_STEP_TIMINGS_ENV, maybePreviousTimingsFile);
        if (Option.isSome(maybeSessionDir)) {
          removeDirQuietly(maybeSessionDir.value);
        }

        try {
          const envAtExit = currentEnvironment();
          const maybeEventDefaultBranch = Option.flatMap(trimmed(Rec.get(envAtExit, "GITHUB_EVENT_PATH")), readDefaultBranchFromEventFile);
          const maybeDefaultBranch = Option.orElse(trimmed(Rec.get(envAtExit, "GITHUB_DEFAULT_BRANCH")), () => maybeEventDefaultBranch);
          const result = await emitCiCommandTelemetry(
            {
              abstraction: input.abstraction,
              command: input.command,
              outcome,
              startedAtMs,
              durationMs,
              maybeEnvironment: input.maybeEnvironment,
            },
            {
              env: envAtExit,
              nowMs: endedAtMs,
              maybeJiveBin: Option.fromNullOr(Bun.which("jive")),
              timeoutMs: DEFAULT_CI_TELEMETRY_TIMEOUT_MS,
              runner: runCiTelemetryCli,
              maybeDefaultBranch,
              maybeSubStepTimingsText,
            },
          );
          process.stderr.write(`${result.message}\n`);
        } catch {
          // Fail open: telemetry emission must never fail a CI hook.
        }
      }),
    );
  });
}
