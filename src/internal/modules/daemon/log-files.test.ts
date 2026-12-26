import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Fiber, FileSystem, Logger, Option, Result, pipe } from "effect";
import { TestClock } from "effect/testing";
import { BunFileSystem } from "@effect/platform-bun";
import { effunct } from "effective-modules";
import { supervise } from "../../public/daemon";
import { DaemonImpl } from "./impl";
import type { DaemonRegistration } from "./interface";
import { parseDaemonLogId, pruneStaleDaemonLogs, removeDaemonLogFiles, rotateDaemonLog, rotatedGeneration } from "./log-files";

const scratch = mkdtempSync(join(tmpdir(), "daemon-log-files-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const makeDir = (prefix: string) => mkdtempSync(join(scratch, prefix));

const runFs = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem>) => Effect.runPromise(Effect.provide(effect, BunFileSystem.layer));

const isRootUser = (): boolean => Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);

describe("daemon log filename parsing", () => {
  test.each([
    {
      name: "scoped daemon active log",
      file: "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.67e857eb85.log",
      expected: Option.some("jive-daemon.jive-sh.skill-sync.skill-sync-daemon.67e857eb85"),
    },
    {
      name: "scoped daemon rotated log",
      file: "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.ee153f0f71.log.2",
      expected: Option.some("jive-daemon.jive-sh.skill-sync.skill-sync-daemon.ee153f0f71"),
    },
    {
      name: "unscoped daemon rotated log with multi-digit generation",
      file: "jive-daemon._.my-pkg.watcher.0123456789.log.12",
      expected: Option.some("jive-daemon._.my-pkg.watcher.0123456789"),
    },
    {
      name: "daemon named log",
      file: "jive-daemon._.my-pkg.log.0123456789.log.1",
      expected: Option.some("jive-daemon._.my-pkg.log.0123456789"),
    },
    { name: "manual note log in ~/.jive/logs", file: "jive-daemon.restart-20261210.log", expected: Option.none() },
    { name: "upgrades subdirectory", file: "upgrades", expected: Option.none() },
    { name: "non-daemon log", file: "something-else.log", expected: Option.none() },
    { name: "short digest", file: "jive-daemon._.pkg.daemon.1234.log", expected: Option.none() },
    { name: "non-numeric suffix", file: "jive-daemon._.pkg.daemon.0123456789.log.bak", expected: Option.none() },
  ])("$name", ({ file, expected }) => {
    expect(parseDaemonLogId(file)).toEqual(expected);
  });

  test.each([
    { name: "first generation", file: "demo.log.1", expected: Option.some(1) },
    { name: "multi-digit generation", file: "demo.log.14", expected: Option.some(14) },
    { name: "active log itself", file: "demo.log", expected: Option.none() },
    { name: "generation zero", file: "demo.log.0", expected: Option.none() },
    { name: "temp file", file: "demo.log.1.123.tmp", expected: Option.none() },
    { name: "different prefix", file: "other.log.1", expected: Option.none() },
  ])("rotatedGeneration: $name", ({ file, expected }) => {
    expect(rotatedGeneration(file, "demo.log")).toEqual(expected);
  });
});

