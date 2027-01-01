import { Effect, Option, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { BIN_DIR } from "../common/constants";
import { environmentVariable } from "../common/environment";
import { errorMessage } from "../common/json";
import installer from "../common/postinstall.cjs";
import { libraryModules, type LibraryModules } from "../modules";
import { isDirectGlobalInstall, sharedDaemonPackage } from "../modules/installed-package/detect";
import { installedPackageLayer, ownSearchPath } from "./upgrade";

interface GlobalDaemon {
  readonly packageName: string;
  readonly daemonName: string;
}

/**
 * Register and start one declared daemon as this user, without changing the package or running an install.
 * True means the service manager accepted the start. The client still has to wait for the socket.
 */
export const ensureGlobalDaemon = (input: GlobalDaemon): Effect.Effect<boolean, string> => pipe(effunct(ensure)(input), Effect.provide(installedPackageLayer));

function* ensure(input: GlobalDaemon): EffectGen<boolean, string, LibraryModules.OSPlatform | LibraryModules.InstalledPackage> {
  if (Option.isSome(environmentVariable("CI"))) return false;
  const { packageName } = input;
  const platform = yield* libraryModules.OSPlatform;
  const commandPath = yield* platform.getExecutablePath();
  const { os } = yield* platform.getCurrentPlatform();
  const maybeShared = os === "linux" ? sharedDaemonPackage(commandPath, packageName) : Option.none<string>();
  if (Option.isSome(maybeShared)) return yield* register(maybeShared.value, commandPath, input);
  const installed = yield* libraryModules.InstalledPackage;
  const maybeInstall = yield* installed.detect({ packageName, commandPath, searchPath: yield* ownSearchPath });
  if (Option.isNone(maybeInstall) || !(yield* isDirectGlobalInstall(maybeInstall.value, packageName))) return false;
  const { packageDir } = maybeInstall.value;
  // An executable in a build or a dependency below the package is not one of its linked commands.
  if (normalize(dirname(commandPath)) !== join(packageDir, BIN_DIR)) return false;
  return yield* register(normalize(packageDir), commandPath, input);
}

function register(packageDir: string, commandPath: string, { packageName, daemonName }: GlobalDaemon): Effect.Effect<boolean, string> {
  return Effect.try({
    try: () => {
      // A POSIX install links each command to one binary. Never start an unrelated sibling or a link out of the package.
      if (process.platform !== "win32") {
        if (realpathSync(commandPath) !== commandPath) return false;
        const client = lstatSync(commandPath, { bigint: true });
        const daemon = lstatSync(join(packageDir, BIN_DIR, daemonName), { bigint: true });
        if (!client.isFile() || !daemon.isFile() || client.dev !== daemon.dev || client.ino !== daemon.ino) return false;
      }
      return installer.ensureDaemon({ packageDir, packageName, daemonName });
    },
    catch: errorMessage,
  });
}
