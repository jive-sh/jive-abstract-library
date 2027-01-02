"use strict";
// Its literals deliberately repeat the library's constants (src/internal/common/constants.ts and
// src/internal/public/cli/parse.ts), so this shipped file stays plain, readable JS with nothing generated into it. The
// test "the library's daemon listing finds the daemon postinstall.cjs registered, with its log where the library
// expects" (postinstall.test.ts) catches any disagreement.
/**
 * The install step of every package built with jive-abstract-library that has commands or daemons. The builder copies
 * this file unchanged to the root of each such package; the package's postinstall script runs it, and each command's
 * launcher requires it to do the same on its first run, because Bun skips postinstall for a package it does not trust.
 *
 * Nothing in it is filled in per package. It reads its own package's package.json at run time: "name", the commands in
 * "bin", the platform packages in "optionalDependencies", and "jive", which the builder adds for what package.json has
 * no field for (the daemons, and the commands that set up Tab completion).
 *
 * CommonJS, not an ES module: Node 14 and 16 refuse to load an extensionless ES module in a "type": "module" package
 * (ERR_UNKNOWN_FILE_EXTENSION; Node 18.20 accepts it), and the launchers are extensionless. A package.json beside them
 * marks their directory "commonjs" and this file ends in .cjs, so both load the same way on every Node and on Bun.
 *
 * Effect isn't there to run on, so what may be absent is written in plain JavaScript: a default for a key package.json may
 * leave out, an empty list, or an object whose first field says which case it is. Nothing here is null or undefined.
 *
 * Everything it prints goes to stderr, never stdout: a command's first run (`bun x`, which skips postinstall) runs it in
 * front of the command, and whoever started the command may be parsing that command's stdout.
 */
const { spawnSync } = require("child_process");
const {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} = require("fs");
const { createHash } = require("crypto");
const { homedir, userInfo } = require("os");
const { basename, delimiter, dirname, join, relative } = require("path");

/**
 * What package.json's "bin" names, so what a package manager links to and people start: a launcher per command
 * (command-launcher.cjs). Setting up on macOS and Linux changes only how it begins, from NODE_START to SHELL_START.
 */
const COMMANDS_DIR = "commands";
/**
 * The program under each command's name. A running program finds its package and the package's other commands by this
 * folder. As published it holds launchers too, for whoever starts a command here by its path before the package is set
 * up; on macOS and Linux hard links to the program replace them.
 */
const BIN_DIR = "bin";
/** In BIN_DIR: there once a first run has begun registering daemons and setting up Tab completion, so no other does it too. */
const FIRST_RUN_FILE = ".first-run";
/** The errors of a user who may not write the package's folder. */
const NOT_WRITABLE = ["EACCES", "EPERM", "EROFS"];
/**
 * How a launcher begins as published. It can't begin with SHELL_START from the start: npm and Bun make what starts a
 * command on Windows from this line, and run the program it names, so it has to name Node.js.
 */
const NODE_START = "#!/usr/bin/env node\n";
/**
 * How a launcher begins once the package is set up: the shell follows the links to it, and the command's program takes the
 * shell's place. An installed command is a standalone program: it needs no Node.js, and nothing stays in front of it.
 *
 * The system opens a script twice: to read which program runs it, then again when that program reads it. A start that
 * found NODE_START can therefore have Node.js read the file with these lines, so they are a comment to Node.js, and the
 * launcher after them works as before. The one thing they must not hold is the end of a comment, hence the quotes in
 * `##*"/"`. The shell gets past `exec` only where the program is missing, and then Node.js puts it back.
 */
const SHELL_START = [
  "#!/bin/sh",
  '":" /*',
  "_jive_command=$0",
  'while [ -h "$_jive_command" ]; do',
  '  _jive_link=$(readlink "$_jive_command")',
  "  case $_jive_link in /*) _jive_command=$_jive_link ;; *) _jive_command=${_jive_command%/*}/$_jive_link ;; esac",
  "done",
  `_jive_program=\${_jive_command%/${COMMANDS_DIR}/*}/${BIN_DIR}/\${_jive_command##*"/"}`,
  '[ -x "$_jive_program" ] && exec "$_jive_program" "$@"',
  'exec node "$0" "$@"',
  "*/",
  "",
].join("\n");
/** The real program in each platform package, holding every command and daemon; it runs the one its own name says. */
const MULTI_CALL_BINARY = "multi-call-binary";
const WINDOWS_EXECUTABLE_SUFFIX = ".exe";
/** On Windows, beside the commands: the platform package version they were copied from. */
const INSTALLED_JSON = "installed.json";

/**
 * Prefix every daemon registration carries, on every platform: the record file name, the launchd label, the systemd unit
 * and the scheduled task all start with this same string. Windows also scopes task names to the home directory.
 *
 * It exists so Jive's own registrations are identifiable without the registry, which is the recovery path for exactly
 * the orphaned-unit problem the registry is there to prevent, and so a command that lists daemons and their statuses
 * has one thing to look for rather than three per-platform conventions.
 */
const DAEMON_ID_PREFIX = "jive-daemon";
/** Directory under the user's home where every Jive daemon's registration record and log live. */
const DAEMON_HOME_DIR = ".jive";
const DAEMON_REGISTRY_SUBDIR = "daemons";
const DAEMON_LOG_SUBDIR = "logs";
/** Maximum size of a daemon's active log file before copy-truncate rotation (10 MiB). */
const DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Number of rotated generations kept beside `<id>.log` (`<id>.log.1` .. `<id>.log.N`). */
const DAEMON_LOG_MAX_FILES = 3;
const LOG_ROTATE_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_LOG_MODE = 0o644;

/**
 * Tells this script to link the commands and stop, leaving daemons unregistered.
 *
 * An argument rather than an environment variable: this is one caller telling one callee about one invocation, and an
 * ambient variable would be inherited by everything either of them spawns.
 */
const REPAIR_ONLY_FLAG = "--repair-only";

/*
 * Hidden flags of a command built with the library's Cli, never offered by Tab or listed by --help: what shells,
 * launchers and builds call a command with. Together they are the completion protocol (COMPLETION_PROTOCOL in
 * public/cli/parse.ts). A launcher leaves Tab completion alone when the first argument is one of them.
 */
