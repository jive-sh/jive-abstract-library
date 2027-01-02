import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Layer, Option, Record, Schema, type Scope, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { FetchHttpClient, HttpClient } from "effect/http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { PACKAGE_JSON_FILE } from "../../common/constants";
import { findPlatformById } from "../../modules/builder/interface";
import { checkEnvironment, environmentVariable } from "../../modules/os-platform/environment";
import { readManifestFile } from "../../modules/package/manifest-file";
import { runWithLayer } from "../../public/cicd-command";
import { command } from "../../public/cli/tree";
import { packageRootDir } from "../../public/daemons";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../public/pipeline-context";

/**
 * This library's integration tests, which its own audit runs after the ordinary platform audit: the tests that need the
 * compiled binary, installs of the built package on Linux, macOS and Windows against an isolated stand-in test registry,
 * and shell completion in every shell of the leg. No fixture becomes part of its dist/ artifact.
 */

const AUDIT_TEST_FILE = "./src/internal/commands/cicd/audit.test.ts";
/** The Windows tests in audit.test.ts start with "on Windows". */
const TEST_ARGS_BY_TARGET: Readonly<Record<string, ReadonlyArray<string>>> = {
  "linux-x64": ["./src/internal/modules/source-checks/impl.test.ts", AUDIT_TEST_FILE],
  "windows-x64": [AUDIT_TEST_FILE, "--test-name-pattern", "^on Windows"],
};

