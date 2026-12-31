import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, pipe } from "effect";
import { effunct } from "effective-modules";
import { dirname, join } from "node:path";
import { name as PACKAGE_NAME } from "../../../package.json";
import type { cicd } from "../commands/cicd";
import { BIN_DIR, CLI_CMD_NAME, COMMANDS_DIR, DELEGATED_AUDIT_ENV } from "../common/constants";
import { currentEnvironment } from "../common/environment";
import { findPackage } from "../common/find-package";
import { libraryModules } from "../modules";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import { SPAWN_PROCESS_DEFAULTS } from "../modules/os-platform/interface";

/** A hook of this package's CLI, as `jive-library cicd <hook>` names it. */
export type LibraryHook = keyof typeof cicd;

/**
 * Runs one of this package's hooks on the package in the working directory, for an abstract whose own hook does what
 * this package's does, alone or among other steps. The hook runs as the `jive-library` CLI of the jive-abstract-library
 * the calling abstract depends on, found as Node.js finds a package from the abstract's own folder (then from the package's,
 * for an abstract that leaves the dependency to it), with this process's environment, input and output: `get-config` and
 * `deploy-plan` print their answer on this process's stdout, which the pipeline parses, so the calling hook prints nothing
 * there itself. Fails when the hook exits nonzero.
 */
export function runLibraryHook(hook: LibraryHook): Effect.Effect<void, string> {
  return runLibraryHookWithEnv({ hook, extraEnv: {} });
}

/**
 * Like `runLibraryHook`, forwarding additional environment variables (such as `JIVE_AUDIT_FULL=1` when `--all` is
 * passed to a downstream abstract's audit command) to the delegated `jive-library` process.
 */
export function runLibraryHookWithEnv(input: { readonly hook: LibraryHook; readonly extraEnv: Readonly<Record<string, string>> }): Effect.Effect<void, string> {
  const { hook, extraEnv } = input;
  return pipe(
    effunct(function* () {
      const osPlatform = yield* libraryModules.OSPlatform;
      // This code is bundled into an abstract's compiled command, which is in the abstract's package. Otherwise it is in this one.
      const callerDir = Bun.isStandaloneExecutable ? dirname(yield* osPlatform.getExecutablePath()) : import.meta.dir;
      const folders = [callerDir, yield* osPlatform.getCurrentDirectory()];
      const maybePackageDir = yield* findPackage({ name: PACKAGE_NAME, folders });
      if (Option.isNone(maybePackageDir)) {
        return yield* Effect.fail(
          `${PACKAGE_NAME} is not installed for ${folders.join(" or ")}, so its ${hook} hook can't run:` +
            ` the abstract whose hook this is must have it in its "dependencies"`,
        );
      }
      const launcher = join(maybePackageDir.value, COMMANDS_DIR, CLI_CMD_NAME);
      // The library found can be older than the one this is part of. One before 0.25.0 has its command in bin/ alone.
      const hasLauncher = yield* pipe(
        (yield* FileSystem.FileSystem).exists(launcher),
        Effect.mapError((e) => `Cannot look for ${launcher}: ${e.message}`),
      );
      const cli = hasLauncher ? launcher : join(maybePackageDir.value, BIN_DIR, CLI_CMD_NAME);
      yield* Effect.log(`Running ${PACKAGE_NAME}'s ${hook} hook: ${cli} cicd ${hook}`);
      const { os } = yield* osPlatform.getCurrentPlatform();
      const hasExtraEnv = Object.keys(extraEnv).length > 0;
      const maybeEnv =
        hook === "audit" || hasExtraEnv
          ? Option.some({
              ...currentEnvironment(),
              ...(hook === "audit" ? { [DELEGATED_AUDIT_ENV]: "1" } : {}),
              ...extraEnv,
            })
          : Option.none<Readonly<Record<string, string>>>();
      const { exitCode } = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        // On Windows the file is always the launcher, a script that Node.js runs.
        ...(os === "win32" ? { command: "node", args: [cli, "cicd", hook] } : { command: cli, args: ["cicd", hook] }),
        maybeEnv,
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      if (exitCode !== 0) return yield* Effect.fail(`${CLI_CMD_NAME} cicd ${hook} exited ${exitCode}`);
    })(),
    Effect.provide(OSPlatformImpl.Layer),
    Effect.provide(BunFileSystem.layer),
  );
}
