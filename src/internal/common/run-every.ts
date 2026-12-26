import { Array as Arr, Effect, Option, pipe } from "effect";

/** Runs every check in order, whatever the earlier ones found, then fails with every failure, one after the other, if any did. */
export const runEvery = <R>(checks: ReadonlyArray<Effect.Effect<void, string, R>>): Effect.Effect<void, string, R> =>
  pipe(
    Effect.forEach(checks, (check) => Effect.match(check, { onFailure: Option.some, onSuccess: () => Option.none<string>() })),
    Effect.map(Arr.getSomes),
    // The command prints the first `✗` itself.
    Effect.flatMap((failures) => (failures.length === 0 ? Effect.void : Effect.fail(failures.join("\n✗ ")))),
  );
