import { Effect, Option, Record, pipe } from "effect";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { implementing, type EffectGen } from "effective-modules";
import { currentEnvironment, environmentVariable } from "./environment";
import { errorMessage } from "../package/json";
import { libraryModules } from "../index";
import {
  SPAWN_PROCESS_DEFAULTS,
  type CompileExecutableInput,
  type DetachedProcessInput,
  type IOSPlatform,
  type ProcessResult,
  type SpawnProcessInput,
} from "./interface";

export class OSPlatformImpl extends implementing(libraryModules.OSPlatform) implements IOSPlatform {
  *spawnProcess(input: SpawnProcessInput): EffectGen<ProcessResult, string> {
    const { command, args, maybeCwd, maybeEnv, stdin, stdout, stderr, maybeTimeoutMs } = input;
    const failed = (e: unknown) => `Failed to run ${command}: ${errorMessage(e)}`;
    return yield* Effect.callback<ProcessResult, string>((resume) => {
      try {
        const running = Bun.spawn([command, ...args], {
          ...Record.getSomes({ cwd: maybeCwd }),
          ...Record.getSomes({ timeout: maybeTimeoutMs }),
          // Bun's default is the environment this process started with, not what `process.env` holds now.
          env: Option.getOrElse(maybeEnv, currentEnvironment),
          stdin,
          stdout,
          stderr,
        });
        Promise.all([running.exited, textOf(Option.fromUndefinedOr(running.stdout)), textOf(Option.fromUndefinedOr(running.stderr))]).then(
          ([exitCode, stdout, stderr]) => resume(Effect.succeed({ exitCode, stdout, stderr })),
          (e) => resume(Effect.fail(failed(e))),
        );
        // Runs when the caller is interrupted, which finishes only once this resolves, so the process is gone by then.
        return Effect.promise(() => stopProcess(running));
      } catch (e) {
        resume(Effect.fail(failed(e)));
        return Effect.void;
      }
    });
  }

  *runDetached(input: DetachedProcessInput): EffectGen<number, string> {
    return yield* Effect.callback<number, string>((resume) => {
      const child = spawnDetached(input);
      child.once("error", (e) => resume(Effect.fail(`Failed to run ${input.command}: ${e.message}`)));
      child.once("exit", (code, signal) =>
        resume(
          Option.match(Option.fromNullOr(code), {
            onNone: () => Effect.fail(`${input.command} was stopped by ${Option.getOrElse(Option.fromNullOr(signal), () => "an unnamed signal")}`),
            onSome: (exitCode) => Effect.succeed(exitCode),
          }),
        ),
      );
    });
  }

  *startDetached(input: DetachedProcessInput): EffectGen<void, string> {
    return yield* Effect.callback<void, string>((resume) => {
      const child = spawnDetached(input);
      child.once("error", (e) => resume(Effect.fail(`Failed to start ${input.command}: ${e.message}`)));
      child.once("spawn", () => {
        child.unref();
        resume(Effect.void);
      });
    });
  }