describe("rotateDaemonLog", () => {
  test("does nothing when the file is missing, a directory, or below maxBytes", async () => {
    const dir = makeDir("noop-");
    const missing = join(dir, "missing.log");
    const subdir = join(dir, "subdir.log");
    mkdirSync(subdir);
    const small = join(dir, "small.log");
    writeFileSync(small, "hello\n");

    expect(await runFs(effunct(rotateDaemonLog)({ logPath: missing, maxBytes: 100, maxFiles: 3 }))).toBe(false);
    expect(await runFs(effunct(rotateDaemonLog)({ logPath: subdir, maxBytes: 100, maxFiles: 3 }))).toBe(false);
    expect(await runFs(effunct(rotateDaemonLog)({ logPath: small, maxBytes: 100, maxFiles: 3 }))).toBe(false);
    expect(readFileSync(small, "utf8")).toBe("hello\n");
    expect(readdirSync(dir).sort()).toEqual(["small.log", "subdir.log"]);
  });

  test("rotates up to maxFiles generations, prunes older backups, and bounds total size", async () => {
    const dir = makeDir("generations-");
    const logPath = join(dir, "jive-daemon._.demo.watcher.0123456789.log");
    // Seed a stray higher generation to verify pruning cleans it too.
    writeFileSync(`${logPath}.5`, "ancient");
    writeFileSync(logPath, "");
    const initialInode = statSync(logPath).ino;

    const maxBytes = 64;
    const maxFiles = 3;

    for (let round = 1; round <= 5; round += 1) {
      writeFileSync(logPath, `round-${round}-`.padEnd(maxBytes, "x"));
      const rotated = await runFs(effunct(rotateDaemonLog)({ logPath, maxBytes, maxFiles }));
      expect(rotated).toBe(true);
    }

    expect(statSync(logPath).ino).toBe(initialInode);
    expect(readFileSync(logPath, "utf8")).toBe("");
    expect(readdirSync(dir).sort()).toEqual([
      "jive-daemon._.demo.watcher.0123456789.log",
      "jive-daemon._.demo.watcher.0123456789.log.1",
      "jive-daemon._.demo.watcher.0123456789.log.2",
      "jive-daemon._.demo.watcher.0123456789.log.3",
    ]);
    expect(readFileSync(`${logPath}.1`, "utf8")).toStartWith("round-5-");
    expect(readFileSync(`${logPath}.2`, "utf8")).toStartWith("round-4-");
    expect(readFileSync(`${logPath}.3`, "utf8")).toStartWith("round-3-");

    const totalBytes = readdirSync(dir).reduce((sum, entry) => sum + statSync(join(dir, entry)).size, 0);
    expect(totalBytes).toBeLessThanOrEqual(maxBytes * maxFiles);
  });

  test("caps .log.1 to the last maxBytes bytes when rotating a pre-existing oversized log", async () => {
    const dir = makeDir("oversized-");
    const logPath = join(dir, "huge.log");
    const maxBytes = 100;
    const payload = `${"A".repeat(150)}${"B".repeat(100)}${"C".repeat(100)}`;
    writeFileSync(logPath, payload);

    const rotated = await runFs(effunct(rotateDaemonLog)({ logPath, maxBytes, maxFiles: 2 }));
    expect(rotated).toBe(true);
    expect(readFileSync(logPath, "utf8")).toBe("");
    expect(readFileSync(`${logPath}.1`, "utf8")).toBe("C".repeat(100));
  });

  test("truncates in place and prunes backups when maxFiles is 0", async () => {
    const dir = makeDir("zero-keep-");
    const logPath = join(dir, "demo.log");
    writeFileSync(logPath, "x".repeat(120));
    writeFileSync(`${logPath}.1`, "old");

    const rotated = await runFs(effunct(rotateDaemonLog)({ logPath, maxBytes: 100, maxFiles: 0 }));
    expect(rotated).toBe(true);
    expect(readFileSync(logPath, "utf8")).toBe("");
    expect(readdirSync(dir)).toEqual(["demo.log"]);
  });

  test.skipIf(process.platform === "win32")("preserves existing file permissions on both the canonical log and rotated backup", async () => {
    const dir = makeDir("perms-");
    const logPath = join(dir, "secret.log");
    writeFileSync(logPath, "x".repeat(128));
    chmodSync(logPath, 0o600);

    expect(await runFs(effunct(rotateDaemonLog)({ logPath, maxBytes: 64, maxFiles: 2 }))).toBe(true);
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);
  });

  test("keeps an open O_APPEND writer writing at offset 0 of the canonical log across rotations", async () => {
    const dir = makeDir("append-fd-");
    const logPath = join(dir, "live.log");
    const fd = openSync(logPath, "a");
    try {
      const first = "first-chunk-".padEnd(80, "1");
      writeSync(fd, first);
      expect(await runFs(effunct(rotateDaemonLog)({ logPath, maxBytes: 64, maxFiles: 2 }))).toBe(true);

      const second = "second-chunk\n";
      writeSync(fd, second);
      expect(readFileSync(logPath, "utf8")).toBe(second);
      expect(statSync(logPath).size).toBe(second.length);
      expect(readFileSync(`${logPath}.1`, "utf8")).toBe(first.slice(-64));
    } finally {
      closeSync(fd);
    }
  });

  test.skipIf(process.platform === "win32" || isRootUser())("returns a failure without leaving temp files when the log directory is read-only", async () => {
    const dir = makeDir("readonly-");
    const logPath = join(dir, "locked.log");
    writeFileSync(logPath, "x".repeat(128));
    chmodSync(dir, 0o555);
    try {
      const outcome = await runFs(Effect.result(effunct(rotateDaemonLog)({ logPath, maxBytes: 64, maxFiles: 2 })));
      expect(Result.isFailure(outcome)).toBe(true);
      expect(readdirSync(dir)).toEqual(["locked.log"]);
      expect(readFileSync(logPath, "utf8")).toBe("x".repeat(128));
    } finally {
      chmodSync(dir, 0o755);
    }
  });
});

