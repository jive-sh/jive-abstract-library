import { Array as Arr, Effect, FileSystem, Option, Predicate, Result, Schema, SchemaIssue, pipe } from "effect";
import { effunct, implementing, type EffectGen } from "effective-modules";
import { lstatSync } from "node:fs";
import { basename, resolve } from "node:path";
import { DAEMON_HOME_DIR, DAEMON_LOG_MAX_BYTES, DAEMON_LOG_MAX_FILES, DAEMON_LOG_SUBDIR, DAEMON_REGISTRY_SUBDIR } from "../../common/constants";
import installer from "../../common/postinstall.cjs";
import { ifPresent } from "../os-platform/if-present";
import { namedGroups } from "../os-platform/named-groups";
import { errorMessage } from "../package/json";
import { discoverDaemonNames } from "../../public/daemons";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS, type IOSPlatform } from "../os-platform/interface";
import type { DaemonRegistration, DaemonStatus, IDaemon } from "./interface";
import { pruneStaleDaemonLogs, removeDaemonLogFiles, rotateDaemonLog } from "./log-files";

export class DaemonImpl extends implementing(libraryModules.Daemon).uses(libraryModules.OSPlatform, FileSystem.FileSystem) implements IDaemon {
  *discoverNames(rootDir: string): EffectGen<ReadonlyArray<string>, string> {
    return yield* Effect.provideService(discoverDaemonNames(rootDir), FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem));
  }

  /**
   * The registration this process is running under, found by its own executable.
   *
   * The unit file used to hand the daemon its id in an environment variable. It does not need to: the
   * registration records the executable it points at, a compiled binary knows its own path, and that path
   * is what the id was derived from in the first place. One fewer contract, and it works the same when a
   * daemon is started by hand rather than by the service manager.
   */
  *currentRegistration(): EffectGen<Option.Option<DaemonRegistration>, string> {
    const self = yield* this.dependencies.OSPlatform.getExecutablePath();
    const registrations = yield* this.list();
    const maybeByPath = Arr.findFirst(registrations, ({ executable }) => executable === self);
    if (Option.isSome(maybeByPath)) return maybeByPath;
    // A copy installed through a symlinked tree resolves to somewhere other than the path the installer wrote down.
    const maybeReal = yield* this.fsOp(ifPresent(this.getDependency(FileSystem.FileSystem).realPath(self)));
    return Option.flatMap(maybeReal, (real) => Arr.findFirst(registrations, ({ executable }) => executable === real));
  }

  *list(): EffectGen<ReadonlyArray<DaemonRegistration>, string> {
    const registrations: DaemonRegistration[] = [];
    for (const { path, text } of yield* this.readRecords()) {
      // One bad record must not hide every other daemon: a half-written file, or one an install stopped before
      // finishing (older installers wrote the record once without its kind and unit, then again with them), is a
      // thing to report, not a reason to answer "no daemons" or to fail every caller.
      const decoded = Schema.decodeUnknownResult(RecordedRegistration)(text);
      if (Result.isFailure(decoded)) {
        yield* Effect.logWarning(
          `Skipping ${path}: it is not a complete daemon registration (${formatIssue(decoded.failure.issue)}). ` +
            ((yield* this.dependencies.OSPlatform.getCurrentPlatform()).os === "win32"
              ? "Check the scheduled task and save the registration before repairing it."
              : "Reinstalling the package that registered it rewrites it."),
        );
        continue;
      }
      if (decoded.success.kind === "scheduled-task" && basename(path) !== `${decoded.success.id}.json`) {
        yield* Effect.logWarning(`Skipping ${path}. Its file name does not match the scheduled task record.`);
        continue;
      }
      registrations.push(decoded.success);
    }
    return registrations;
  }

  *repairBrokenRecords(): EffectGen<void, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const activeIds = new Set<string>();
    const activeLogPaths = new Set<string>();
    const windows = (yield* this.dependencies.OSPlatform.getCurrentPlatform()).os === "win32";
    if (windows) {
      const directory = yield* this.registryDir();
      if (yield* this.fsOp(fs.exists(directory))) {
        const names = yield* this.fsOp(fs.readDirectory(directory));
        for (const id of installer.windowsShimIds(names)) activeIds.add(id);
      }
    }
    for (const { path, text } of yield* this.readRecords()) {
      // A misplaced or interrupted record can name a different daemon than its file.
      if (windows) activeIds.add(basename(path, ".json"));
      const decoded = Schema.decodeUnknownResult(RecordedRegistration)(text);
      if (Result.isSuccess(decoded)) {
        activeIds.add(decoded.success.id);
        activeLogPaths.add(resolve(decoded.success.logPath));
        continue;
      }
      if (windows) {
        yield* Effect.logWarning(`Keeping ${path}. Check Task Scheduler and save the registration before repairing it.`);
        continue;
      }
      yield* this.fsOp(fs.remove(path, { force: true }));

      const maybeRecorded = Schema.decodeUnknownOption(RecordedPackage)(text);
      if (Option.isNone(maybeRecorded)) {
        yield* Effect.logWarning(
          `Removed ${path}: it was not a daemon registration Jive could read, so the package that wrote it is unknown.` +
            " Reinstall that package to register its daemon again.",
        );
        continue;
      }
      const { packageName, packageDir } = maybeRecorded.value;
      // Nothing is left to start, so nothing needs reinstalling: postinstall.cjs prunes such a record for the same reason.
      if (!(yield* this.fsOp(fs.exists(packageDir)))) {
        yield* Effect.log(`Removed ${path}: the package it registered, ${packageName} at ${packageDir}, is gone`);
        continue;
      }
      yield* Effect.logWarning(
        `Removed ${path}: it was not a complete daemon registration. Reinstall ${packageName} (installed at ${packageDir})` + " to register its daemon again.",
      );
    }

    yield* Effect.provideService(effunct(pruneStaleDaemonLogs)({ logDir: yield* this.logDir(), activeIds, activeLogPaths }), FileSystem.FileSystem, fs);
  }

  /** Every `.json` record in the registry, sorted by file name, as text. */
  private *readRecords(): EffectGen<ReadonlyArray<{ readonly path: string; readonly text: string }>, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const dir = yield* this.registryDir();
    if (!(yield* this.fsOp(fs.exists(dir)))) return [];

    const records: Array<{ readonly path: string; readonly text: string }> = [];
    for (const child of [...(yield* this.fsOp(fs.readDirectory(dir)))].sort()) {
      if (!child.endsWith(".json")) continue;
      const path = resolve(dir, child);
      records.push({ path, text: yield* this.fsOp(fs.readFileString(path)) });
    }
    return records;
  }

  *status(registration: DaemonRegistration): EffectGen<DaemonStatus, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const executableExists = yield* this.fsOp(fs.exists(registration.executable));
    const probe = STATUS_PROBES[registration.kind];
    const result = yield* Effect.result(
      effunct(this.dependencies.OSPlatform.spawnProcess.bind(this.dependencies.OSPlatform))({ ...SPAWN_PROCESS_DEFAULTS, ...probe.command(registration) }),
    );

    if (Result.isFailure(result)) {
      yield* Effect.logWarning(`Cannot tell whether ${registration.id} is running: ${result.failure}`);
      return { registration, state: "unknown", pid: Option.none(), executableExists };
    }
    const { exitCode, stderr } = result.success;
    if (exitCode !== 0 && !probe.failsForUnknownUnit) {
      yield* Effect.logWarning(
        `Cannot tell whether ${registration.id} is running: ${probe.command(registration).command} exited ${exitCode}: ${stderr.trim()}`,
      );
      return { registration, state: "unknown", pid: Option.none(), executableExists };
    }
    if (exitCode !== 0) {
      // The service manager does not know the unit. Either it never loaded, or something removed it
      // behind the registry's back.
      return { registration, state: "stopped", pid: Option.none(), executableExists };
    }
    const { state, pid } = probe.read(result.success.stdout);
    return { registration, state, pid, executableExists };
  }

  *deregister(registration: DaemonRegistration): EffectGen<void, string> {
    const platform = (yield* this.dependencies.OSPlatform.getCurrentPlatform()).os;
    const home = yield* this.dependencies.OSPlatform.getHomeDirectory();
    const fs = this.getDependency(FileSystem.FileSystem);
    let removable = installer.canRemoveRegistration(registration, platform, home);
    if (removable && registration.kind === "scheduled-task") {
      // A prior lookup may have gone stale. Only the current canonical record can authorize cleanup.
      const path = resolve(home, DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR, `${registration.id}.json`);
      const maybeText = (yield* isCanonicalRecordFile(path)) ? yield* this.fsOp(ifPresent(fs.readFileString(path))) : Option.none<string>();
      const maybeCurrent = Option.flatMap(maybeText, Schema.decodeUnknownOption(RecordedRegistration));
      removable = Option.exists(
        maybeCurrent,
        (record) =>
          record.id === registration.id &&
          record.registeredAt === registration.registeredAt &&
          record.executable === registration.executable &&
          installer.canRemoveRegistration(record, platform, home),
      );
    }
    if (!removable) {
      yield* Effect.logWarning(`Keeping ${registration.id}. Verify the scheduled task's account and command in Task Scheduler before removing it.`);
      return;
    }

    // Files first, then the OS. The order is not cosmetic: deregistering is what stops the daemon, and on
    // macOS `launchctl bootout` kills this very process — so anything left until afterwards never happens.
    // An earlier version removed the files second and left the plist and the record behind every time.
    for (const file of registration.files) {
      yield* this.fsOp(fs.remove(file, { force: true }));
    }
    yield* Effect.provideService(effunct(removeDaemonLogFiles)(registration.logPath), FileSystem.FileSystem, fs);
    yield* Effect.log(`Removed daemon ${registration.id}`);

    if (Arr.isReadonlyArrayNonEmpty(registration.unregister)) {
      // Best effort: a unit that is already gone is the outcome we wanted, and with its files deleted a
      // refusal costs only one more start, at the next login, of a daemon that then removes nothing.
      const ran = yield* runQuietly(this.dependencies.OSPlatform, registration.unregister);
      if (Result.isFailure(ran)) {
        yield* Effect.log(`Could not run ${registration.unregister.join(" ")} while removing ${registration.id}: ${ran.failure}`);
      }
    }
  }

  *rotateLog(registration: DaemonRegistration): EffectGen<boolean, string> {
    return yield* Effect.provideService(
      effunct(rotateDaemonLog)({
        logPath: registration.logPath,
        maxBytes: DAEMON_LOG_MAX_BYTES,
        maxFiles: DAEMON_LOG_MAX_FILES,
      }),
      FileSystem.FileSystem,
      this.getDependency(FileSystem.FileSystem),
    );
  }

  private *registryDir(): EffectGen<string, string> {
    return resolve(yield* this.dependencies.OSPlatform.getHomeDirectory(), DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR);
  }

  private *logDir(): EffectGen<string, string> {
    return resolve(yield* this.dependencies.OSPlatform.getHomeDirectory(), DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR);
  }

  private fsOp<A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> {
    return pipe(
      effect,
      Effect.mapError((e) => e.message),
    );
  }
}

