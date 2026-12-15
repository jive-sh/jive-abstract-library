import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, pipe } from "effect";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { OSPlatformImpl, PROCESS_STOP_GRACE_MS } from "./impl";

test("findExecutable finds an installed command and returns none for a missing one", async () => {
  const { found, missing } = await Effect.runPromise(pipe(
    effunct(function* () {
      const osPlatform = yield* libraryModules.OSPlatform;
      return {
        found: yield* osPlatform.findExecutable("sh"),
        missing: yield* osPlatform.findExecutable("no-such-command-anywhere"),
      };
    })(),
    Effect.provide(OSPlatformImpl.Layer),
  ));
  expect(Option.isSome(found) && found.value.endsWith("/sh")).toBe(true);
  expect(missing).toEqual(Option.none());
});

test("findExecutable searches only the given searchPath when one is passed", async () => {
  const { inBin, inEmpty } = await Effect.runPromise(pipe(
    effunct(function* () {
      const osPlatform = yield* libraryModules.OSPlatform;
      return {
        inBin: yield* osPlatform.findExecutable("sh", { searchPath: "/bin" }),
        inEmpty: yield* osPlatform.findExecutable("sh", { searchPath: "/nonexistent-dir" }),
      };
    })(),
    Effect.provide(OSPlatformImpl.Layer),
  ));
  expect(inBin).toEqual(Option.some("/bin/sh"));
  expect(inEmpty).toEqual(Option.none());
});

test("spawnProcess without an env gives the child this process's environment as it is now", async () => {
  process.env["JIVE_SPAWN_TEST"] = "set after start";
  try {
    const { stdout } = await Effect.runPromise(pipe(
      effunct(function* () {
        const osPlatform = yield* libraryModules.OSPlatform;
        return yield* osPlatform.spawnProcess({ command: "sh", args: ["-c", "printf %s \"$JIVE_SPAWN_TEST\""] });
      })(),
      Effect.provide(OSPlatformImpl.Layer),
    ));
    expect(stdout).toBe("set after start");
  } finally {
    delete process.env["JIVE_SPAWN_TEST"];
  }
});
/**
 * Runs `script` through spawnProcess, interrupts it after one second, and returns how long the interruption took to
 * finish and the pid the script wrote down before running its process.
 */
async function interruptAfterOneSecond(script: string): Promise<{ readonly result: Option.Option<unknown>; readonly elapsedMs: number; readonly pid: number }> {
  const dir = mkdtempSync(join(tmpdir(), "spawn-interrupt-"));
  const pidFile = join(dir, "pid");
  try {
    const started = Date.now();
    const result = await Effect.runPromise(pipe(
      effunct(function* () {
        const osPlatform = yield* libraryModules.OSPlatform;
        return yield* osPlatform.spawnProcess({ command: "sh", args: ["-c", script], env: { ...process.env, PID_FILE: pidFile } });
      })(),
      Effect.timeoutOption("1 second"),
      Effect.provide(OSPlatformImpl.Layer),
    ));
    return { result, elapsedMs: Date.now() - started, pid: Number(readFileSync(pidFile, "utf8").trim()) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("interrupting spawnProcess stops its process with SIGTERM and finishes only once the process is gone", async () => {
  const { result, elapsedMs, pid } = await interruptAfterOneSecond("echo $$ > \"$PID_FILE\"; exec sleep 30");
  expect(result).toEqual(Option.none());
  expect(isRunning(pid)).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000 + PROCESS_STOP_GRACE_MS);
});

test("a process that ignores SIGTERM is sent SIGKILL after the grace period, and the interruption waits for it", async () => {
  // An ignored signal stays ignored across exec, so sleep ignores SIGTERM too.
  const { result, elapsedMs, pid } = await interruptAfterOneSecond("trap '' TERM; echo $$ > \"$PID_FILE\"; exec sleep 30");
  expect(result).toEqual(Option.none());
  expect(isRunning(pid)).toBe(false);
  expect(elapsedMs).toBeGreaterThanOrEqual(1_000 + PROCESS_STOP_GRACE_MS);
  expect(elapsedMs).toBeLessThan(1_000 + PROCESS_STOP_GRACE_MS + 3_000);
}, 15_000);