/** What a shell's Tab completion calls the command with, followed by the words typed so far. */
const COMPGEN_FLAG = "--compgen";
/** Followed by a shell's name: prints the script that registers Tab completion, which the startup line evaluates. */
const COMPLETION_SCRIPT_FLAG = "--completion";
/** Prints the completion protocol's version: how a build, or another copy of the command, learns this one speaks it. */
const COMPLETION_PROTOCOL_FLAG = "--completion-protocol";
const SET_UP_COMPLETION_FLAG = "--setup-completion";
const REMOVE_COMPLETION_FLAG = "--remove-completion";
/** What this script runs each completion command with after an install or upgrade: set up Tab completion if the user's shell lacks it. */
const SET_UP_MISSING_COMPLETION_FLAG = "--setup-completion-if-missing";
const COMPLETION_FLAGS = [
  COMPGEN_FLAG,
  COMPLETION_SCRIPT_FLAG,
  COMPLETION_PROTOCOL_FLAG,
  SET_UP_COMPLETION_FLAG,
  REMOVE_COMPLETION_FLAG,
  SET_UP_MISSING_COMPLETION_FLAG,
];

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** What went wrong, from whatever a call threw. */
function reasonOf(thrown) {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

/** An environment variable's value, or `fallback` when it is unset or empty. */
function environmentOr(name, fallback) {
  return name in process.env && process.env[name] !== "" ? process.env[name] : fallback;
}

/** A value as a JSON file holds it: indented by two spaces, ending in a newline. */
function jsonFileText(value) {
  return `${JSON.stringify(value, (_key, held) => held, 2)}\n`;
}

function readPackage(packageDir) {
  const manifestPath = join(packageDir, "package.json");
  try {
    return packageAt(packageDir);
  } catch (error) {
    return fail(`Cannot read ${manifestPath}: ${reasonOf(error)}`);
  }
}

/**
 * The package at `packageDir`, from its package.json: its name, its commands in "bin" order, its platform packages, and
 * the daemons and completion commands the builder put in its "jive" field.
 */
function packageAt(packageDir) {
  const { name, bin, optionalDependencies, jive } = {
    bin: {},
    optionalDependencies: {},
    jive: {},
    ...JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")),
  };
  const { daemons, completionCommands } = { daemons: [], completionCommands: [], ...jive };
  return { packageDir, name, commands: Object.keys(bin), platformPackages: Object.keys(optionalDependencies), daemons, completionCommands };
}

/** Where the package manager put a platform package's manifest: one path, or none when it isn't installed. */
function platformManifestPaths(pkg, platformPackage) {
  try {
    return [require.resolve(`${platformPackage}/package.json`, { paths: [pkg.packageDir] })];
  } catch (error) {
    // Every platform's package but this machine's isn't there. Node also fails here on a package.json it can't parse.
    if (error.code !== "MODULE_NOT_FOUND") console.error(`Leaving out ${platformPackage}: ${reasonOf(error)}`);
    return [];
  }
}

/** The platform package as a list of one, or an empty list when it isn't installed or its manifest doesn't describe one. */
function installedPlatformPackage(pkg, platformPackage) {
  return platformManifestPaths(pkg, platformPackage).flatMap((manifestPath) => {
    try {
      const { os, cpu, version } = JSON.parse(readFileSync(manifestPath, "utf-8"));
      if (!Array.isArray(os) || !Array.isArray(cpu)) return [];
      const binaryFile = os.includes("win32") ? `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}` : MULTI_CALL_BINARY;
      return [{ name: platformPackage, os, cpu, binaryPath: join(dirname(manifestPath), binaryFile), version }];
    } catch (error) {
      console.error(`Leaving out ${platformPackage}: cannot read ${manifestPath}: ${reasonOf(error)}`);
      return [];
    }
  });
}

/**
 * The base package has one optional dependency per platform, each holding that platform's build of every command. The
 * package manager installs the one whose "os" and "cpu" match the machine, so this uses whichever is installed rather
 * than deciding the platform again. Asking again can disagree with the package manager: on an Apple Silicon Mac, bun
 * (native) installs darwin-arm64, while an Intel build of Node running under Rosetta reports process.arch "x64".
 * @returns the path to the platform binary and the exact version of the platform package.
 */
function currentPlatformPackage(pkg) {
  const installed = pkg.platformPackages.flatMap((name) => installedPlatformPackage(pkg, name));
  // More than one is installed only when the package manager was told to (npm's --cpu and --os flags).
  const matching =
    installed.length === 1
      ? installed
      : installed.filter((platformPackage) => platformPackage.os.includes(process.platform) && platformPackage.cpu.includes(process.arch));
  if (matching.length > 0) return matching[0];

  return fail(
    installed.length === 0
      ? `None of ${pkg.name}'s platform packages is installed (${pkg.platformPackages.join(", ")}). Reinstall ${pkg.name}.`
      : `Several of ${pkg.name}'s platform packages are installed (${installed.map((p) => p.name).join(", ")}) and none matches ${process.platform}-${process.arch}. Reinstall ${pkg.name}.`,
  );
}

/** The real program a command runs: on macOS and Linux its file in bin/, once linked; on Windows the .exe beside that. */
function commandTarget(input) {
  const suffix = process.platform === "win32" ? WINDOWS_EXECUTABLE_SUFFIX : "";
  return join(input.packageDir, BIN_DIR, `${input.command}${suffix}`);
}

function installedJsonPath(packageDir) {
  return join(packageDir, BIN_DIR, INSTALLED_JSON);
}

/**
 * Whether the Windows commands are copies of the installed platform package's version. A launcher on Windows runs every
 * time, since Windows runs a command through its .cmd shim rather than the file in bin/, so it sets up again only when
 * this says the commands are stale: after an install or upgrade the package manager skipped this script for. They are also
 * stale when installed.json is missing or can't be read, and setting up again writes it anew.
 */
function commandsAreCurrent(pkg, platformPackage) {
  if (process.platform !== "win32") return false;
  if (!pkg.commands.every((command) => existsSync(commandTarget({ packageDir: pkg.packageDir, command })))) return false;

  try {
    const installed = JSON.parse(readFileSync(installedJsonPath(pkg.packageDir), "utf-8"));
    return installed.version === platformPackage.version;
  } catch {
    return false;
  }
}

function temporaryPath(targetPath) {
  return `${targetPath}.${process.pid}.${Date.now()}.tmp${process.platform === "win32" ? WINDOWS_EXECUTABLE_SUFFIX : ""}`;
}

/**
 * Puts the executable that `write` makes at `targetPath`, whole, in one step: whoever opens it at any moment finds the
 * file that was there or the new one. On Windows, which can't replace a file that is open, the old one goes first.
 */
function replaceExecutable(targetPath, write) {
  const tempPath = temporaryPath(targetPath);
  rmSync(tempPath, { force: true });

  try {
    write(tempPath);
    chmodSync(tempPath, 0o755);
    if (process.platform === "win32") rmSync(targetPath, { force: true });
    renameSync(tempPath, targetPath);
  } finally {
    // Still there after renaming one link to the program over another, which does nothing.
    rmSync(tempPath, { force: true });
  }
}

function linkOrCopyFirstExecutable(sourcePath, targetPath) {
  mkdirSync(dirname(targetPath), { recursive: true });
  replaceExecutable(targetPath, (tempPath) => {
    try {
      linkSync(sourcePath, tempPath);
    } catch {
      // The platform package may be on another file system, or on one with no hard links. A copy that fails says why.
      copyFileSync(sourcePath, tempPath);
    }
  });
}

function hardLinkCommandTarget(sourcePath, targetPath) {
  if (sourcePath === targetPath) return;
  replaceExecutable(targetPath, (tempPath) => linkSync(sourcePath, tempPath));
}

/** Has a launcher begin with SHELL_START, unless it does already. */
function startThroughShell(launcherPath) {
  const text = readFileSync(launcherPath, "utf-8");
  if (!text.startsWith(NODE_START)) return;
  replaceExecutable(launcherPath, (tempPath) => writeFileSync(tempPath, `${SHELL_START}${text.slice(NODE_START.length)}`));
}

/**
 * Points every command at the installed platform package's program: on macOS and Linux each launcher in bin/ is replaced
 * by a hard link to it, which the shell then starts from commands/; on Windows a .exe beside each launcher in bin/, with
 * installed.json recording the version, unless the commands are already that version's. On macOS and Linux any number of
 * runs may do this at once, and one that is stopped halfway leaves commands that work. Returns whether it linked them.
 */
function linkCommands(pkg) {
  const platformPackage = currentPlatformPackage(pkg);
  if (commandsAreCurrent(pkg, platformPackage)) return false;

  const firstTargetPath = commandTarget({ packageDir: pkg.packageDir, command: pkg.commands[0] });
  linkOrCopyFirstExecutable(platformPackage.binaryPath, firstTargetPath);

  for (const command of pkg.commands.slice(1)) {
    hardLinkCommandTarget(firstTargetPath, commandTarget({ packageDir: pkg.packageDir, command }));
  }

  if (process.platform === "win32") {
    writeFileSync(installedJsonPath(pkg.packageDir), jsonFileText({ version: platformPackage.version }));
  } else {
    // Last, once every program is there for the shell to start.
    for (const command of pkg.commands) startThroughShell(join(pkg.packageDir, COMMANDS_DIR, command));
  }
  return true;
}

/* ------------------------------------------------------------------ Tab completion ---------- */

/**
 * Asks each command built with Cli to set up Tab completion if the user's shell lacks it. The command decides everything
 * (which shell, which file, whether this copy is the one the user's PATH runs, whether it was turned off) and says on
 * stderr what it set up; its stdout is dropped, since the caller of the command the user typed may be reading this
 * process's stdout.
 */
function setUpMissingCompletion(pkg) {
  for (const command of pkg.completionCommands) {
    const result = spawnSync(commandTarget({ packageDir: pkg.packageDir, command }), [SET_UP_MISSING_COMPLETION_FLAG], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    if (result.error instanceof Error) console.error(`Could not check Tab completion for ${command}: ${result.error.message}`);
  }
}

/* ------------------------------------------------------------------ daemon registration ---------- */

/**
 * Registering a package's daemons with the operating system so they start at login.
 *
 * As the user, not system-wide: a daemon here acts for one user, with access to that user's keychain, SSH agent and home
 * directory, and a system-wide service would have none of those. On macOS and Windows it starts at login; on Linux at
 * boot, because the user is made to linger (registerSystemd). On Windows that is a scheduled task rather than a service
 * for the same reason: a service runs in session 0, isolated from the desktop the user is actually logged into.
 *
 * This runs here, in plain JavaScript, because it has to run on a machine that has only just received the package. The
 * daemon binary cannot register itself: nothing has started it yet.
 */

function jiveHome(home = homedir()) {
  return join(home, DAEMON_HOME_DIR);
}

function registryDir(home = homedir()) {
  return join(jiveHome(home), DAEMON_REGISTRY_SUBDIR);
}

function logDir(home = homedir()) {
  return join(jiveHome(home), DAEMON_LOG_SUBDIR);
}

function recordPath(id, home = homedir()) {
  return join(registryDir(home), `${id}.json`);
}

/**
 * The tree this copy of the package was installed into, which is where its daemons should work.
 *
 * Derived from the path rather than from INIT_CWD, which npm sets and Bun does not, and which answers the wrong question
 * anyway: where the install was *typed*, not what it installed into. Walking out of the enclosing node_modules answers
 * it for a project install and a global one alike, and a package with no node_modules above it (one built and installed
 * in place) is its own root.
 */
function installRoot(pkg) {
  let dir = pkg.packageDir;
  while (true) {
    if (basename(dir) === "node_modules") return dirname(dir);
    const parent = dirname(dir);
    if (parent === dir) return pkg.packageDir;
    dir = parent;
  }
}

/** One id segment: dots separate segments, so a dot inside a name cannot be left as one. */
function idSegment(value) {
  return value.replace(/[^A-Za-z0-9-]+/g, "-");
}

/**
 * Scope and name get a segment each, and an unscoped package gets "_" where its scope would be.
 *
 * Joining them with a dash instead would not be reversible: `@ozyman42/ozy-cli` and a package actually named
 * `ozyman42-ozy-cli` would produce the same text. "_" is safe as the marker because npm forbids a scope or name from
 * starting with it, so no real scope can collide with it.
 */
function packageSegments(packageName) {
  if (!packageName.startsWith("@")) return ["_", idSegment(packageName)];
  const separator = packageName.indexOf("/");
  return [idSegment(packageName.slice(1, separator)), idSegment(packageName.slice(separator + 1))];
}

/**
 * The id a registration is replaced at: the package's name, the daemon's name, and a digest of the directory this copy
 * of the package was installed into.
 *
 * **Where the package is installed is what decides how many of its daemons exist.** Reinstalling or upgrading the same
 * copy keeps the id, so the registration is replaced; a second copy installed somewhere else gets its own id, so each
 * project that installs its own copy gets its own daemon and a globally installed copy gets exactly one.
 *
 * An earlier version had each daemon declare `local` or `global` in the manifest instead. That was a second source of
 * truth that contradicted the real one: a `global` daemon installed into two projects registered once, pointing at
 * whichever installed last, so uninstalling the second took the first project's daemon away, the very failure `local`
 * existed to prevent.
 */
function daemonId(pkg, name) {
  const [scope, packageName] = packageSegments(pkg.name);
  const installDigest = createHash("sha256").update(pkg.packageDir).digest("hex").slice(0, 10);
  return `${DAEMON_ID_PREFIX}.${scope}.${packageName}.${idSegment(name)}.${installDigest}`;
}

function run(argv, allowFailure) {
  const [command, ...args] = argv;
  const result = spawnSync(command, args, { stdio: ["ignore", "ignore", "pipe"] });
  const neverRan = result.error instanceof Error;
  if (neverRan || result.status !== 0) {
    if (!allowFailure) {
      const detail = neverRan ? result.error.message : String(result.stderr).trim();
      console.error(`  ${argv.join(" ")} failed: ${detail}`);
    }
    return false;
  }
  return true;
}

function xmlEscape(value) {
  return String(value).split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;");
}

/**
 * launchd. KeepAlive on SuccessfulExit=false restarts a daemon that crashes but respects one that exits zero, which is
 * how a daemon that has removed its own registration stays stopped.
 */
function registerLaunchd(input) {
  const { id, executable, workingDirectory, logPath } = input;
  // The id verbatim, rather than a reverse-DNS label: one string names this daemon on every platform.
  const label = id;
  const agentsDir = join(homedir(), "Library", "LaunchAgents");
  const plistPath = join(agentsDir, `${label}.plist`);
  const domain = `gui/${process.getuid()}`;
  const serviceTarget = `${domain}/${label}`;
  const unregister = ["launchctl", "bootout", serviceTarget];

  const contents = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xmlEscape(label)}</string>`,
    `  <key>ProgramArguments</key><array><string>${xmlEscape(executable)}</string></array>`,
    `  <key>WorkingDirectory</key><string>${xmlEscape(workingDirectory)}</string>`,
    "  <key>RunAtLoad</key><true/>",
    "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    `  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>`,
    "  <key>ProcessType</key><string>Background</string>",
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

  const start = () => {
    // Booting out first: bootstrap refuses a label that is already loaded, and a reinstall is the common case. bootout
    // returns before launchd has finished stopping a daemon that is running, and bootstrap is refused until it has
    // ("Bootstrap failed: 5"), so a reinstall over a live daemon left it stopped until the next login. Retry for a few
    // seconds; only the last failure is reported.
    run(unregister, true);
    const attempts = 20;
    let started = false;
    for (let attempt = 1; attempt <= attempts && !started; attempt++) {
      if (attempt > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      started = run(["launchctl", "bootstrap", domain, plistPath], attempt < attempts);
    }
    return started;
  };
  // kickstart without -k starts the daemon if it is not running and leaves a running one alone.
  const keepRunning = () => (run(["launchctl", "print", serviceTarget], true) && run(["launchctl", "kickstart", serviceTarget], true)) || start();
  return { kind: "launchd", unit: label, unitFile: { path: plistPath, contents }, files: [plistPath], unregister, start, keepRunning };
}

/**
 * systemd user units. `--user` rather than system units, for the same reason launchd gets a LaunchAgent.
 *
 * A user's systemd manager, and every unit in it, stops when their last session ends and starts again at their next
 * login, unless the user lingers. On a server nobody stays logged in to, the daemons would be down most of the time, so
 * the user is made to linger, which starts their manager at boot. systemd lets every user set their own (polkit's
 * org.freedesktop.login1.set-self-linger), with no password. Removing a registration leaves lingering on: something
 * else of the user's may rely on it, and it costs only their manager running.
 */
function registerSystemd(input) {
  const { id, name, packageName, executable, workingDirectory, logPath } = input;
  const unit = `${id}.service`;
  const unitDir = join(environmentOr("XDG_CONFIG_HOME", join(homedir(), ".config")), "systemd", "user");
  const unitPath = join(unitDir, unit);
  const unregister = ["systemctl", "--user", "disable", "--now", unit];

  const contents = [
    "[Unit]",
    `Description=Jive daemon ${name} for ${packageName}`,
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${executable}`,
    `WorkingDirectory=${workingDirectory}`,
    "Restart=on-failure",
    "RestartSec=5",
    `StandardOutput=append:${logPath}`,
    `StandardError=append:${logPath}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");

  const start = () => {
    // Starting a signing session must not change whether this user's services outlive a login.
    if (input.installing && !run(["loginctl", "enable-linger", "--no-ask-password"], false)) {
      console.error(`  ${unit} stops whenever you have no session open; \`sudo loginctl enable-linger ${userInfo().username}\` keeps it running`);
    }
    run(["systemctl", "--user", "daemon-reload"], false);
    // Restart rather than `enable --now`, which leaves a running daemon on the executable it started from: after an
    // upgrade that is the old version, held open after its file was replaced.
    const action = input.installing ? "restart" : "start";
    return run(["systemctl", "--user", "enable", unit], false) && run(["systemctl", "--user", action, unit], false);
  };
  // start, unlike restart, leaves a running daemon alone.
  const keepRunning = () => (run(["systemctl", "--user", "enable", unit], true) && run(["systemctl", "--user", "start", unit], true)) || start();
  return { kind: "systemd", unit, unitFile: { path: unitPath, contents }, files: [unitPath], unregister, start, keepRunning };
}

