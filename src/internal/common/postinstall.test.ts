import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Array as Arr, Effect, Layer, Logger, Option, Record, Schema, Struct, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { effunct } from "effective-modules";
import { libraryModules } from "../modules";
import { BASE_PACKAGE_DIR, PLATFORMS } from "../modules/builder/interface";
import { DaemonImpl } from "../modules/daemon/impl";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import type { SpawnProcessInput } from "../modules/os-platform/interface";
import {
  BIN_DIR,
  COMMANDS_DIR,
  DAEMON_HOME_DIR,
  DAEMON_ID_PREFIX,
  DAEMON_LOG_MAX_BYTES,
  DAEMON_LOG_MAX_FILES,
  DAEMON_LOG_SUBDIR,
  DAEMON_REGISTRY_SUBDIR,
  MULTI_CALL_BINARY,
  NODE_MODULES_DIR,
  OUTDIR,
  POSTINSTALL_SCRIPT,
  REPAIR_ONLY_FLAG,
  WINDOWS_EXECUTABLE_SUFFIX,
} from "./constants";
import { currentEnvironment } from "../modules/os-platform/environment";
import { COMMAND_LAUNCHER_SOURCE, POSTINSTALL_SOURCE } from "./postinstall-script";
import { LOCAL_ENVIRONMENT } from "../public/manifest";
import { COMPGEN_FLAG, COMPLETION_SCRIPT_FLAG, SET_UP_COMPLETION_FLAG, SET_UP_MISSING_COMPLETION_FLAG } from "../public/cli/parse";

// Tests here start several processes, which on a busy machine wait for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

/** Every folder these tests make is in here, so one removal clears them all, whichever test failed. */
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "postinstall-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PKG = "@test/demo";
type PlatformId = (typeof PLATFORMS)[number]["id"];

/** Runs a command to its end. `cwd` is this folder and `env` this process's own unless the test is about them. */
const HERE = { cwd: import.meta.dir, env: currentEnvironment() };
function run(input: { readonly cmd: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) {
  const { exitCode, stdout, stderr } = Bun.spawnSync({ ...input, cmd: [...input.cmd] });
  return { status: exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

/** Root can write any folder. */
const isRoot = Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);

const nodePrints = (expression: string) => run({ ...HERE, cmd: ["node", "-p", expression] }).stdout.trim();
const platformWhere = (matches: (platform: (typeof PLATFORMS)[number]) => boolean) => Option.getOrThrow(Arr.findFirst(PLATFORMS, matches));

/** The platform id that `node`, as run by these tests, reports. */
const reportedByNode = nodePrints("process.platform + '-' + process.arch");
const reported = platformWhere((platform) => `${platform.os}-${platform.cpu}` === reportedByNode).id;
const other = platformWhere((platform) => platform.id !== reported).id;

/** What a package holds. Each test starts from `PLAIN` and says only what differs. */
interface PackageContents {
  readonly platforms: ReadonlyArray<PlatformId>;
  readonly commands: ReadonlyArray<string>;
  readonly completionCommands: ReadonlyArray<string>;
  readonly daemons: ReadonlyArray<string>;
}
const PLAIN: PackageContents = { platforms: [reported], commands: ["demo"], completionCommands: [], daemons: [] };

const PublishedManifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
/** Makes a package's platform package a folder on disk, as a build installed from its own checkout names it. */
function dependOnFolder(input: { readonly base: string; readonly platformFolder: string }, platform: PlatformId = reported) {
  const manifestPath = join(input.base, "package.json");
  const manifest = Schema.decodeUnknownSync(PublishedManifest)(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, optionalDependencies: { [`${PKG}-${platform}`]: `file:${input.platformFolder}` } }));
}

/** A daemon's record, every field the installer writes. */
const DaemonRecord = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  packageName: Schema.String,
  packageDir: Schema.String,
  workingDirectory: Schema.String,
  executable: Schema.String,
  executableDigest: Schema.String,
  registeredAt: Schema.String,
  searchPath: Schema.String,
  kind: Schema.String,
  unit: Schema.String,
  logPath: Schema.String,
  files: Schema.NonEmptyArray(Schema.String),
  unregister: Schema.Array(Schema.String),
});
const readRecord = (path: string) => Schema.decodeUnknownSync(Schema.fromJsonString(DaemonRecord))(readFileSync(path, "utf8"));
/** What an install that registers a daemon for the first time prints, on stderr. */
const creating = (record: typeof DaemonRecord.Type) =>
  `Creating daemon ${record.id} (${record.name} from ${record.packageName}) in ${record.workingDirectory}\n`;
/** What an install that finds a daemon's registration current prints, on stderr. */
const keeping = (record: typeof DaemonRecord.Type) =>
  `Keeping daemon ${record.id} (${record.name} from ${record.packageName}): its unit file and executable are unchanged\n`;

function only<A>(items: ReadonlyArray<A>): A {
  expect(items).toHaveLength(1);
  return Option.getOrThrow(Arr.head(items));
}

/**
 * A global install the way a package manager lays out a package the builder made: postinstall.cjs at the base package's
 * root, the launcher as each command in `commands/` and `bin/`, a package.json naming the first in "bin", the platform packages in
 * "optionalDependencies" and the daemons and completion commands in "jive", and beside it the platform packages the
 * manager chose to install. Each platform's program is a shell script that says which platform package it came from and
 * which command it was run as, and records each call when CALLS names a file.
 */
function install(contents: PackageContents, version = "1.0.0") {
  const prefix = mkdtempSync(join(scratch, "package-"));
  const root = join(prefix, NODE_MODULES_DIR);
  const base = join(root, PKG);
  const { daemons, completionCommands } = contents;
  const commands = [...contents.commands, ...daemons];
  mkdirSync(base, { recursive: true });
  writeFileSync(
    join(base, "package.json"),
    JSON.stringify({
      name: PKG,
      version,
      type: "module",
      scripts: { postinstall: `node ./${POSTINSTALL_SCRIPT}` },
      bin: Object.fromEntries(commands.map((command) => [command, `./${COMMANDS_DIR}/${command}`])),
      optionalDependencies: Object.fromEntries(PLATFORMS.map((platform) => [`${PKG}-${platform.id}`, `${version}-${platform.id}`])),
      jive: { daemons, completionCommands },
    }),
  );
  for (const folder of [COMMANDS_DIR, BIN_DIR]) {
    mkdirSync(join(base, folder));
    writeFileSync(join(base, folder, "package.json"), JSON.stringify({ type: "commonjs" }));
    for (const command of commands) {
      writeFileSync(join(base, folder, command), COMMAND_LAUNCHER_SOURCE);
      chmodSync(join(base, folder, command), 0o755);
    }
  }
  const installScript = join(base, POSTINSTALL_SCRIPT);
  writeFileSync(installScript, POSTINSTALL_SOURCE);
  /** Where the package manager puts a platform's program. */
  const binary = (id: PlatformId) => join(root, `${PKG}-${id}`, id === "windows-x64" ? `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}` : MULTI_CALL_BINARY);
  for (const { id, os, cpu } of PLATFORMS.filter((platform) => contents.platforms.includes(platform.id))) {
    mkdirSync(dirname(binary(id)), { recursive: true });
    writeFileSync(join(dirname(binary(id)), "package.json"), JSON.stringify({ name: PKG, version: `${version}-${id}`, os: [os], cpu: [cpu] }));
    writeFileSync(binary(id), `#!/bin/sh\n[ -n "$CALLS" ] && echo "$(basename "$0") $@" >> "$CALLS"\necho "${id} $@"\n`);
    chmodSync(binary(id), 0o755);
  }
  return {
    prefix,
    base,
    installScript,
    binary,
    /** What a package manager links to, and so what a person or a script starts. */
    launcher: (command: string) => join(base, COMMANDS_DIR, command),
    /** The program that becomes. */
    program: (command: string) => join(base, BIN_DIR, command),
  };
}

/**
 * Fake service managers first on PATH, and nothing but HOME, PATH and CALLS in the environment, so nothing here reaches
 * the real launchd or systemd (even a real `systemctl --user` would find no session bus) or the real home folder. Each
 * fake records its call, and when asked to start a unit, copies the daemon records as they are at that moment.
 */
