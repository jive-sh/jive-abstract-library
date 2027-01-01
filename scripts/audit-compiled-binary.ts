/** This library's integration tests run after the ordinary platform audit. No fixture becomes part of its dist/ artifact. */
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Record, Result, pipe } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkEnvironment, environmentVariable } from "../src/internal/common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../src/internal/common/pipeline-context";
import { findPlatformById } from "../src/internal/modules/builder/interface";

const ROOT = resolve(import.meta.dir, "..");
const AUDIT_TEST_FILE = "./src/internal/commands/cicd/audit.test.ts";
/** The Windows tests in audit.test.ts start with "on Windows". */
const TEST_ARGS_BY_TARGET: Readonly<Record<string, ReadonlyArray<string>>> = {
  "linux-x64": ["./src/internal/modules/source-checks/impl.test.ts", AUDIT_TEST_FILE],
  "windows-x64": [AUDIT_TEST_FILE, "--test-name-pattern", "^on Windows"],
};

const runCompiledTests = Effect.gen(function* () {
  const maybeTestArgs = Option.flatMap(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => Record.get(TEST_ARGS_BY_TARGET, target.trim()));
  if (Option.isNone(maybeTestArgs)) return;

  const child = yield* Effect.sync(() =>
    Bun.spawnSync(["bun", "test", ...maybeTestArgs.value], {
      cwd: ROOT,
      env: Record.remove(checkEnvironment(), BUILD_TARGET_ENV_VAR_NAME),
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  if (child.exitCode !== 0) {
    return yield* Effect.fail(`compiled-binary tests exited with code ${child.exitCode}`);
  }
});

const runInstallTests = Effect.gen(function* () {
  const maybeTarget = environmentVariable(BUILD_TARGET_ENV_VAR_NAME);
  if (Option.isNone(maybeTarget)) return;
  const target = maybeTarget.value.trim();
  if (!["darwin-arm64", "darwin-x64", "windows-x64"].includes(target)) return;
  const exitCode = yield* Effect.sync(() => {
    const root = mkdtempSync(join(tmpdir(), "library-install-"));
    try {
      const home = realpathSync(root);
      const cwd = join(home, "fixture");
      mkdirSync(cwd);
      const system = Record.getSomes({
        PATH: environmentVariable("PATH"),
        SystemRoot: environmentVariable("SystemRoot"),
        COMSPEC: environmentVariable("COMSPEC"),
        PATHEXT: environmentVariable("PATHEXT"),
      });
      return Bun.spawnSync([process.execPath, resolve(ROOT, "scripts/audit-package-install.ts"), target], {
        cwd,
        env: { ...system, CI: "1", HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home, TMPDIR: home },
        stdout: "inherit",
        stderr: "inherit",
      }).exitCode;
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
  if (exitCode !== 0) return yield* Effect.fail(`package install tests exited with code ${exitCode}`);
});

// The upstream standalone release contains one executable. Pin the asset digest independently of the download.
// https://api.github.com/repos/fish-shell/fish-shell/releases/assets/926582725
const FISH_URL = "https://github.com/fish-shell/fish-shell/releases/download/4.10.0/fish-4.10.0-linux-x86_64.tar.xz";
const FISH_SHA256 = "94536e26ee0edfc849ca6fa51dd43250365d3f26f17340a1d54af1749c8ffae6";

const downloadFish = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.get(FISH_URL);
  if (response.status !== 200) return yield* Effect.fail(`fish download returned HTTP ${response.status}`);
  return new Uint8Array(yield* response.arrayBuffer);
});

const linuxX64Fish = Effect.gen(function* () {
  const archive = yield* pipe(downloadFish, Effect.timeout("60 seconds"));
  const digest = new Bun.CryptoHasher("sha256").update(archive).digest("hex");
  if (digest !== FISH_SHA256) return yield* Effect.fail(`fish archive SHA-256 mismatch: expected ${FISH_SHA256}, got ${digest}`);
  yield* Effect.log(`Verified ${FISH_URL} (SHA-256 ${digest})`);

  // The scope covers the test process too. Only the fish fixture receives the absolute path, even if fish is already installed.
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "library-fish-" });
  const file = join(cwd, "fish.tar.xz");
  yield* fs.writeFile(file, archive);
  const extracted = yield* Effect.try({
    try: () => Bun.spawnSync(["/usr/bin/tar", "-xf", file, "--no-same-owner", "--no-same-permissions", "fish"], { cwd, env: { PATH: "/usr/bin:/bin" } }),
    catch: (cause) => `could not start tar for fish: ${String(cause)}`,
  });
  if (extracted.exitCode !== 0) return yield* Effect.fail(`fish extraction failed: ${extracted.stderr.toString()}`);
  return join(cwd, "fish");
});

/** Run independently of base's changed-file selection. Bun exits zero for skipped tests and filters that match nothing. */
const runCompletionTests = Effect.gen(function* () {
  const maybePlatform = Option.flatMap(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => findPlatformById(target.trim()));
  if (Option.isNone(maybePlatform)) return;
  const { id, os } = maybePlatform.value;
  const maybeFish = id === "linux-x64" ? Option.some(yield* linuxX64Fish) : Option.fromNullOr(Bun.which("fish"));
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
        cwd: ROOT,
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
});

const result = await Effect.runPromise(
  pipe(
    runCompiledTests,
    Effect.andThen(runInstallTests),
    Effect.andThen(runCompletionTests),
    Effect.scoped,
    Effect.provide([BunFileSystem.layer, FetchHttpClient.layer]),
    Effect.result,
  ),
);
if (Result.isFailure(result)) {
  process.stderr.write(`✗ ${result.failure}\n`);
  process.exit(1);
}
