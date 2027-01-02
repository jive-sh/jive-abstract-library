/**
 * Run by compiled-binary-tests.ts with an empty working directory and an allowlist of environment variables.
 * Builds a fixture package for the current platform, proves missing/mismatched publish destinations stop before
 * any write, publishes the built release through DeployerImpl + NpmImpl to an isolated localhost stand-in test
 * registry, removes the fixture checkout (and moves the repository checkout out of reach in GitHub Actions),
 * installs from that stand-in registry with both npm and Bun into isolated consumer directories, and verifies
 * command execution and daemon registration on Linux, macOS and Windows.
 */
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Record as Rec, Result, Schema, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { effunct } from "effective-modules";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { currentEnvironment } from "../src/internal/modules/os-platform/environment";
import { layerLive } from "../src/internal/modules/layer";
import { terminalLogger } from "../src/internal/public/cli/logger";
import { libraryModules } from "../src/internal/modules";
import { findPlatformById } from "../src/internal/modules/builder/interface";
import { platformBinaryFile } from "../src/internal/modules/builder/impl";
import { DeployerImpl } from "../src/internal/modules/deployer/impl";
import { NpmImpl } from "../src/internal/modules/npm/impl";
import { EXPECTED_PUBLISH_REGISTRY_ENV, verifyStandInRegistryDestination } from "../src/internal/modules/npm/registry-destination";
import { hostNpmPlatformLayer, startStandInRegistry, type StandInRegistry } from "../src/internal/modules/npm/stand-in-registry";
import { withBuildCheckoutOutOfReach } from "../src/internal/public/build-checkout";
import { REQUIRED_SCRIPTS } from "../src/internal/public/manifest";

const argv = process.argv.slice(2);
const targetArg = Option.getOrThrow(Arr.head(argv));
const maybeIsolateCheckout = Option.flatMap(
  Arr.findFirstIndex(argv, (arg) => arg === "--isolate-checkout"),
  (index) => Arr.get(argv, index + 1),
);

const root = realpathSync(process.cwd());
const platform = Option.getOrThrow(findPlatformById(targetArg));
const isWindows = platform.os === "win32";
const isLinux = platform.os === "linux";
const PACKAGE_NAME = "install-fixture";
const PACKAGE_VERSION = "1.0.0";
const PLATFORM_VERSION = `${PACKAGE_VERSION}-latest-${platform.id}`;
const native = `${PACKAGE_NAME}-${platform.id}`;
const sourceDir = join(root, "source");
const consumersDir = join(root, "consumers");
const read = (path: string) => readFileSync(path, "utf8");
const source = [
  { folder: "entrypoints", command: "widget" },
  { folder: "daemons", command: "watcher" },
];

const npmCmd = isWindows ? ["cmd.exe", "/d", "/c", "npm"] : ["npm"];
const baseEnv = pipe(
  currentEnvironment(),
  Rec.remove("NPM_TOKEN"),
  Rec.remove("GITHUB_TOKEN"),
  Rec.remove("ACTIONS_ID_TOKEN_REQUEST_URL"),
  Rec.remove("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
  Rec.remove("JIVE_ORGANIZATION"),
  Rec.remove("GITHUB_REPOSITORY"),
  Rec.remove("GITHUB_ACTIONS"),
  Rec.remove("npm_config_registry"),
  Rec.remove("NPM_CONFIG_REGISTRY"),
  Rec.remove(EXPECTED_PUBLISH_REGISTRY_ENV),
);

async function runAsync(input: {
  readonly cmd: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}): Promise<string> {
  const proc = Bun.spawn([...input.cmd], { cwd: input.cwd, env: input.env, stdout: "pipe", stderr: "pipe" });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  assert.equal(exitCode, 0, `${input.cmd.join(" ")} in ${input.cwd}\n${stdout}\n${stderr}`);
  return stdout.trim();
}

const ENV_GUARD_KEYS = [EXPECTED_PUBLISH_REGISTRY_ENV, "NPM_TOKEN", "npm_config_registry", "NPM_CONFIG_REGISTRY"] as const;

function withPublishEnv<A, E, R>(overrides: Readonly<Record<string, string>>, body: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const saved = ENV_GUARD_KEYS.map((key) => [key, Option.fromUndefinedOr(process.env[key])] as const);
      for (const key of ENV_GUARD_KEYS) delete process.env[key];
      for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
      return saved;
    }),
    () => body,
    (saved) =>
      Effect.sync(() => {
        for (const [key, maybePrev] of saved) {
          if (Option.isSome(maybePrev)) {
            process.env[key] = maybePrev.value;
          } else {
            delete process.env[key];
          }
        }
      }),
  );
}

