import { Cause, Effect, Exit, Option, Result } from "effect";

/**
 * `Effect.acquireUseRelease` for work whose clean-up can fail too: a failed clean-up never hides why the work
 * failed. It cleans up once the work succeeds, fails or is interrupted. When both fail, it fails with both, the work's
 * failure first, as `runEvery` lists failures; after an interruption, it logs the clean-up's failure and stays
 * interrupted.
 */
export function acquireUseCleanUp<Resource, A, R1, R2, R3>(
  acquire: Effect.Effect<Resource, string, R1>,
  use: (resource: Resource) => Effect.Effect<A, string, R2>,
  cleanUp: (resource: Resource) => Effect.Effect<void, string, R3>,
): Effect.Effect<A, string, R1 | R2 | R3> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const resource = yield* acquire;
      const used = yield* Effect.exit(restore(use(resource)));
      const cleaned = yield* Effect.result(cleanUp(resource));
      if (Result.isSuccess(cleaned)) return Exit.isSuccess(used) ? used.value : yield* Effect.failCause(used.cause);
      if (Exit.isSuccess(used)) return yield* Effect.fail(cleaned.failure);
      const maybeWorkFailure = Cause.findErrorOption(used.cause);
      // The command prints the first `✗` itself.
      if (Option.isSome(maybeWorkFailure)) return yield* Effect.fail(`${maybeWorkFailure.value}\n✗ ${cleaned.failure}`);
      yield* Effect.logError(cleaned.failure);
      return yield* Effect.failCause(used.cause);
    }),
  );
}
