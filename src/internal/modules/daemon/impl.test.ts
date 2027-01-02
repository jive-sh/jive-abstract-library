import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Effect, Layer, Logger, Option, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { effunct, type EffectGen } from "effective-modules";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import type { ProcessResult, SpawnProcessInput } from "../os-platform/interface";
import { DaemonImpl } from "./impl";
import type { DaemonRegistration, DaemonStatus, IDaemon } from "./interface";

const scratch = mkdtempSync(join(tmpdir(), "daemon-registry-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const COMPLETE: DaemonRegistration = {
  id: "jive-daemon.test.demo.watcher.0123456789",
  name: "watcher",
  packageName: "@test/demo",
  packageDir: "/home/me/.bun/install/global/node_modules/@test/demo",
  workingDirectory: "/home/me/.bun/install/global",
  kind: "systemd",
  unit: "jive-daemon.test.demo.watcher.0123456789.service",
  logPath: "/home/me/.jive/logs/jive-daemon.test.demo.watcher.0123456789.log",
  executable: "/home/me/.bun/install/global/node_modules/@test/demo/bin/watcher",
  registeredAt: "2026-11-20T00:00:00.000Z",
  searchPath: "/usr/bin:/bin",
  files: ["/home/me/.config/systemd/user/jive-daemon.test.demo.watcher.0123456789.service"],
  unregister: ["systemctl", "--user", "disable", "--now", "jive-daemon.test.demo.watcher.0123456789.service"],
};

/**
 * The record jive-abstract-library 0.14.1 and earlier wrote before registering a daemon, and left behind when the
 * install stopped there: every field but kind, unit and logPath.
 */
function halfRecord(input: { readonly name: string; readonly packageDir: string }) {
  const id = `jive-daemon._.other.${input.name}.9876543210`;
  return {
    id,
    name: input.name,
    packageName: "other",
    packageDir: input.packageDir,
    workingDirectory: input.packageDir,
    executable: join(input.packageDir, "bin", input.name),
    registeredAt: "2026-11-19T00:00:00.000Z",
    searchPath: "/usr/bin:/bin",
    files: [`/home/me/.jive/daemons/${id}.json`],
    unregister: [],
  };
}

/** What the service manager answers a command with, or why it could not be started. */
type Answer = Result.Result<ProcessResult, string>;
const printed = (stdout: string): Answer => Result.succeed({ exitCode: 0, stdout, stderr: "" });
const RUNNING = printed("ActiveState=active\nMainPID=4242\n");

/** Runs `use` on a registry holding `records` (file name to contents), with every process answered by `answer`. */
async function onRegistry<A>(
  input: {
    readonly records: (home: string) => Record<string, string>;
    readonly answer: Answer;
    readonly executablePath: string;
    readonly use: (daemon: IDaemon) => EffectGen<A, string>;
  },
  platform: "linux" | "win32" = "linux",
) {
  const home = mkdtempSync(join(scratch, "home-"));
  const registry = join(home, ".jive", "daemons");
  mkdirSync(registry, { recursive: true });
  for (const [file, text] of Object.entries(input.records(home))) writeFileSync(join(registry, file), text);

  const calls: Array<string> = [];
  const logs: Array<{ readonly level: string; readonly message: string }> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentPlatform() {
      return { os: platform, cpu: process.arch };
    },
    *getHomeDirectory() {
      return home;
    },
    *getExecutablePath() {
      return input.executablePath;
    },
    *spawnProcess(spawn: SpawnProcessInput) {
      calls.push(commandLine(spawn));
      return yield* Effect.fromResult(input.answer);
    },
  });
  const result = await Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* input.use(yield* libraryModules.Daemon);
      })(),
      Effect.provide(pipe(DaemonImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer))),
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            logs.push({ level: logLevel, message: String(message) });
          }),
        ]),
      ),
    ),
  );
  return { result, calls, logs, home, registry };
}

const commandLine = ({ command, args }: SpawnProcessInput) => [command, ...args].join(" ");

/**
 * Lists a registry the way `daemonStatuses` does, after repairing it the way `jive daemons` does (`repairDaemonRecords`)
 * when `repair`. Returns each status, every process started, every log line with its level, and the registry folder.
 */
const statuses = (input: { readonly records: (home: string) => Record<string, string>; readonly repair: boolean }) =>
  onRegistry({
    records: input.records,
    answer: RUNNING,
    executablePath: "/nowhere/self",
    *use(daemon) {
      if (input.repair) yield* daemon.repairBrokenRecords();
      const found: Array<DaemonStatus> = [];
      for (const registration of yield* daemon.list()) found.push(yield* daemon.status(registration));
      return found;
    },
  });

