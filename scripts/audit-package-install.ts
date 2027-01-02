/**
 * Run by audit-compiled-binary.ts with an empty working directory and an allowlist of environment variables.
 * A normal local build makes both packages here, independently of the platform artifact the job uploads.
 */
import { Effect, Option, Schema, pipe } from "effect";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { currentEnvironment } from "../src/internal/modules/os-platform/environment";
import { layerLive } from "../src/internal/modules/layer";
import { terminalLogger } from "../src/internal/public/cli/logger";
import { updateManifestFile } from "../src/internal/modules/package/manifest-file";
import { libraryModules } from "../src/internal/modules";
import { findPlatformById } from "../src/internal/modules/builder/interface";
import { platformBinaryFile } from "../src/internal/modules/builder/impl";
import { REQUIRED_SCRIPTS } from "../src/internal/public/manifest";

const root = realpathSync(process.cwd());
const platform = Option.getOrThrow(findPlatformById(process.argv.slice(2).join()));
const windows = platform.os === "win32";
const name = "install-fixture";
const native = `${name}-${platform.id}`;
const baseDir = join(root, "dist", "base");
const nativeDir = join(root, "dist", platform.id);
const read = (path: string) => readFileSync(path, "utf8");
const source = [
  { folder: "entrypoints", command: "widget" },
  { folder: "daemons", command: "watcher" },
];

function run(input: { readonly cmd: string[]; readonly cwd: string; readonly env: Record<string, string> }) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(input);
  assert.equal(exitCode, 0, `${input.cmd.join(" ")} in ${input.cwd}\n${stdout.toString()}\n${stderr.toString()}`);
  return stdout.toString().trim();
}

const npm = windows ? ["cmd.exe", "/d", "/c", "npm"] : ["npm"];
const offline = {
  ...currentEnvironment(),
  npm_config_offline: "true",
  npm_config_registry: "http://127.0.0.1:1/",
  npm_config_update_notifier: "false",
  BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/",
};

function pack(cwd: string) {
  const filename = run({ cmd: [...npm, "pack", "--silent", "--ignore-scripts"], cwd, env: offline });
  assert.match(filename, /^[\w.-]+\.tgz$/);
  return `file:${join(cwd, filename).replaceAll("\\", "/")}`;
}

