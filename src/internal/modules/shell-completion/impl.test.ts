import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { libraryModules, type LibraryModules } from "../index";
import type { ProcessResult, SpawnProcessInput } from "../os-platform/interface";
import { OSPlatformImpl } from "../os-platform/impl";
import { ShellCompletionImpl } from "./impl";
import { MissingCompletion, type IShellCompletion } from "./interface";
import { startupBlock } from "./scripts";

const scratch = mkdtempSync(join(tmpdir(), "shell-completion-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Machine {
  readonly env: Readonly<Record<string, string>>;
  readonly os: string;
  /** What is installed, by command name; a lookup on a search path sees only those whose path is in it. */
  readonly executables: Readonly<Record<string, string>>;
  /** This process's own executable. */
  readonly executablePath: string;
  /** Answers to `spawnProcess`, by command; one with none can't be started. */
  readonly answers: Readonly<Record<string, ProcessResult>>;
}
/** A Linux machine with nothing set or installed. Each test starts from it and says only what differs. */
const BARE: Machine = { env: {}, os: "linux", executables: {}, executablePath: "/nowhere/self", answers: {} };
const answering = (exitCode: number, stdout: string): ProcessResult => ({ exitCode, stdout, stderr: "" });

/** Runs the real module against a fresh home and a fake host, recording every process it starts. */
function onMachine(home: string, machine: Machine) {
  const spawned: Array<SpawnProcessInput> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *readEnv(name: string) {
      return Record.get(machine.env, name);
    },
    *getHomeDirectory() {
      return home;
    },
    *getCurrentPlatform() {
      return { os: machine.os, cpu: "x64" };
    },
    *getExecutablePath() {
      return machine.executablePath;
    },
    *findExecutable(command: string) {
      return Record.get(machine.executables, command);
    },
    *findExecutableOnSearchPath({ command, searchPath }: { readonly command: string; readonly searchPath: string }) {
      return Option.filter(Record.get(machine.executables, command), (found) => searchPath.split(":").some((dir) => found.startsWith(`${dir}/`)));
    },
    *spawnProcess(input: SpawnProcessInput) {
      spawned.push(input);
      return yield* Effect.fromOption(Record.get(machine.answers, input.command), () => `Failed to run ${input.command}: not found`);
    },
  });
  const layer = pipe(ShellCompletionImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer));
  const run = <A>(change: (module: IShellCompletion) => EffectGen<A, string>) =>
    Effect.runPromise(
      pipe(
        Effect.result(
          effunct(function* (): EffectGen<A, string, LibraryModules.ShellCompletion> {
            return yield* change(yield* libraryModules.ShellCompletion);
          })(),
        ),
        Effect.provide(layer),
      ),
    );
  return {
    spawned,
    setUp: (name = "jive") => run((module) => module.setUp(name)),
    setUpMissing: (name = "jive") => run((module) => module.setUpMissing(name)),
    remove: (name = "jive") => run((module) => module.remove(name)),
  };
}

const freshHome = () => mkdtempSync(join(scratch, "home-"));
const ZSH_LINE = `# begin jive completion\ncommand -v 'jive' >/dev/null 2>&1 && eval "$('jive' --completion zsh)"\n# end jive completion\n`;