function scratchHome() {
  const home = mkdtempSync(join(scratch, "home-"));
  const fakeBin = join(home, "fake-bin");
  mkdirSync(fakeBin);
  for (const command of ["launchctl", "systemctl", "loginctl"]) {
    writeFileSync(
      join(fakeBin, command),
      [
        "#!/bin/sh",
        `echo "${command} $*" >> "$HOME/service-manager-calls"`,
        `case "$*" in *bootstrap*|*restart*) cat "$HOME"/.jive/daemons/*.json > "$HOME/records-when-started";; esac`,
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(fakeBin, command), 0o755);
  }
  const searchPath = [fakeBin, dirname(nodePrints("process.execPath")), dirname(process.execPath), "/usr/bin", "/bin"].join(":");
  const calls = join(home, "calls");
  const linesOf = (file: string) => (existsSync(file) ? readFileSync(file, "utf-8").trim().split("\n") : []);
  return {
    home,
    env: { HOME: home, PATH: searchPath, CALLS: calls },
    calls: () => linesOf(calls),
    serviceManagerCalls: () => linesOf(join(home, "service-manager-calls")),
    records: () => recordsIn(home),
  };
}

/** The daemon records under a home folder. */
function recordsIn(home: string): ReadonlyArray<string> {
  const registry = join(home, DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR);
  return existsSync(registry)
    ? readdirSync(registry)
        .filter((entry) => entry.endsWith(".json"))
        .map((entry) => join(registry, entry))
    : [];
}

/** The kind of service manager this machine has, when it is one the fakes stand in for. */
const maybeServiceManager = Record.get<string, string>({ darwin: "launchd", linux: "systemd" }, process.platform);
const sameFile = (a: string, b: string) => statSync(a).ino === statSync(b).ino && statSync(a).dev === statSync(b).dev;

describe.skipIf(process.platform === "win32")("choosing the platform package", () => {
  const hello = (platforms: ReadonlyArray<PlatformId>) =>
    run({ ...HERE, cmd: ["node", install({ ...PLAIN, platforms }).launcher("demo"), "hello"], env: scratchHome().env });

  test("uses the one installed platform package, even when it is not the one Node reports", () => {
    // Panda: bun (native arm64) installed darwin-arm64, and the launcher ran under Node reporting "x64".
    const result = hello([other]);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe(`${other} hello`);
  });

  test("uses the installed package whose os and cpu match Node when there are several", () => {
    const result = hello([other, reported]);
    expect(result.stdout.trim()).toBe(`${reported} hello`);
  });

  test("names every platform package in optionalDependencies when none is installed", () => {
    const result = hello([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`None of ${PKG}'s platform packages is installed`);
    expect(result.stderr).toContain(`${PKG}-darwin-arm64`);
    expect(result.stderr).toContain(`${PKG}-windows-x64`);
  });

  test("refuses to guess between several when none matches Node", () => {
    const others = PLATFORMS.filter((platform) => platform.id !== reported && platform.os !== "win32")
      .slice(0, 2)
      .map((platform) => platform.id);
    const result = hello(others);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Several of ${PKG}'s platform packages are installed`);
  });

  test.each(["node", process.execPath])(
    "%s says which platform package it leaves out for a manifest it can't read, not only that none is installed",
    (runtime) => {
      const { binary, launcher } = install(PLAIN);
      const manifestPath = join(dirname(binary(reported)), "package.json");
      writeFileSync(manifestPath, "{ not json");
      const result = run({ ...HERE, cmd: [runtime, launcher("demo")], env: scratchHome().env });
      expect(result.status).toBe(1);
      expect(result.stderr).toStartWith(`Leaving out ${PKG}-${reported}: `);
      expect(result.stderr).toContain(manifestPath);
      expect(result.stderr).toContain(`\nNone of ${PKG}'s platform packages is installed`);
    },
  );
});

describe.skipIf(Option.isNone(maybeServiceManager))("postinstall.cjs", () => {
  test("replaces every command in bin with a hard link to the platform package's program, which the shell then starts", () => {
    const { installScript, binary, launcher, program } = install({ ...PLAIN, commands: ["demo", "other"], daemons: ["demo-daemon"] });
    const { env } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);

    for (const command of ["demo", "other", "demo-daemon"]) {
      expect(sameFile(program(command), binary(reported))).toBe(true);
      expect(readFileSync(launcher(command), "utf8")).toStartWith("#!/bin/sh\n");
    }
    // Run directly, as a shell would: the program itself answers, under the command's own name.
    expect(run({ ...HERE, cmd: [launcher("other"), "hello"] }).stdout.trim()).toBe(`${reported} hello`);
  });

  test("registers each daemon its package.json's jive field lists, under the scratch HOME, and asks only its completion commands to set up completion", () => {
    const { base, installScript, program } = install({
      ...PLAIN,
      commands: ["demo", "other"],
      completionCommands: ["other"],
      daemons: ["demo-daemon"],
    });
    const { home, env, calls, records, serviceManagerCalls } = scratchHome();
    const result = run({ ...HERE, cmd: ["node", installScript], env });

    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: "" });
    expect(calls()).toEqual([`other ${SET_UP_MISSING_COMPLETION_FLAG}`]);
    const record = readRecord(only(records()));
    expect(result.stderr).toBe(creating(record));
    expect(record).toMatchObject({
      name: "demo-daemon",
      packageName: PKG,
      packageDir: base,
      executable: program("demo-daemon"),
      kind: Option.getOrThrow(maybeServiceManager),
      logPath: join(home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, `${record.id}.log`),
    });
    expect(record.id).toStartWith(`${DAEMON_ID_PREFIX}.test.demo.demo-daemon.`);
    expect(serviceManagerCalls().some((call) => call.includes(record.unit))).toBe(true);
  });

  /**
   * postinstall.cjs and the library's TypeScript each define the folders under the home folder, the daemon id prefix and
   * the command folder. This is where they must agree: the library's public `daemonStatuses`, run in its own process with
   * the same scratch HOME, lists the daemon postinstall.cjs registered.
   */
  test("the library's daemon listing finds the daemon postinstall.cjs registered, with its log where the library expects", () => {
    const { base, installScript, program } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { home, env } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);

    const library = join(import.meta.dir, "..", "public", "daemon.ts");
    const listing = run({
      ...HERE,
      env,
      cmd: [
        process.execPath,
        "-e",
        `import { Effect } from "effect";
      import { daemonStatuses } from ${JSON.stringify(library)};
      const statuses = await Effect.runPromise(daemonStatuses);
      console.log(JSON.stringify(statuses.map(({ registration }) => registration)));`,
      ],
    });
    expect({ status: listing.status, stderr: listing.stderr }).toEqual({ status: 0, stderr: "" });

    const listed = Schema.Array(Schema.Struct(Struct.omit(DaemonRecord.fields, ["executableDigest"])));
    const registration = only(Schema.decodeUnknownSync(Schema.fromJsonString(listed))(listing.stdout));
    expect(registration).toMatchObject({
      name: "demo-daemon",
      packageName: PKG,
      packageDir: base,
      executable: program("demo-daemon"),
      kind: Option.getOrThrow(maybeServiceManager),
      logPath: join(home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, `${registration.id}.log`),
    });
    expect(registration.id).toStartWith(`${DAEMON_ID_PREFIX}.test.demo.demo-daemon.`);
  });

  test("runs every time, stays in place, and keeps its unchanged daemon's registration", () => {
    const { installScript, launcher } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { env, records } = scratchHome();
    const runs = ["Creating", "Keeping"].map((does) => ({ does, result: run({ ...HERE, cmd: ["node", installScript], env }) }));

    for (const { does, result } of runs) {
      expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: "" });
      expect(result.stderr).toStartWith(`${does} daemon ${DAEMON_ID_PREFIX}.test.demo.demo-daemon.`);
    }
    expect(existsSync(installScript)).toBe(true);
    expect(run({ ...HERE, cmd: [launcher("demo"), "hello"] }).stdout.trim()).toBe(`${reported} hello`);
    expect(records()).toHaveLength(1);
  });

  test("has written the whole daemon record, kind and unit included, by the time the unit starts", () => {
    const { installScript } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { home, env } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);

    expect(readRecord(join(home, "records-when-started"))).toMatchObject({
      name: "demo-daemon",
      packageName: PKG,
      kind: Option.getOrThrow(maybeServiceManager),
      unit: expect.stringContaining(`${DAEMON_ID_PREFIX}.test.demo.demo-daemon.`),
      logPath: expect.stringContaining(join(home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR)),
    });
  });

  test(`with ${REPAIR_ONLY_FLAG}, links the commands, registers nothing and removes this copy's earlier registration`, () => {
    const { installScript, binary, program } = install({ ...PLAIN, completionCommands: ["demo"], daemons: ["demo-daemon"] });
    const { env, calls, records } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);
    const record = readRecord(only(records()));
    writeFileSync(record.logPath, "active\n");
    writeFileSync(`${record.logPath}.1`, "rotated\n");

    const repair = run({ ...HERE, cmd: ["node", installScript, REPAIR_ONLY_FLAG], env });
    expect({ status: repair.status, stdout: repair.stdout }).toEqual({ status: 0, stdout: "" });
    expect(repair.stderr).toBe(`Removing daemon ${record.id} (superseded by a new id)\n${REPAIR_ONLY_FLAG} was passed: not registering demo-daemon\n`);
    expect(records()).toEqual([]);
    expect(existsSync(record.logPath)).toBe(false);
    expect(existsSync(`${record.logPath}.1`)).toBe(false);
    expect(sameFile(program("demo"), binary(reported))).toBe(true);
    // Completion was set up by the first run only.
    expect(calls()).toEqual([`demo ${SET_UP_MISSING_COMPLETION_FLAG}`]);
  });

  test("in CI, links the commands, registers nothing and starts nothing", () => {
    const { installScript, binary, program } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { env, records, serviceManagerCalls } = scratchHome();
    const result = run({ ...HERE, cmd: ["node", installScript], env: { ...env, CI: "true" } });
    expect(result).toEqual({ status: 0, stdout: "", stderr: "CI is set: not registering demo-daemon\n" });
    expect({ records: records(), calls: serviceManagerCalls() }).toEqual({ records: [], calls: [] });
    expect(sameFile(program("demo"), binary(reported))).toBe(true);
  });

  test("removes the registration of a daemon the package no longer has, and of no other package", () => {
    const { base, installScript } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { env, records } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);
    const recordPath = only(records());
    const record = readRecord(recordPath);
    const [unitFile] = record.files;
    const anothers = join(dirname(recordPath), "another.json");
    writeFileSync(anothers, JSON.stringify({ ...record, packageName: "@test/another" }));

    const manifest = Schema.decodeUnknownSync(PublishedManifest)(readFileSync(join(base, "package.json"), "utf8"));
    writeFileSync(join(base, "package.json"), JSON.stringify({ ...manifest, jive: { daemons: [], completionCommands: [] } }));
    const upgraded = run({ ...HERE, cmd: ["node", installScript], env });
    expect(upgraded).toEqual({ status: 0, stdout: "", stderr: `Removing daemon ${record.id} (no longer part of ${PKG})\n` });
    expect({ records: records(), unitFileLeft: existsSync(unitFile) }).toEqual({ records: [anothers], unitFileLeft: false });
  });

  test("replaces a daemon's own record that can't be read, saying so, and leaves alone one it can't tell is its package's", () => {
    const { installScript } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { env, records } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);
    const recordPath = only(records());
    const unreadable = join(dirname(recordPath), "another.json");
    for (const path of [recordPath, unreadable]) writeFileSync(path, "{ not json");

    const second = run({ ...HERE, cmd: ["node", installScript], env });
    expect({ status: second.status, stdout: second.stdout }).toEqual({ status: 0, stdout: "" });
    expect(second.stderr).toStartWith(`Replacing ${recordPath}, which could not be read: `);
    expect(second.stderr).toContain(`\nCreating daemon ${DAEMON_ID_PREFIX}.test.demo.demo-daemon.`);
    expect(readRecord(recordPath).name).toBe("demo-daemon");
    expect(readFileSync(unreadable, "utf8")).toBe("{ not json");
  });
});

