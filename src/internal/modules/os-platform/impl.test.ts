import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { currentEnvironment } from "./environment";
import { libraryModules } from "../index";
import { OSPlatformImpl, PROCESS_STOP_GRACE_MS } from "./impl";
import { SPAWN_PROCESS_DEFAULTS, type IOSPlatform, type SpawnProcessInput } from "./interface";

/** What a call to the real platform comes to. */
const onPlatform = <A>(use: (osPlatform: IOSPlatform) => EffectGen<A, string>): Promise<Result.Result<A, string>> =>
  Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* use(yield* libraryModules.OSPlatform);
      })(),
      Effect.result,
      Effect.provide(OSPlatformImpl.Layer),
    ),
  );

/** Runs a shell script to its end, with every setting at its default. */
const sh = (script: string): SpawnProcessInput => ({ ...SPAWN_PROCESS_DEFAULTS, command: "/bin/sh", args: ["-c", script] });

test("findExecutable finds an installed command and returns none for a missing one", async () => {
  const { found, missing } = await Effect.runPromise(
    pipe(
      effunct(function* () {
        const osPlatform = yield* libraryModules.OSPlatform;
        return {
          found: yield* osPlatform.findExecutable("sh"),
          missing: yield* osPlatform.findExecutable("no-such-command-anywhere"),
        };
      })(),
      Effect.provide(OSPlatformImpl.Layer),
    ),
  );
  expect(Option.isSome(found) && found.value.endsWith("/sh")).toBe(true);
  expect(missing).toEqual(Option.none());
});

test("findExecutableOnSearchPath searches only the search path it is given", async () => {
  const { inBin, inEmpty } = await Effect.runPromise(
    pipe(
      effunct(function* () {
        const osPlatform = yield* libraryModules.OSPlatform;
        return {
          inBin: yield* osPlatform.findExecutableOnSearchPath({ command: "sh", searchPath: "/bin" }),
          inEmpty: yield* osPlatform.findExecutableOnSearchPath({ command: "sh", searchPath: "/nonexistent-dir" }),
        };
      })(),
      Effect.provide(OSPlatformImpl.Layer),
    ),
  );
  expect(inBin).toEqual(Option.some("/bin/sh"));
  expect(inEmpty).toEqual(Option.none());
});

test("spawnProcess without an env gives the child this process's environment as it is now", async () => {
  process.env["JIVE_SPAWN_TEST"] = "set after start";
  try {
    const { stdout } = await Effect.runPromise(
      pipe(
        effunct(function* () {
          const osPlatform = yield* libraryModules.OSPlatform;
          return yield* osPlatform.spawnProcess(sh('printf %s "$JIVE_SPAWN_TEST"'));
        })(),
        Effect.provide(OSPlatformImpl.Layer),
      ),
    );
    expect(stdout).toBe("set after start");
  } finally {
    delete process.env["JIVE_SPAWN_TEST"];
  }
});

test("spawnProcess gives the child exactly the env it is given", async () => {
  const ran = await onPlatform((osPlatform) => osPlatform.spawnProcess({ ...sh('echo "$GIVEN ${HOME-unset}"'), maybeEnv: Option.some({ GIVEN: "yes" }) }));
  expect(ran).toEqual(Result.succeed({ exitCode: 0, stdout: "yes unset\n", stderr: "" }));
});

test("spawnProcess captures output, runs in the folder it is given, and answers a failing process's exit code", async () => {
  const ran = await onPlatform((osPlatform) => osPlatform.spawnProcess({ ...sh("pwd; echo why >&2; exit 3"), maybeCwd: Option.some("/") }));
  expect(ran).toEqual(Result.succeed({ exitCode: 3, stdout: "/\n", stderr: "why\n" }));
});

test("spawnProcess has nothing to answer of a stream it doesn't capture", async () => {
  const ran = await onPlatform((osPlatform) => osPlatform.spawnProcess({ ...sh("echo dropped"), stdout: "ignore" }));
  expect(ran).toEqual(Result.succeed({ exitCode: 0, stdout: "", stderr: "" }));
});

test("spawnProcess fails, naming the command, when it can't be started", async () => {
  const ran = await onPlatform((osPlatform) => osPlatform.spawnProcess({ ...SPAWN_PROCESS_DEFAULTS, command: "no-such-command-anywhere", args: [] }));
  expect(ran).toEqual(
    expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(/^Failed to run no-such-command-anywhere: .*no-such-command-anywhere/) }),
  );
});