function windowsTaskName(id, home = homedir()) {
  const owner = createHash("sha256").update(home).digest("hex").slice(0, 10);
  return `${id}.${owner}`;
}

function isLegacyWindowsTask(record) {
  return record.kind === "scheduled-task" && typeof record.id === "string" && record.unit === record.id;
}

function isScopedWindowsTask(record, id, home = homedir()) {
  const unit = windowsTaskName(id, home);
  const same = (actual, expected) => Array.isArray(actual) && actual.length === expected.length && expected.every((value, index) => actual[index] === value);
  return (
    record.id === id &&
    record.kind === "scheduled-task" &&
    record.unit === unit &&
    record.logPath === join(logDir(home), `${id}.log`) &&
    same(record.files, [join(registryDir(home), `${unit}.cmd`), recordPath(id, home)]) &&
    same(record.unregister, ["schtasks", "/Delete", "/F", "/TN", unit])
  );
}

function windowsEntry(path) {
  try {
    const info = lstatSync(path);
    return info.isFile() && info.nlink === 1 ? "file" : "uncertain";
  } catch (error) {
    return error.code === "ENOENT" ? "missing" : "uncertain";
  }
}

function windowsShimState({ id, name, pkg, previous, registration, executable, workingDirectory }) {
  const { unitFile } = registration;
  const record = windowsEntry(recordPath(id));
  const shim = windowsEntry(unitFile.path);
  if (previous.state === "read" && isLegacyWindowsTask(previous.record)) return "blocked";
  if (windowsEntry(join(registryDir(), `${id}.cmd`)) !== "missing") return "blocked";
  if (previous.state === "none") {
    if (record !== "missing") return "blocked";
  } else {
    if (previous.state !== "read" || record !== "file") return "blocked";
    const saved = previous.record;
    if (
      !isScopedWindowsTask(saved, id) ||
      saved.name !== name ||
      saved.packageName !== pkg.name ||
      saved.packageDir !== pkg.packageDir ||
      saved.workingDirectory !== workingDirectory ||
      saved.executable !== executable ||
      typeof saved.executableDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(saved.executableDigest)
    )
      return "blocked";
  }

  if (shim === "missing") return "create";
  // An interrupted first install may have written its complete scoped shim before its record.
  if (shim === "file" && fileHolds(unitFile.path, unitFile.contents)) return "reuse";
  return "blocked";
}