/** A `~/.jive/daemons/<id>.json` record as the installer writes it, every field required. */
const RecordedRegistration = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    packageName: Schema.String,
    packageDir: Schema.String,
    workingDirectory: Schema.String,
    kind: Schema.Literals(["launchd", "systemd", "scheduled-task"]),
    unit: Schema.String,
    logPath: Schema.String,
    executable: Schema.String,
    registeredAt: Schema.String,
    searchPath: Schema.String,
    files: Schema.Array(Schema.String),
    unregister: Schema.Array(Schema.String),
  }),
);

/** What a broken record needs to name the package that must be reinstalled. */
const RecordedPackage = Schema.fromJsonString(Schema.Struct({ packageName: Schema.String, packageDir: Schema.String }));

const formatIssue = SchemaIssue.makeFormatterDefault();

const launchdPidOf = namedGroups(/"PID"\s*=\s*(?<pid>\d+)/, Schema.Struct({ pid: Schema.NumberFromString }));
const systemdPidOf = namedGroups(/MainPID=(?<pid>\d+)/, Schema.Struct({ pid: Schema.NumberFromString }));
const systemdStateOf = namedGroups(/ActiveState=(?<state>\S+)/, Schema.Struct({ state: Schema.String }));

/**
 * How each service manager is asked about a unit, and how its answer is read.
 *
 * One probe per `kind` rather than per host platform, because the record says which registrar ran: a
 * registry copied between machines still describes what it describes.
 */