test("runDetached answers the exit code, and fails for a process a signal stopped or that can't be started", async () => {
  const run = (command: string, script: string) =>
    onPlatform((osPlatform) => osPlatform.runDetached({ command, args: ["-c", script], cwd: "/", env: currentEnvironment() }));
  expect(await run("sh", "exit 4")).toEqual(Result.succeed(4));
  expect(await run("sh", "kill -TERM $$")).toEqual(Result.fail("sh was stopped by SIGTERM"));
  expect(await run("no-such-command-anywhere", "")).toEqual(
    expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(/^Failed to run no-such-command-anywhere: /) }),
  );
});

test("an empty environment variable counts as unset", async () => {
  process.env["JIVE_EMPTY_TEST"] = "";
  try {
    expect(await onPlatform((osPlatform) => osPlatform.readEnv("JIVE_EMPTY_TEST"))).toEqual(Result.succeed(Option.none()));
    expect(await onPlatform((osPlatform) => osPlatform.requireEnv("JIVE_EMPTY_TEST"))).toEqual(Result.fail("JIVE_EMPTY_TEST is not set"));
  } finally {
    delete process.env["JIVE_EMPTY_TEST"];
  }
});

/**
 * Runs `script` through spawnProcess, interrupts it after one second, and returns how long the interruption took to
 * finish and the pid the script wrote down before running its process.
 */