describe.skipIf(Option.isNone(maybeServiceManager))("a command's first run, when the package manager skipped postinstall.cjs", () => {
  test("sets the package up as postinstall.cjs would, then runs what was typed", () => {
    const { binary, launcher, program } = install({ ...PLAIN, commands: ["demo", "other"], completionCommands: ["demo"], daemons: ["demo-daemon"] });
    const { env, calls, records } = scratchHome();
    const result = run({ ...HERE, cmd: ["node", launcher("other"), "hello"], env });

    // Only the command's own stdout reaches the caller; what setting up printed, completion setup's included, does not.
    expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: `${reported} hello\n` });
    expect(calls()).toEqual([`demo ${SET_UP_MISSING_COMPLETION_FLAG}`, "other hello"]);
    for (const command of ["demo", "other", "demo-daemon"]) {
      expect(sameFile(program(command), binary(reported))).toBe(true);
    }
    expect(result.stderr).toBe(creating(readRecord(only(records()))));
  });

  /** What `bun x <package>` does on a build agent: Bun skips postinstall, so the command's first run sets the package up. */
  test("in CI, leaves the command's stdout to the command alone", () => {
    const { launcher, binary, program } = install({ ...PLAIN, completionCommands: ["demo"], daemons: ["demo-daemon"] });
    const { env, records, serviceManagerCalls } = scratchHome();
    const result = run({ ...HERE, cmd: ["node", launcher("demo"), "hello"], env: { ...env, CI: "true" } });

    expect(result).toEqual({ status: 0, stdout: `${reported} hello\n`, stderr: "CI is set: not registering demo-daemon\n" });
    expect({ records: records(), calls: serviceManagerCalls() }).toEqual({ records: [], calls: [] });
    expect(sameFile(program("demo"), binary(reported))).toBe(true);
  });

  test("changes how the launcher begins, for one that a start already on its way through Node.js can read too", () => {
    const { launcher } = install(PLAIN);
    const { env } = scratchHome();
    const greeted = { status: 0, stdout: `${reported} hello\n`, stderr: "" };
    expect(readFileSync(launcher("demo"), "utf8")).toStartWith("#!/usr/bin/env node\n");
    expect(run({ ...HERE, cmd: [launcher("demo"), "hello"], env })).toEqual(greeted);
    expect(readFileSync(launcher("demo"), "utf8")).toStartWith("#!/bin/sh\n");
    // The system read the first line before the change, and Node.js reads the file after it.
    expect(run({ ...HERE, cmd: ["node", launcher("demo"), "hello"], env })).toEqual(greeted);
  });

  test("is one of many starts at once, which all run what was typed, and only one sets the package up", async () => {
    const { launcher } = install({ ...PLAIN, commands: ["demo", "other"], completionCommands: ["demo"], daemons: ["demo-daemon"] });
    const { env, calls, records, serviceManagerCalls } = scratchHome();
    const starts = await Promise.all(
      Arr.makeBy(24, async (index) => {
        const child = Bun.spawn([launcher(index % 2 === 0 ? "demo" : "other"), String(index)], { ...HERE, env, stdout: "pipe", stderr: "pipe" });
        const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
        return { status, stdout, stderr };
      }),
    );
    expect(starts.map(({ status, stdout }) => ({ status, stdout }))).toEqual(Arr.makeBy(24, (index) => ({ status: 0, stdout: `${reported} ${index}\n` })));
    expect(calls().filter((call) => call.includes(SET_UP_MISSING_COMPLETION_FLAG))).toHaveLength(1);
    // The one start that set the package up says so; the others print nothing of their own.
    expect(starts.map(({ stderr }) => stderr).filter((stderr) => stderr !== "")).toEqual([creating(readRecord(only(records())))]);
    expect(serviceManagerCalls().filter((call) => /bootstrap|restart/.test(call))).toHaveLength(1);
  });

  test("leaves a command whose program takes the place of what was started, without Node.js, through any links", async () => {
    const { base, launcher, binary } = install(PLAIN);
    writeFileSync(binary(reported), `#!/bin/sh\nprintf '%s,' "$$" "\${0##*/}" "$PWD" "$command" "$link" "$program" "$(cat)" "$@"\n`);
    const { home, env } = scratchHome();
    expect(run({ ...HERE, cmd: [launcher("demo")], env }).status).toBe(0);

    // No node here, as under cron.
    const tools = join(home, "tools it has");
    mkdirSync(tools);
    for (const tool of ["readlink", "cat"]) symlinkSync(Option.getOrThrow(Option.fromNullishOr(Bun.which(tool))), join(tools, tool));
    // As a package manager links a command from node_modules/.bin, and a person that link from a folder on PATH.
    const local = join(base, "a local link");
    symlinkSync(join(COMMANDS_DIR, "demo"), local);
    const onPath = join(home, "on-path");
    symlinkSync(local, onPath);
    const typed = ["", "two words", "$HOME * 'a' \"b\"", "a\nb\n", "--", "\\"];
    for (const command of [launcher("demo"), onPath]) {
      const child = Bun.spawn([command, ...typed], {
        cwd: home,
        env: { PATH: tools, command: "c", link: "l", program: "p" },
        stdin: new Response("typed in\n"),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: `${child.pid},demo,${home},c,l,p,typed in,${typed.join(",")},`, stderr: "" });
    }
  });

  test("replaces every file in one step, so that a command is there at any moment", () => {
    const { base, launcher } = install({ ...PLAIN, commands: ["demo", "other"] });
    const { home, env } = scratchHome();
    // Says of each file that is put in place whether one was there until then.
    const preload = join(home, "watch.cjs");
    writeFileSync(
      preload,
      `const fs = require("fs"); const { renameSync } = fs; fs.renameSync = (from, to) => { console.error(fs.existsSync(to) ? "replaces" : "makes", to); renameSync(from, to); };`,
    );
    const { status, stderr } = run({ ...HERE, cmd: ["node", "--require", preload, launcher("demo")], env });
    const replaced = [BIN_DIR, COMMANDS_DIR].flatMap((folder) => ["demo", "other"].map((command) => `replaces ${join(base, folder, command)}`));
    expect({ status, replaced: stderr.trim().split("\n") }).toEqual({ status: 0, replaced });
  });

  test("puts back a program that is gone, without setting the package up again", () => {
    const { launcher, program, binary } = install({ ...PLAIN, completionCommands: ["demo"] });
    const { env, calls } = scratchHome();
    expect(run({ ...HERE, cmd: [launcher("demo")], env }).status).toBe(0);
    rmSync(program("demo"));
    expect(run({ ...HERE, cmd: [launcher("demo"), "hello"], env })).toEqual({ status: 0, stdout: `${reported} hello\n`, stderr: "" });
    expect(sameFile(program("demo"), binary(reported))).toBe(true);
    expect(calls().filter((call) => call.includes(SET_UP_MISSING_COMPLETION_FLAG))).toHaveLength(1);
  });

  test("goes on from what a first run stopped halfway left", () => {
    const { launcher, program, binary } = install({ ...PLAIN, commands: ["demo", "other"], completionCommands: ["demo"] });
    const { env, calls } = scratchHome();
    rmSync(program("demo"));
    linkSync(binary(reported), program("demo"));
    writeFileSync(`${program("other")}.1.1.tmp`, "half a prog");
    expect(run({ ...HERE, cmd: [launcher("other"), "hello"], env })).toEqual({ status: 0, stdout: `${reported} hello\n`, stderr: "" });
    for (const command of ["demo", "other"]) expect(sameFile(program(command), binary(reported))).toBe(true);
    expect(calls()).toEqual([`demo ${SET_UP_MISSING_COMPLETION_FLAG}`, "other hello"]);
  });

  test.skipIf(isRoot)("says who has to run it when this user can't write the package, and starts what someone else set up", () => {
    const { base, launcher } = install(PLAIN);
    const { env } = scratchHome();
    const asReader = () => {
      const folders = [base, join(base, BIN_DIR), join(base, COMMANDS_DIR)];
      for (const folder of folders) chmodSync(folder, 0o555);
      try {
        return run({ ...HERE, cmd: [launcher("demo"), "hello"], env });
      } finally {
        for (const folder of folders) chmodSync(folder, 0o755);
      }
    };
    const refused = asReader();
    expect({ status: refused.status, stdout: refused.stdout }).toEqual({ status: 1, stdout: "" });
    expect(refused.stderr).toStartWith(
      `${PKG} was installed without running its install script, so its first run sets it up, and this user can't write ${base} (EACCES: `,
    );
    expect(refused.stderr).toEndWith("). Run demo once as a user who can.\n");

    expect(run({ ...HERE, cmd: [launcher("demo")], env }).status).toBe(0);
    expect(asReader()).toEqual({ status: 0, stdout: `${reported} hello\n`, stderr: "" });
  });

  test("leaves completion alone for a shell's or launcher's own call, and for a command not built with Cli", () => {
    const launch = (completionCommands: ReadonlyArray<string>, ...args: Array<string>) => {
      const { env, calls } = scratchHome();
      run({ ...HERE, cmd: ["node", install({ ...PLAIN, completionCommands }).launcher("demo"), ...args], env });
      return calls();
    };
    expect(launch(["demo"], COMPGEN_FLAG, "")).toEqual([`demo ${COMPGEN_FLAG}`]);
    expect(launch(["demo"], COMPLETION_SCRIPT_FLAG, "zsh")).toEqual([`demo ${COMPLETION_SCRIPT_FLAG} zsh`]);
    expect(launch(["demo"], SET_UP_COMPLETION_FLAG)).toEqual([`demo ${SET_UP_COMPLETION_FLAG}`]);
    expect(launch([], "hello")).toEqual(["demo hello"]);
  });

  test("passes the program's exit status on", () => {
    const { launcher, binary } = install(PLAIN);
    writeFileSync(binary(reported), "#!/bin/sh\nexit 7\n");
    expect(run({ ...HERE, cmd: ["node", launcher("demo")], env: scratchHome().env }).status).toBe(7);
  });

  test("exits 1 when a signal stops the program, which then has no exit status", () => {
    const { launcher, binary } = install(PLAIN);
    writeFileSync(binary(reported), "#!/bin/sh\nkill -KILL $$\n");
    expect(run({ ...HERE, cmd: ["node", launcher("demo")], env: scratchHome().env }).status).toBe(1);
  });
});