/** An installed package's directory under `home`. */
function packageDirIn(home: string): string {
  const packageDir = join(home, "node_modules", "other");
  mkdirSync(packageDir, { recursive: true });
  return packageDir;
}

describe("listing daemons", () => {
  test("reports every complete registration and skips, by path, one that is not complete, leaving it in place", async () => {
    const { result, calls, logs, registry } = await statuses({
      repair: false,
      records: (home) => ({
        "a.json": JSON.stringify(COMPLETE),
        "b.json": JSON.stringify(halfRecord({ name: "agent", packageDir: packageDirIn(home) })),
      }),
    });

    expect(result).toEqual([{ registration: COMPLETE, state: "running", pid: Option.some(4242), executableExists: false }]);
    expect(calls).toEqual([`systemctl --user show --property=ActiveState --property=MainPID ${COMPLETE.unit}`]);
    expect(existsSync(join(registry, "b.json"))).toBe(true);
    expect(logs.map(({ level }) => level)).toEqual(["Warn"]);
    const warning = logs.map(({ message }) => message).join("\n");
    expect(warning).toStartWith(`Skipping ${join(registry, "b.json")}: it is not a complete daemon registration (`);
    expect(warning).toContain(`"kind"`);
    expect(warning).toEndWith("Reinstalling the package that registered it rewrites it.");
  });

  test("skips a record that is not JSON and still reports the rest", async () => {
    const { result, logs, registry } = await statuses({ repair: false, records: () => ({ "a.json": '{"id": ', "b.json": JSON.stringify(COMPLETE) }) });

    expect(result.map(({ registration }) => registration.id)).toEqual([COMPLETE.id]);
    expect(logs).toEqual([
      {
        level: "Warn",
        message: expect.stringMatching(new RegExp(`^Skipping ${join(registry, "a.json")}: it is not a complete daemon registration \\(`)),
      },
    ]);
  });

  test("finds the registration this process runs under by its executable, and none for a process no record names", async () => {
    const current = (executablePath: string) =>
      onRegistry({
        records: () => ({ "a.json": JSON.stringify(COMPLETE) }),
        answer: RUNNING,
        executablePath,
        use: (daemon) => daemon.currentRegistration(),
      });
    expect((await current(COMPLETE.executable)).result).toEqual(Option.some(COMPLETE));
    expect((await current("/usr/bin/bun")).result).toEqual(Option.none());
  });

  test("finds it through a link to the executable, and fails when the link can't be followed", async () => {
    const folder = realpathSync(mkdtempSync(join(scratch, "linked-")));
    const executable = join(folder, "watcher");
    writeFileSync(executable, "");
    symlinkSync(executable, join(folder, "link"));
    symlinkSync(join(folder, "loop"), join(folder, "loop"));
    const current = (executablePath: string) =>
      onRegistry({
        records: () => ({ "a.json": JSON.stringify({ ...COMPLETE, executable }) }),
        answer: RUNNING,
        executablePath,
        *use(daemon) {
          return yield* Effect.result(effunct(daemon.currentRegistration.bind(daemon))());
        },
      });
    expect((await current(join(folder, "link"))).result).toEqual(Result.succeed(Option.some({ ...COMPLETE, executable })));
    expect((await current(join(folder, "loop"))).result).toEqual(Result.fail(expect.stringContaining(join(folder, "loop"))));
  });
});