async function interruptAfterOneSecond(script: string): Promise<{ readonly result: Option.Option<unknown>; readonly elapsedMs: number; readonly pid: number }> {
  const dir = mkdtempSync(join(tmpdir(), "spawn-interrupt-"));
  const pidFile = join(dir, "pid");
  try {
    const started = Date.now();
    const maybeResult = await Effect.runPromise(
      pipe(
        effunct(function* () {
          const osPlatform = yield* libraryModules.OSPlatform;
          return yield* osPlatform.spawnProcess({ ...sh(script), maybeEnv: Option.some({ ...currentEnvironment(), PID_FILE: pidFile }) });
        })(),
        Effect.timeoutOption("1 second"),
        Effect.provide(OSPlatformImpl.Layer),
      ),
    );
    return { result: maybeResult, elapsedMs: Date.now() - started, pid: Number(readFileSync(pidFile, "utf8").trim()) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("interrupting spawnProcess stops its process with SIGTERM and finishes only once the process is gone", async () => {
  const { result, elapsedMs, pid } = await interruptAfterOneSecond('echo $$ > "$PID_FILE"; exec sleep 30');
  expect(result).toEqual(Option.none());
  expect(isRunning(pid)).toBe(false);
  expect(elapsedMs).toBeLessThan(1_000 + PROCESS_STOP_GRACE_MS);
});

test("a process that ignores SIGTERM is sent SIGKILL after the grace period, and the interruption waits for it", async () => {
  // An ignored signal stays ignored across exec, so sleep ignores SIGTERM too.
  const { result, elapsedMs, pid } = await interruptAfterOneSecond("trap '' TERM; echo $$ > \"$PID_FILE\"; exec sleep 30");
  expect(result).toEqual(Option.none());
  expect(isRunning(pid)).toBe(false);
  expect(elapsedMs).toBeGreaterThanOrEqual(1_000 + PROCESS_STOP_GRACE_MS);
  expect(elapsedMs).toBeLessThan(1_000 + PROCESS_STOP_GRACE_MS + 3_000);
}, 15_000);

/** Runs `action` with `PATH` pointing only at `pathDir`, restoring `process.env["PATH"]` afterward. */
async function withPath<A>(pathDir: string, action: () => Promise<A>): Promise<A> {
  const maybePrevious = Option.fromUndefinedOr(process.env["PATH"]);
  process.env["PATH"] = pathDir;
  try {
    return await action();
  } finally {
    if (Option.isSome(maybePrevious)) {
      process.env["PATH"] = maybePrevious.value;
    } else {
      Reflect.deleteProperty(process.env, "PATH");
    }
  }
}

/** Creates a temporary directory with an optional fake `bun` compiler script and runs `use` with `PATH` set to its bin folder. */
async function withFakeCompiler<A>(
  maybeScript: Option.Option<{ readonly body: string; readonly mode: number }>,
  use: (paths: { readonly binDir: string; readonly root: string; readonly entrypoint: string; readonly outfile: string }) => Promise<A>,
): Promise<A> {
  const dir = mkdtempSync(join(tmpdir(), "compile-executable-"));
  const binDir = join(dir, "bin");
  const root = join(dir, "project");
  const entrypoint = join(root, "multi-call.ts");
  const outfile = join(dir, "multi-call-binary");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(entrypoint, 'console.log("hello");\n');
  if (Option.isSome(maybeScript)) {
    const compiler = join(binDir, "bun");
    writeFileSync(compiler, maybeScript.value.body);
    chmodSync(compiler, maybeScript.value.mode);
  }
  try {
    return await withPath(binDir, () => use({ binDir, root, entrypoint, outfile }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("compileExecutable", () => {
  test("preserves target, exact nonzero exit code, and both stdout and stderr when the compiler fails", async () => {
    const script = [
      "#!/bin/sh",
      'printf "%s\\n" "compiler stdout line 1" "compiler stdout line 2"',
      'printf "%s\\n" "compiler stderr line 1" "compiler stderr line 2" >&2',
      "exit 42",
      "",
    ].join("\n");
    const ran = await withFakeCompiler(Option.some({ body: script, mode: 0o755 }), ({ root, entrypoint, outfile }) =>
      onPlatform((osPlatform) => osPlatform.compileExecutable({ entrypoint, outfile, target: "bun-linux-x64", root })),
    );
    expect(ran).toEqual(
      Result.fail(
        [
          "Failed to compile bun-linux-x64 (exit code 42):",
          "stdout:",
          "compiler stdout line 1",
          "compiler stdout line 2",
          "stderr:",
          "compiler stderr line 1",
          "compiler stderr line 2",
        ].join("\n"),
      ),
    );
  });

  test("still fails and reports target and exit code when the failing compiler emits no output", async () => {
    const script = ["#!/bin/sh", "exit 7", ""].join("\n");
    const ran = await withFakeCompiler(Option.some({ body: script, mode: 0o755 }), ({ root, entrypoint, outfile }) =>
      onPlatform((osPlatform) => osPlatform.compileExecutable({ entrypoint, outfile, target: "bun-linux-arm64", root })),
    );
    expect(ran).toEqual(Result.fail("Failed to compile bun-linux-arm64 (exit code 7): no output"));
  });

  test("fails cleanly with launch error detail when the compiler is missing or not executable", async () => {
    const missing = await withFakeCompiler(Option.none(), ({ root, entrypoint, outfile }) =>
      onPlatform((osPlatform) => osPlatform.compileExecutable({ entrypoint, outfile, target: "bun-darwin-arm64", root })),
    );
    expect(missing).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(/^Failed to compile bun-darwin-arm64: Failed to run bun: .+/) }),
    );
    expect(Option.getOrThrow(Result.getFailure(missing))).not.toContain("exit code");

    const nonExecutable = await withFakeCompiler(Option.some({ body: "#!/bin/sh\nexit 0\n", mode: 0o644 }), ({ root, entrypoint, outfile }) =>
      onPlatform((osPlatform) => osPlatform.compileExecutable({ entrypoint, outfile, target: "bun-darwin-x64", root })),
    );
    expect(nonExecutable).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(/^Failed to compile bun-darwin-x64: Failed to run bun: .+/) }),
    );
    expect(Option.getOrThrow(Result.getFailure(nonExecutable))).not.toContain("exit code");
  });

  test("succeeds when the compiler exits zero and passes the expected compile flags", async () => {
    const outcome = await withFakeCompiler(Option.none(), async ({ binDir, root, entrypoint, outfile }) => {
      const argsFile = join(root, "compiler-args.txt");
      const compiler = join(binDir, "bun");
      const script = [
        "#!/bin/sh",
        `printf "%s\\n" "$@" > ${JSON.stringify(argsFile)}`,
        `printf "%s" "compiled-binary" > ${JSON.stringify(outfile)}`,
        'printf "%s\\n" "compiled successfully"',
        "exit 0",
        "",
      ].join("\n");
      writeFileSync(compiler, script);
      chmodSync(compiler, 0o755);
      const ran = await onPlatform((osPlatform) => osPlatform.compileExecutable({ entrypoint, outfile, target: "bun-linux-x64", root }));
      return {
        ran,
        entrypoint,
        outfile,
        root,
        args: readFileSync(argsFile, "utf8").trim().split("\n"),
        binary: readFileSync(outfile, "utf8"),
      };
    });
    expect(Result.isSuccess(outcome.ran)).toBe(true);
    expect(outcome.binary).toBe("compiled-binary");
    expect(outcome.args).toEqual([
      "build",
      "--compile",
      "--aot",
      "--trim",
      "--aot-allow-code-from-disk",
      "--compile-autoload-package-json",
      "--target",
      "bun-linux-x64",
      "--outfile",
      outcome.outfile,
      "--root",
      outcome.root,
      outcome.entrypoint,
    ]);
  });
});