describe("removeDaemonLogFiles and pruneStaleDaemonLogs", () => {
  test("removes the target log and all its rotated siblings while leaving other daemon logs intact", async () => {
    const dir = makeDir("remove-");
    const target = join(dir, "jive-daemon.test.demo.watcher.aaaaaaaaaa.log");
    const other = join(dir, "jive-daemon.test.demo.watcher.bbbbbbbbbb.log");
    for (const file of [target, `${target}.1`, `${target}.2`, other, `${other}.1`]) writeFileSync(file, "data");

    const removed = await runFs(effunct(removeDaemonLogFiles)(target));
    expect([...removed].sort()).toEqual([target, `${target}.1`, `${target}.2`].sort());
    expect(readdirSync(dir).sort()).toEqual(["jive-daemon.test.demo.watcher.bbbbbbbbbb.log", "jive-daemon.test.demo.watcher.bbbbbbbbbb.log.1"]);
  });

  test("prunes only unregistered daemon logs, leaving active daemon logs and unrelated files alone", async () => {
    const dir = makeDir("prune-");
    const activeId = "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.67e857eb85";
    const staleId = "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.ee153f0f71";
    const files = [
      `${activeId}.log`,
      `${activeId}.log.1`,
      `${staleId}.log`,
      `${staleId}.log.1`,
      `${staleId}.log.2`,
      "jive-daemon.restart-20261210.log",
      "notes.txt",
    ];
    for (const file of files) writeFileSync(join(dir, file), "data");
    mkdirSync(join(dir, "upgrades"));

    const removed = await runFs(
      effunct(pruneStaleDaemonLogs)({
        logDir: dir,
        activeIds: new Set([activeId]),
        activeLogPaths: new Set([join(dir, `${activeId}.log`)]),
      }),
    );

    expect([...removed].sort()).toEqual([join(dir, `${staleId}.log`), join(dir, `${staleId}.log.1`), join(dir, `${staleId}.log.2`)].sort());
    expect(readdirSync(dir).sort()).toEqual([`${activeId}.log`, `${activeId}.log.1`, "jive-daemon.restart-20261210.log", "notes.txt", "upgrades"]);
  });
});

describe("supervise", () => {
  test("rotates logs on startup and periodically, survives non-fatal rotation errors, and still deregisters when uninstalled", async () => {
    const dir = makeDir("supervise-");
    const executable = join(dir, "demo-daemon");
    const registration: DaemonRegistration = {
      id: "jive-daemon.test.demo.demo-daemon.0123456789",
      name: "demo-daemon",
      packageName: "@test/demo",
      packageDir: dir,
      workingDirectory: dir,
      kind: "systemd",
      unit: "jive-daemon.test.demo.demo-daemon.0123456789.service",
      logPath: join(dir, "jive-daemon.test.demo.demo-daemon.0123456789.log"),
      executable,
      registeredAt: "2026-12-26T00:00:00.000Z",
      searchPath: "/usr/bin:/bin",
      files: [],
      unregister: [],
    };

    let executablePresent = true;
    let rotateCalls = 0;
    let deregistered = false;
    let exited = false;
    const warnings: Array<string> = [];

    const daemonLayer = DaemonImpl.mockLayer({
      *currentRegistration() {
        return Option.some(registration);
      },
      *rotateLog() {
        rotateCalls += 1;
        if (rotateCalls === 1) return yield* Effect.fail("disk full");
        return true;
      },
      *deregister() {
        deregistered = true;
      },
    });
    const fakeFsLayer = FileSystem.layerNoop({
      exists: () => Effect.succeed(executablePresent),
    });

    await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            effunct(supervise)({
              checkInterval: "60 seconds",
              exitProcess: () => {
                exited = true;
              },
            }),
          );

          // Startup rotation runs immediately (even when it fails non-fatally).
          yield* TestClock.adjust("0 seconds");
          expect(rotateCalls).toBe(1);
          expect(warnings).toEqual([`Could not rotate daemon log ${registration.logPath}: disk full`]);

          // Periodic rotation runs on the next tick.
          yield* TestClock.adjust("60 seconds");
          expect(rotateCalls).toBe(2);
          expect(deregistered).toBe(false);

          // Removing the executable causes deregister + exit on the next tick.
          executablePresent = false;
          yield* TestClock.adjust("60 seconds");
          expect(deregistered).toBe(true);
          expect(exited).toBe(true);

          yield* Fiber.interrupt(fiber);
        }),
        Effect.provide(TestClock.layer()),
        Effect.provide(daemonLayer),
        Effect.provide(fakeFsLayer),
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              if (logLevel === "Warn") warnings.push(String(message));
            }),
          ]),
        ),
      ),
    );
  });
});