const buildFixture = Effect.gen(function* () {
  assert.equal(process.platform, platform.os);
  assert.equal(process.arch, platform.cpu);
  assert.deepEqual(readdirSync(root), []);
  const manifest = {
    $schema: "./package.schema.json",
    name,
    private: true,
    version: "1.0.0",
    license: "MIT",
    scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
    jive: { library: { copy: [] } },
  };
  writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
  for (const { folder, command } of source) {
    const dir = join(root, "src", folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${command}.ts`), `console.log("${command}", process.argv.slice(2).join(","));\n`);
  }
  const built = yield* (yield* libraryModules.Builder).build({ localOnly: true, maybeTarget: Option.none() });
  assert.deepEqual(built.platforms, [platform.id]);

  // As in a checkout install, a file: dependency needs its alias as its own name. Pack both to exercise their files lists.
  yield* updateManifestFile(join(nativeDir, "package.json"), { name: native });
  yield* updateManifestFile(join(baseDir, "package.json"), { optionalDependencies: { [native]: pack(nativeDir) } });
  return pack(baseDir);
});

/**
 * Leave CI set (registration disabled) until Node has isolated the installer. Intercept at spawnSync, before Windows
 * can look for schtasks.exe in System32. Even if the package manager ignores NODE_OPTIONS, no service can be started.
 * Snapshot the record at the first manager call to catch a record completed only after starting the daemon.
 */
function fakeManager(home: string) {
  const preload = join(home, "manager.cjs");
  writeFileSync(
    preload,
    `const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const home = ${JSON.stringify(home)};
assert.equal(require("node:os").homedir(), home);
if (path.basename(process.argv[1] || "") === "postinstall.cjs") {
  const registry = path.join(home, ".jive", "daemons");
  require("node:child_process").spawnSync = (command, args) => {
    assert.equal(command, ${JSON.stringify(windows ? "schtasks" : "launchctl")});
    const records = fs.readdirSync(registry).filter(file => file.endsWith(".json"));
    assert.equal(records.length, 1);
    const record = fs.readFileSync(path.join(registry, records[0]), "utf8");
    fs.appendFileSync(path.join(home, "calls"), JSON.stringify({ argv: [command, ...args], record, searchPath: process.env.PATH }) + "\\n");
    return { status: 0 };
  };
  delete process.env.CI;
}
`,
  );
  return `--require="${preload.replaceAll("\\", "/")}"`;
}

const Call = Schema.fromJsonString(Schema.Struct({ argv: Schema.Array(Schema.String), record: Schema.String, searchPath: Schema.NonEmptyString }));
const RecordFields = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
function callsIn(home: string) {
  return read(join(home, "calls"))
    .trim()
    .split("\n")
    .map((line) => Schema.decodeUnknownSync(Call)(line));
}

function checkInstall(input: { readonly manager: string; readonly tarball: string }): string {
  const { manager, tarball } = input;
  const home = join(root, manager);
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  const env = {
    ...offline,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    npm_config_cache: join(home, "npm-cache"),
    BUN_INSTALL: join(home, ".bun"),
    BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
    NODE_OPTIONS: fakeManager(home),
  };
  const project = { private: true, dependencies: { [name]: tarball }, trustedDependencies: [name] };
  writeFileSync(join(cwd, "package.json"), JSON.stringify(project));
  const cmd = manager === "npm" ? [...npm, "install", "--no-audit", "--no-fund"] : [process.execPath, "install", "--linker=hoisted"];
  run({ cmd, cwd, env });

  // Check registration before running any launcher: its first-run repair must never mask a skipped postinstall.
  const modules = join(cwd, "node_modules");
  const initial = callsIn(home);
  const first = Option.getOrThrow(Option.fromUndefinedOr(initial[0]));
  const fields = Schema.decodeUnknownSync(RecordFields)(first.record);
  // Node and Bun can spell a Windows directory differently (including an 8.3 path). Check the directory's
  // identity first, then hash the exact path that the installer registered.
  const packageDir = Schema.decodeUnknownSync(Schema.NonEmptyString)(fields["packageDir"]);
  const workingDirectory = dirname(dirname(packageDir));
  assert.equal(packageDir, join(workingDirectory, "node_modules", name));
  const identity = (path: string) => {
    const { dev, ino } = statSync(path, { bigint: true });
    return { dev, ino };
  };
  assert.deepEqual(identity(workingDirectory), identity(cwd), `${workingDirectory} must identify ${cwd}`);
  assert.deepEqual(identity(packageDir), identity(join(modules, name)), `Expected the installed copy of ${name} in ${modules}, got ${packageDir}`);
  const shortDigest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 10);
  const id = `jive-daemon._.${name}.watcher.${shortDigest(packageDir)}`;
  // Windows task names are machine-wide. The record and shim are already inside the user's home.
  const unitName = windows ? `${id}.${shortDigest(home)}` : id;
  const registry = join(home, ".jive", "daemons");
  const recordPath = join(registry, `${id}.json`);
  const logPath = join(home, ".jive", "logs", `${id}.log`);
  const executable = join(packageDir, "bin", windows ? "watcher.exe" : "watcher");
  const binary = join(modules, native, platformBinaryFile(platform));
  const executableDigest = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const unit = windows ? join(registry, `${unitName}.cmd`) : join(home, "Library", "LaunchAgents", `${id}.plist`);
  const domain = windows ? "" : `gui/${Option.getOrThrow(Option.fromUndefinedOr(process.getuid))()}`;
  const target = `${domain}/${id}`;
  const unregister = windows ? ["schtasks", "/Delete", "/F", "/TN", unitName] : ["launchctl", "bootout", target];
  const start = windows
    ? [
        ["schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", unitName, "/TR", `"${unit}"`, "/RL", "LIMITED"],
        ["schtasks", "/Run", "/TN", unitName],
      ]
    : [unregister, ["launchctl", "bootstrap", domain, unit]];
  const keep = windows
    ? [
        ["schtasks", "/Query", "/TN", unitName],
        ["schtasks", "/Run", "/TN", unitName],
      ]
    : [
        ["launchctl", "print", target],
        ["launchctl", "kickstart", target],
      ];
  assert.deepEqual(
    initial.map((call) => call.argv),
    start,
  );
  const registeredAt = Schema.decodeUnknownSync(Schema.String)(fields["registeredAt"]);
  assert.equal(new Date(registeredAt).toISOString(), registeredAt);
  const searchPath = [...new Set(first.searchPath.split(delimiter).filter((dir) => dir !== ""))].join(delimiter);
  assert.deepEqual(fields, {
    id,
    name: "watcher",
    packageName: name,
    packageDir,
    workingDirectory,
    executable,
    executableDigest,
    registeredAt,
    searchPath,
    kind: windows ? "scheduled-task" : "launchd",
    unit: unitName,
    logPath,
    files: [unit, recordPath],
    unregister,
  });
  const contents = read(unit);
  for (const value of [executable, workingDirectory, logPath]) assert.ok(contents.includes(value), `${unit} lacks ${value}`);
  for (const phase of ["install", "rerun"]) {
    if (phase === "rerun") run({ cmd: ["node", "./postinstall.cjs"], cwd: packageDir, env });
    for (const { command } of source) {
      const launcher = join("node_modules", ".bin", command);
      const invoke = windows ? ["cmd.exe", "/d", "/c", launcher] : [resolve(cwd, launcher)];
      assert.equal(run({ cmd: [...invoke, "one", "two"], cwd, env }), `${command} one,two`);
    }
    const calls = callsIn(home);
    assert.deepEqual(
      calls.map((call) => call.argv),
      phase === "install" ? start : [...start, ...keep],
    );
    for (const call of calls) assert.equal(call.record, first.record);
    assert.equal(read(recordPath), first.record);
    assert.equal(read(unit), contents);
    assert.deepEqual(
      readdirSync(registry).filter((file) => file.endsWith(".json")),
      [`${id}.json`],
    );
  }
  return `PASS ${platform.id} ${manager}: widget, watcher and complete ${id} registration before and after postinstall rerun`;
}

await Effect.runPromise(
  pipe(
    buildFixture,
    Effect.flatMap((tarball) => Effect.forEach(["npm", "bun"], (manager) => Effect.log(checkInstall({ manager, tarball })))),
    Effect.provide(layerLive),
    Effect.provide(terminalLogger),
  ),
);
