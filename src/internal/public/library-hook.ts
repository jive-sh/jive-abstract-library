import { Effect, Option, pipe } from "effect";
import { effunct } from "effective-modules";
import type { cicd } from "../commands/cicd";
import { CLI_CMD_NAME } from "../common/constants";
import { libraryModules } from "../modules";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import { SPAWN_PROCESS_DEFAULTS } from "../modules/os-platform/interface";

/** A hook of this package's CLI, as `jive-library cicd <hook>` names it. */
export type LibraryHook = keyof typeof cicd;

/**
 * Runs one of this package's hooks on the package in the working directory, for an abstract whose own hook does what
 * this package's does, alone or among other steps. The hook runs as the installed `jive-library` CLI, found on PATH, with
 * this process's environment, input and output: `get-config` and `deploy-plan` print their answer on this process's
 * stdout, which the pipeline parses, so the calling hook prints nothing there itself. Fails when the hook exits nonzero.
 */
export function runLibraryHook(hook: LibraryHook): Effect.Effect<void, string> {
  return pipe(
    effunct(function* () {
      const osPlatform = yield* libraryModules.OSPlatform;
      const maybeCli = yield* osPlatform.findExecutable(CLI_CMD_NAME);
      if (Option.isNone(maybeCli)) {
        return yield* Effect.fail(
          `${CLI_CMD_NAME} is not on PATH, so its ${hook} hook can't run. Run the calling hook as \`bun run jive:cicd:<hook>\`,` +
            ` which puts node_modules/.bin on PATH, in a package that has jive-abstract-library installed`,
        );
      }
      yield* Effect.log(`Running jive-abstract-library's ${hook} hook: ${maybeCli.value} cicd ${hook}`);
      const { exitCode } = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: maybeCli.value,
        args: ["cicd", hook],
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
      if (exitCode !== 0) return yield* Effect.fail(`${CLI_CMD_NAME} cicd ${hook} exited ${exitCode}`);
    })(),
    Effect.provide(OSPlatformImpl.Layer),
  );
}