describe("asking a service manager about a daemon", () => {
  const ask = async (kind: DaemonRegistration["kind"], answer: Answer) => {
    const { result, logs } = await onRegistry({
      records: () => ({}),
      answer,
      executablePath: "/nowhere/self",
      use: (daemon) => daemon.status({ ...COMPLETE, kind }),
    });
    return { state: result.state, pid: result.pid, logs };
  };

  test.each([
    { name: "launchd: running", kind: "launchd", stdout: '{\n\t"PID" = 612;\n};', state: "running", pid: Option.some(612) },
    { name: "launchd: loaded and not running", kind: "launchd", stdout: '{\n\t"LastExitStatus" = 0;\n};', state: "stopped", pid: Option.none() },
    { name: "systemd: running", kind: "systemd", stdout: "ActiveState=active\nMainPID=4242\n", state: "running", pid: Option.some(4242) },
    { name: "systemd: stopped, which it gives process 0", kind: "systemd", stdout: "ActiveState=inactive\nMainPID=0\n", state: "stopped", pid: Option.none() },
    { name: "systemd: an answer that doesn't say", kind: "systemd", stdout: "", state: "unknown", pid: Option.none() },
    { name: "a scheduled task: running", kind: "scheduled-task", stdout: "TaskName: \\x\r\nStatus:   Running\r\n", state: "running", pid: Option.none() },
    { name: "a scheduled task: ready", kind: "scheduled-task", stdout: "TaskName: \\x\r\nStatus:   Ready\r\n", state: "stopped", pid: Option.none() },
  ] as const)("$name", async ({ kind, stdout, state, pid }) => {
    expect(await ask(kind, printed(stdout))).toEqual({ state, pid, logs: [] });
  });

  test.each(["launchd", "scheduled-task"] as const)("a unit it doesn't know is stopped: %s", async (kind) => {
    expect(await ask(kind, Result.succeed({ exitCode: 1, stdout: "", stderr: "no such unit" }))).toEqual({ state: "stopped", pid: Option.none(), logs: [] });
  });

  test("systemctl that can't reach systemd leaves the state unknown, and says why", async () => {
    expect(await ask("systemd", Result.succeed({ exitCode: 1, stdout: "", stderr: "Failed to connect to bus: No medium found\n" }))).toEqual({
      state: "unknown",
      pid: Option.none(),
      logs: [{ level: "Warn", message: `Cannot tell whether ${COMPLETE.id} is running: systemctl exited 1: Failed to connect to bus: No medium found` }],
    });
  });

  test("one that can't be asked leaves the state unknown, and says why", async () => {
    expect(await ask("systemd", Result.fail("Failed to run systemctl: not found"))).toEqual({
      state: "unknown",
      pid: Option.none(),
      logs: [{ level: "Warn", message: `Cannot tell whether ${COMPLETE.id} is running: Failed to run systemctl: not found` }],
    });
  });
});