const STATUS_PROBES: Record<
  DaemonRegistration["kind"],
  {
    readonly command: (registration: DaemonRegistration) => { command: string; args: string[] };
    /** Whether it exits non-zero for a unit it doesn't know. systemctl shows one as inactive, and exits so only when it can't ask. */
    readonly failsForUnknownUnit: boolean;
    readonly read: (stdout: string) => { state: DaemonStatus["state"]; pid: Option.Option<number> };
  }
> = {
  launchd: {
    command: (registration) => ({ command: "launchctl", args: ["list", registration.unit] }),
    failsForUnknownUnit: true,
    // `launchctl list <label>` prints a plist dict; a loaded-but-not-running job simply has no PID key.
    read: (stdout) => {
      const maybeRunning = launchdPidOf(stdout);
      return { state: Option.isSome(maybeRunning) ? "running" : "stopped", pid: Option.map(maybeRunning, ({ pid }) => pid) };
    },
  },
  systemd: {
    command: (registration) => ({
      command: "systemctl",
      args: ["--user", "show", "--property=ActiveState", "--property=MainPID", registration.unit],
    }),
    failsForUnknownUnit: false,
    read: (stdout) => ({
      state: Option.match(systemdStateOf(stdout), { onNone: () => "unknown", onSome: ({ state }) => (state === "active" ? "running" : "stopped") }),
      // systemd says 0 for a unit with no process.
      pid: pipe(
        systemdPidOf(stdout),
        Option.map(({ pid }) => pid),
        Option.filter((pid) => pid > 0),
      ),
    }),
  },
  "scheduled-task": {
    command: (registration) => ({
      command: "schtasks",
      args: ["/Query", "/TN", registration.unit, "/FO", "LIST"],
    }),
    failsForUnknownUnit: true,
    // Task Scheduler reports the task, not the process, so there is no pid to report.
    read: (stdout) => ({
      state: /Status:\s*Running/i.test(stdout) ? "running" : "stopped",
      pid: Option.none(),
    }),
  },
};

/** Whether `path` is a regular file with no hard links (not a symlink or aliased file), or false when missing. */
const isCanonicalRecordFile = (path: string): Effect.Effect<boolean, string> =>
  pipe(
    Effect.try({
      try: () => {
        const info = lstatSync(path, { bigint: true });
        return info.isFile() && info.nlink === 1n;
      },
      catch: (thrown) => thrown,
    }),
    Effect.catch((thrown) => (Predicate.hasProperty(thrown, "code") && thrown.code === "ENOENT" ? Effect.succeed(false) : Effect.fail(errorMessage(thrown)))),
  );

/** Runs a command whose output nobody reads; a failure says why it didn't start, or what it exited with. */
function* runQuietly(osPlatform: IOSPlatform, argv: Arr.NonEmptyReadonlyArray<string>): EffectGen<Result.Result<number, string>> {
  const [command, ...args] = argv;
  const ran = yield* Effect.result(effunct(osPlatform.spawnProcess.bind(osPlatform))({ ...SPAWN_PROCESS_DEFAULTS, command, args }));
  return Result.flatMap(ran, ({ exitCode }) => (exitCode === 0 ? Result.succeed(exitCode) : Result.fail(`it exited with code ${exitCode}`)));
}