function runDeploy(input: {
  readonly cwd: string;
  readonly envOverrides: Readonly<Record<string, string>>;
}): Effect.Effect<Result.Result<void, string>, never> {
  const childEnv: Record<string, string> = {
    ...baseEnv,
    npm_config_cache: join(input.cwd, "npm-cache"),
    npm_config_update_notifier: "false",
    BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/",
    ...input.envOverrides,
  };
  const layer = pipe(
    DeployerImpl.Layer,
    Layer.provideMerge(NpmImpl.Layer),
    Layer.provideMerge(hostNpmPlatformLayer({ cwd: input.cwd, env: childEnv })),
    Layer.provideMerge(BunFileSystem.layer),
    Layer.provideMerge(FetchHttpClient.layer),
  );
  return withPublishEnv(
    input.envOverrides,
    pipe(
      Effect.result(
        effunct(function* () {
          yield* (yield* libraryModules.Deployer).deploy({
            environment: "latest",
            sourceCommitSha: "0123456789abcdef",
            maybeJobSummaryPath: Option.none(),
            maybeRepository: Option.none(),
          });
        })(),
      ),
      Effect.provide(layer),
    ),
  );
}

const ManifestMap = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const InstalledManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.NonEmptyString, version: Schema.NonEmptyString }));

function rewriteDistRegistry(input: { readonly distDir: string; readonly maybeRegistry: Option.Option<string> }) {
  for (const folder of ["base", platform.id]) {
    const manifestPath = join(input.distDir, folder, "package.json");
    const manifest = Schema.decodeUnknownSync(ManifestMap)(read(manifestPath));
    const withoutPublishConfig = Rec.remove(manifest, "publishConfig");
    const updated = Option.match(input.maybeRegistry, {
      onNone: () => withoutPublishConfig,
      onSome: (registry) => ({ ...withoutPublishConfig, publishConfig: { access: "public", registry } }),
    });
    writeFileSync(manifestPath, `${JSON.stringify(updated, (_key, value) => value, 2)}\n`);
  }
}

