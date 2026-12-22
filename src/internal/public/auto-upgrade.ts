import { Effect, Layer, Logger, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { stderrLogger } from "../common/logger";
import { libraryModules, type LibraryModules } from "../modules";
import { DaemonImpl } from "../modules/daemon/impl";
import type { DaemonRegistration } from "../modules/daemon/interface";
import { platformDistTag, platformVersion } from "../modules/deployer/versions";
import { InstallRun, type Install } from "../modules/installed-package/interface";
import { LATEST_ENVIRONMENT } from "./manifest";
import { installedPackageLayer } from "./upgrade";

/**
 * Keeps an installed package on its latest version, from a process that runs for a long time: a daemon calls
 * this once at startup.
 *
 * Every 5 minutes it asks the package manager that installed the package for its dist-tags, so the
 * registry that manager is configured for is the one asked. When `latest` is newer than the installed
 * version, and this machine's platform build of it is published too (`latest-<platform>` names it), it
 * installs that version the way `upgrade` does. Installing re-registers the package's daemons, which
 * restarts this one on the new version, so the install runs in a process of its own that survives the
 * restart (see `InstallRun.Detached`). On Windows, whose running executables cannot be replaced, this
 * process exits for the install to proceed, and the install script starts the daemon again.
 *
 * Each check first reads the version installed where this process runs from. When something else installed a
 * newer one (a person's `upgrade`, or another user's install, which restarts only that user's daemons), a
 * registered daemon exits so its service manager starts the new version.
 *
 * Fire and forget, like `exitWhenUninstalled`. A process not inside an install of the package (a build run
 * from a checkout) says so once and is never upgraded. A failed check or install is logged, a failed install
 * with the end of what it printed, and retried at the next check; the same failure twice in a row is logged once.
 */

export interface AutoUpgradeOptions {
  /** The package to keep upgraded, e.g. `@jive-sh/skill-sync`. */
  readonly packageName: string;
  /** The running command. Defaults to this process's executable, which is right for a compiled daemon. */
  readonly commandPath?: string;
}

const CHECK_INTERVAL = "5 minutes";

const layer = pipe(
  DaemonImpl.Layer,
  Layer.provideMerge(installedPackageLayer),
) satisfies Layer.Layer<any, any, never>;

export function autoUpgrade(options: AutoUpgradeOptions): void {
  Effect.runFork(pipe(
    effunct(keepUpgraded)(options),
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
  /** A version installed while this process was not restarted onto it, so it is not installed again. */
  installedWithoutRestart: Option.Option<string>;
}

type Requirements = LibraryModules.InstalledPackage | LibraryModules.Daemon | LibraryModules.OSPlatform;

function* keepUpgraded(options: AutoUpgradeOptions): EffectGen<void, string, Requirements> {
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
    return;
  }
  const install = maybeInstall.value;
  const maybePlatform = yield* installedPackage.platform({ packageName, install });
  if (Option.isNone(maybePlatform)) {
    yield* Effect.log(`Not upgrading ${packageName} automatically: none of its platform packages is installed with ${install.packageDir}`);
    return;
  }
  const running = yield* installedPackage.version(install);
  const run = installRun((yield* osPlatform.getCurrentPlatform()).os, maybeRegistration);

  yield* Effect.log(
    `Keeping ${packageName} ${running} up to date: checking every ${CHECK_INTERVAL} with ${install.packageManager} in ${install.cwd}`,
  );
  const progress: Progress = { lastReport: "", installedWithoutRestart: Option.none() };
  const target: Target = {
    packageName, install, running, platform: maybePlatform.value, run, registered: Option.isSome(maybeRegistration),
  };
  yield* Effect.forever(Effect.gen(function* () {
    yield* effunct(checkOnce)(target, progress);
    yield* Effect.sleep(CHECK_INTERVAL);
  }));
}

interface Target {
  readonly packageName: string;
  readonly install: Install;
  /** The version this process runs: the one installed when it started. */
  readonly running: string;
  readonly platform: string;
  readonly run: InstallRun;
  /** Whether this process was started from a daemon registration, whose service manager restarts it. */
  readonly registered: boolean;
}

function* checkOnce(target: Target, progress: Progress): EffectGen<void, never, Requirements> {
  const { packageName, install, running, platform, run } = target;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const report = (message: string) => reportOnce(progress, message);

  if (yield* effunct(restartOntoNewerInstall)(target, progress)) return;

  const tags = yield* Effect.result(effunct(installedPackage.distTags.bind(installedPackage))({ packageName, install }));
  if (Result.isFailure(tags)) return yield* report(`Could not check for a newer ${packageName}: ${tags.failure}`);
  const latest = tags.success["latest"];
  if (latest === undefined) return yield* report(`Could not check for a newer ${packageName}: it has no latest dist-tag`);
  if (Bun.semver.order(latest, running) <= 0) {
    progress.lastReport = "";
    return;
  }
  if (Option.contains(progress.installedWithoutRestart, latest)) return;

  const platformTag = platformDistTag(LATEST_ENVIRONMENT, "", platform);
  const platformBuild = platformVersion(latest, LATEST_ENVIRONMENT, "", platform);
  if (tags.success[platformTag] !== platformBuild) {
    return yield* report(`${packageName} ${latest} is published but its ${platform} build is not yet (${platformTag} is ${tags.success[platformTag] ?? "unset"}); waiting for it`);
  }

  yield* Effect.log(`Upgrading ${packageName} from ${running} to ${latest} with ${install.packageManager}`);
  const installed = yield* Effect.result(effunct(installedPackage.installVersion.bind(installedPackage))({
    packageName, install, version: latest, run,
  }));
  if (Result.isFailure(installed)) {
    progress.lastReport = "";
    return yield* Effect.log(`Upgrading ${packageName} to ${latest} failed: ${installed.failure}; trying again in ${CHECK_INTERVAL}`);
  }
  if (run._tag === "AfterExit") {
    yield* Effect.log(`Exiting so ${packageName} ${latest} can replace this executable`);
    return yield* Effect.sync(() => process.exit(0));
  }
  // Reached when installing did not restart this process, which re-registering its own daemon does.
  if (yield* effunct(restartOntoNewerInstall)(target, progress)) return;
  progress.installedWithoutRestart = Option.some(latest);
  yield* Effect.log(
    `Installed ${packageName} ${latest}, but ${install.packageDir} still holds ${running}, so this process was not restarted`,
  );
}

/**
 * Restarts this process when the version installed where it runs from is newer than the one it runs. That happens
 * when another process installed it (a person's `upgrade`, or an install by another user, which re-registers only
 * that user's daemons) or when this process's own install did not restart it. It exits non-zero, which every
 * registration's service manager restarts (launchd's KeepAlive, systemd's Restart=on-failure, the scheduled task's
 * loop). A process not started from a registration has nothing to restart it, so it only says so. Returns whether a
 * newer version is installed.
 */
function* restartOntoNewerInstall(target: Target, progress: Progress): EffectGen<boolean, never, Requirements> {
  const { packageName, install, running } = target;
  const installedPackage = yield* libraryModules.InstalledPackage;
  const installed = yield* Effect.result(effunct(installedPackage.version.bind(installedPackage))(install));
  if (Result.isFailure(installed)) {
    yield* reportOnce(progress, `Could not read which ${packageName} is installed: ${installed.failure}`);
    return false;
  }
  const version = installed.success;
  if (Bun.semver.order(version, running) <= 0) return false;
  if (!target.registered) {
    yield* reportOnce(progress, `${packageName} ${version} is installed but this process runs ${running}; restart it to run ${version}`);
    return true;
  }
  yield* Effect.log(`${packageName} ${version} is installed but this process runs ${running}; exiting so its service manager starts ${version}`);
  return yield* Effect.sync(() => process.exit(1));
}

/** Logs `message` unless it is the last thing logged, so a failure or wait that repeats every check is logged once. */
function reportOnce(progress: Progress, message: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (message !== progress.lastReport) yield* Effect.log(message);
    progress.lastReport = message;
  });
}

/** How the install escapes this process being stopped by it, decided by what started this process. */
function installRun(os: string, maybeRegistration: Option.Option<DaemonRegistration>): InstallRun {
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
  });
}
