import { createHash } from "node:crypto";
import { join } from "node:path";
import { Data, Effect, Equal, Layer, Logger, Option, Record, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, UPGRADE_LOG_SUBDIR } from "../common/constants";
import { stderrLogger } from "../common/logger";
import { libraryModules, type LibraryModules } from "../modules";
import { DaemonImpl } from "../modules/daemon/impl";
import type { DaemonRegistration } from "../modules/daemon/interface";
import { platformDistTag, platformVersion } from "../modules/deployer/versions";
import { isDirectGlobalInstall, requireGlobalUpgradeAccess } from "../modules/installed-package/detect";
import { InstallRun, type FileIdentity, type Install, type PlatformPackage } from "../modules/installed-package/interface";
import { installedPackageLayer, ownSearchPath, type UpgradeOptions } from "./upgrade";

/**
 * Keeps an installed package on its latest version, from a process that runs for a long time: a daemon calls
 * this once at startup.
 *
 * Every 5 minutes it first checks that this process still runs what the install holds. Whoever installs a new version
 * (this process, a person, or another user's daemon running from the same install) links a new program at the command
 * this process started from. Once that install has finished, a process a service manager started exits with
 * `RESTART_EXIT_CODE`, and its service manager starts the installed version, since every registration restarts a
 * daemon that exits non-zero and leaves one that exits zero stopped (`postinstall.cjs`). A process started by hand says
 * it runs the old version until it is restarted.
 *
 * Then it asks the package manager that installed the package for its dist-tags, so the registry that manager is
 * configured for is the one asked. When `latest` is newer than the installed version, and this machine's platform
 * build of it is published too (`latest-<platform>` names it), it installs that version the way `upgrade` does, if it
 * can write the install; if it cannot, it leaves installing to whoever can, and restarts once they have. Installing
 * re-registers the installing user's daemons, which restarts this one on the new version, so the install runs in a
 * process of its own that survives the restart (see `InstallRun.Detached`). Each failed install keeps its output and
 * exit code in `~/.jive/logs/upgrades/<digest of the package directory>/`. On Windows, whose running executables
 * cannot be replaced, this process exits for the install to proceed, and the install script starts the daemon again.
 *
 * Fire and forget, like `exitWhenUninstalled`. A process not inside an install of the package (a build run
 * from a checkout) says so once and is never upgraded. Anything else that fails, from the first thing read at startup to
 * an install, is logged and tried again at the next check; the same failure twice in a row is logged once.
 */

const CHECK_INTERVAL = "5 minutes";

/**
 * What a daemon exits with to be started again on the version installed in its place. Not zero: a daemon exits zero to
 * stay stopped (`exitWhenUninstalled`, a second daemon standing down), and its service manager leaves it so. 75 is
 * sysexits' EX_TEMPFAIL, a failure to try again.
 */
export const RESTART_EXIT_CODE = 75;

const layer = pipe(DaemonImpl.Layer, Layer.provideMerge(installedPackageLayer)) satisfies Layer.Layer<never, unknown, never>;

export function autoUpgrade(options: UpgradeOptions): void {
  startAutoUpgrade(options, "any");
}

/** Update writable, direct global installations on macOS and Linux. On Windows the daemon keeps running without checking for updates. */
export function autoUpgradeGlobal(options: UpgradeOptions): void {
  startAutoUpgrade(options, "global");
}

type InstallationPolicy = "any" | "global";

function startAutoUpgrade(options: UpgradeOptions, policy: InstallationPolicy): void {
  Effect.runFork(
    pipe(
      effunct(keepUpgraded)(options, policy),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (exitCode) => Effect.sync(() => process.exit(exitCode)),
        }),
      ),
      Effect.provide(layer),
      Effect.provide(Logger.layer([stderrLogger])),
      // A daemon must not die because its own housekeeping failed; its job is whatever else it was started for.
      Effect.catchCause((cause) => Effect.log(`Stopped upgrading ${options.packageName} automatically: ${String(cause)}`)),
    ),
  );
}