describe.skipIf(Option.isNone(maybeServiceManager))("a bun global install from a local folder", () => {
  /**
   * The setup agenticloud-connect runs: `bun add -g --trust <checkout>/dist/base`, whose postinstall is
   * `node ./postinstall.cjs`, then any other global install, which may rerun that trusted postinstall.
   */
  test("leaves later global installs of other packages working", () => {
    const { base, binary } = install(PLAIN);
    const { home, env } = scratchHome();
    dependOnFolder({ base, platformFolder: dirname(binary(reported)) });
    const other = join(home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "@test/other", version: "1.0.0" }));
    const bunEnv = { ...env, BUN_INSTALL: join(home, ".bun") };
    const bunAdd = (...args: ReadonlyArray<string>) => run({ ...HERE, cmd: [process.execPath, "add", "-g", ...args], env: bunEnv });

    const first = bunAdd("--trust", base);
    expect({ status: first.status, stderr: first.stderr }).toMatchObject({ status: 0 });
    const installed = join(home, ".bun", "install", "global", "node_modules", PKG);
    expect(existsSync(join(installed, POSTINSTALL_SCRIPT))).toBe(true);

    const second = bunAdd(other);
    expect({ status: second.status, stderr: second.stderr }).toMatchObject({ status: 0 });
    expect(existsSync(join(installed, POSTINSTALL_SCRIPT))).toBe(true);
  }, 60_000);
});

/**
 * A scratch HOME whose launchctl, systemctl and loginctl keep state the way the real ones do for what the installer asks
 * of them: which units are loaded (and so running), and every start and stop of a daemon, in order, in daemon-events.
 * `node` on its PATH is the real node made to report `platform`, so the launchd and the systemd registrar each run on
 * any macOS or Linux machine, CI's included.
 */
