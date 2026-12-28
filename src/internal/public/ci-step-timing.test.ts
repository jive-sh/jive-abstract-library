import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Effect, Fiber, Option, Result, Schema } from "effect";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { CI_STEP_TIMINGS_ENV, recordCiStepTiming, withCiStepTiming } from "./ci-step-timing";

const SCRATCH = resolve(import.meta.dir, "../../../.scratch/ci-step-timing-test");

const RecordedTiming = Schema.fromJsonString(
  Schema.Struct({
    step: Schema.String,
    startedAtMs: Schema.Number,
    durationMs: Schema.Number,
    outcome: Schema.Literals(["success", "failure", "cancelled"]),
  }),
);

describe("CI step timing recorder", () => {
  beforeAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
    mkdirSync(SCRATCH, { recursive: true });
  });

  afterAll(() => {
    rmSync(SCRATCH, { recursive: true, force: true });
  });

  test("records duration and outcome for success, failure, and interruption without changing results", async () => {
    const filePath = join(SCRATCH, "timings.jsonl");
    const maybeFile = Option.some(filePath);

    const value = await Effect.runPromise(withCiStepTiming("audit:tsc", Effect.succeed(42), maybeFile));
    expect(value).toBe(42);

    const failed = await Effect.runPromise(Effect.result(withCiStepTiming("audit:lint", Effect.fail("lint broke"), maybeFile)));
    expect(failed).toEqual(Result.fail("lint broke"));

    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(withCiStepTiming("audit:test", Effect.never, maybeFile));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
      }),
    );

    const lines = readFileSync(filePath, "utf8")
      .trim()
      .split("\n")
      .map((line) => Schema.decodeSync(RecordedTiming)(line));
    expect(lines.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "audit:tsc", outcome: "success" },
      { step: "audit:lint", outcome: "failure" },
      { step: "audit:test", outcome: "cancelled" },
    ]);
    for (const entry of lines) {
      expect(entry.startedAtMs).toBeGreaterThan(0);
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
    }
  });

  test("fails open when env is unset, path is unwritable, or step name is invalid", async () => {
    expect(CI_STEP_TIMINGS_ENV).toBe("JIVE_CI_STEP_TIMINGS_FILE");
    await expect(Effect.runPromise(withCiStepTiming("audit:fmt", Effect.succeed("ok"), Option.none()))).resolves.toBe("ok");
    await expect(
      Effect.runPromise(withCiStepTiming("audit:fmt", Effect.succeed("ok"), Option.some(join(SCRATCH, "missing-dir", "timings.jsonl")))),
    ).resolves.toBe("ok");
    const filePath = join(SCRATCH, "invalid-step.jsonl");
    await Effect.runPromise(recordCiStepTiming({ step: "bad!name", startedAtMs: Date.now(), durationMs: 10, outcome: "success" }, Option.some(filePath)));
    expect(() => readFileSync(filePath, "utf8")).toThrow();
  });
});