describe("setting up and removing Tab completion", () => {
  test("zsh: one guarded line in .zshrc that evaluates the installed command's script, keeping what was there", async () => {
    const home = freshHome();
    writeFileSync(join(home, ".zshrc"), "export EDITOR=vim\n");
    const { setUp, remove } = onMachine(home, { ...BARE, env: { SHELL: "/bin/zsh" } });

    expect(await setUp()).toEqual(Result.succeed({ shell: "zsh", files: [join(home, ".zshrc")], warnings: [] }));
    expect(startupBlock("zsh", "jive")).toBe(ZSH_LINE);
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe(`export EDITOR=vim\n\n${ZSH_LINE}`);

    // A second setup replaces the block instead of adding another.
    await setUp();
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe(`export EDITOR=vim\n\n${ZSH_LINE}`);

    expect(Result.isSuccess(await remove())).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe("export EDITOR=vim\n");
    expect(existsSync(join(home, ".jive", "completions", "jive.off"))).toBe(true);
    // Setting it up again clears the turned-off record.
    await setUp();
    expect(existsSync(join(home, ".jive", "completions", "jive.off"))).toBe(false);
  });

  test("zsh: honours ZDOTDIR", async () => {
    const home = freshHome();
    const zdotdir = mkdtempSync(join(scratch, "zdotdir-"));
    await onMachine(home, { ...BARE, env: { SHELL: "/usr/bin/zsh", ZDOTDIR: zdotdir } }).setUp();
    expect(readFileSync(join(zdotdir, ".zshrc"), "utf-8")).toBe(ZSH_LINE);
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
  });

  test("bash: .bash_profile on macOS, .bashrc elsewhere, created when missing", async () => {
    const mac = freshHome();
    await onMachine(mac, { ...BARE, env: { SHELL: "/bin/bash" }, os: "darwin" }).setUp();
    expect(readFileSync(join(mac, ".bash_profile"), "utf-8")).toBe(startupBlock("bash", "jive"));
    const linux = freshHome();
    await onMachine(linux, { ...BARE, env: { SHELL: "/usr/bin/bash" } }).setUp();
    expect(readFileSync(join(linux, ".bashrc"), "utf-8")).toBe(startupBlock("bash", "jive"));
  });

  test("fish: a file of its own in fish's completions directory, deleted on removal", async () => {
    const home = freshHome();
    const { setUp, remove } = onMachine(home, { ...BARE, env: { SHELL: "/opt/homebrew/bin/fish" } });
    const file = join(home, ".config", "fish", "completions", "jive.fish");
    expect(await setUp()).toEqual(Result.succeed({ shell: "fish", files: [file], warnings: [] }));
    expect(readFileSync(file, "utf-8")).toBe(`# begin jive completion\ncommand -q 'jive'; and 'jive' --completion fish | source\n# end jive completion\n`);
    await remove();
    expect(existsSync(file)).toBe(false);
  });

  test("PowerShell: each installed PowerShell's own profile, as it reports it, with a note when its policy stops profiles", async () => {
    const home = freshHome();
    const pwshProfile = join(home, "Documents", "PowerShell", "Profile.ps1");
    const windowsProfile = join(home, "OneDrive", "Documents", "WindowsPowerShell", "profile.ps1");
    const machine = onMachine(home, {
      ...BARE,
      os: "win32",
      executables: { pwsh: "C:/Program Files/PowerShell/7/pwsh.exe", powershell: "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe" },
      answers: {
        "C:/Program Files/PowerShell/7/pwsh.exe": { exitCode: 0, stdout: `${pwshProfile}\r\nRemoteSigned\r\n`, stderr: "" },
        "C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe": { exitCode: 0, stdout: `${windowsProfile}\r\nRestricted\r\n`, stderr: "" },
      },
    });
    const setup = await machine.setUp();
    expect(setup).toEqual(
      Result.succeed({
        shell: "powershell",
        files: [pwshProfile, windowsProfile],
        warnings: [
          `powershell's execution policy is Restricted, which stops it running ${windowsProfile}; completion loads once it allows local scripts (Set-ExecutionPolicy -Scope CurrentUser RemoteSigned).`,
        ],
      }),
    );
    for (const profile of [pwshProfile, windowsProfile]) expect(readFileSync(profile, "utf-8")).toBe(startupBlock("powershell", "jive"));
    for (const spawned of machine.spawned) {
      expect(spawned).toMatchObject({ args: ["-NoProfile", "-NonInteractive", "-Command", "$PROFILE.CurrentUserAllHosts; Get-ExecutionPolicy"] });
    }
    expect(machine.spawned).toHaveLength(2);
  });

  test("PowerShell elsewhere: pwsh only, chosen when SHELL names it", async () => {
    const home = freshHome();
    const profile = join(home, ".config", "powershell", "profile.ps1");
    const setup = await onMachine(home, {
      ...BARE,
      env: { SHELL: "/usr/local/bin/pwsh" },
      executables: { pwsh: "/usr/local/bin/pwsh", powershell: "/usr/local/bin/powershell" },
      answers: { "/usr/local/bin/pwsh": { exitCode: 0, stdout: `${profile}\nUnrestricted\n`, stderr: "" } },
    }).setUp();
    expect(setup).toEqual(Result.succeed({ shell: "powershell", files: [profile], warnings: [] }));
  });

  test("removing what was never set up changes nothing and succeeds", async () => {
    const home = freshHome();
    writeFileSync(join(home, ".zshrc"), "untouched\n");
    expect(Result.isSuccess(await onMachine(home, { ...BARE, env: { SHELL: "/bin/zsh" } }).remove())).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe("untouched\n");
  });

  test("PowerShell that names no profile is a failure with what it said", async () => {
    const asked = { exitCode: 0, stdout: "\r\n", stderr: "profile error\n" };
    const machine = { ...BARE, env: { SHELL: "/usr/bin/pwsh" }, executables: { pwsh: "/usr/bin/pwsh" }, answers: { "/usr/bin/pwsh": asked } };
    expect(await onMachine(freshHome(), machine).setUp()).toEqual(Result.fail("Could not ask /usr/bin/pwsh where its profile is: profile error"));
  });

  test("a startup file that can't be read is a failure, rather than one with nothing in it, and is left as it was", async () => {
    const home = freshHome();
    mkdirSync(join(home, ".zshrc"));
    expect(await onMachine(home, { ...BARE, env: { SHELL: "/bin/zsh" } }).setUp()).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringMatching(new RegExp(`^Could not read ${join(home, ".zshrc")}: `)),
      }),
    );
  });

  test("refuses an unknown or missing shell, a missing PowerShell, and a name a shell cannot complete", async () => {
    const home = freshHome();
    expect(await onMachine(home, { ...BARE, env: { SHELL: "/usr/bin/nu" } }).setUp()).toEqual(
      Result.fail("Tab completion supports bash, zsh, fish and PowerShell; SHELL is /usr/bin/nu."),
    );
    expect(await onMachine(home, BARE).setUp()).toEqual(Result.fail("SHELL is not set, so there is no shell to set up."));
    expect(await onMachine(home, { ...BARE, os: "win32" }).setUp()).toEqual(Result.fail("No PowerShell is installed: looked for pwsh and powershell on PATH."));
    expect(await onMachine(home, { ...BARE, env: { SHELL: "/bin/zsh" } }).setUp("a b")).toEqual(
      Result.fail("'a b' is not a command name a shell can complete."),
    );
  });
});

