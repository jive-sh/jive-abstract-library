import { createHash } from "node:crypto";
import { join } from "node:path";
import { Data, Effect, Equal, Layer, Logger, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, UPGRADE_LOG_SUBDIR } from "../common/constants";
import { stderrLogger } from "../common/logger";
import { libraryModules, type LibraryModules } from "../modules";
import { DaemonImpl } from "../modules/daemon/impl";
import type { DaemonRegistration } from "../modules/daemon/interface";
import { platformDistTag, platformVersion } from "../modules/deployer/versions";
import { InstallRun, type FileIdentity, type Install, type PlatformPackage } from "../modules/installed-package/interface";
import { LATEST_ENVIRONMENT } from "./manifest";
import { installedPackageLayer } from "./upgrade";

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
 * from a checkout) says so once and is never upgraded. A failed check or install is logged and retried at
 * the next check; the same failure twice in a row is logged once.
 */

export interface AutoUpgradeOptions {
  /** The package to keep upgraded, e.g. `@jive-sh/skill-sync`. */
  readonly packageName: string;
  /** The running command. Defaults to this process's executable, which is right for a compiled daemon. */
  readonly commandPath?: string;
}

const CHECK_INTERVAL = "5 minutes";

/**
 * What a daemon exits with to be started again on the version installed in its place. Not zero: a daemon exits zero to
 * stay stopped (`exitWhenUninstalled`, a second daemon standing down), and its service manager leaves it so. 75 is
 * sysexits' EX_TEMPFAIL, a failure to try again.
 */
export const RESTART_EXIT_CODE = 75;

const layer = pipe(
  DaemonImpl.Layer,
  Layer.provideMerge(installedPackageLayer),
) satisfies Layer.Layer<any, any, never>;

export function autoUpgrade(options: AutoUpgradeOptions): void {
  Effect.runFork(pipe(
    effunct(keepUpgraded)(options),
    Effect.flatMap(Option.match({
      onNone: () => Effect.void,
      onSome: (exitCode) => Effect.sync(() => process.exit(exitCode)),
    })),
    Effect.provide(layer),
    Effect.provide(Logger.layer([stderrLogger])),
    // A daemon must not die because its own housekeeping failed; its job is whatever else it was started for.
    Effect.catchCause((cause) => Effect.log(`Stopped upgrading ${options.packageName} automatically: ${String(cause)}`)),
  ));
}

/** What one check leaves for the next. */
interface Progress {
  /** The last failure or wait logged, so a repeat of it is not logged again. */
  lastReport: string;
}

/** What a check needs to know about the install and this process, read once at startup. */
interface Target {
  readonly packageName: string;
  readonly install: Install;
  /** The version the install held when this process started. */
  readonly running: string;
  readonly platformPackage: PlatformPackage;
  readonly commandPath: string;
  /** The program this process started from, as `installedProgram` saw it then. */
  readonly startedFrom: Option.Option<FileIdentity>;
  /** Whether a service manager started this process, and so starts it again when it exits non-zero. */
  readonly registered: boolean;
  readonly run: InstallRun;
}

/** Whether this process still runs what the install holds, and if not, what it does about it. */
type ProgramCheck = Data.TaggedEnum<{
  /** It does, or nothing tells otherwise (Windows copies its commands): go on to check for a newer version. */
  Current: {};
  /** An install is replacing the command, or this process cannot be restarted onto it: said, and nothing more to do. */
  Waiting: {};
  /** The install holds another program: exit with `RESTART_EXIT_CODE` for the service manager to start it. */
  Restart: {};
}>;
const ProgramCheck = Data.taggedEnum<ProgramCheck>();

type Requirements = LibraryModules.InstalledPackage | LibraryModules.Daemon | LibraryModules.OSPlatform;

/** Checks every 5 minutes until this process must exit for the installed version to run, then returns the exit code. */
export function* keepUpgraded(options: AutoUpgradeOptions): EffectGen<Option.Option<number>, string, Requirements> {
  const { packageName } = options;
  const osPlatform = yield* libraryModules.OSPlatform;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const maybeRegistration = yield* (yield* libraryModules.Daemon).currentRegistration();
  const commandPath = options.commandPath ?? (yield* osPlatform.getExecutablePath());

  // A service manager starts a daemon with a bare PATH; the one recorded when it was registered is the shell's.
  const searchPath = Option.isSome(maybeRegistration)
    ? maybeRegistration.value.searchPath
    : yield* Effect.sync(() => process.env["PATH"] ?? "");
  const maybeInstall = yield* installedPackage.detect({ packageName, commandPath, searchPath });
  if (Option.isNone(maybeInstall)) {
    yield* Effect.log(`Not upgrading ${packageName} automatically: ${commandPath} is not inside an install of it`);
    return Option.none();
  }
  const install = maybeInstall.value;
  const maybePlatform = yield* installedPackage.platform({ packageName, install });
  if (Option.isNone(maybePlatform)) {
    yield* Effect.log(`Not upgrading ${packageName} automatically: none of its platform packages is installed with ${install.packageDir}`);
    return Option.none();
  }
  const platformPackage = maybePlatform.value;
  const running = yield* installedPackage.version(install);
  const startedFrom = yield* installedPackage.installedProgram({ commandPath, platformPackage });
  const outputDirectory = join(
    yield* osPlatform.getHomeDirectory(), DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, UPGRADE_LOG_SUBDIR,
    createHash("sha256").update(install.packageDir).digest("hex").slice(0, 10),
  );
  const run = installRun({ os: (yield* osPlatform.getCurrentPlatform()).os, maybeRegistration, outputDirectory });

  yield* Effect.log(
    `Keeping ${packageName} ${running} up to date: checking every ${CHECK_INTERVAL} with ${install.packageManager} in ${install.cwd}`,
  );
  const progress: Progress = { lastReport: "" };
  const target: Target = {
    packageName, install, running, platformPackage, commandPath, startedFrom, registered: Option.isSome(maybeRegistration), run,
  };
  while (true) {
    const maybeExitCode = yield* checkOnce(target, progress);
    if (Option.isSome(maybeExitCode)) return maybeExitCode;
    yield* Effect.sleep(CHECK_INTERVAL);
  }
}

