import { Cause, Effect, Exit, Option, pipe } from "effect";
import { appendFileSync } from "node:fs";

/** Environment variable pointing at the hook-scoped NDJSON step timings file collected by `withCiCommandTelemetry`. */
export const CI_STEP_TIMINGS_ENV = "JIVE_CI_STEP_TIMINGS_FILE";

export type CiStepOutcome = "success" | "failure" | "cancelled";

export interface CiStepTiming {
  readonly step: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  readonly outcome: CiStepOutcome;
}

const STEP_NAME_PATTERN = /^[a-z0-9][a-z0-9_:-]{0,63}$/;

/**
 * Appends one NDJSON step timing record to `maybeFilePath` (or `process.env[CI_STEP_TIMINGS_ENV]` when omitted).
 * Always fails open: missing paths, invalid step names, and filesystem errors are ignored and nothing is ever
 * written to stdout or stderr, so stdout-parsed hooks (`get-config`, `deploy:plan`) stay pure.
 */
export function recordCiStepTiming(
  timing: CiStepTiming,
  maybeFilePath: Option.Option<string> = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]),
): Effect.Effect<void> {
  return Effect.sync(() => {
    const maybeTarget = pipe(
      maybeFilePath,
      Option.map((value) => value.trim()),
      Option.filter((value) => value !== ""),
    );
    if (Option.isNone(maybeTarget)) return;
    const step = timing.step.trim().toLowerCase();
    if (!STEP_NAME_PATTERN.test(step)) return;
    if (!Number.isFinite(timing.startedAtMs) || timing.startedAtMs <= 0 || !Number.isFinite(timing.durationMs)) return;
    const record = {
      step,
      startedAtMs: Math.round(timing.startedAtMs),
      durationMs: Math.max(0, Math.round(timing.durationMs)),
      outcome: timing.outcome,
    };
    try {
      appendFileSync(maybeTarget.value, `${JSON.stringify(record)}\n`);
    } catch {
      // Fail open: telemetry recording must never fail a CI hook.
    }
  });
}

/**
 * Measures the wall-clock duration of `effect` and appends a step timing record under `step` on success, failure,
 * or interruption when `JIVE_CI_STEP_TIMINGS_FILE` is set. Preserves the effect's exact result and failure channel.
 */
export function withCiStepTiming<A, E, R>(
  step: string,
  effect: Effect.Effect<A, E, R>,
  maybeFilePath: Option.Option<string> = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]),
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const startedAtMs = Date.now();
    return Effect.onExit(effect, (exit) => {
      const outcome: CiStepOutcome = Exit.isSuccess(exit) ? "success" : Cause.hasInterruptsOnly(exit.cause) ? "cancelled" : "failure";
      return recordCiStepTiming({ step, startedAtMs, durationMs: Math.max(0, Date.now() - startedAtMs), outcome }, maybeFilePath);
    });
  });
}
