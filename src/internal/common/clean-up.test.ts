import { expect, test } from "bun:test";
import { Effect, Exit, Fiber, Result } from "effect";
import { acquireUseCleanUp } from "./clean-up";

interface Case {
  readonly name: string;
  readonly work: Effect.Effect<string, string>;
  readonly cleanUp: Effect.Effect<void, string>;
  readonly expected: Result.Result<string, string>;
}

test.each<Case>([
  { name: "both succeed", work: Effect.succeed("done"), cleanUp: Effect.void, expected: Result.succeed("done") },
  { name: "only the work fails", work: Effect.fail("the command failed"), cleanUp: Effect.void, expected: Result.fail("the command failed") },
  {
    name: "only the clean-up fails",
    work: Effect.succeed("done"),
    cleanUp: Effect.fail("the folder is locked"),
    expected: Result.fail("the folder is locked"),
  },
  {
    name: "both fail",
    work: Effect.fail("the command failed"),
    cleanUp: Effect.fail("the folder is locked"),
    expected: Result.fail("the command failed\n✗ the folder is locked"),
  },
])("cleans up and reports every failure when $name", async ({ work, cleanUp, expected }) => {
  const cleaned = { count: 0 };
  const result = await Effect.runPromise(
    Effect.result(
      acquireUseCleanUp(
        Effect.succeed("folder"),
        () => work,
        () =>
          Effect.andThen(
            Effect.sync(() => (cleaned.count += 1)),
            cleanUp,
          ),
      ),
    ),
  );
  expect(result).toEqual(expected);
  expect(cleaned.count).toBe(1);
});

test("cleans up when the work is interrupted, and stays interrupted", async () => {
  const cleaned = { count: 0 };
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        acquireUseCleanUp(
          Effect.succeed("folder"),
          () => Effect.never,
          () => Effect.sync(() => (cleaned.count += 1)),
        ),
      );
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(fiber);
      return yield* Effect.exit(Fiber.join(fiber));
    }),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(cleaned.count).toBe(1);
});