/** What one check leaves for the next. */
interface Progress {
  /** The last failure or wait logged, so a repeat of it is not logged again; none once something else happened. */
  maybeLastReport: Option.Option<string>;
  startedFrom: StartedFrom;
  /** The version this process runs, which is the install's while the install holds its program; none until a check could read it. */
  maybeRunning: Option.Option<string>;
}

/**
 * The program this process started from. The first check reads it, as this process starts. When it can't be read then, the
 * first check that can takes the one it finds, so an install that finished in between is noticed only at the next one.
 */
type StartedFrom = Data.TaggedEnum<{
  Unread: {};
  /** As `installedProgram` saw it: none when an install was replacing it, and on Windows. */
  Read: { readonly maybeProgram: Option.Option<FileIdentity> };
}>;
const StartedFrom = Data.taggedEnum<StartedFrom>();

type Report = (message: string) => Effect.Effect<void>;

/** Logs a failure or a wait, unless it was the last one logged. */
const reportTo =
  (progress: Progress): Report =>
  (message) =>
    Effect.gen(function* () {
      if (!Option.contains(progress.maybeLastReport, message)) yield* Effect.log(message);
      progress.maybeLastReport = Option.some(message);
    });

/** What a check needs to know about the install and this process, which stays the same between checks. */
interface Target {
  readonly packageName: string;
  readonly install: Install;
  readonly platformPackage: PlatformPackage;
  readonly commandPath: string;
  /** Whether a service manager started this process, and so starts it again when it exits non-zero. */
  readonly registered: boolean;
  readonly run: InstallRun;
}

/** Whether this process still runs what the install holds, and if not, what it does about it. */
type ProgramCheck = Data.TaggedEnum<{
  /** It does, or nothing tells otherwise (Windows copies its commands): go on to check for a newer version. */
  Current: {};
  /** An install is replacing the command, it can't be looked at, or this process cannot be restarted onto it: said, and nothing more to do. */
  Waiting: {};
  /** The install holds another program: exit with `RESTART_EXIT_CODE` for the service manager to start it. */
  Restart: {};
}>;
const ProgramCheck = Data.taggedEnum<ProgramCheck>();

type Requirements = LibraryModules.InstalledPackage | LibraryModules.Daemon | LibraryModules.OSPlatform;

/** Checks every 5 minutes until this process must exit for the installed version to run, then returns the exit code. */
export function* keepUpgraded(options: UpgradeOptions, policy: InstallationPolicy = "any"): EffectGen<Option.Option<number>, never, Requirements> {
  const progress: Progress = { maybeLastReport: Option.none(), startedFrom: StartedFrom.Unread(), maybeRunning: Option.none() };
  let found = yield* Effect.result(effunct(findTarget)(options, policy));
  while (Result.isFailure(found)) {
    yield* reportTo(progress)(`Could not start keeping ${options.packageName} up to date: ${found.failure}; trying again every ${CHECK_INTERVAL}`);
    yield* Effect.sleep(CHECK_INTERVAL);
    found = yield* Effect.result(effunct(findTarget)(options, policy));
  }
  if (Option.isNone(found.success)) return Option.none();
  const target = found.success.value;
  while (true) {
    const maybeExitCode = yield* checkOnce(target, progress, policy);
    if (Option.isSome(maybeExitCode)) return maybeExitCode;
    yield* Effect.sleep(CHECK_INTERVAL);
  }
}