// A missing or corrupt JSON record does not prove that Windows stopped using its command file.
function windowsShimIds(entries) {
  const ids = [];
  for (const entry of entries) {
    if (!entry.toLowerCase().endsWith(".cmd")) continue;
    const stem = entry.slice(0, -4);
    ids.push(stem);
    if (/\.[0-9a-f]{10}\.[0-9a-f]{10}$/i.test(stem)) ids.push(stem.slice(0, -11));
  }
  return ids;
}

/**
 * Windows Task Scheduler, through a .cmd shim.
 *
 * The shim exists because schtasks can set neither a working directory nor environment variables, and it also supplies
 * the restart-on-crash behaviour the other two platforms get from their service manager: an ONLOGON task starts its
 * program once and does not watch it. The loop mirrors launchd's KeepAlive, so a daemon that exits zero after removing
 * itself is not restarted.
 */
function registerScheduledTask(input) {
  const { id, executable, workingDirectory, logPath } = input;
  const taskName = windowsTaskName(id);
  const shimPath = join(registryDir(), `${taskName}.cmd`);
  const unregister = ["schtasks", "/Delete", "/F", "/TN", taskName];

  const contents = [
    "@echo off",
    `cd /d "${workingDirectory}"`,
    ":jive_loop",
    `"${executable}" >> "${logPath}" 2>&1`,
    "if %ERRORLEVEL% EQU 0 goto :eof",
    "timeout /t 5 /nobreak > nul",
    "goto jive_loop",
    "",
  ].join("\r\n");

  // An ONLOGON task waits for the next login, so it is also run now, as launchd and systemd start theirs.
  const start = () =>
    run(["schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", taskName, "/TR", `"${shimPath}"`, "/RL", "LIMITED"], false) &&
    run(["schtasks", "/Run", "/TN", taskName], false);
  // A task schtasks creates ignores /Run while an instance of it is running.
  const keepRunning = () => (run(["schtasks", "/Query", "/TN", taskName], true) && run(["schtasks", "/Run", "/TN", taskName], true)) || start();
  return { kind: "scheduled-task", unit: taskName, unitFile: { path: shimPath, contents }, files: [shimPath], unregister, start, keepRunning };
}

