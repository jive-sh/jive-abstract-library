import { Clock, Duration, Effect, PlatformError, Result } from "effect";

/**
 * How long a file operation that another process blocks is tried again. Windows blocks deleting or renaming a file
 * that any process holds open, and holds a program it just ran, or just scanned for malware, for a moment after the
 * program exits; a lock still there after this long is not one of those.
 */
export const LOCK_RETRY_BUDGET = Duration.seconds(10);
const FIRST_RETRY_DELAY_MS = 100;
const LONGEST_RETRY_DELAY_MS = 1_000;

/** What a blocked delete or rename fails with: Windows reports a file another process holds as busy or, often, as access denied. */
const LOCK_REASONS: ReadonlyArray<string> = ["Busy", "PermissionDenied", "DirectoryNotEmpty"];

/**
 * Runs `operation`, and runs it again while it fails because another process holds a file, for up to `budget`
 * (`LOCK_RETRY_BUDGET` outside tests). It then fails with `describe` given the last reason, saying how long it was tried when the
 * reason was a lock. Any other failure fails at once.
 */
export function retryWhileBrieflyLocked<A, R>(input: {
  readonly operation: Effect.Effect<A, PlatformError.PlatformError, R>;
  readonly describe: (reason: string) => string;
  readonly budget: Duration.Duration;
}): Effect.Effect<A, string, R> {
  return Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(input.budget);
    for (let delayMs = FIRST_RETRY_DELAY_MS; ; delayMs = Math.min(delayMs * 2, LONGEST_RETRY_DELAY_MS)) {
      const attempt = yield* Effect.result(input.operation);
      if (Result.isSuccess(attempt)) return attempt.success;
      const isLock = LOCK_REASONS.includes(attempt.failure.reason._tag);
      if (!isLock) return yield* Effect.fail(input.describe(attempt.failure.message));
      if ((yield* Clock.currentTimeMillis) + delayMs > deadline) {
        return yield* Effect.fail(
          input.describe(
            `${attempt.failure.message}, still so after trying for ${Duration.format(input.budget)}: another process probably holds it, or a file in it`,
          ),
        );
      }
      yield* Effect.sleep(Duration.millis(delayMs));
    }
  });
}