  /**
   * Compiles in a child process rather than through `Bun.build` in this one.
   *
   * Each compiled binary embeds the Bun runtime and runs to ~100MB. Building five platforms in a single
   * process never returns that memory, so the fourth or fifth target dies with
   * `error.OutOfMemory: Error writing standalone module graph` on any machine without several spare
   * gigabytes. A child process gives it all back on exit, and the cost is one spawn per platform.
   */
  *compileExecutable(input: CompileExecutableInput): EffectGen<void, string> {
    const result = yield* pipe(
      Effect.gen(() =>
        this.spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "bun",
          args: [
            "build",
            "--compile",
            "--aot",
            "--trim",
            // A compiled command resolves a package it imports from disk at run time (jive importing an abstract's
            // create code) only when it may read package.json files and load uncompiled modules from disk.
            "--aot-allow-code-from-disk",
            "--compile-autoload-package-json",
            "--target",
            input.target,
            "--outfile",
            input.outfile,
            "--root",
            input.root,
            input.entrypoint,
          ],
        }),
      ),
      Effect.mapError((reason) => `Failed to compile ${input.target}: ${reason}`),
    );
    if (result.exitCode !== 0) {
      return yield* Effect.fail(formatCompileFailure({ target: input.target, ...result }));
    }
    const output = [result.stdout, result.stderr].join("\n").trim();
    if (output.length > 0) {
      yield* Effect.log(output);
    }
  }

  *findExecutable(command: string): EffectGen<Option.Option<string>> {
    return yield* Effect.sync(() => Option.fromNullOr(Bun.which(command)));
  }

  *findExecutableOnSearchPath(input: { readonly command: string; readonly searchPath: string }): EffectGen<Option.Option<string>> {
    return yield* Effect.sync(() => Option.fromNullOr(Bun.which(input.command, { PATH: input.searchPath })));
  }

  *getCurrentDirectory(): EffectGen<string> {
    return yield* Effect.sync(() => process.cwd());
  }

  *getCurrentPlatform(): EffectGen<{ readonly os: string; readonly cpu: string }> {
    return yield* Effect.sync(() => ({ os: process.platform, cpu: process.arch }));
  }

  *requireEnv(name: string): EffectGen<string, string> {
    const maybeValue = yield* this.readEnv(name);
    return Option.isSome(maybeValue) ? maybeValue.value : yield* Effect.fail(`${name} is not set`);
  }

  *readEnv(name: string): EffectGen<Option.Option<string>> {
    return yield* Effect.sync(() => environmentVariable(name));
  }

  *getHomeDirectory(): EffectGen<string> {
    return yield* Effect.sync(() => homedir());
  }

  *getExecutablePath(): EffectGen<string> {
    // For a Bun single-file executable this is the binary as invoked, which for a daemon is the hard link
    // the installer made in the package's bin directory — exactly what its registration recorded.
    return yield* Effect.sync(() => process.execPath);
  }
}

/**
 * How long an interrupted `spawnProcess` waits after SIGTERM before it sends SIGKILL. Only a process that ignores or
 * hangs on SIGTERM keeps its caller waiting this long, so it is short, while still giving a process that handles
 * SIGTERM time to clean up before it exits.
 */
export const PROCESS_STOP_GRACE_MS = 5_000;

/** What a process printed to a piped stream; an inherited or ignored one leaves nothing to read. */
const textOf = (maybeStream: Option.Option<ReadableStream<Uint8Array>>): Promise<string> =>
  Option.match(maybeStream, { onNone: () => Promise.resolve(""), onSome: (piped) => new Response(piped).text() });

/** Sends SIGTERM, then SIGKILL if the process is still running after the grace period, and resolves once it has exited. */
async function stopProcess(proc: { readonly exited: Promise<number>; kill(signal: NodeJS.Signals): void }): Promise<void> {
  proc.kill("SIGTERM");
  const forceKill = setTimeout(() => proc.kill("SIGKILL"), PROCESS_STOP_GRACE_MS);
  await proc.exited;
  clearTimeout(forceKill);
}

/** `detached` gives the child its own session (setsid), and with it its own process group. */
function spawnDetached(input: DetachedProcessInput) {
  return spawn(input.command, [...input.args], { cwd: input.cwd, env: input.env, detached: true, stdio: "inherit" });
}

/** Formats a nonzero compiler exit so the caller sees the target, exact exit code, and both streams separately. */
function formatCompileFailure(input: { readonly target: string; readonly exitCode: number; readonly stdout: string; readonly stderr: string }): string {
  const header = `Failed to compile ${input.target} (exit code ${input.exitCode})`;
  const stdout = input.stdout.trim();
  const stderr = input.stderr.trim();
  const streams: Array<string> = [];
  if (stdout.length > 0) streams.push(`stdout:\n${stdout}`);
  if (stderr.length > 0) streams.push(`stderr:\n${stderr}`);
  return streams.length > 0 ? `${header}:\n${streams.join("\n")}` : `${header}: no output`;
}
