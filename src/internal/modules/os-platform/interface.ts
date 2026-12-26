import { Option } from "effect";
import type { EffectGen } from "effective-modules";

export type ProcessStdio = "pipe" | "inherit" | "ignore";

/** How a process runs, whatever the command. */
export interface SpawnProcessSettings {
  /** Where it runs; none is this process's own working directory. */
  readonly maybeCwd: Option.Option<string>;
  /** Its whole environment; none is this process's environment as it is when the process starts. */
  readonly maybeEnv: Option.Option<Readonly<Record<string, string>>>;
  readonly stdin: ProcessStdio;
  readonly stdout: ProcessStdio;
  readonly stderr: ProcessStdio;
  /** Kills the process after this many milliseconds, and its exit code is then nonzero; none lets it run to its end. */
  readonly maybeTimeoutMs: Option.Option<number>;
}

/** A process to run. Spread `SPAWN_PROCESS_DEFAULTS` and write the settings that differ after it. */
export interface SpawnProcessInput extends SpawnProcessSettings {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

/** Runs where this process does, with its environment and no input, to its end, and captures what it prints. */
export const SPAWN_PROCESS_DEFAULTS: SpawnProcessSettings = {
  maybeCwd: Option.none(),
  maybeEnv: Option.none(),
  stdin: "ignore",
  stdout: "pipe",
  stderr: "pipe",
  maybeTimeoutMs: Option.none(),
};

/** A process run detached from this one, with this process's stdout and stderr. */
export interface DetachedProcessInput {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface IOSPlatform {
  /**
   * Runs a host process to completion with explicit stdio behavior. Interrupting it sends the process SIGTERM, then
   * SIGKILL if it is still running 5 seconds later, and finishes only once the process has exited.
   */
  spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string>;
  /**
   * Runs a process in a session and process group of its own and waits for it to exit, returning its exit
   * code. A service manager stopping this process's group (launchd stopping a job) leaves it running.
   */
  runDetached(input: DetachedProcessInput): EffectGen<number, string>;
  /** Starts a process the way `runDetached` does and returns at once, so it can outlive this process. */
  startDetached(input: DetachedProcessInput): EffectGen<void, string>;
  /** Compiles an entrypoint into a standalone executable for one platform target. */
  compileExecutable(input: CompileExecutableInput): EffectGen<void, string>;
  /** Finds a command on PATH the way a shell would, returning the executable's path; none when it is not installed. */
  findExecutable(command: string): EffectGen<Option.Option<string>>;
  /** `findExecutable` on `searchPath`, written as PATH is, in place of this process's PATH. */
  findExecutableOnSearchPath(input: { readonly command: string; readonly searchPath: string }): EffectGen<Option.Option<string>>;
  /** Reads this process's current working directory. */
  getCurrentDirectory(): EffectGen<string>;
  /** The platform this process is running on, as an os/cpu pair. */
  getCurrentPlatform(): EffectGen<{ readonly os: string; readonly cpu: string }>;
  /** Reads an environment variable, failing when it is unset or empty. */
  requireEnv(name: string): EffectGen<string, string>;
  /** Reads an environment variable that may be absent; unset and empty are both none. */
  readEnv(name: string): EffectGen<Option.Option<string>>;
  /** The current user's home directory, which is where per-user daemon state lives. */
  getHomeDirectory(): EffectGen<string>;
  /** This process's own executable, which is how a daemon recognises its own registration. */
  getExecutablePath(): EffectGen<string>;
}

export interface CompileExecutableInput {
  readonly entrypoint: string;
  readonly outfile: string;
  readonly target: string;
  readonly root: string;
}