function* runCompiledTests(root: string): EffectGen<void, string> {
  const maybeTestArgs = Option.flatMap(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => Record.get(TEST_ARGS_BY_TARGET, target.trim()));
  if (Option.isNone(maybeTestArgs)) return;

  const child = yield* Effect.sync(() =>
    Bun.spawnSync(["bun", "test", ...maybeTestArgs.value], {
      cwd: root,
      env: Record.remove(checkEnvironment(), BUILD_TARGET_ENV_VAR_NAME),
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (child.exitCode !== 0) {
    return yield* Effect.fail(`compiled-binary tests exited with code ${child.exitCode}`);
  }
}

function* runInstallTests(root: string): EffectGen<void, string> {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (Option.isNone(maybeTarget)) return;
  const target = maybeTarget.value.trim();
  if (Option.isNone(findPlatformById(target))) return;
  const isolateCheckoutArgs = Option.contains(environmentVariable("GITHUB_ACTIONS"), "true") ? ["--isolate-checkout", root] : [];
  const exitCode = yield* Effect.sync(() => {
    const scratch = mkdtempSync(join(tmpdir(), "library-install-"));
    try {
      const home = realpathSync(scratch);
      const cwd = join(home, "fixture");
      mkdirSync(cwd);
      const system = Record.getSomes({
        PATH: environmentVariable("PATH"),
        SystemRoot: environmentVariable("SystemRoot"),
        COMSPEC: environmentVariable("COMSPEC"),
        PATHEXT: environmentVariable("PATHEXT"),
      });
      return Bun.spawnSync([process.execPath, resolve(root, "scripts/audit-package-install.ts"), target, ...isolateCheckoutArgs], {
        cwd,
        env: { ...system, CI: "1", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home },
        stdout: "inherit",
        stderr: "inherit",
      }).exitCode;
    } finally {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  if (exitCode !== 0) return yield* Effect.fail(`package install tests exited with code ${exitCode}`);
}

// The upstream standalone release contains one executable. Pin the asset digest independently of the download.
// https://api.github.com/repos/fish-shell/fish-shell/releases/assets/926582725
const FISH_URL = "https://github.com/fish-shell/fish-shell/releases/download/4.10.0/fish-4.10.0-linux-x86_64.tar.xz";
const FISH_SHA256 = "94536e26ee0edfc849ca6fa51dd43250365d3f26f17340a1d54af1749c8ffae6";

function* downloadFish(): EffectGen<Uint8Array, string, HttpClient.HttpClient> {
  const client = yield* HttpClient.HttpClient;
  const response = yield* pipe(
    client.get(FISH_URL),
    Effect.mapError((e) => `fish download failed: ${e.message}`),
  );
  if (response.status !== 200) return yield* Effect.fail(`fish download returned HTTP ${response.status}`);
  return new Uint8Array(
    yield* pipe(
      response.arrayBuffer,
      Effect.mapError((e) => `fish download failed: ${e.message}`),
    ),
  );
}

function* linuxX64Fish(): EffectGen<string, string, HttpClient.HttpClient | FileSystem.FileSystem | Scope.Scope> {
  const archive = yield* pipe(
    Effect.gen(downloadFish),
    Effect.timeout("60 seconds"),
    Effect.mapError((e) => (typeof e === "string" ? e : `fish download: ${e.message}`)),
  );
  const digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (digest !== FISH_SHA256) return yield* Effect.fail(`fish archive SHA-256 mismatch: expected ${FISH_SHA256}, got ${digest}`);
  yield* Effect.log(`Verified ${FISH_URL} (SHA-256 ${digest})`);

  // The scope covers the test process too. Only the fish fixture receives the absolute path, even if fish is already installed.
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* pipe(
    fs.makeTempDirectoryScoped({ prefix: "library-fish-" }),
    Effect.mapError((e) => e.message),
  );
  const file = join(cwd, "fish.tar.xz");
  yield* pipe(
    fs.writeFile(file, archive),
    Effect.mapError((e) => e.message),
  );
  const extracted = yield* Effect.try({
    try: () => Bun.spawnSync(["/usr/bin/tar", "-xf", file, "--no-same-owner", "--no-same-permissions", "fish"], { cwd, env: { PATH: "/usr/bin:/bin" } }),
    catch: (cause) => `could not start tar for fish: ${String(cause)}`,
  });
  if (extracted.exitCode !== 0) return yield* Effect.fail(`fish extraction failed: ${extracted.stderr.toString()}`);
  return join(cwd, "fish");
}

/** Run independently of base's changed-file selection. Bun exits zero for skipped tests and filters that match nothing. */
function* runCompletionTests(root: string): EffectGen<void, string, HttpClient.HttpClient | FileSystem.FileSystem | Scope.Scope> {
  const maybePlatform = Option.flatMap(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => findPlatformById(target.trim()));
  if (Option.isNone(maybePlatform)) return;
  const { id, os } = maybePlatform.value;
  const maybeFish = id === "linux-x64" ? Option.some(yield* linuxX64Fish()) : Option.fromNullOr(Bun.which("fish"));
  const suites = [{ executable: "pwsh", name: "PowerShell", tests: 1 }];
  if (os !== "win32") {
    suites.push({ executable: "bash", name: "bash", tests: 2 });
    if (os === "darwin") suites.push({ executable: "zsh", name: "zsh", tests: 3 });
    if (Option.isSome(maybeFish)) suites.push({ executable: maybeFish.value, name: "fish", tests: 1 });
  }
  for (const { executable } of suites) {
    if (Option.isNone(Option.fromNullOr(Bun.which(executable)))) return yield* Effect.fail(`${id}: required shell ${executable} is not executable`);
  }

  const pattern = `^(${suites.map(({ name }) => name).join("|")}) `;
  const child = yield* Effect.try({
    try: () =>
      Bun.spawnSync([process.execPath, "test", "./src/internal/modules/shell-completion/scripts.test.ts", "--test-name-pattern", pattern], {
        cwd: root,
        env: {
          ...Record.remove(checkEnvironment(), BUILD_TARGET_ENV_VAR_NAME),
          ...Record.getSomes({ JIVE_TEST_FISH: maybeFish }),
          NO_COLOR: "1",
          JIVE_REQUIRE_SHELL_TESTS: "1",
        },
      }),
    catch: (cause) => `${id}: could not run shell completion tests: ${String(cause)}`,
  });
  process.stdout.write(child.stdout);
  process.stderr.write(child.stderr);
  if (child.exitCode !== 0) return yield* Effect.fail(`${id}: shell completion tests exited with code ${child.exitCode}`);

  const lines = Bun.stripANSI(`${child.stdout.toString()}\n${child.stderr.toString()}`).split(/\r?\n/);
  if (lines.some((line) => /^\((skip|todo)\)/.test(line))) return yield* Effect.fail(`${id}: a shell completion test was skipped`);
  for (const { name, tests } of suites) {
    const passed = lines.filter((line) => line.startsWith(`(pass) ${name} > `)).length;
    if (passed < tests) return yield* Effect.fail(`${id}: expected at least ${tests} passing ${name} completion tests, got ${passed}`);
  }
}

const Named = Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String) });

/** This library's own repository, where its test files are: the tests run there and nowhere else. */
function* libraryRoot(): EffectGen<string, string, FileSystem.FileSystem> {
  const root = yield* packageRootDir;
  const { name } = yield* pipe(
    Schema.decodeUnknownEffect(Named)(yield* readManifestFile(resolve(root, PACKAGE_JSON_FILE))),
    Effect.mapError((e) => `${resolve(root, PACKAGE_JSON_FILE)} can't be read: ${e.message}`),
  );
  return Option.contains(name, PACKAGE_NAME) ? root : yield* Effect.fail(`this runs ${PACKAGE_NAME}'s own tests, so only in its own repository`);
}

/** `maintainer compiled-binary-tests` (main.ts): what this library's own audit runs after `cicd audit` on each leg. */
export const compiledBinaryTests = command({
  description: `run ${PACKAGE_NAME}'s tests of its compiled binary, its installs and its shell completion on this JIVE_BUILD_TARGET leg, in its own repository`,
  flags: {},
  *run() {
    yield* runWithLayer(Layer.mergeAll(BunFileSystem.layer, FetchHttpClient.layer), function* () {
      const root = yield* libraryRoot();
      yield* runCompiledTests(root);
      yield* runInstallTests(root);
      yield* Effect.scoped(Effect.gen(() => runCompletionTests(root)));
    });
  },
});
