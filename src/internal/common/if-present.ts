import { Effect, Option, PlatformError, pipe } from "effect";

/** What a file operation answers, or none when its path isn't there. Any other failure stays a failure. */
export const ifPresent = <A, R>(operation: Effect.Effect<A, PlatformError.PlatformError, R>): Effect.Effect<Option.Option<A>, PlatformError.PlatformError, R> =>
  pipe(
    Effect.asSome(operation),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
  );
