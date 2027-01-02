import { expect, test } from "bun:test";
import { Duration, Effect, PlatformError, Result } from "effect";
import { retryWhileBrieflyLocked } from "./briefly-locked";

/** A rename that fails with `reason` the first `failures` times it runs, then succeeds; `attempts` counts every run. */
function renameFailing(input: { readonly reason: PlatformError.SystemErrorTag; readonly failures: number }) {
  const counter = { attempts: 0 };
  const operation = Effect.suspend(() => {
    counter.attempts += 1;
    return counter.attempts <= input.failures
      ? Effect.fail(PlatformError.systemError({ _tag: input.reason, module: "FileSystem", method: "rename", pathOrDescriptor: "/work/folder" }))
      : Effect.succeed("renamed");
  });
  return { operation, counter };
}

const describe = (reason: string) => `Cannot move /work/folder: ${reason}`;

test("succeeds once a briefly held file is let go", async () => {
  const { operation, counter } = renameFailing({ reason: "Busy", failures: 2 });
  const result = await Effect.runPromise(Effect.result(retryWhileBrieflyLocked({ operation, describe, budget: Duration.seconds(5) })));
  expect(result).toEqual(Result.succeed("renamed"));
  expect(counter.attempts).toBe(3);
});

test.each([{ reason: "Busy" as const }, { reason: "PermissionDenied" as const }, { reason: "DirectoryNotEmpty" as const }])(
  "fails a lock that lasts ($reason), naming the folder and how long it was tried",
  async ({ reason }) => {
    const { operation, counter } = renameFailing({ reason, failures: Number.POSITIVE_INFINITY });
    const result = await Effect.runPromise(Effect.result(retryWhileBrieflyLocked({ operation, describe, budget: Duration.millis(400) })));
    expect(Result.isFailure(result)).toBe(true);
    expect(Result.isFailure(result) ? result.failure : "").toMatch(
      /^Cannot move \/work\/folder: .*, still so after trying for 400ms: another process probably holds it, or a file in it$/,
    );
    expect(counter.attempts).toBeGreaterThan(1);
  },
);

test("fails at once for a reason that isn't a lock", async () => {
  const { operation, counter } = renameFailing({ reason: "NotFound", failures: Number.POSITIVE_INFINITY });
  const result = await Effect.runPromise(Effect.result(retryWhileBrieflyLocked({ operation, describe, budget: Duration.seconds(5) })));
  expect(Result.isFailure(result) ? result.failure : "").toStartWith("Cannot move /work/folder: ");
  expect(Result.isFailure(result) ? result.failure : "").not.toContain("still so after trying");
  expect(counter.attempts).toBe(1);
});
