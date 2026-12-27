import { Effect, Option, Record } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve } from "node:path";
import { BUNFIG_FILE } from "../../common/constants";
import { checkEnvironment } from "../../common/environment";
import { shippedPackageDir } from "../../common/shipped-package";
import { libraryModules, type LibraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS, type ProcessResult, type ProcessStdio } from "../os-platform/interface";

/** The first Bun whose linter and formatter have every rule and option the shipped settings use. */
const OLDEST_BUN = "1.5.0";

/** One run of a tool built into Bun, with the shipped settings. */
export interface BunToolInput {
  readonly tool: "lint" | "fmt";
  readonly args: ReadonlyArray<string>;
  readonly stdout: ProcessStdio;
}

export function* requireLintingBun(version: string): EffectGen<void, string> {
  if (Bun.semver.order(version, OLDEST_BUN) >= 0) return;
  return yield* Effect.fail(
    `The audit lints and formats with Bun ${OLDEST_BUN} or later, and this jive-library runs on Bun ${version}.` +
      ` Run it from source with Bun ${OLDEST_BUN}, or install a jive-abstract-library built with it`,
  );
}

/** The lint and format settings in this library's own package. */
export function* shippedSettingsPath(): EffectGen<string, never, LibraryModules.OSPlatform> {
  return resolve(yield* shippedPackageDir(), BUNFIG_FILE);
}

/**
 * Runs `bun lint` or `bun fmt` on the Bun inside this process's own executable, which a compiled command becomes when
 * BUN_BE_BUN is set, so a package needs no Bun of its own. `--config` before the tool's name replaces the package's
 * bunfig.toml; after it, the package's would win. `--no-script` runs the tool even when package.json has a script by its name.
 */
export function* runBunTool(input: BunToolInput): EffectGen<ProcessResult, string, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  // BUN_OPTIONS adds arguments to every bun command, and `bun run` sets it from a package's .env file.
  const env = Record.remove(yield* Effect.sync(checkEnvironment), "BUN_OPTIONS");
  return yield* osPlatform.spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: yield* osPlatform.getExecutablePath(),
    args: [`--config=${yield* shippedSettingsPath()}`, input.tool, "--no-script", ...input.args],
    maybeEnv: Option.some({ ...env, BUN_BE_BUN: "1" }),
    stdout: input.stdout,
    stderr: "inherit",
  });
}

/** `jive-library lint`, as a command to type in the package's folder: this process's own program, or its source. */
export function* lintCommand(): EffectGen<string, never, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const rootDir = yield* osPlatform.getCurrentDirectory();
  const typed = (path: string) => Bun.$.escape(relative(rootDir, path));
  return Bun.isStandaloneExecutable ? `${typed(yield* osPlatform.getExecutablePath())} lint` : `bun ${typed(Bun.main)} lint`;
}

/** The same run as a command to type in the package's folder. */
export function* bunToolCommand(input: Pick<BunToolInput, "tool" | "args">): EffectGen<string, never, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const rootDir = yield* osPlatform.getCurrentDirectory();
  const settings = relative(rootDir, yield* shippedSettingsPath());
  const command = Bun.isStandaloneExecutable ? `BUN_BE_BUN=1 ${Bun.$.escape(relative(rootDir, yield* osPlatform.getExecutablePath()))}` : "bun";
  return [command, `--config=${Bun.$.escape(settings)}`, input.tool, "--no-script", ...input.args].join(" ");
}