const DAEMON_REGISTRARS = {
  darwin: registerLaunchd,
  linux: registerSystemd,
  win32: registerScheduledTask,
};

/** A daemon's record: `{ state: "none" }`, `{ state: "unreadable", reason }` or `{ state: "read", record }`. */
function readRecord(path) {
  if (!existsSync(path)) return { state: "none" };
  try {
    return { state: "read", record: { files: [], unregister: [], ...JSON.parse(readFileSync(path, "utf-8")) } };
  } catch (error) {
    return { state: "unreadable", reason: reasonOf(error) };
  }
}

/** Whether a file is there and holds exactly this text. One that can't be read doesn't: writing it says what is wrong. */
function fileHolds(path, text) {
  try {
    return readFileSync(path, "utf-8") === text;
  } catch {
    return false;
  }
}

/** SHA-256 of a file's content, read a megabyte at a time: a compiled daemon is tens of megabytes. */
function contentDigest(path) {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(1024 * 1024);
  const fd = openSync(path, "r");
  try {
    for (let bytesRead = readSync(fd, buffer); bytesRead > 0; bytesRead = readSync(fd, buffer)) hash.update(buffer.subarray(0, bytesRead));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** A client can start the currently installed file without hashing the whole binary on every signature. */
function registrationMatches({ previous, registration, executable }) {
  return (
    previous.state === "read" &&
    previous.record.kind === registration.kind &&
    previous.record.unit === registration.unit &&
    previous.record.executable === executable &&
    typeof previous.record.executableDigest === "string" &&
    fileHolds(registration.unitFile.path, registration.unitFile.contents)
  );
}

/** Parses the positive generation number of a rotated log sibling (`<base>.1`, `<base>.2`, ...). */
function rotatedGeneration(fileName, baseLogName) {
  const prefix = `${baseLogName}.`;
  if (!fileName.startsWith(prefix)) return { matched: false };
  const suffix = fileName.slice(prefix.length);
  if (!/^[1-9]\d*$/.test(suffix)) return { matched: false };
  return { matched: true, generation: Number(suffix) };
}

/** Copies the last `bytesToCopy` bytes of `logPath` into `tempPath` in fixed-size chunks. */
function copyLogTail(input) {
  const { logPath, tempPath, startOffset, bytesToCopy, mode } = input;
  const srcFd = openSync(logPath, "r");
  try {
    const dstFd = openSync(tempPath, "w", mode);
    try {
      const buffer = Buffer.alloc(Math.min(LOG_ROTATE_CHUNK_BYTES, Math.max(1, bytesToCopy)));
      let position = startOffset;
      let remaining = bytesToCopy;
      while (remaining > 0) {
        const toRead = Math.min(buffer.length, remaining);
        const bytesRead = readSync(srcFd, buffer, 0, toRead, position);
        if (bytesRead <= 0) break;
        let written = 0;
        while (written < bytesRead) {
          written += writeSync(dstFd, buffer, written, bytesRead - written);
        }
        position += bytesRead;
        remaining -= bytesRead;
      }
    } finally {
      closeSync(dstFd);
    }
  } finally {
    closeSync(srcFd);
  }
  try {
    chmodSync(tempPath, mode);
  } catch {
    // Windows and some filesystems do not support POSIX mode bits.
  }
}

/**
 * Rotates a daemon log file in place (copy-truncate) when its size reaches `maxBytes`, keeping up to `maxFiles`
 * rotated generations (`<logPath>.1` .. `<logPath>.<maxFiles>`). Non-fatal: a failure is reported and never stops
 * installation or daemon startup.
 */
function rotateLogFile(input) {
  const { logPath, maxBytes, maxFiles } = input;
  if (maxBytes <= 0 || !existsSync(logPath)) return false;

  try {
    const stats = statSync(logPath);
    if (!stats.isFile() || stats.size < maxBytes) return false;

    const dir = dirname(logPath);
    const base = basename(logPath);
    const keepCount = Math.max(0, Math.floor(maxFiles));
    const mode = stats.mode & 0o777 || DEFAULT_LOG_MODE;

    for (const entry of readdirSync(dir)) {
      const parsed = rotatedGeneration(entry, base);
      if (parsed.matched && parsed.generation >= keepCount) {
        rmSync(join(dir, entry), { force: true });
      }
    }

    if (keepCount === 0) {
      truncateSync(logPath, 0);
      return true;
    }

    const startOffset = stats.size > maxBytes ? stats.size - maxBytes : 0;
    const bytesToCopy = stats.size - startOffset;
    const tempPath = `${logPath}.1.${process.pid}.${Date.now()}.tmp`;
    rmSync(tempPath, { force: true });

    try {
      copyLogTail({ logPath, tempPath, startOffset, bytesToCopy, mode });
      for (let generation = keepCount - 1; generation >= 1; generation -= 1) {
        const from = `${logPath}.${generation}`;
        if (!existsSync(from)) continue;
        const to = `${logPath}.${generation + 1}`;
        rmSync(to, { force: true });
        renameSync(from, to);
      }
      const firstBackup = `${logPath}.1`;
      rmSync(firstBackup, { force: true });
      renameSync(tempPath, firstBackup);
      truncateSync(logPath, 0);
    } finally {
      rmSync(tempPath, { force: true });
    }
    return true;
  } catch (error) {
    console.error(`  Could not rotate daemon log ${logPath}: ${reasonOf(error)}`);
    return false;
  }
}

/** Removes a daemon's canonical log file and every rotated generation (`<logPath>.<n>`), non-fatally. */
function removeDaemonLogs(record) {
  const logPath =
    typeof record.logPath === "string" && record.logPath !== ""
      ? record.logPath
      : typeof record.id === "string" && record.id !== ""
        ? join(logDir(), `${record.id}.log`)
        : "";
  if (logPath === "") return;

  const dir = dirname(logPath);
  const base = basename(logPath);
  const targets = [logPath];
  if (existsSync(dir)) {
    try {
      for (const entry of readdirSync(dir)) {
        if (rotatedGeneration(entry, base).matched) targets.push(join(dir, entry));
      }
    } catch (error) {
      console.error(`  Could not list rotated logs beside ${logPath}: ${reasonOf(error)}`);
    }
  }
  for (const target of targets) {
    try {
      rmSync(target, { force: true });
    } catch (error) {
      console.error(`  Could not remove daemon log ${target}: ${reasonOf(error)}`);
    }
  }
}

// A registration written before a failed /Create can name another user's task.
// The compiled daemon uses this same check before deleting its own files.
function canRemoveRegistration(record, platform = process.platform, home = homedir()) {
  if (platform !== "win32") return record.kind !== "scheduled-task";
  if (isLegacyWindowsTask(record)) return false;
  if (typeof record.packageName !== "string" || typeof record.packageDir !== "string" || typeof record.name !== "string") return false;
  const id = daemonId({ name: record.packageName, packageDir: record.packageDir }, record.name);
  return isScopedWindowsTask(record, id, home);
}

function removeRegistration(record, reason) {
  console.error(`Removing daemon ${record.id} (${reason})`);
  if (record.unregister.length > 0) {
    run(record.unregister, false);
  }
  for (const file of record.files) {
    rmSync(file, { force: true });
  }
  removeDaemonLogs(record);
}

/**
 * Drops this package's registrations that should no longer exist.
 *
 * Three cases, all of which would otherwise leave the operating system starting a missing or unwanted executable at
 * every login: a daemon this version of the package no longer has, a copy of the package whose directory is gone, and a
 * registration of this very copy under an id we no longer use, which is what makes a change to the id scheme replace
 * its registrations instead of doubling them.
 *
 * Only this package's own registrations are considered, by name, so another package's daemon is never touched; and only
 * this copy's, except where the copy itself has been deleted.
 */
function pruneRemovedDaemons(pkg, currentIds) {
  for (const entry of registeredFiles().entries) {
    if (!entry.endsWith(".json")) continue;
    const path = join(registryDir(), entry);
    const read = readRecord(path);
    // A record that can't be read names no package, so it can't be told to be this one's; the library's listing reports it.
    if (read.state !== "read" || read.record.packageName !== pkg.name) continue;

    const verdict = pruning(pkg, currentIds, read.record);
    if (!verdict.remove) continue;
    if (!canRemoveRegistration(read.record) || (read.record.kind === "scheduled-task" && path !== recordPath(read.record.id))) {
      console.error(`Keeping ${path}. Verify the scheduled task's account and command in Task Scheduler before removing it.`);
      continue;
    }

    removeRegistration(read.record, verdict.reason);
    rmSync(path, { force: true });
  }
}

/**
 * Removes orphaned log files in `~/.jive/logs/` belonging to this package whose daemon id has no registration record
 * (such as stale logs left behind by an older installer before log cleanup existed), leaving active registrations' logs,
 * other packages' logs, and unrelated files untouched.
 */
function pruneStaleLogsForPackage(pkg, currentIds) {
  const logsDirectory = logDir();
  if (!existsSync(logsDirectory)) return;

  const registered = registeredFiles();
  if (!registered.readable) return;

  const activeIds = new Set(currentIds);
  if (process.platform === "win32") {
    for (const id of windowsShimIds(registered.entries)) activeIds.add(id);
  }
  for (const entry of registered.entries) {
    if (entry.endsWith(".json")) activeIds.add(entry.slice(0, -".json".length));
  }

  const [scope, packageName] = packageSegments(pkg.name);
  const prefix = `${DAEMON_ID_PREFIX}.${scope}.${packageName}.`;
  let logEntries;
  try {
    logEntries = readdirSync(logsDirectory);
  } catch (error) {
    console.error(`  Could not list ${logsDirectory} to clean stale logs: ${reasonOf(error)}`);
    return;
  }

  for (const entry of logEntries) {
    if (!entry.startsWith(prefix)) continue;
    const remainder = entry.slice(prefix.length);
    const suffixMatch = remainder.match(/^([A-Za-z0-9-]+\.[0-9a-f]{10})\.log(?:\.\d+)?$/);
    if (!suffixMatch) continue;

    const id = `${prefix}${suffixMatch[1]}`;
    if (activeIds.has(id)) continue;

    const fullPath = join(logsDirectory, entry);
    try {
      if (statSync(fullPath).isFile()) rmSync(fullPath, { force: true });
    } catch (error) {
      console.error(`  Could not remove stale daemon log ${fullPath}: ${reasonOf(error)}`);
    }
  }
}

/** Whether a registration of this package should no longer exist: `{ remove: false }` or `{ remove: true, reason }`. */
function pruning(pkg, currentIds, record) {
  if (!pkg.daemons.includes(record.name)) return { remove: true, reason: `no longer part of ${pkg.name}` };
  if (!existsSync(record.packageDir)) return { remove: true, reason: `${record.packageDir} is gone` };
  if (record.packageDir === pkg.packageDir && !currentIds.includes(record.id)) return { remove: true, reason: "superseded by a new id" };
  return { remove: false };
}

/** The files in the registry, none before the first daemon on this machine is registered. */
function registeredFiles() {
  if (!existsSync(registryDir())) return { readable: true, entries: [] };
  try {
    return { readable: true, entries: readdirSync(registryDir()) };
  } catch (error) {
    console.error(`Cannot list ${registryDir()}, so any daemon this install no longer has stays registered: ${reasonOf(error)}`);
    return { readable: false, entries: [] };
  }
}

function registerDaemons(pkg, repairOnly) {
  // Two reasons not to register. The caller asked for repair alone: the local deploy does, because its install exists so
  // the launcher can resolve a platform package, not because anyone chose to install that copy. Or this is a build
  // agent, which installs a package to run one command and is then discarded: registering something to start at a login
  // that will never happen is pure noise, and in a container it fails outright.
  const skip = repairOnly
    ? { skipped: true, why: `${REPAIR_ONLY_FLAG} was passed` }
    : environmentOr("CI", "") !== ""
      ? { skipped: true, why: "CI is set" }
      : { skipped: false };
  const names = skip.skipped ? [] : pkg.daemons;

  // Pruning first, and with no current ids when skipping: declining to run daemons here has to also take away any this
  // copy registered earlier, or one such install would leave them starting at every login forever. Before the early
  // return below, too: a version that drops its last daemon still has to take the previous version's registration away,
  // and the record carries everything undoing it needs.
  const currentIds = names.map((name) => daemonId(pkg, name));
  pruneRemovedDaemons(pkg, currentIds);
  pruneStaleLogsForPackage(pkg, currentIds);
  if (skip.skipped) {
    if (pkg.daemons.length > 0) console.error(`${skip.why}: not registering ${pkg.daemons.join(", ")}`);
    return;
  }
  if (names.length > 0) startDaemons({ pkg, names, installing: true });
}

/** A command may use the linked executable without permission to change its installation. */
function ensureDaemon({ packageDir, packageName, daemonName }) {
  if (environmentOr("CI", "") !== "") return false;
  const pkg = packageAt(packageDir);
  if (pkg.name !== packageName || !Array.isArray(pkg.daemons) || !pkg.daemons.includes(daemonName) || !pkg.commands.includes(daemonName)) return false;
  return startDaemons({ pkg, names: [daemonName], installing: false });
}

function startDaemons({ pkg, names, installing }) {
  if (!Object.keys(DAEMON_REGISTRARS).includes(process.platform)) {
    console.error(`No daemon support for ${process.platform}: ${names.join(", ")} will not start automatically`);
    return false;
  }
  const registrar = DAEMON_REGISTRARS[process.platform];

  mkdirSync(registryDir(), { recursive: true, mode: 0o700 });
  mkdirSync(logDir(), { recursive: true, mode: 0o700 });

  for (const name of names) {
    const id = daemonId(pkg, name);
    const path = recordPath(id);
    const previous = readRecord(path);
    const workingDirectory = installRoot(pkg);
    const executable = commandTarget({ packageDir: pkg.packageDir, command: name });
    const logPath = join(logDir(), `${id}.log`);
    const registration = registrar({ id, name, packageName: pkg.name, executable, workingDirectory, logPath, previous, installing });
    const shim = process.platform === "win32" ? windowsShimState({ id, name, pkg, previous, registration, executable, workingDirectory }) : "other";
    if (shim === "blocked") {
      if (!installing) return false;
      console.error(`Skipped ${id}. Verify the task account and action in Task Scheduler and inspect ${path} before retrying.`);
      continue;
    }
    const matches = registrationMatches({ previous, registration, executable });
    if (!installing && matches) return registration.keepRunning();
    const executableDigest = contentDigest(executable);

    // A package manager reruns this script on installs that have nothing to do with this package (bun reruns a trusted
    // folder dependency's postinstall on every later global install). Re-registering stops and starts the daemon, so
    // that happens only when what it would run has changed; otherwise the daemon is left as it is, and only started if
    // it is not running. The record is left as it is too, since it still describes the running daemon.
    if (matches && previous.record.executableDigest === executableDigest) {
      console.error(`Keeping daemon ${id} (${name} from ${pkg.name}): its unit file and executable are unchanged`);
      rotateLogFile({ logPath, maxBytes: DAEMON_LOG_MAX_BYTES, maxFiles: DAEMON_LOG_MAX_FILES });
      if (!registration.keepRunning()) {
        console.error(`  ${id} is registered but could not be started; it will start at your next login`);
      }
      continue;
    }

    if (installing) {
      if (previous.state === "unreadable") console.error(`Replacing ${path}, which could not be read: ${previous.reason}`);
      console.error(`${previous.state === "read" ? "Replacing existing" : "Creating"} daemon ${id}` + ` (${name} from ${pkg.name}) in ${workingDirectory}`);
    }

    rotateLogFile({ logPath, maxBytes: DAEMON_LOG_MAX_BYTES, maxFiles: DAEMON_LOG_MAX_FILES });

    // The unit file goes down first, then the record, whole, before the unit is loaded, because loading it starts the
    // daemon, and the first thing the daemon does is read this file to find out how it was registered. Whole, so an
    // install stopped at any point leaves either the previous record or this one, never one missing the kind and unit a
    // listing command asks the platform about.
    mkdirSync(dirname(registration.unitFile.path), { recursive: true });
    if (shim === "create") {
      try {
        writeFileSync(registration.unitFile.path, registration.unitFile.contents, { flag: "wx" });
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
        // Never take over an unfinished registration. The next invocation can verify the winner's files.
        if (!installing) return false;
        console.error(`Skipped ${id}. Another registration created ${registration.unitFile.path}. Check it before retrying.`);
        continue;
      }
    } else if (shim === "other") {
      writeFileSync(registration.unitFile.path, registration.unitFile.contents);
    }
    writeFileSync(
      path,
      jsonFileText({
        id,
        name,
        packageName: pkg.name,
        packageDir: pkg.packageDir,
        workingDirectory,
        executable,
        executableDigest,
        registeredAt: new Date().toISOString(),
        searchPath: [
          ...new Set(
            environmentOr("PATH", "")
              .split(delimiter)
              .filter((directory) => directory !== ""),
          ),
        ].join(delimiter),
        kind: registration.kind,
        unit: registration.unit,
        logPath,
        files: [...registration.files, path],
        unregister: registration.unregister,
      }),
    );

    if (!registration.start()) {
      if (!installing) return false;
      console.error(`  ${id} is registered but could not be started; it will start at your next login`);
    }
  }
  return true;
}

/**
 * The launcher supplies its real directory even through a package manager's link. A folder named dist/base alone
 * says nothing about who built it. The source package above the build must be the same Jive package.
 */
function isCheckoutBuild(pkg) {
  const root = dirname(dirname(pkg.packageDir));
  if (relative(join(root, "dist", "base"), pkg.packageDir) !== "") return false;
  const source = join(root, "package.json");
  try {
    const manifest = JSON.parse(readFileSync(source, "utf-8"));
    return manifest.name === pkg.name && "jive" in manifest;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    console.error(`Cannot read ${source}, leaving daemons unchanged: ${reasonOf(error)}`);
    return true;
  }
}

/** Whether this run is the package's first: the one that makes the file. */
function isFirstRun(packageDir) {
  try {
    closeSync(openSync(join(packageDir, BIN_DIR, FIRST_RUN_FILE), "wx"));
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

/**
 * On Windows the launcher runs every time, so only a repair needs setup. On macOS and Linux concurrent first runs
 * each need their command linked at once, but only one should register daemons or set up completion.
 */
function setUpForRun(input) {
  const { packageDir, command, setUpCompletion } = input;
  const pkg = readPackage(packageDir);
  try {
    if (!linkCommands(pkg)) return;
    if (process.platform !== "win32" && !isFirstRun(packageDir)) return;
  } catch (error) {
    if (!NOT_WRITABLE.includes(error.code)) throw error;
    fail(
      `${pkg.name} was installed without running its install script, so its first run sets it up, and this user can't write ${packageDir} (${reasonOf(error)}). Run ${command} once as a user who can.`,
    );
  }
  // Even repair-only registration prunes records and logs, which a checkout command must leave alone.
  if (!isCheckoutBuild(pkg)) registerDaemons(pkg, false);
  if (setUpCompletion) setUpMissingCompletion(pkg);
}

// What a command's launcher uses, plus log rotation helpers tested for parity with the library.
module.exports = {
  COMPLETION_FLAGS,
  DAEMON_LOG_MAX_BYTES,
  DAEMON_LOG_MAX_FILES,
  canRemoveRegistration,
  windowsShimIds,
  commandTarget,
  ensureDaemon,
  rotateLogFile,
  setUpForRun,
};

// Run as package.json's postinstall (`node ./postinstall.cjs`); a launcher only uses the exports above.
if (require.main === module) {
  const repairOnly = process.argv.includes(REPAIR_ONLY_FLAG);
  const pkg = readPackage(realpathSync(__dirname));
  linkCommands(pkg);
  registerDaemons(pkg, repairOnly);
  if (!repairOnly) setUpMissingCompletion(pkg);
}
