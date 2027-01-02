import { Effect, Option, Record } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import { BUNFIG_FILE } from "../../common/constants";
import { checkEnvironment } from "../os-platform/environment";
import { shippedPackageDir } from "../installed-package/shipped-package";
import { libraryModules, type LibraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS, type ProcessResult, type ProcessStdio } from "../os-platform/interface";

/** The first Bun whose linter and formatter have every rule and option the shipped settings use. */
const OLDEST_BUN = "1.5.0";

/** One run of a tool built into Bun, with the shipped settings. */
export interface BunToolInput {
  readonly tool: "lint" | "fmt";
  readonly args: ReadonlyArray<string>;
  readonly stdout: ProcessStdio;
  readonly stderr: ProcessStdio;
  /** Where it runs; none is the package's folder, where this process runs. */
  readonly maybeCwd: Option.Option<string>;
}

/** Files of the package as a tool's arguments that are paths, whatever character they begin with. */
export const named = (files: ReadonlyArray<string>): ReadonlyArray<string> => files.map((file) => `./${file}`);

/** The files a tool printed one per line, by `/`-separated path from the package root. */
export const listedPaths = (input: { readonly rootDir: string; readonly stdout: string }): ReadonlyArray<string> =>
  input.stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((path) => relative(input.rootDir, resolve(input.rootDir, path)).split(sep).join("/"));

export function* requireLintingBun(version: string): EffectGen<void, string> {
  if (Bun.semver.order(version, OLDEST_BUN) >= 0) return;
  return yield* Effect.fail(
    `The audit lints and formats with Bun ${OLDEST_BUN} or later, and "bun" on PATH is ${version}.` + ` Upgrade Bun to ${OLDEST_BUN} or later`,
  );
}

/** Verifies that `bun` is available on PATH and meets `OLDEST_BUN` for linting and formatting. */
export function* ensureLintingBun(): EffectGen<void, string, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const maybeBun = yield* osPlatform.findExecutable("bun");
  if (Option.isNone(maybeBun)) {
    return yield* Effect.fail(
      `The audit lints and formats with Bun ${OLDEST_BUN} or later, and "bun" was not found on PATH.` +
        ` Install Bun ${OLDEST_BUN} or later and ensure it is on PATH`,
    );
  }
  const env = Record.remove(yield* Effect.sync(checkEnvironment), "BUN_OPTIONS");
  const result = yield* osPlatform.spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: "bun",
    args: ["--version"],
    maybeEnv: Option.some(env),
  });
  const version = result.stdout.trim();
  if (result.exitCode !== 0 || version.length === 0) {
    return yield* Effect.fail(`Failed to determine "bun" version on PATH (exit ${result.exitCode}): ${result.stderr.trim() || "no output"}`);
  }
  yield* requireLintingBun(version);
}

/** The lint and format settings in this library's own package. */
export function* shippedSettingsPath(): EffectGen<string, never, LibraryModules.OSPlatform> {
  return resolve(yield* shippedPackageDir(), BUNFIG_FILE);
}

/**
 * Runs `bun lint` or `bun fmt` using `bun` on PATH with this package's shipped settings.
 *
 * Bun 1.5 AOT `--trim` binaries omit the embedded `bun` CLI (`BUN_BE_BUN=1` exits 70), so linting and formatting
 * invoke `bun` on PATH just like `bun test` does. `--config` before the tool's name replaces the package's
 * bunfig.toml; after it, the package's would win. `--no-script` runs the tool even when package.json has a script
 * by its name.
 */
export function* runBunTool(input: BunToolInput): EffectGen<ProcessResult, string, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const maybeBun = yield* osPlatform.findExecutable("bun");
  if (Option.isNone(maybeBun)) {
    return yield* Effect.fail(`Cannot run "bun ${input.tool}": "bun" was not found on PATH. Install Bun ${OLDEST_BUN} or later and ensure it is on PATH`);
  }
  // BUN_OPTIONS adds arguments to every bun command, and `bun run` sets it from a package's .env file.
  const env = Record.remove(yield* Effect.sync(checkEnvironment), "BUN_OPTIONS");
  return yield* osPlatform.spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: "bun",
    args: [`--config=${yield* shippedSettingsPath()}`, input.tool, "--no-script", ...input.args],
    maybeCwd: input.maybeCwd,
    maybeEnv: Option.some(env),
    stdout: input.stdout,
    stderr: input.stderr,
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
  return ["bun", `--config=${Bun.$.escape(settings)}`, input.tool, "--no-script", ...input.args].join(" ");
}