function* checkOnce(target: Target, progress: Progress): EffectGen<Option.Option<number>, never, Requirements> {
  const { packageName, install, platformPackage, run } = target;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const report = (message: string) => Effect.gen(function* () {
    if (message !== progress.lastReport) yield* Effect.log(message);
    progress.lastReport = message;
  });

  const before = yield* checkProgram(target, report);
  if (before._tag === "Restart") return Option.some(RESTART_EXIT_CODE);
  if (before._tag === "Waiting") return Option.none();

  // Against what the install holds rather than what this process runs, so a version installed already is not installed again.
  const installed = yield* Effect.result(effunct(installedPackage.version.bind(installedPackage))(install));
  if (Result.isFailure(installed)) {
    yield* report(`Could not check for a newer ${packageName}: ${installed.failure}`);
    return Option.none();
  }
  const tags = yield* Effect.result(effunct(installedPackage.distTags.bind(installedPackage))({ packageName, install }));
  if (Result.isFailure(tags)) {
    yield* report(`Could not check for a newer ${packageName}: ${tags.failure}`);
    return Option.none();
  }
  const latest = tags.success["latest"];
  if (latest === undefined) {
    yield* report(`Could not check for a newer ${packageName}: it has no latest dist-tag`);
    return Option.none();
  }
  if (Bun.semver.order(latest, installed.success) <= 0) {
    progress.lastReport = "";
    return Option.none();
  }

  const platformTag = platformDistTag(LATEST_ENVIRONMENT, "", platformPackage.id);
  const platformBuild = platformVersion(latest, LATEST_ENVIRONMENT, "", platformPackage.id);
  if (tags.success[platformTag] !== platformBuild) {
    yield* report(`${packageName} ${latest} is published but its ${platformPackage.id} build is not yet (${platformTag} is ${tags.success[platformTag] ?? "unset"}); waiting for it`);
    return Option.none();
  }
  const maybeUnwritable = yield* installedPackage.unwritableInstallDirectory(install);
  if (Option.isSome(maybeUnwritable)) {
    yield* report(`${packageName} ${latest} is published, but this process cannot write ${maybeUnwritable.value}, so it leaves installing it to whoever can and restarts on it once they have`);
    return Option.none();
  }

  yield* Effect.log(`Upgrading ${packageName} from ${installed.success} to ${latest} with ${install.packageManager}`);
  const result = yield* Effect.result(effunct(installedPackage.installVersion.bind(installedPackage))({
    packageName, install, version: latest, run,
  }));
  if (Result.isFailure(result)) {
    progress.lastReport = "";
    yield* Effect.log(`Upgrading ${packageName} to ${latest} failed: ${result.failure}; trying again in ${CHECK_INTERVAL}`);
    return Option.none();
  }
  if (run._tag === "AfterExit") {
    yield* Effect.log(`Exiting so ${packageName} ${latest} can replace this executable`);
    return Option.some(0);
  }
  // Re-registering this daemon restarts it, so this is reached only when the install did not, as when it is not the
  // installing user's registration that runs this process: the install has replaced its program all the same.
  const after = yield* checkProgram(target, report);
  return after._tag === "Restart" ? Option.some(RESTART_EXIT_CODE) : Option.none();
}

/** Compares the program the install's command is now with the one this process started from. */
function* checkProgram(
  target: Target,
  report: (message: string) => Effect.Effect<void>,
): EffectGen<ProgramCheck, never, LibraryModules.InstalledPackage> {
  const { packageName, install, running, commandPath, startedFrom } = target;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const program = yield* installedPackage.installedProgram({ commandPath, platformPackage: target.platformPackage });
  if (Option.isNone(program)) {
    if (Option.isNone(startedFrom)) return ProgramCheck.Current();
    yield* report(`${commandPath} is being replaced by an install of ${packageName}; waiting for it to finish`);
    return ProgramCheck.Waiting();
  }
  if (Equal.equals(program, startedFrom)) return ProgramCheck.Current();

  const installed = Result.match(yield* Effect.result(effunct(installedPackage.version.bind(installedPackage))(install)), {
    onSuccess: (version) => `${packageName} ${version}`,
    onFailure: () => `a new ${packageName}`,
  });
  if (target.registered) {
    yield* Effect.log(`${install.packageDir} now holds ${installed} in place of ${running}; exiting so the service manager starts this daemon on it`);
    return ProgramCheck.Restart();
  }
  yield* report(`${install.packageDir} now holds ${installed} in place of ${running}, but no service manager started this process, so it runs ${running} until it is restarted`);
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