const buildAndPublish = (standIn: StandInRegistry) =>
  Effect.gen(function* () {
    assert.equal(process.platform, platform.os);
    assert.equal(process.arch, platform.cpu);
    assert.deepEqual(readdirSync(root), []);

    mkdirSync(sourceDir, { recursive: true });
    const manifest = {
      $schema: "./package.schema.json",
      name: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      license: "MIT",
      publishConfig: { access: "public", registry: standIn.url },
      scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
      jive: { library: { copy: [] } },
    };
    writeFileSync(join(sourceDir, "package.json"), JSON.stringify(manifest));
    for (const { folder, command } of source) {
      const dir = join(sourceDir, "src", folder);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${command}.ts`), `console.log("${command}", process.argv.slice(2).join(","));\n`);
    }

    const built = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        const previous = process.cwd();
        process.chdir(sourceDir);
        return previous;
      }),
      () =>
        pipe(
          effunct(function* () {
            return yield* (yield* libraryModules.Builder).build({ localOnly: true, maybeTarget: Option.none() });
          })(),
          Effect.provide(layerLive),
        ),
      (previous) => Effect.sync(() => process.chdir(previous)),
    );
    assert.deepEqual(built.platforms, [platform.id]);

    // Negative destination tests: missing and mismatched publish destinations must stop before any write occurs.
    const missingDir = join(root, "negative-missing");
    cpSync(join(sourceDir, "dist"), join(missingDir, "dist"), { recursive: true });
    rewriteDistRegistry({ distDir: join(missingDir, "dist"), maybeRegistry: Option.none() });
    const missingOutcome = yield* runDeploy({
      cwd: missingDir,
      envOverrides: { [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url, NPM_TOKEN: standIn.token },
    });
    assert.equal(Result.isFailure(missingOutcome), true, "Expected missing registry destination to fail before write");
    if (Result.isFailure(missingOutcome)) {
      assert.ok(missingOutcome.failure.includes("Refusing to write"), missingOutcome.failure);
      assert.ok(missingOutcome.failure.includes("is missing"), missingOutcome.failure);
    }
    assert.equal(standIn.writes.length, 0, "Missing destination must cause zero writes");

    const mismatchedDir = join(root, "negative-mismatched");
    cpSync(join(sourceDir, "dist"), join(mismatchedDir, "dist"), { recursive: true });
    rewriteDistRegistry({ distDir: join(mismatchedDir, "dist"), maybeRegistry: Option.some("https://registry.npmjs.org/") });
    const mismatchedOutcome = yield* runDeploy({
      cwd: mismatchedDir,
      envOverrides: { [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url, NPM_TOKEN: standIn.token },
    });
    assert.equal(Result.isFailure(mismatchedOutcome), true, "Expected mismatched registry destination to fail before write");
    if (Result.isFailure(mismatchedOutcome)) {
      assert.ok(mismatchedOutcome.failure.includes("Refusing to write"), mismatchedOutcome.failure);
      assert.ok(mismatchedOutcome.failure.includes("does not match stand-in test registry"), mismatchedOutcome.failure);
    }
    assert.equal(standIn.writes.length, 0, "Mismatched destination must cause zero writes");

    yield* Effect.log(
      `PASS pre-write-guard package=${PACKAGE_NAME} version=${PACKAGE_VERSION} platform=${platform.id}: missing and mismatched destinations stopped before any write (writes=0)`,
    );

    // Confirm npm's own resolved registry matches the stand-in test registry before the first write.
    const npmResolvedRegistry = yield* Effect.promise(() =>
      runAsync({
        cmd: [...npmCmd, "config", "get", "registry", "--registry", standIn.url],
        cwd: sourceDir,
        env: { ...baseEnv, npm_config_registry: standIn.url, npm_config_update_notifier: "false" },
      }),
    );
    const verifiedNpmRegistry = yield* verifyStandInRegistryDestination({
      expectedRegistry: standIn.url,
      maybeResolvedRegistry: Option.some(npmResolvedRegistry),
      source: "npm config get registry",
    });
    assert.equal(verifiedNpmRegistry, standIn.url);

    // Positive publish: exercise the actual DeployerImpl + NpmImpl publishing path against the stand-in test registry.
    const publishOutcome = yield* runDeploy({
      cwd: sourceDir,
      envOverrides: {
        [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url,
        NPM_TOKEN: standIn.token,
        npm_config_registry: standIn.url,
      },
    });
    if (Result.isFailure(publishOutcome)) {
      return yield* Effect.fail(`Stand-in publish failed: ${publishOutcome.failure}`);
    }
    assert.equal(standIn.writes.length, 2, `Expected 2 stand-in PUT writes (platform + base), got ${standIn.writes.length}`);
    assert.deepEqual(standIn.publishedVersions(PACKAGE_NAME), [PLATFORM_VERSION, PACKAGE_VERSION]);
    assert.deepEqual(standIn.distTags(PACKAGE_NAME), { [`latest-${platform.id}`]: PLATFORM_VERSION, latest: PACKAGE_VERSION });
    assert.ok(
      standIn.tarballDownloads.some((entry) => entry.method === "HEAD" && entry.status === 200),
      "Expected NpmImpl.availability HEAD check against stand-in registry",
    );

    yield* Effect.log(
      `PASS publish package=${PACKAGE_NAME} version=${PACKAGE_VERSION} platform=${platform.id} platformVersion=${PLATFORM_VERSION} registry=${standIn.url} writes=${standIn.writes.length}`,
    );

    // Remove the fixture source checkout and negative test folders before any consumer install or execution.
    for (const dir of [sourceDir, missingDir, mismatchedDir]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
    assert.equal(existsSync(sourceDir), false, `Fixture source checkout ${sourceDir} must be removed before consumer installs`);
  });

/**
 * Leave CI set (registration disabled) until Node has isolated the installer. Intercept at spawnSync, before
 * systemd, launchd or schtasks can be reached. Even if the package manager ignores NODE_OPTIONS, no service can be
 * started. Snapshot the record at the first manager call to catch a record completed only after starting the daemon.
 */
function fakeManager(home: string) {
  const preload = join(home, "manager.cjs");
  const expectedManagers = isWindows ? ["schtasks"] : isLinux ? ["loginctl", "systemctl"] : ["launchctl"];
  writeFileSync(
    preload,
    `const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const home = ${JSON.stringify(home)};
const expectedManagers = ${JSON.stringify(expectedManagers)};
assert.equal(require("node:os").homedir(), home);
if (path.basename(process.argv[1] || "") === "postinstall.cjs") {
  const registry = path.join(home, ".jive", "daemons");
  require("node:child_process").spawnSync = (command, args) => {
    assert.ok(expectedManagers.includes(command), "Unexpected service manager: " + command);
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

interface InstallerOutcome {
  readonly packageName: string;
  readonly version: string;
  readonly platform: string;
  readonly installer: string;
  readonly status: "PASS";
  readonly daemonId: string;
}

async function checkInstall(input: { readonly manager: "npm" | "bun"; readonly standIn: StandInRegistry }): Promise<InstallerOutcome> {
  const { manager, standIn } = input;
  assert.equal(existsSync(sourceDir), false, `Source checkout ${sourceDir} must not be reachable during ${manager} install`);
  if (!isWindows && Option.isSome(maybeIsolateCheckout)) {
    assert.equal(
      existsSync(maybeIsolateCheckout.value),
      false,
      `Repository checkout ${maybeIsolateCheckout.value} must be out of reach during ${manager} install`,
    );
  }

  const downloadsBefore = standIn.tarballDownloads.length;
  const home = join(consumersDir, manager);
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  const env: Record<string, string> = {
    ...baseEnv,
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    npm_config_cache: join(home, "npm-cache"),
    npm_config_registry: standIn.url,
    npm_config_update_notifier: "false",
    BUN_INSTALL: join(home, ".bun"),
    BUN_INSTALL_CACHE_DIR: join(home, "bun-cache"),
    BUN_CONFIG_REGISTRY: standIn.url,
    NODE_OPTIONS: fakeManager(home),
  };
  const project = { private: true, dependencies: { [PACKAGE_NAME]: PACKAGE_VERSION }, trustedDependencies: [PACKAGE_NAME] };
  writeFileSync(join(cwd, "package.json"), JSON.stringify(project));
  if (manager === "bun") {
    writeFileSync(join(cwd, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(standIn.url)}\n`);
  }
  const cmd =
    manager === "npm" ? [...npmCmd, "install", "--no-audit", "--no-fund", "--registry", standIn.url] : [process.execPath, "install", "--linker=hoisted"];
  await runAsync({ cmd, cwd, env });

  // Prove the consumer downloaded both the base tarball and the platform binary tarball from the stand-in test registry.
  const fetched = standIn.tarballDownloads.slice(downloadsBefore).filter((entry) => entry.method === "GET" && entry.status === 200);
  const fetchedNames = new Set(fetched.map((entry) => entry.filename));
  assert.ok(fetchedNames.has(`${PACKAGE_NAME}-${PACKAGE_VERSION}.tgz`), `${manager} did not download base tarball from stand-in registry`);
  assert.ok(fetchedNames.has(`${PACKAGE_NAME}-${PLATFORM_VERSION}.tgz`), `${manager} did not download platform tarball from stand-in registry`);

  // Check registration before running any launcher: its first-run repair must never mask a skipped postinstall.
  const modules = join(cwd, "node_modules");
  const installedManifest = Schema.decodeUnknownSync(InstalledManifest)(read(join(modules, PACKAGE_NAME, "package.json")));
  assert.deepEqual(installedManifest, { name: PACKAGE_NAME, version: PACKAGE_VERSION });

  const initial = callsIn(home);
  const first = Option.getOrThrow(Option.fromUndefinedOr(initial[0]));
  const fields = Schema.decodeUnknownSync(RecordFields)(first.record);
  // Node and Bun can spell a Windows directory differently (including an 8.3 path). Check the directory's
  // identity first, then hash the exact path that the installer registered.
  const packageDir = Schema.decodeUnknownSync(Schema.NonEmptyString)(fields["packageDir"]);
  const workingDirectory = dirname(dirname(packageDir));
  assert.equal(packageDir, join(workingDirectory, "node_modules", PACKAGE_NAME));
  const identity = (path: string) => {
    const { dev, ino } = statSync(path, { bigint: true });
    return { dev, ino };
  };
  assert.deepEqual(identity(workingDirectory), identity(cwd), `${workingDirectory} must identify ${cwd}`);
  assert.deepEqual(
    identity(packageDir),
    identity(join(modules, PACKAGE_NAME)),
    `Expected the installed copy of ${PACKAGE_NAME} in ${modules}, got ${packageDir}`,
  );

  const digest = createHash("sha256").update(packageDir).digest("hex").slice(0, 10);
  const id = `jive-daemon._.${PACKAGE_NAME}.watcher.${digest}`;
  const registry = join(home, ".jive", "daemons");
  const recordPath = join(registry, `${id}.json`);
  const logPath = join(home, ".jive", "logs", `${id}.log`);
  const executable = join(packageDir, "bin", isWindows ? "watcher.exe" : "watcher");
  const hoistedBinary = join(modules, native, platformBinaryFile(platform));
  const nestedBinary = join(packageDir, "node_modules", native, platformBinaryFile(platform));
  const binary = existsSync(hoistedBinary) ? hoistedBinary : nestedBinary;
  const executableDigest = createHash("sha256").update(readFileSync(binary)).digest("hex");

  const unit = isWindows
    ? join(registry, `${id}.cmd`)
    : isLinux
      ? join(home, ".config", "systemd", "user", `${id}.service`)
      : join(home, "Library", "LaunchAgents", `${id}.plist`);
  const unitName = isLinux ? `${id}.service` : id;
  const kind = isWindows ? "scheduled-task" : isLinux ? "systemd" : "launchd";
  const domain = isWindows || isLinux ? "" : `gui/${Option.getOrThrow(Option.fromUndefinedOr(process.getuid))()}`;
  const target = `${domain}/${id}`;
  const unregister = isWindows
    ? ["schtasks", "/Delete", "/F", "/TN", id]
    : isLinux
      ? ["systemctl", "--user", "disable", "--now", unitName]
      : ["launchctl", "bootout", target];
  const start = isWindows
    ? [
        ["schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", id, "/TR", `"${unit}"`, "/RL", "LIMITED"],
        ["schtasks", "/Run", "/TN", id],
      ]
    : isLinux
      ? [
          ["loginctl", "enable-linger", "--no-ask-password"],
          ["systemctl", "--user", "daemon-reload"],
          ["systemctl", "--user", "enable", unitName],
          ["systemctl", "--user", "restart", unitName],
        ]
      : [unregister, ["launchctl", "bootstrap", domain, unit]];
  const keep = isWindows
    ? [
        ["schtasks", "/Query", "/TN", id],
        ["schtasks", "/Run", "/TN", id],
      ]
    : isLinux
      ? [
          ["systemctl", "--user", "enable", unitName],
          ["systemctl", "--user", "start", unitName],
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
    packageName: PACKAGE_NAME,
    packageDir,
    workingDirectory,
    executable,
    executableDigest,
    registeredAt,
    searchPath,
    kind,
    unit: unitName,
    logPath,
    files: [unit, recordPath],
    unregister,
  });
  const contents = read(unit);
  for (const value of [executable, workingDirectory, logPath]) assert.ok(contents.includes(value), `${unit} lacks ${value}`);
  for (const phase of ["install", "rerun"]) {
    if (phase === "rerun") await runAsync({ cmd: ["node", "./postinstall.cjs"], cwd: packageDir, env });
    for (const { command } of source) {
      const launcher = join("node_modules", ".bin", command);
      const invoke = isWindows ? ["cmd.exe", "/d", "/c", launcher] : [resolve(cwd, launcher)];
      assert.equal(await runAsync({ cmd: [...invoke, "one", "two"], cwd, env }), `${command} one,two`);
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
  return {
    packageName: PACKAGE_NAME,
    version: PACKAGE_VERSION,
    platform: platform.id,
    installer: manager,
    status: "PASS",
    daemonId: id,
  };
}

const program = Effect.acquireUseRelease(
  Effect.sync(() => startStandInRegistry({ token: "stand-in-install-test-token" })),
  (standIn) =>
    Effect.gen(function* () {
      yield* buildAndPublish(standIn);
      mkdirSync(consumersDir, { recursive: true });
      const runConsumers = Effect.gen(function* () {
        const outcomes: Array<InstallerOutcome> = [];
        for (const manager of ["npm", "bun"] as const) {
          const outcome = yield* Effect.promise(() => checkInstall({ manager, standIn }));
          outcomes.push(outcome);
          yield* Effect.log(
            `PASS package=${outcome.packageName} version=${outcome.version} platform=${outcome.platform} installer=${outcome.installer} registry=${standIn.url} checkoutIsolated=true daemon=${outcome.daemonId}: widget, watcher and complete registration verified before and after postinstall rerun`,
          );
        }
        return outcomes;
      });
      const outcomes = yield* Option.match(maybeIsolateCheckout, {
        onNone: () => runConsumers,
        onSome: (checkout) => withBuildCheckoutOutOfReach({ checkout, commandDir: consumersDir }, () => runConsumers),
      });
      const summary = outcomes.map((entry) => `${entry.installer}=${entry.status}`).join(", ");
      yield* Effect.log(`INSTALL OUTCOMES package=${PACKAGE_NAME} version=${PACKAGE_VERSION} platform=${platform.id}: ${summary}`);
    }),
  (standIn) => Effect.promise(() => standIn.stop()),
);

await Effect.runPromise(pipe(program, Effect.provide(BunFileSystem.layer), Effect.provide(terminalLogger)));
