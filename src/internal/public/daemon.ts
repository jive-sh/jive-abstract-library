import { type Duration, Effect, FileSystem, Layer, Logger, Option, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { effunct, type EffectGen } from "effective-modules";
import { stderrLogger } from "../common/logger";
import type { LibraryModules } from "../modules";
import { libraryModules } from "../modules";
import { DaemonImpl } from "../modules/daemon/impl";
import type { DaemonRegistration, DaemonStatus, IDaemon } from "../modules/daemon/interface";
import { OSPlatformImpl } from "../modules/os-platform/impl";

/**
 * Only what supervision needs, rather than this package's whole module graph.
 *
 * This runs inside *other* packages' daemons, which are Bun-compiled single-file binaries — so the graph
 * reached from here is the graph bundled into them. The full layer pulls in the builder, which a signing agent
 * has no use for.
 */
const layer = pipe(DaemonImpl.Layer, Layer.provideMerge(OSPlatformImpl.Layer), Layer.provideMerge(BunFileSystem.layer)) satisfies Layer.Layer<
  never,
  unknown,
  never
>;

/**
 * The one thing every registered daemon has to do, offered as a single call so no daemon has to remember it.
 *
 * Nothing else can do this. `npm uninstall` deletes the package directory; it knows nothing about the
 * launchd agent, systemd unit or scheduled task that points into it, so without this the operating system
 * goes on trying to start a missing executable at every login, forever. The daemon is the last thing in a
 * position to notice, so noticing is part of being one. While running, it also rotates the daemon's own log file
 * in place so long-running and restarting daemons stay within bounded disk usage.
 *
 * Fire and forget: it returns immediately, and does nothing at all unless this process was started from a
 * registration. A daemon run by hand has none, and one appearing later would mean a reinstall, which
 * restarts the process anyway — so the check at startup is enough to decide.
 */

/** How often a supervised daemon checks that it still has a reason to exist and whether its log needs rotation. */
const CHECK_INTERVAL: Duration.Input = "60 seconds";

export function exitWhenUninstalled(): void {
  Effect.runFork(
    pipe(
      effunct(supervise)({ checkInterval: CHECK_INTERVAL, exitProcess: () => process.exit(0) }),
      Effect.provide(layer),
      Effect.provide(Logger.layer([stderrLogger])),
      // A daemon must not die because its own housekeeping failed; its job is whatever else it was started for.
      Effect.catchCause((cause) => Effect.log(`Stopped supervising this daemon's registration: ${String(cause)}`)),
    ),
  );
}

/** Runs startup log rotation, then periodically checks executable existence and log rotation. Exported for testing. */
export function* supervise(input: {
  readonly checkInterval: Duration.Input;
  readonly exitProcess: () => void;
}): EffectGen<void, string, LibraryModules.Daemon | FileSystem.FileSystem> {
  const daemon = yield* libraryModules.Daemon;
  const fs = yield* FileSystem.FileSystem;
  const maybeInitial = yield* daemon.currentRegistration();
  if (Option.isNone(maybeInitial)) return;

  yield* rotateLogQuietly(daemon, maybeInitial.value);

  yield* Effect.forever(
    Effect.gen(function* () {
      yield* Effect.sleep(input.checkInterval);
      const maybeRegistration = yield* daemon.currentRegistration();
      if (Option.isNone(maybeRegistration)) return;

      const registration = maybeRegistration.value;
      if (!(yield* Effect.orDie(fs.exists(registration.executable)))) {
        yield* Effect.log(`${registration.executable} no longer exists — removing this daemon's registration`);
        yield* daemon.deregister(registration);
        yield* Effect.sync(input.exitProcess);
        return;
      }

      yield* rotateLogQuietly(daemon, registration);
    }),
  );
}

function* rotateLogQuietly(daemon: IDaemon, registration: DaemonRegistration): EffectGen<void> {
  const rotated = yield* Effect.result(effunct(daemon.rotateLog.bind(daemon))(registration));
  if (Result.isFailure(rotated)) {
    yield* Effect.logWarning(`Could not rotate daemon log ${registration.logPath}: ${rotated.failure}`);
  }
}

/**
 * Every Jive daemon registered on this machine, with whether it is actually running. Read-only: a record that is not
 * a complete registration is left out with a warning, never repaired, so a daemon can call this safely.
 *
 * Offered from here rather than left to each CLI because this package writes the registry: a second
 * implementation of "where the records live and what they mean" would be a second thing to keep in step
 * with the installer. Requirements are already provided, so a consumer can yield it directly.
 */
export const daemonStatuses: Effect.Effect<ReadonlyArray<DaemonStatus>, string> = pipe(effunct(collectStatuses)(), Effect.provide(layer));

/**
 * Deletes the broken records `daemonStatuses` would skip (`IDaemon.repairBrokenRecords`), warning through the caller's
 * logger, for each one whose package is still installed, that the package it names must be reinstalled, and removes
 * orphaned daemon log files under `~/.jive/logs/` whose daemon id has no active registration.
 *
 * For a person's listing command to run before `daemonStatuses`, so they see the warning, never for a daemon: a daemon
 * calling it would delete records other packages' installs may be writing.
 */
export const repairDaemonRecords: Effect.Effect<void, string> = pipe(effunct(repairRecords)(), Effect.provide(layer));

function* repairRecords(): EffectGen<void, string, LibraryModules.Daemon> {
  yield* (yield* libraryModules.Daemon).repairBrokenRecords();
}

function* collectStatuses(): EffectGen<ReadonlyArray<DaemonStatus>, string, LibraryModules.Daemon> {
  const daemon = yield* libraryModules.Daemon;
  const statuses: DaemonStatus[] = [];
  for (const registration of yield* daemon.list()) {
    statuses.push(yield* daemon.status(registration));
  }
  return statuses;
}