describe("setting up missing Tab completion", () => {
  /** A home whose user's PATH holds `jive` in `bin`, linked to this process's own executable. */
  function installedGlobally(extraEnv: Record<string, string> = {}) {
    const home = freshHome();
    const self = join(home, "lib", "node_modules", "jive-cli", "bin", "jive");
    mkdirSync(join(home, "lib", "node_modules", "jive-cli", "bin"), { recursive: true });
    writeFileSync(self, "");
    mkdirSync(join(home, "bin"));
    symlinkSync(self, join(home, "bin", "jive"));
    const env = { SHELL: "/bin/zsh", PATH: `${home}/project/node_modules/.bin:${home}/bin`, ...extraEnv };
    return { home, self, machine: () => onMachine(home, { ...BARE, env, executables: { jive: join(home, "bin", "jive") }, executablePath: self }) };
  }

  test("sets it up when the copy on the user's PATH is this one, then finds it already set up", async () => {
    const { home, machine } = installedGlobally();
    const first = await machine().setUpMissing();
    expect(first).toEqual(Result.succeed(MissingCompletion.SetUp({ setup: { shell: "zsh", files: [join(home, ".zshrc")], warnings: [] } })));
    const second = machine();
    expect(await second.setUpMissing()).toEqual(Result.succeed(MissingCompletion.AlreadySetUp()));
    expect(second.spawned).toEqual([]);
  });

  test("replaces an older or commented-out block between the same markers", async () => {
    const { home, machine } = installedGlobally();
    writeFileSync(join(home, ".zshrc"), "# begin jive completion\n# . <(jive --completion)\n# end jive completion\n");
    expect(Result.isSuccess(await machine().setUpMissing())).toBe(true);
    expect(readFileSync(join(home, ".zshrc"), "utf-8")).toBe(ZSH_LINE);
  });

  test("a copy that is not the one on PATH asks that command which protocol it speaks", async () => {
    const home = freshHome();
    const env = { SHELL: "/bin/zsh", PATH: "/shims" };
    const executables = { jive: "/shims/jive.cmd" };
    const speaks = onMachine(home, { ...BARE, env, executables, answers: { "/shims/jive.cmd": answering(0, "1\n") } });
    expect(Result.isSuccess(await speaks.setUpMissing()) && existsSync(join(home, ".zshrc"))).toBe(true);
    expect(speaks.spawned).toEqual([
      expect.objectContaining({ command: "/shims/jive.cmd", args: ["--completion-protocol"], maybeTimeoutMs: Option.some(5000) }),
    ]);

    const other = freshHome();
    for (const answer of [answering(0, "2\n"), answering(2, "usage: jive …\n")]) {
      const machine = onMachine(other, { ...BARE, env, executables, answers: { "/shims/jive.cmd": answer } });
      expect(await machine.setUpMissing()).toEqual(Result.succeed(MissingCompletion.NotOnPath()));
    }
    expect(await onMachine(other, { ...BARE, env, executables }).setUpMissing()).toEqual(Result.succeed(MissingCompletion.NotOnPath()));
    expect(existsSync(join(other, ".zshrc"))).toBe(false);
  });

  test("a copy installed in a project, run through its package manager, sets nothing up", async () => {
    const home = freshHome();
    // The only `jive` is in the project's node_modules/.bin, which the package manager put first on PATH.
    const machine = onMachine(home, {
      ...BARE,
      env: { SHELL: "/bin/zsh", PATH: `${home}/project/node_modules/.bin:/usr/bin` },
      executables: { jive: `${home}/project/node_modules/.bin/jive` },
      answers: { [`${home}/project/node_modules/.bin/jive`]: { exitCode: 0, stdout: "1\n", stderr: "" } },
    });
    expect(await machine.setUpMissing()).toEqual(Result.succeed(MissingCompletion.NotOnPath()));
    expect(machine.spawned).toEqual([]);
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
  });

  test("leaves it alone on a build agent, when turned off, and for a shell it has none for", async () => {
    expect(await installedGlobally({ CI: "true" }).machine().setUpMissing()).toEqual(Result.succeed(MissingCompletion.OnBuildAgent()));
    const off = installedGlobally();
    mkdirSync(join(off.home, ".jive", "completions"), { recursive: true });
    writeFileSync(join(off.home, ".jive", "completions", "jive.off"), "");
    expect(await off.machine().setUpMissing()).toEqual(Result.succeed(MissingCompletion.TurnedOff()));
    expect(await installedGlobally({ SHELL: "/usr/bin/nu" }).machine().setUpMissing()).toEqual(
      Result.succeed(MissingCompletion.NoSupportedShell({ reason: "Tab completion supports bash, zsh, fish and PowerShell; SHELL is /usr/bin/nu." })),
    );
    expect(existsSync(join(off.home, ".zshrc"))).toBe(false);
  });
});