function serviceManagerHome(input: { readonly platform: "darwin" | "linux" | "win32" }) {
  const home = mkdtempSync(join(scratch, "service-manager-"));
  const fakeBin = join(home, "fake-bin");
  mkdirSync(fakeBin);
  const realNode = nodePrints("process.execPath");
  const reportPlatform = join(home, "report-platform.cjs");
  writeFileSync(reportPlatform, `Object.defineProperty(process, "platform", { value: ${JSON.stringify(input.platform)} });\n`);
  const scripts: Record<string, ReadonlyArray<string>> = {
    node: [`exec ${JSON.stringify(realNode)} --require ${JSON.stringify(reportPlatform)} "$@"`],
    launchctl: [
      'case "$1" in',
      '  bootout) label="${2##*/}"; [ -e "$state/$label" ] || exit 3; rm "$state/$label"; echo "stop $label" >> "$events";;',
      '  bootstrap) label="$(basename "$3" .plist)"; [ -e "$state/$label" ] && exit 5; touch "$state/$label"; echo "start $label" >> "$events";;',
      '  print) [ -e "$state/${2##*/}" ] || exit 113;;',
      '  kickstart) if [ "$2" = "-k" ]; then label="${3##*/}"; [ -e "$state/$label" ] || exit 113; echo "stop $label" >> "$events"; echo "start $label" >> "$events"; else [ -e "$state/${2##*/}" ] || exit 113; fi;;',
      "esac",
    ],
    systemctl: [
      '[ "$1" = "--user" ] && shift',
      'case "$1" in',
      '  start) [ -e "$state/$2" ] || { touch "$state/$2"; echo "start $2" >> "$events"; };;',
      '  restart) if [ -e "$state/$2" ]; then echo "stop $2" >> "$events"; fi; touch "$state/$2"; echo "start $2" >> "$events";;',
      '  disable) if [ -e "$state/$3" ]; then rm "$state/$3"; echo "stop $3" >> "$events"; fi;;',
      "esac",
    ],
    loginctl: [],
    schtasks: [],
  };
  for (const [command, body] of Object.entries(scripts)) {
    writeFileSync(
      join(fakeBin, command),
      [
        "#!/bin/sh",
        ...(command === "node"
          ? []
          : [`echo "${command} $*" >> "$HOME/service-manager-calls"`, 'state="$HOME/service-manager-state"; events="$HOME/daemon-events"; mkdir -p "$state"']),
        ...body,
        ...(command === "node" ? [] : ["exit 0"]),
        "",
      ].join("\n"),
    );
    chmodSync(join(fakeBin, command), 0o755);
  }
  const env = { HOME: home, PATH: [fakeBin, dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
  for (const command of Object.keys(scripts)) {
    const maybeExecutable = Option.fromNullishOr(Bun.which(command, { PATH: env.PATH }));
    expect(maybeExecutable).toEqual(Option.some(join(fakeBin, command)));
  }
  const lines = (file: string) => (existsSync(join(home, file)) ? readFileSync(join(home, file), "utf-8").trim().split("\n") : []);
  return {
    home,
    env,
    node: join(fakeBin, "node"),
    events: () => lines("daemon-events"),
    serviceManagerCalls: () => lines("service-manager-calls"),
    record: () => readRecord(only(recordsIn(home))),
    /** The service manager forgets the unit, as after `launchctl bootout` or `systemctl --user stop` by hand. */
    unload: (unit: string) => rmSync(join(home, "service-manager-state", unit), { force: true }),
  };
}

/** A local build leaves the launcher in dist/base and its platform dependency linked from the checkout's node_modules. */
function checkout(platform: PlatformId) {
  const pkg = install({ ...PLAIN, platforms: [platform], completionCommands: ["demo"], daemons: ["demo-daemon"] }, `1.0.0-${LOCAL_ENVIRONMENT}`);
  const dist = join(pkg.prefix, OUTDIR);
  const base = join(dist, BASE_PACKAGE_DIR);
  const platformFolder = join(dist, platform);
  const platformLink = dirname(pkg.binary(platform));
  mkdirSync(dist);
  writeFileSync(join(pkg.prefix, "package.json"), JSON.stringify({ name: PKG, version: "1.0.0", jive: { library: {} } }));
  renameSync(pkg.base, base);
  renameSync(platformLink, platformFolder);
  const manifestPath = join(platformFolder, "package.json");
  const manifest = Schema.decodeUnknownSync(PublishedManifest)(readFileSync(manifestPath, "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, name: `${PKG}-${platform}` }));
  symlinkSync(platformFolder, platformLink);
  dependOnFolder({ base, platformFolder }, platform);
  return { base, platformFolder, root: pkg.prefix };
}

function runCheckout(machine: ReturnType<typeof serviceManagerHome>) {
  const { base, platformFolder } = checkout(reported);
  const link = join(machine.home, "demo");
  symlinkSync(join(base, COMMANDS_DIR, "demo"), link);
  const calls = join(machine.home, "calls");
  const result = run({ cmd: [link, "hello"], cwd: machine.home, env: { ...machine.env, CALLS: calls } });
  expect({ status: result.status, stdout: result.stdout }).toEqual({ status: 0, stdout: `${reported} hello\n` });
  expect(readFileSync(calls, "utf8")).toBe(`demo ${SET_UP_MISSING_COMPLETION_FLAG}\ndemo hello\n`);
  expect(sameFile(join(base, BIN_DIR, "demo"), join(platformFolder, MULTI_CALL_BINARY))).toBe(true);
}

describe.skipIf(process.platform === "win32")("dist/base launchers", () => {
  test("a matching directory under another package still registers on first run", () => {
    const { root, base } = checkout(reported);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "@test/other", jive: { library: {} } }));
    const machine = serviceManagerHome({ platform: "linux" });
    const result = run({ cmd: [machine.node, join(base, COMMANDS_DIR, "demo")], cwd: machine.home, env: machine.env });
    expect(result.status).toBe(0);
    expect(machine.record().packageDir).toBe(base);
  });

  test("an unreadable source manifest leaves daemon files alone while the command still runs", () => {
    const { root, base } = checkout(reported);
    writeFileSync(join(root, "package.json"), "{");
    const machine = serviceManagerHome({ platform: "linux" });
    const result = run({ cmd: [machine.node, join(base, COMMANDS_DIR, "demo"), "hello"], cwd: machine.home, env: machine.env });
    expect(result.stdout).toBe(`${reported} hello\n`);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("leaving daemons unchanged");
    expect(machine.serviceManagerCalls()).toEqual([]);
    expect(existsSync(join(machine.home, DAEMON_HOME_DIR))).toBe(false);
  });

  test("explicit postinstall registers a checkout and explicit repair removes that registration", () => {
    const { base } = checkout(reported);
    const machine = serviceManagerHome({ platform: "linux" });
    const installScript = join(base, POSTINSTALL_SCRIPT);
    const invoke = (...args: ReadonlyArray<string>) => run({ cmd: [machine.node, installScript, ...args], cwd: base, env: machine.env });
    expect(invoke().status).toBe(0);
    const record = machine.record();
    expect(record.packageDir).toBe(base);
    expect(invoke(REPAIR_ONLY_FLAG).status).toBe(0);
    expect(machine.events()).toEqual([`start ${record.unit}`, `stop ${record.unit}`]);
    expect(recordsIn(machine.home)).toEqual([]);
  });

  test("Windows repairs stale checkout commands without changing the installed task or pruning logs", () => {
    const machine = serviceManagerHome({ platform: "win32" });
    const calls = join(machine.home, "calls");
    const env = { ...machine.env, USERPROFILE: machine.home, CALLS: calls };
    const launch = (path: string) => run({ cmd: [machine.node, path, "hello"], cwd: machine.home, env });
    const installed = install({ ...PLAIN, platforms: ["windows-x64"], daemons: ["demo-daemon"] });
    expect(launch(installed.launcher("demo")).status).toBe(0);
    const record = machine.record();
    expect(record.kind).toBe("scheduled-task");
    const before = machine.serviceManagerCalls();
    expect(before).toContain(`schtasks /Run /TN ${record.unit}`);
    const orphan = join(dirname(record.logPath), `${DAEMON_ID_PREFIX}.test.demo.demo-daemon.aaaaaaaaaa.log`);
    writeFileSync(orphan, "orphaned\n");

    const { base, platformFolder } = checkout("windows-x64");
    const link = join(machine.home, "demo");
    symlinkSync(join(base, COMMANDS_DIR, "demo"), link);
    const program = join(base, BIN_DIR, "demo.exe");
    const binary = join(platformFolder, `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}`);
    const runCommand = () => expect(launch(link)).toEqual({ status: 0, stdout: "windows-x64 hello\n", stderr: "" });
    runCommand();
    expect(sameFile(program, binary)).toBe(true);
    rmSync(program);
    runCommand();
    expect(sameFile(program, binary)).toBe(true);
    runCommand();
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "demo.exe hello",
      `demo.exe ${SET_UP_MISSING_COMPLETION_FLAG}`,
      "demo.exe hello",
      `demo.exe ${SET_UP_MISSING_COMPLETION_FLAG}`,
      "demo.exe hello",
      "demo.exe hello",
    ]);
    expect(machine.record()).toEqual(record);
    expect(machine.serviceManagerCalls()).toEqual(before);
    expect(readFileSync(orphan, "utf8")).toBe("orphaned\n");
  });
});

/** Replaces a file the way a package manager's upgrade does: new content at a new inode, renamed over the old path. */
function replaceFile(input: { readonly path: string; readonly contents: string }) {
  writeFileSync(`${input.path}.new`, input.contents);
  chmodSync(`${input.path}.new`, 0o755);
  renameSync(`${input.path}.new`, input.path);
}