describe("removing a registration", () => {
  test("leaves a legacy scheduled task and its recovery files intact", async () => {
    const { result, calls, logs } = await onRegistry(
      {
        records: () => ({}),
        answer: RUNNING,
        executablePath: "/nowhere/self",
        *use(daemon) {
          const dir = mkdtempSync(join(scratch, "legacy-"));
          const unit = COMPLETE.id;
          const logPath = join(dir, `${unit}.log`);
          const files = [join(dir, `${unit}.cmd`), join(dir, `${unit}.json`)];
          const all = [...files, logPath, `${logPath}.1`];
          const record: DaemonRegistration = {
            ...COMPLETE,
            kind: "scheduled-task",
            unit,
            files,
            logPath,
            unregister: ["schtasks", "/Delete", "/F", "/TN", unit],
          };
          for (const path of all) writeFileSync(path, path.endsWith(".json") ? JSON.stringify(record) : "keep");
          yield* daemon.deregister(record);
          return all.filter((path) => !existsSync(path));
        },
      },
      "win32",
    );
    expect(result).toEqual([]);
    expect(calls).toEqual([]);
    expect(logs.map(({ message }) => message)).toEqual([expect.stringContaining("Task Scheduler")]);
  });

  test.each(["scoped", "backup", "changed", "linked"])("checks the current scheduled task before removal (%s)", async (scenario) => {
    const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 10);
    const registration = (home: string): DaemonRegistration => {
      const id = `jive-daemon.test.demo.watcher.${digest(COMPLETE.packageDir)}`;
      const unit = `${id}.${digest(home)}`;
      const registry = join(home, ".jive", "daemons");
      return {
        ...COMPLETE,
        id,
        kind: "scheduled-task",
        unit,
        logPath: join(home, ".jive", "logs", `${id}.log`),
        files: [join(registry, `${unit}.cmd`), join(registry, `${id}.json`)],
        unregister: ["schtasks", "/Delete", "/F", "/TN", unit],
      };
    };
    const { calls, home } = await onRegistry(
      {
        records: (home) => {
          const saved = registration(home);
          mkdirSync(join(home, ".jive", "logs"));
          for (const file of [...saved.files, saved.logPath, `${saved.logPath}.1`]) writeFileSync(file, "keep");
          const canonical = `${saved.id}.json`;
          const entries: Record<string, string> = {};
          entries[canonical] = scenario === "backup" ? "broken" : JSON.stringify(saved);
          if (scenario === "backup") entries["backup.json"] = JSON.stringify(saved);
          return entries;
        },
        answer: RUNNING,
        executablePath: COMPLETE.executable,
        *use(daemon) {
          const maybeCurrent = yield* daemon.currentRegistration();
          if (scenario === "backup") {
            expect(maybeCurrent).toEqual(Option.none());
            return;
          }
          const saved = Option.getOrThrow(maybeCurrent);
          if (scenario === "changed" || scenario === "linked") {
            const file = Option.getOrThrow(Arr.last(saved.files));
            if (scenario === "changed") writeFileSync(file, JSON.stringify({ ...saved, unit: saved.id }));
            else linkSync(file, `${file}.alias`);
          }
          yield* daemon.deregister(saved);
        },
      },
      "win32",
    );
    const saved = registration(home);
    expect(calls).toEqual(scenario === "scoped" ? [saved.unregister.join(" ")] : []);
    for (const file of [...saved.files, saved.logPath, `${saved.logPath}.1`]) expect(existsSync(file)).toBe(scenario !== "scoped");
    if (scenario === "backup") expect(existsSync(join(home, ".jive", "daemons", "backup.json"))).toBe(true);
  });

  const deregister = (answer: Answer, unregister: ReadonlyArray<string>) =>
    onRegistry({
      records: () => ({}),
      answer,
      executablePath: "/nowhere/self",
      *use(daemon) {
        const dir = mkdtempSync(join(scratch, "unit-"));
        const file = join(dir, "demo.service");
        const logPath = join(dir, `${COMPLETE.id}.log`);
        const rotated = `${logPath}.1`;
        const otherLog = join(dir, "jive-daemon.test.demo.other.9999999999.log");
        for (const path of [file, logPath, rotated, otherLog]) writeFileSync(path, "data");
        yield* daemon.deregister({ ...COMPLETE, files: [file], logPath, unregister });
        return {
          fileLeft: existsSync(file),
          logLeft: existsSync(logPath),
          rotatedLeft: existsSync(rotated),
          otherLogKept: existsSync(otherLog),
        };
      },
    });
  const removed = { level: "Info", message: `Removed daemon ${COMPLETE.id}` };

  test("deletes its files and logs, then runs its own command, leaving other daemons' logs alone", async () => {
    const { result, calls, logs } = await deregister(RUNNING, COMPLETE.unregister);
    expect({ ...result, calls, logs }).toEqual({
      fileLeft: false,
      logLeft: false,
      rotatedLeft: false,
      otherLogKept: true,
      calls: [COMPLETE.unregister.join(" ")],
      logs: [removed],
    });
  });

  test("runs nothing when its platform needs no command", async () => {
    const { result, calls, logs } = await deregister(RUNNING, []);
    expect({ ...result, calls, logs }).toEqual({
      fileLeft: false,
      logLeft: false,
      rotatedLeft: false,
      otherLogKept: true,
      calls: [],
      logs: [removed],
    });
  });

  test.each([
    { name: "that fails", answer: Result.succeed({ exitCode: 5, stdout: "", stderr: "" }), why: "it exited with code 5" },
    { name: "that can't be started", answer: Result.fail("Failed to run systemctl: not found"), why: "Failed to run systemctl: not found" },
  ])("says why a command $name did, with its files and logs deleted all the same", async ({ answer, why }) => {
    const { result, logs } = await deregister(answer, COMPLETE.unregister);
    expect({ ...result, logs }).toEqual({
      fileLeft: false,
      logLeft: false,
      rotatedLeft: false,
      otherLogKept: true,
      logs: [removed, { level: "Info", message: `Could not run ${COMPLETE.unregister.join(" ")} while removing ${COMPLETE.id}: ${why}` }],
    });
  });
});