/** The install this process runs from, or none, having said why, when there is none to upgrade. */
function* findTarget(options: UpgradeOptions, policy: InstallationPolicy): EffectGen<Option.Option<Target>, string, Requirements> {
  const { packageName } = options;
  const osPlatform = yield* libraryModules.OSPlatform;
  const { os } = yield* osPlatform.getCurrentPlatform();
  // Keep the Windows daemon running until a failed upgrade can recover at its registered path.
  if (policy === "global" && os === "win32") return Option.none();
  const installedPackage = yield* libraryModules.InstalledPackage;
  const maybeRegistration = yield* (yield* libraryModules.Daemon).currentRegistration();
  const commandPath = Option.isSome(options.maybeCommandPath) ? options.maybeCommandPath.value : yield* osPlatform.getExecutablePath();

  // A service manager starts a daemon with a bare PATH; the one recorded when it was registered is the shell's.
  const searchPath = Option.isSome(maybeRegistration) ? maybeRegistration.value.searchPath : yield* ownSearchPath;
  const maybeInstall = yield* installedPackage.detect({ packageName, commandPath, searchPath });
  if (Option.isNone(maybeInstall)) {
    yield* Effect.log(`Not upgrading ${packageName} automatically: ${commandPath} is not inside an install of it`);
    return Option.none();
  }
  const install = maybeInstall.value;
  if (policy === "global" && !(yield* isDirectGlobalInstall({ install, packageName, commandPath }))) {
    yield* Effect.log(`Skipping automatic upgrades for ${packageName} because ${install.packageDir} is not a direct global installation`);
    return Option.none();
  }
  const maybePlatform = yield* installedPackage.platform({ packageName, install });
  if (Option.isNone(maybePlatform)) {
    yield* Effect.log(`Not upgrading ${packageName} automatically: none of its platform packages is installed with ${install.packageDir}`);
    return Option.none();
  }
  const outputDirectory = join(
    yield* osPlatform.getHomeDirectory(),
    DAEMON_HOME_DIR,
    DAEMON_LOG_SUBDIR,
    UPGRADE_LOG_SUBDIR,
    createHash("sha256").update(install.packageDir).digest("hex").slice(0, 10),
  );
  const run = installRun({ os, maybeRegistration, outputDirectory });
  return Option.some({
    packageName,
    install,
    platformPackage: maybePlatform.value,
    commandPath,
    registered: Option.isSome(maybeRegistration),
    run,
  });
}

function* checkOnce(target: Target, progress: Progress, policy: InstallationPolicy): EffectGen<Option.Option<number>, never, Requirements> {
  const { packageName, install, platformPackage, run } = target;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const report = reportTo(progress);

  const before = yield* checkProgram(target, progress);
  if (before._tag === "Restart") return Option.some(RESTART_EXIT_CODE);
  if (before._tag === "Waiting") return Option.none();

  // Against what the install holds rather than what this process runs, so a version installed already is not installed again.
  const installed = yield* Effect.result(effunct(installedPackage.version.bind(installedPackage))(install));
  if (Result.isFailure(installed)) {
    yield* report(`Could not check for a newer ${packageName}: ${installed.failure}`);
    return Option.none();
  }
  if (Option.isNone(progress.maybeRunning)) {
    progress.maybeRunning = Option.some(installed.success);
    yield* Effect.log(
      `Keeping ${packageName} ${installed.success} up to date: checking every ${CHECK_INTERVAL} with ${install.packageManager} in ${install.cwd}`,
    );
  }
  const tags = yield* Effect.result(effunct(installedPackage.distTags.bind(installedPackage))({ packageName, install }));
  if (Result.isFailure(tags)) {
    yield* report(`Could not check for a newer ${packageName}: ${tags.failure}`);
    return Option.none();
  }
  const maybeLatest = Record.get(tags.success, "latest");
  if (Option.isNone(maybeLatest)) {
    yield* report(`Could not check for a newer ${packageName}: it has no latest dist-tag`);
    return Option.none();
  }
  const latest = maybeLatest.value;
  if (Bun.semver.order(latest, installed.success) <= 0) {
    progress.maybeLastReport = Option.none();
    return Option.none();
  }

  // What `latest` publishes has no prerelease.
  const platformTag = platformDistTag(Option.none(), platformPackage.id);
  const maybePlatformBuild = Record.get(tags.success, platformTag);
  if (!Option.contains(maybePlatformBuild, platformVersion(latest, Option.none(), platformPackage.id))) {
    yield* report(
      `${packageName} ${latest} is published but its ${platformPackage.id} build is not yet (${platformTag} is ${Option.getOrElse(maybePlatformBuild, () => "unset")}); waiting for it`,
    );
    return Option.none();
  }
  const maybeUnwritable = yield* installedPackage.unwritableInstallDirectory(install);
  if (Option.isSome(maybeUnwritable)) {
    yield* report(
      `${packageName} ${latest} is published, but this process cannot write ${maybeUnwritable.value}, so it leaves installing it to whoever can and restarts on it once they have`,
    );
    return Option.none();
  }
  if (policy === "global") {
    const access = yield* Effect.result(effunct(requireGlobalUpgradeAccess)(target));
    if (Result.isFailure(access)) {
      yield* report(`Skipping automatic upgrades for ${packageName} because ${access.failure}`);
      return Option.none();
    }
  }

  yield* Effect.log(`Upgrading ${packageName} from ${installed.success} to ${latest} with ${install.packageManager}`);
  const result = yield* Effect.result(
    effunct(installedPackage.installVersion.bind(installedPackage))({
      packageName,
      install,
      version: latest,
      run,
    }),
  );
  if (Result.isFailure(result)) {
    progress.maybeLastReport = Option.none();
    yield* Effect.log(`Upgrading ${packageName} to ${latest} failed: ${result.failure}; trying again in ${CHECK_INTERVAL}`);
    return Option.none();
  }
  if (run._tag === "AfterExit") {
    yield* Effect.log(`Exiting so ${packageName} ${latest} can replace this executable`);
    return Option.some(0);
  }
  // Re-registering this daemon restarts it, so this is reached only when the install did not, as when it is not the
  // installing user's registration that runs this process: the install has replaced its program all the same.
  const after = yield* checkProgram(target, progress);
  return after._tag === "Restart" ? Option.some(RESTART_EXIT_CODE) : Option.none();
}