describe.skipIf(process.platform === "win32").each([
  { kind: "launchd", platform: "darwin" as const },
  { kind: "systemd", platform: "linux" as const },
])("installing over a running $kind daemon", ({ platform }) => {
  const installed = () => {
    const pkg = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const machine = serviceManagerHome({ platform });
    const runInstall = () => run({ ...HERE, cmd: [machine.node, pkg.installScript], env: machine.env });
    const first = runInstall();
    const record = machine.record();
    expect(first).toEqual({ status: 0, stdout: "", stderr: creating(record) });
    expect(machine.events()).toEqual([`start ${record.unit}`]);
    return { pkg, machine, runInstall, record };
  };

  test("a fresh checkout command through a symlink creates no daemon registry or logs", () => {
    const machine = serviceManagerHome({ platform });
    const state = () => ({
      registry: existsSync(join(machine.home, DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR)),
      logs: existsSync(join(machine.home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR)),
      calls: machine.serviceManagerCalls(),
      events: machine.events(),
    });
    const before = state();
    expect(before).toEqual({ registry: false, logs: false, calls: [], events: [] });
    runCheckout(machine);
    expect(state()).toEqual(before);
  });

  test("a fresh checkout command through a symlink leaves the installed daemon and logs untouched", () => {
    const { machine, record } = installed();
    const logs = dirname(record.logPath);
    const registry = join(machine.home, DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR);
    writeFileSync(record.logPath, "active\n");
    writeFileSync(`${record.logPath}.1`, "rotated\n");
    // Repair-only setup would prune this log even without registering another daemon.
    writeFileSync(join(logs, `${DAEMON_ID_PREFIX}.test.demo.demo-daemon.aaaaaaaaaa.log`), "orphaned\n");
    const state = () => {
      const logFiles = readdirSync(logs).sort();
      return {
        registry: readdirSync(registry).sort(),
        registration: record.files.map((file) => readFileSync(file, "utf8")),
        logs: logFiles.map((name) => ({ name, contents: readFileSync(join(logs, name), "utf8") })),
        calls: machine.serviceManagerCalls(),
        events: machine.events(),
      };
    };
    const before = state();
    runCheckout(machine);
    expect(state()).toEqual(before);
  });

  /** Puts a program in place of a fake service manager's command. */
  const replaceCommand = (input: { readonly home: string; readonly command: string; readonly script: string }) =>
    replaceFile({ path: join(input.home, "fake-bin", input.command), contents: `#!/bin/sh\n${input.script}\n` });

  test.skipIf(isRoot)("a second home can start and recover the daemon with a read-only installation", () => {
    const { pkg, machine: owner, record } = installed();
    const reader = serviceManagerHome({ platform });
    const input = { packageDir: pkg.base, packageName: PKG, daemonName: record.name };
    const script = `const { ensureDaemon } = require(${JSON.stringify(pkg.installScript)}); process.stdout.write(String(ensureDaemon(${JSON.stringify(input)})))`;
    const start = (env: Readonly<Record<string, string>>) => run({ ...HERE, cmd: [reader.node, "-e", script], env });
    const modules = dirname(dirname(pkg.base));
    const folders = [dirname(modules), modules, dirname(pkg.base), pkg.base, join(pkg.base, BIN_DIR), join(pkg.base, COMMANDS_DIR)];
    try {
      for (const folder of folders) {
        chmodSync(folder, 0o555);
        expect(() => accessSync(folder, constants.W_OK)).toThrow();
      }
      expect(start({ ...reader.env, CI: "true" })).toEqual({ status: 0, stdout: "false", stderr: "" });
      expect(reader.serviceManagerCalls()).toEqual([]);
      expect(recordsIn(reader.home)).toEqual([]);

      const started = { status: 0, stdout: "true", stderr: "" };
      expect(start(reader.env)).toEqual(started);
      expect(reader.serviceManagerCalls().some((call) => call.includes("enable-linger"))).toBe(false);
      const registered = reader.record();
      expect(registered).toMatchObject({
        id: record.id,
        executable: record.executable,
        packageDir: pkg.base,
        logPath: join(reader.home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR, `${record.id}.log`),
      });
      expect(registered.files.every((file) => file.startsWith(`${reader.home}/`))).toBe(true);
      const unit = readFileSync(registered.files[0], "utf8");
      expect(unit).toContain(platform === "linux" ? "WantedBy=default.target" : "<key>RunAtLoad</key><true/>");
      expect(unit).toContain(platform === "linux" ? "Restart=on-failure" : "<key>SuccessfulExit</key><false/>");
      expect(start(reader.env)).toEqual(started);
      expect(reader.events()).toEqual([`start ${registered.unit}`]);
      reader.unload(registered.unit);
      expect(start(reader.env)).toEqual(started);
      expect(reader.events()).toEqual([`start ${registered.unit}`, `start ${registered.unit}`]);
      expect(reader.record()).toEqual(registered);
      expect(owner.record()).toEqual(record);
      expect(owner.events()).toEqual([`start ${record.unit}`]);
      expect(sameFile(pkg.program(record.name), pkg.binary(reported))).toBe(true);
    } finally {
      for (const folder of folders) chmodSync(folder, 0o755);
    }
  });

  test("says why a daemon this version no longer has could not be stopped, and removes its registration all the same", () => {
    const { pkg, machine, runInstall, record } = installed();
    const manifestPath = join(pkg.base, "package.json");
    const manifest = Schema.decodeUnknownSync(PublishedManifest)(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, jive: { daemons: [], completionCommands: [] } }));
    replaceCommand({ home: machine.home, command: platform === "darwin" ? "launchctl" : "systemctl", script: "echo refused >&2; exit 1" });

    expect(runInstall()).toEqual({
      status: 0,
      stdout: "",
      stderr: `Removing daemon ${record.id} (no longer part of ${PKG})\n  ${record.unregister.join(" ")} failed: refused\n`,
    });
    expect(recordsIn(machine.home)).toEqual([]);
  });

  test("records the SHA-256 of a program too large to read at once", () => {
    const pkg = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const machine = serviceManagerHome({ platform });
    writeFileSync(pkg.binary(reported), `#!/bin/sh\nexit 0\n${Array.from({ length: 300_000 }, (_, line) => `# ${line}\n`).join("")}`);
    expect(run({ ...HERE, cmd: [machine.node, pkg.installScript], env: machine.env }).status).toBe(0);
    const program = readFileSync(pkg.binary(reported));
    expect(program.length).toBeGreaterThan(2 * 1024 * 1024);
    expect(machine.record().executableDigest).toBe(createHash("sha256").update(program).digest("hex"));
  });

  test("leaves the daemon running when its unit file and executable are unchanged", () => {
    const { machine, runInstall, record } = installed();
    const second = runInstall();

    expect(second).toEqual({ status: 0, stdout: "", stderr: keeping(record) });
    expect(machine.events()).toEqual([`start ${record.unit}`]);
    expect(machine.record()).toEqual(record);
  });

  test("restarts the daemon on the new executable when the executable's content changed", () => {
    const { pkg, machine, runInstall, record } = installed();
    replaceFile({ path: pkg.binary(reported), contents: "#!/bin/sh\necho upgraded\n" });
    const second = runInstall();

    expect({ status: second.status, stdout: second.stdout }).toEqual({ status: 0, stdout: "" });
    expect(second.stderr).toBe(`Replacing existing daemon ${record.id} (demo-daemon from ${PKG}) in ${record.workingDirectory}\n`);
    expect(machine.events()).toEqual([`start ${record.unit}`, `stop ${record.unit}`, `start ${record.unit}`]);
    expect(machine.record().executableDigest).not.toBe(record.executableDigest);
    expect(sameFile(pkg.program("demo-daemon"), pkg.binary(reported))).toBe(true);
  });

  test("restarts the daemon and rewrites its unit file when the unit file on disk differs", () => {
    const { machine, runInstall, record } = installed();
    const [unitFile] = record.files;
    const rendered = readFileSync(unitFile, "utf8");
    writeFileSync(unitFile, `${rendered}\n# changed\n`);
    const second = runInstall();

    expect(second).toEqual({
      status: 0,
      stdout: "",
      stderr: `Replacing existing daemon ${record.id} (demo-daemon from ${PKG}) in ${record.workingDirectory}\n`,
    });
    expect(machine.events()).toEqual([`start ${record.unit}`, `stop ${record.unit}`, `start ${record.unit}`]);
    expect(readFileSync(unitFile, "utf8")).toBe(rendered);
  });

  test("starts an unchanged daemon the service manager no longer has loaded, without stopping anything", () => {
    const { machine, runInstall, record } = installed();
    machine.unload(record.unit);
    const second = runInstall();

    expect(second).toEqual({ status: 0, stdout: "", stderr: keeping(record) });
    expect(machine.events()).toEqual([`start ${record.unit}`, `start ${record.unit}`]);
  });

  /**
   * What took agenticloud-connect's tunnel down: it is installed with `bun add -g --trust <checkout>/dist/base`, and bun
   * reruns that trusted folder dependency's postinstall on every later global install, such as skill-sync upgrading
   * itself with `bun add --no-cache -g @jive-sh/skill-sync@<version>`.
   */
  test("leaves a trusted folder package's daemon running through a bun global install of another package", () => {
    const { base, binary } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const machine = serviceManagerHome({ platform });
    dependOnFolder({ base, platformFolder: dirname(binary(reported)) });
    const other = join(machine.home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "@test/other", version: "1.0.0" }));
    const bunAdd = (...args: ReadonlyArray<string>) =>
      run({ ...HERE, cmd: [process.execPath, "add", "-g", ...args], env: { ...machine.env, BUN_INSTALL: join(machine.home, ".bun") } });

    expect(bunAdd("--trust", base).status).toBe(0);
    const record = machine.record();
    expect(machine.events()).toEqual([`start ${record.unit}`]);
    const callsBefore = machine.serviceManagerCalls().length;

    expect(bunAdd(other).status).toBe(0);
    // The second install did rerun the postinstall (it asked the service manager about the daemon), and stopped nothing.
    expect(machine.serviceManagerCalls().length).toBeGreaterThan(callsBefore);
    expect(machine.events()).toEqual([`start ${record.unit}`]);
  }, 60_000);

  test("removes a daemon's log and rotated logs when the daemon is removed or a previous copy's directory is gone, without touching active or other packages' logs", () => {
    const { pkg, machine, runInstall, record } = installed();
    const logDirectory = join(machine.home, DAEMON_HOME_DIR, DAEMON_LOG_SUBDIR);
    const registryDirectory = join(machine.home, DAEMON_HOME_DIR, DAEMON_REGISTRY_SUBDIR);
    mkdirSync(join(logDirectory, "upgrades"), { recursive: true });
    const replacedId = `${DAEMON_ID_PREFIX}.test.demo.demo-daemon.aaaaaaaaaa`;
    const orphanedId = `${DAEMON_ID_PREFIX}.test.demo.demo-daemon.ee153f0f71`;
    const otherPkgId = `${DAEMON_ID_PREFIX}.test.other.other-daemon.1111111111`;
    const deletedPackageDir = join(machine.home, "deleted-copy");
    const replacedLog = join(logDirectory, `${replacedId}.log`);
    writeFileSync(
      join(registryDirectory, `${replacedId}.json`),
      JSON.stringify({
        ...record,
        id: replacedId,
        packageDir: deletedPackageDir,
        logPath: replacedLog,
        files: [join(registryDirectory, `${replacedId}.json`)],
        unregister: [],
      }),
    );

    const activeLog = record.logPath;
    for (const file of [
      activeLog,
      `${activeLog}.1`,
      replacedLog,
      `${replacedLog}.1`,
      `${replacedLog}.2`,
      join(logDirectory, `${orphanedId}.log`),
      join(logDirectory, `${orphanedId}.log.1`),
      join(logDirectory, `${otherPkgId}.log`),
      join(logDirectory, "jive-daemon.restart-20261210.log"),
    ]) {
      writeFileSync(file, "log-data\n");
    }

    // Reinstall prunes both the deleted copy's registration+logs and the already-orphaned logs for this package.
    expect(runInstall()).toEqual({
      status: 0,
      stdout: "",
      stderr: `Removing daemon ${replacedId} (${deletedPackageDir} is gone)\n${keeping(record)}`,
    });
    expect(readdirSync(logDirectory).sort()).toEqual([
      "jive-daemon.restart-20261210.log",
      `${record.id}.log`,
      `${record.id}.log.1`,
      `${otherPkgId}.log`,
      "upgrades",
    ]);

    // Removing the daemon from the package deletes its log and rotated backups, leaving other packages' logs untouched.
    const manifestPath = join(pkg.base, "package.json");
    const manifest = Schema.decodeUnknownSync(PublishedManifest)(readFileSync(manifestPath, "utf8"));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, jive: { daemons: [], completionCommands: [] } }));
    expect(runInstall()).toEqual({ status: 0, stdout: "", stderr: `Removing daemon ${record.id} (no longer part of ${PKG})\n` });
    expect(readdirSync(logDirectory).sort()).toEqual(["jive-daemon.restart-20261210.log", `${otherPkgId}.log`, "upgrades"]);
  });

  test("rotates an oversized daemon log in place during install while preserving the canonical path", () => {
    const { runInstall, record } = installed();
    writeFileSync(record.logPath, Buffer.alloc(DAEMON_LOG_MAX_BYTES + 128, "a"));
    const inodeBefore = statSync(record.logPath).ino;

    expect(runInstall()).toEqual({ status: 0, stdout: "", stderr: keeping(record) });
    expect(statSync(record.logPath).ino).toBe(inodeBefore);
    expect(statSync(record.logPath).size).toBe(0);
    expect(statSync(`${record.logPath}.1`).size).toBe(DAEMON_LOG_MAX_BYTES);
  });
});