describe("repairing broken daemon records", () => {
  test.each(["missing", "malformed", "malformed only", "mismatched"])("preserves Windows recovery evidence with a %s record", async (scenario) => {
    const id = COMPLETE.id;
    const shim = scenario === "missing" || scenario === "malformed";
    const text = scenario === "mismatched" ? JSON.stringify({ ...COMPLETE, id: "jive-daemon.test.demo.other.9999999999" }) : "interrupted";
    const { calls, home, registry } = await onRegistry(
      {
        records: (home) => {
          const logs = join(home, ".jive", "logs");
          mkdirSync(logs);
          writeFileSync(join(logs, `${id}.log`), "active");
          writeFileSync(join(logs, `${id}.log.1`), "rotated");
          const entries: Record<string, string> = {};
          if (shim) entries[`${id}.cmd`] = "legacy";
          if (scenario !== "missing") entries[`${id}.json`] = text;
          return entries;
        },
        answer: RUNNING,
        executablePath: "/nowhere/self",
        use: (daemon) => daemon.repairBrokenRecords(),
      },
      "win32",
    );
    expect(calls).toEqual([]);
    expect(existsSync(join(registry, `${id}.cmd`))).toBe(shim);
    expect(existsSync(join(registry, `${id}.json`))).toBe(scenario !== "missing");
    if (scenario !== "missing") expect(readFileSync(join(registry, `${id}.json`), "utf8")).toBe(text);
    expect(readdirSync(join(home, ".jive", "logs")).sort()).toEqual([`${id}.log`, `${id}.log.1`]);
  });

  test("deletes each broken record of an installed package, runs nothing, and warns that the package must be reinstalled", async () => {
    const { result, calls, logs, home, registry } = await statuses({
      repair: true,
      records: (home) => {
        const packageDir = packageDirIn(home);
        return {
          "a.json": JSON.stringify(halfRecord({ name: "agent", packageDir })),
          "b.json": JSON.stringify(halfRecord({ name: "watcher", packageDir })),
          "c.json": JSON.stringify(COMPLETE),
        };
      },
    });

    expect(result.map(({ registration }) => registration.id)).toEqual([COMPLETE.id]);
    expect(calls).toEqual([`systemctl --user show --property=ActiveState --property=MainPID ${COMPLETE.unit}`]);
    expect(readdirSync(registry)).toEqual(["c.json"]);
    const packageDir = join(home, "node_modules", "other");
    expect(logs).toEqual(
      ["a.json", "b.json"].map((file) => ({
        level: "Warn",
        message: `Removed ${join(registry, file)}: it was not a complete daemon registration. Reinstall other (installed at ${packageDir}) to register its daemon again.`,
      })),
    );
  });

  test("deletes a broken record whose package directory is gone, with no warning", async () => {
    const { result, calls, logs, home, registry } = await statuses({
      repair: true,
      records: (home) => ({ "a.json": JSON.stringify(halfRecord({ name: "agent", packageDir: join(home, "node_modules", "removed") })) }),
    });

    expect(result).toEqual([]);
    expect(calls).toEqual([]);
    expect(existsSync(join(registry, "a.json"))).toBe(false);
    expect(logs).toEqual([
      {
        level: "Info",
        message: `Removed ${join(registry, "a.json")}: the package it registered, other at ${join(home, "node_modules", "removed")}, is gone`,
      },
    ]);
  });

  test("deletes a record that names no package, and warns that the package that wrote it is unknown", async () => {
    const { result, logs, registry } = await statuses({ repair: true, records: () => ({ "a.json": '{"id": ' }) });

    expect(result).toEqual([]);
    expect(existsSync(join(registry, "a.json"))).toBe(false);
    expect(logs).toEqual([
      {
        level: "Warn",
        message: `Removed ${join(registry, "a.json")}: it was not a daemon registration Jive could read, so the package that wrote it is unknown. Reinstall that package to register its daemon again.`,
      },
    ]);
  });

  test("prunes stale daemon logs for unregistered daemon ids while keeping active daemon logs and unrelated files", async () => {
    const staleId = "jive-daemon.jive-sh.skill-sync.skill-sync-daemon.ee153f0f71";
    const { home, logs } = await onRegistry({
      records: (home) => {
        const logDir = join(home, ".jive", "logs");
        mkdirSync(join(logDir, "upgrades"), { recursive: true });
        for (const file of [`${COMPLETE.id}.log`, `${COMPLETE.id}.log.1`, `${staleId}.log`, `${staleId}.log.1`, "jive-daemon.restart-20261210.log"]) {
          writeFileSync(join(logDir, file), "log-line\n");
        }
        return {
          [`${COMPLETE.id}.json`]: JSON.stringify({ ...COMPLETE, logPath: join(logDir, `${COMPLETE.id}.log`) }),
        };
      },
      answer: RUNNING,
      executablePath: "/nowhere/self",
      *use(daemon) {
        yield* daemon.repairBrokenRecords();
      },
    });

    const logDir = join(home, ".jive", "logs");
    expect(readdirSync(logDir).sort()).toEqual(["jive-daemon.restart-20261210.log", `${COMPLETE.id}.log`, `${COMPLETE.id}.log.1`, "upgrades"]);
    expect(logs).toEqual([
      { level: "Info", message: `Removed stale daemon log ${join(logDir, `${staleId}.log`)}` },
      { level: "Info", message: `Removed stale daemon log ${join(logDir, `${staleId}.log.1`)}` },
    ]);
  });
});

describe("rotating a daemon's log", () => {
  test("leaves a log below the size threshold untouched", async () => {
    const { result } = await onRegistry({
      records: () => ({}),
      answer: RUNNING,
      executablePath: "/nowhere/self",
      *use(daemon) {
        const dir = mkdtempSync(join(scratch, "rotate-"));
        const logPath = join(dir, `${COMPLETE.id}.log`);
        writeFileSync(logPath, "small log\n");
        return yield* daemon.rotateLog({ ...COMPLETE, logPath });
      },
    });

    expect(result).toBe(false);
  });
});