/** Compares the program the install's command is now with the one this process started from. */
function* checkProgram(target: Target, progress: Progress): EffectGen<ProgramCheck, never, LibraryModules.InstalledPackage> {
  const { packageName, install, commandPath } = target;
  const report = reportTo(progress);
  const installedPackage = yield* libraryModules.InstalledPackage;
  const looked = yield* Effect.result(
    effunct(installedPackage.installedProgram.bind(installedPackage))({
      commandPath,
      platformPackage: target.platformPackage,
    }),
  );
  if (Result.isFailure(looked)) {
    yield* report(`Could not tell whether an install replaced ${commandPath}: ${looked.failure}`);
    return ProgramCheck.Waiting();
  }
  const maybeProgram = looked.success;
  const startedFrom = progress.startedFrom._tag === "Read" ? progress.startedFrom : StartedFrom.Read({ maybeProgram });
  progress.startedFrom = startedFrom;
  if (Option.isNone(maybeProgram)) {
    if (Option.isNone(startedFrom.maybeProgram)) return ProgramCheck.Current();
    yield* report(`${commandPath} is being replaced by an install of ${packageName}; waiting for it to finish`);
    return ProgramCheck.Waiting();
  }
  if (Equal.equals(maybeProgram, startedFrom.maybeProgram)) return ProgramCheck.Current();
  const running = Option.getOrElse(progress.maybeRunning, () => "the version this process started on");

  const installed = Result.match(yield* Effect.result(effunct(installedPackage.version.bind(installedPackage))(install)), {
    onSuccess: (version) => `${packageName} ${version}`,
    onFailure: (reason) => `a new ${packageName}, whose version can't be read (${reason})`,
  });
  if (target.registered) {
    yield* Effect.log(`${install.packageDir} now holds ${installed} in place of ${running}; exiting so the service manager starts this daemon on it`);
    return ProgramCheck.Restart();
  }
  yield* report(
    `${install.packageDir} now holds ${installed} in place of ${running}, but no service manager started this process, so it runs ${running} until it is restarted`,
  );
  return ProgramCheck.Waiting();
}

/** How the install escapes this process being stopped by it, decided by what started this process. */
function installRun(input: {
  readonly os: string;
  readonly maybeRegistration: Option.Option<DaemonRegistration>;
  readonly outputDirectory: string;
}): InstallRun {
  const { os, maybeRegistration, outputDirectory } = input;
  if (os === "win32") {
    return InstallRun.AfterExit({
      afterFailure: pipe(
        maybeRegistration,
        Option.filter((registration) => registration.kind === "scheduled-task"),
        Option.map((registration) => ["schtasks", "/Run", "/TN", registration.unit]),
      ),
    });
  }
  return InstallRun.Detached({
    systemdUnit: Option.exists(maybeRegistration, (registration) => registration.kind === "systemd"),
    outputDirectory,
  });
}