test.skipIf(process.platform === "win32")("two Windows homes register distinct tasks for the same executable", () => {
  const daemonName = "demo-daemon";
  const pkg = install({ ...PLAIN, daemons: [daemonName] });
  writeFileSync(`${pkg.program(daemonName)}${WINDOWS_EXECUTABLE_SUFFIX}`, "linked program");
  const input = { packageDir: pkg.base, packageName: PKG, daemonName };
  const register = () => {
    const user = scratchHome();
    writeFileSync(join(user.home, "fake-bin", "schtasks"), '#!/bin/sh\necho "$*" >> "$HOME/service-manager-calls"\n', { mode: 0o755 });
    const script = [
      'Object.defineProperty(process, "platform", { value: "win32" });',
      `const installer = require(${JSON.stringify(pkg.installScript)});`,
      `if (!installer.ensureDaemon(${JSON.stringify(input)})) process.exit(1);`,
    ].join("\n");
    expect(run({ ...HERE, cmd: ["node", "-e", script], env: user.env })).toEqual({ status: 0, stdout: "", stderr: "" });
    const record = readRecord(only(user.records()));
    expect(user.serviceManagerCalls()).toEqual([`/Create /F /SC ONLOGON /TN ${record.unit} /TR "${record.files[0]}" /RL LIMITED`, `/Run /TN ${record.unit}`]);
    expect(readFileSync(record.files[0], "utf8")).toContain("if %ERRORLEVEL% EQU 0 goto :eof");
    return record;
  };
  const first = register();
  const second = register();
  expect(second.executable).toBe(first.executable);
  expect(second.unit).not.toBe(first.unit);
});

describe.skipIf(process.platform === "win32")("Windows task registration recovery", () => {
  const daemonName = "demo-daemon";
  const packageForWindows = () => install({ ...PLAIN, platforms: ["windows-x64"], daemons: [daemonName] });

  function seed(pkg: ReturnType<typeof install>) {
    const machine = serviceManagerHome({ platform: "win32" });
    const env = { ...machine.env, USERPROFILE: machine.home };
    const invoke = (...args: string[]) => run({ ...HERE, cmd: [machine.node, ...args], env });
    const postinstall = (...args: string[]) => invoke(pkg.installScript, ...args);
    const input = { packageDir: pkg.base, packageName: PKG, daemonName };
    const ensure = () => invoke("-e", `process.stdout.write(String(require(${JSON.stringify(pkg.installScript)}).ensureDaemon(${JSON.stringify(input)})));`);

    expect(postinstall().status).toBe(0);
    const record = machine.record();
    const file = only(recordsIn(machine.home));
    const registry = dirname(file);
    const unit = `${record.id}.${createHash("sha256").update(machine.home).digest("hex").slice(0, 10)}`;
    const shim = join(registry, `${unit}.cmd`);
    const oldShim = join(registry, `${record.id}.cmd`);
    const unregister = (name: string) => ["schtasks", "/Delete", "/F", "/TN", name];
    expect(record).toMatchObject({ kind: "scheduled-task", unit, files: [shim, file], unregister: unregister(unit) });
    const starts = [`schtasks /Create /F /SC ONLOGON /TN ${unit} /TR "${shim}" /RL LIMITED`, `schtasks /Run /TN ${unit}`];
    expect(machine.serviceManagerCalls()).toEqual(starts);
    const snapshot = () => ({
      calls: machine.serviceManagerCalls(),
      files: readdirSync(registry)
        .sort()
        .map((name) => [name, readFileSync(join(registry, name), "utf8")]),
    });
    const legacy = () => {
      renameSync(shim, oldShim);
      writeFileSync(file, JSON.stringify({ ...record, unit: record.id, files: [oldShim, file], unregister: unregister(record.id) }));
    };
    return { ensure, postinstall, snapshot, legacy, record, file, shim, oldShim, machine, starts };
  }

  test("neither home starts, replaces or removes an unverified legacy task", () => {
    const pkg = packageForWindows();
    const users = [seed(pkg), seed(pkg)];
    expect(new Set(users.map(({ record }) => record.id)).size).toBe(1);
    expect(new Set(users.map(({ record }) => record.executable)).size).toBe(1);
    expect(new Set(users.map(({ record }) => record.unit)).size).toBe(2);
    for (const user of users) {
      user.legacy();
      writeFileSync(user.record.logPath, "keep this log\n");
      writeFileSync(`${user.record.logPath}.1`, "keep rotated log\n");
    }
    const state = () =>
      users.map((user) => ({
        ...user.snapshot(),
        log: readFileSync(user.record.logPath, "utf8"),
        rotated: readFileSync(`${user.record.logPath}.1`, "utf8"),
      }));
    const before = state();
    for (const user of users) {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(user.ensure()).toEqual({ status: 0, stdout: "false", stderr: "" });
        expect(state()).toEqual(before);
      }
      const installed = user.postinstall();
      expect(installed.status).toBe(0);
      expect(installed.stderr).toContain("Task Scheduler");
      expect(state()).toEqual(before);
      expect(user.postinstall(REPAIR_ONLY_FLAG).status).toBe(0);
      expect(state()).toEqual(before);
    }
  });

  test.each(["orphaned legacy shim", "legacy file list", "legacy unregister", "partial scoped shim"])("preserves %s", (scenario) => {
    const user = seed(packageForWindows());
    const { file, shim, oldShim, record } = user;
    if (scenario === "orphaned legacy shim") {
      renameSync(shim, oldShim);
      rmSync(file);
    } else if (scenario === "legacy file list") {
      writeFileSync(file, JSON.stringify({ ...record, files: [oldShim, file] }));
    } else if (scenario === "legacy unregister") {
      writeFileSync(file, JSON.stringify({ ...record, unregister: ["schtasks", "/Delete", "/F", "/TN", record.id] }));
    } else {
      writeFileSync(shim, "@echo off\n");
    }
    const before = user.snapshot();
    expect(user.ensure()).toEqual({ status: 0, stdout: "false", stderr: "" });
    expect(user.snapshot()).toEqual(before);
    expect(user.postinstall().status).toBe(0);
    expect(user.snapshot()).toEqual(before);
  });

  test("repair removes only the current user's scoped task and files", () => {
    const { file, shim, postinstall, machine, starts, record } = seed(packageForWindows());
    expect(postinstall(REPAIR_ONLY_FLAG).status).toBe(0);
    expect(machine.serviceManagerCalls()).toEqual([...starts, record.unregister.join(" ")]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(shim)).toBe(false);
  });

  test.each(["shim", "record"])("recovers a missing scoped %s", (missing) => {
    const { file, shim, ensure, machine, starts, record } = seed(packageForWindows());
    const contents = readFileSync(shim, "utf8");
    rmSync(missing === "shim" ? shim : file);
    expect(ensure()).toEqual({ status: 0, stdout: "true", stderr: "" });
    expect(machine.serviceManagerCalls()).toEqual([...starts, ...starts]);
    expect(machine.record()).toMatchObject({ unit: record.unit, files: record.files, unregister: record.unregister });
    expect(readFileSync(shim, "utf8")).toBe(contents);
  });

  test.each(["postinstall", "ensureDaemon"])("leaves a concurrent Windows registration alone during %s", (caller) => {
    const pkg = packageForWindows();
    const { shim, file, machine, starts } = seed(pkg);
    rmSync(shim);
    rmSync(file);
    const hook = join(machine.home, "competing-registration.cjs");
    writeFileSync(
      hook,
      [
        'const fs = require("fs");',
        "const write = fs.writeFileSync;",
        "fs.writeFileSync = (path, data, options) => {",
        `  if (path === ${JSON.stringify(shim)} && options && options.flag === "wx") write(path, "other registration", options);`,
        "  return write(path, data, options);",
        "};",
      ].join("\n"),
    );
    const input = { packageDir: pkg.base, packageName: PKG, daemonName };
    const script = `process.stdout.write(String(require(${JSON.stringify(pkg.installScript)}).ensureDaemon(${JSON.stringify(input)})));`;
    const command = caller === "postinstall" ? [pkg.installScript] : ["-e", script];
    const result = run({ ...HERE, cmd: [machine.node, "--require", hook, ...command], env: { ...machine.env, USERPROFILE: machine.home } });
    expect(result.status).toBe(0);
    if (caller === "ensureDaemon") expect(result.stdout).toBe("false");
    else expect(result.stderr).toContain("Another registration");
    expect(readFileSync(shim, "utf8")).toBe("other registration");
    expect(existsSync(file)).toBe(false);
    expect(machine.serviceManagerCalls()).toEqual(starts);
  });

  test.each(["missing", "malformed"])("repair preserves Windows logs and an old shim with a %s record", (scenario) => {
    const user = seed(packageForWindows());
    user.legacy();
    if (scenario === "missing") rmSync(user.file);
    else writeFileSync(user.file, "interrupted");
    const log = user.record.logPath;
    writeFileSync(log, "current");
    writeFileSync(`${log}.1`, "previous");
    const before = user.snapshot();
    expect(user.postinstall(REPAIR_ONLY_FLAG).status).toBe(0);
    expect(user.snapshot()).toEqual(before);
    expect(readFileSync(log, "utf8")).toBe("current");
    expect(readFileSync(`${log}.1`, "utf8")).toBe("previous");
  });
});

