import { Effect, Option } from "effect";
import { CI_TELEMETRY_SPOOL_FILE_ENV } from "../../common/constants";
import { currentEnvironment } from "../../modules/os-platform/environment";
import { command, flag } from "../../public/cli/tree";
import { DEFAULT_CI_TELEMETRY_TIMEOUT_MS, flushCiCommandTelemetry, runCiTelemetryCli } from "../../public/ci-telemetry";

/**
 * Reads any CI step telemetry samples spooled during the current job, sends them in one
 * `observability.metric ingestBatch` call, and deletes the spool file. Strictly fail-open:
 * never exits non-zero and writes zero bytes to stdout.
 */
export const flushTelemetry = command({
  description: "flush spooled CI step telemetry for the current job in a single batch",
  flags: {
    "spool-file": flag.string({
      description: `Path to the job spool file to flush (defaults to ${CI_TELEMETRY_SPOOL_FILE_ENV} or RUNNER_TEMP/GITHUB_RUN_ID/GITHUB_JOB)`,
    }),
  },
  *run({ flags }): Effect.fn.Return<void, never> {
    const result = yield* Effect.promise(() =>
      flushCiCommandTelemetry({
        env: currentEnvironment(),
        maybeJiveBin: Option.fromNullOr(Bun.which("jive")),
        timeoutMs: DEFAULT_CI_TELEMETRY_TIMEOUT_MS,
        runner: runCiTelemetryCli,
        maybeSpoolFile: flags["spool-file"],
      }),
    );
    process.stderr.write(`${result.message}\n`);
  },
});