describe.skipIf(process.platform === "win32")("postinstall.cjs log rotation helper parity and behavior", () => {
  const runHelper = (script: string) => {
    const postinstallPath = join(import.meta.dir, "postinstall.cjs");
    return run({
      ...HERE,
      cmd: ["node", "-e", `const postinstall = require(${JSON.stringify(postinstallPath)});\n${script}`],
    });
  };

  test("shares the same log rotation constants as constants.ts", () => {
    const result = runHelper("console.log(JSON.stringify({ maxBytes: postinstall.DAEMON_LOG_MAX_BYTES, maxFiles: postinstall.DAEMON_LOG_MAX_FILES }));");
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ maxBytes: Schema.Number, maxFiles: Schema.Number })))(result.stdout)).toEqual({
      maxBytes: DAEMON_LOG_MAX_BYTES,
      maxFiles: DAEMON_LOG_MAX_FILES,
    });
  });

  test("rotates bounded generations and fails non-fatally when the log directory is read-only", () => {
    const dir = mkdtempSync(join(scratch, "postinstall-rotate-"));
    const logPath = join(dir, "demo.log");
    writeFileSync(logPath, "x".repeat(128));
    chmodSync(logPath, 0o600);

    const rotated = runHelper(`console.log(JSON.stringify(postinstall.rotateLogFile({ logPath: ${JSON.stringify(logPath)}, maxBytes: 64, maxFiles: 2 })));`);
    expect({ status: rotated.status, stderr: rotated.stderr, out: rotated.stdout.trim() }).toEqual({ status: 0, stderr: "", out: "true" });
    expect(statSync(logPath).size).toBe(0);
    expect(statSync(logPath).mode & 0o777).toBe(0o600);
    expect(statSync(`${logPath}.1`).size).toBe(64);
    expect(statSync(`${logPath}.1`).mode & 0o777).toBe(0o600);

    if (!Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0)) {
      writeFileSync(logPath, "y".repeat(128));
      chmodSync(dir, 0o555);
      try {
        const failed = runHelper(`console.log(JSON.stringify(postinstall.rotateLogFile({ logPath: ${JSON.stringify(logPath)}, maxBytes: 64, maxFiles: 2 })));`);
        expect(failed.status).toBe(0);
        expect(failed.stdout.trim()).toBe("false");
        expect(failed.stderr).toContain(`Could not rotate daemon log ${logPath}`);
      } finally {
        chmodSync(dir, 0o755);
      }
    }
  });
});

test.skipIf(process.platform === "win32")("says why systemd could not reload its units", () => {
  const { installScript } = install({ ...PLAIN, daemons: ["demo-daemon"] });
  const machine = serviceManagerHome({ platform: "linux" });
  replaceFile({ path: join(machine.home, "fake-bin", "systemctl"), contents: '#!/bin/sh\ncase "$*" in *daemon-reload*) echo "no bus" >&2; exit 1;; esac\n' });
  const result = run({ ...HERE, cmd: [machine.node, installScript], env: machine.env });
  expect(result).toEqual({ status: 0, stdout: "", stderr: `${creating(machine.record())}  systemctl --user daemon-reload failed: no bus\n` });
});

describe.skipIf(Option.isNone(maybeServiceManager))("repairing a half-written daemon record", () => {
  /**
   * A registration made by postinstall.cjs, then cut back to what jive-abstract-library 0.14.1 and earlier left when an
   * install stopped after writing the record and before registering: no kind, unit or logPath.
   */
  test("deletes it, runs nothing, and warns that the package that wrote it must be reinstalled", async () => {
    const { base, installScript } = install({ ...PLAIN, daemons: ["demo-daemon"] });
    const { home, env, records } = scratchHome();
    expect(run({ ...HERE, cmd: ["node", installScript], env }).status).toBe(0);
    const recordPath = only(records());
    writeFileSync(recordPath, JSON.stringify(Struct.omit(readRecord(recordPath), ["kind", "unit", "logPath"])));

    const logs: Array<{ readonly level: string; readonly message: string }> = [];
    const spawned: Array<string> = [];
    const osPlatform = OSPlatformImpl.mockLayer({
      *getCurrentPlatform() {
        return { os: process.platform, cpu: process.arch };
      },
      *getHomeDirectory() {
        return home;
      },
      *spawnProcess(spawn: SpawnProcessInput) {
        spawned.push(spawn.command);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const listed = await Effect.runPromise(
      pipe(
        effunct(function* () {
          const daemon = yield* libraryModules.Daemon;
          yield* daemon.repairBrokenRecords();
          return yield* daemon.list();
        })(),
        Effect.provide(pipe(DaemonImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer))),
        Effect.provide(
          Logger.layer([
            Logger.make(({ logLevel, message }) => {
              logs.push({ level: logLevel, message: String(message) });
            }),
          ]),
        ),
      ),
    );

    expect(listed).toEqual([]);
    expect(records()).toEqual([]);
    expect(spawned).toEqual([]);
    expect(logs).toEqual([
      {
        level: "Warn",
        message: `Removed ${recordPath}: it was not a complete daemon registration. Reinstall ${PKG} (installed at ${base}) to register its daemon again.`,
      },
    ]);
  });
});
