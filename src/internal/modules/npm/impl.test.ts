import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Clock, Effect, Layer, Logger, Option, Record as Rec, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct, type EffectGen } from "effective-modules";
import { libraryModules } from "../index";
import { currentEnvironment } from "../os-platform/environment";
import { OSPlatformImpl } from "../os-platform/impl";
import type { ProcessResult, SpawnProcessInput } from "../os-platform/interface";
import { NpmImpl } from "./impl";
import { Availability, type INpm, type SetupPackageRegistryInput } from "./interface";
import { DEFAULT_PACKAGE_REGISTRY_SETUP_TIMEOUT_MS } from "./package-registry-setup";

const SPEC = "@test/demo@1.0.0-latest-linux-x64";
const REGISTRY = "https://registry.example/";

const scratch = mkdtempSync(join(tmpdir(), "npm-test-"));

/** Root can delete everything, whatever a folder's mode says. */
const isRoot = Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);

/** What a command is given for `flag`. */
const valueOf = (args: ReadonlyArray<string>, flag: string): Option.Option<string> =>
  Option.flatMap(
    Arr.findFirstIndex(args, (arg) => arg === flag),
    (at) => Arr.get(args, at + 1),
  );

/** Keeps every line logged. */
function capturedLogs() {
  const logs: Array<string> = [];
  return {
    logs,
    layer: Logger.layer([
      Logger.make(({ logLevel, message }) => {
        logs.push(`${logLevel}: ${String(message)}`);
      }),
    ]),
  };
}

/** A tarball host answering every request with `status`. */
const host = (status: number) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("", { status }) });
const missing = host(404);
const served = host(200);
afterAll(async () => {
  await Promise.all([missing.stop(true), served.stop(true)]);
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs `use` on the Npm module with every npm command answered by `answer`; returns its outcome and npm's arguments. */
async function withNpm<A>(answer: ProcessResult | ((args: ReadonlyArray<string>) => ProcessResult), use: (npm: INpm) => EffectGen<A, string>) {
  const argv: Array<string> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *spawnProcess({ command, args }: SpawnProcessInput) {
      argv.push(command, ...args);
      return typeof answer === "function" ? answer(args) : answer;
    },
  });
  const result = await Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* use(yield* libraryModules.Npm);
      })(),
      Effect.provide(pipe(NpmImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer))),
      Effect.result,
    ),
  );
  return { result, argv };
}
const found = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
const failed = (stderr: string): ProcessResult => ({ exitCode: 1, stdout: "", stderr });
const NOT_FOUND = failed("npm error code E404\nnpm error 404 No match found for version 1.0.0");
const TIMED_OUT = failed("npm error code ETIMEDOUT");

describe("availability", () => {
  const availability = (answer: ProcessResult) => withNpm(answer, (npm) => npm.availability({ spec: SPEC, registry: Option.none() }, { kind: "platform" }));

  test("is not yet while the registry does not list the version", async () => {
    const { result } = await availability(NOT_FOUND);
    expect(result).toEqual(Result.succeed(Availability.NotYet({ reason: "the registry does not list it yet" })));
  });

  test("is not yet while the listed tarball does not download", async () => {
    const url = `${missing.url.origin}/demo.tgz`;
    const { result } = await availability(found(JSON.stringify(url)));
    expect(result).toEqual(Result.succeed(Availability.NotYet({ reason: `the registry lists it, but ${url} answers 404` })));
  });

  test("is downloadable once the tarball downloads", async () => {
    const url = `${served.url.origin}/demo.tgz`;
    const { result } = await availability(found(JSON.stringify(url)));
    expect(result).toEqual(Result.succeed(Availability.Downloadable({ tarballUrl: url })));
  });

  test("asks the registry the package publishes to, or npm's configured one", async () => {
    const custom = await withNpm(NOT_FOUND, (npm) => npm.availability({ spec: SPEC, registry: Option.some(REGISTRY) }, { kind: "platform" }));
    expect(custom.argv.slice(-2)).toEqual(["--registry", REGISTRY]);
    expect((await availability(NOT_FOUND)).argv).not.toContain("--registry");
  });
});

describe("base tarball availability", () => {
  const spec = "@test/demo@1.0.0";
  const bytes = "complete tarball";
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const input = { spec, registry: Option.some(REGISTRY) };
  const check = async (status: number, body: string, maybeExpectedIntegrity: Option.Option<string> = Option.none()) => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => (request.method === "GET" ? new Response(body, { status }) : new Response("")),
    });
    try {
      const tarball = `${server.url.origin}/base.tgz`;
      const answer = found(JSON.stringify({ tarball, integrity }));
      const { result, argv } = await withNpm(answer, (npm) => npm.availability(input, { kind: "base", maybeExpectedIntegrity }));
      return { result, argv, tarball };
    } finally {
      await server.stop(true);
    }
  };

  test("reads the base tarball and checks both npm's integrity and the packed bytes", async () => {
    const { result, argv, tarball } = await check(200, bytes, Option.some(integrity));
    expect(argv.slice(-6)).toEqual(["view", spec, "dist", "--json", "--registry", REGISTRY]);
    expect(result).toEqual(Result.succeed(Availability.Downloadable({ tarballUrl: tarball })));
  });

  test("checks the download against the published integrity on a retry without a local pack", async () => {
    const { result, tarball } = await check(200, bytes);
    expect(result).toEqual(Result.succeed(Availability.Downloadable({ tarballUrl: tarball })));
  });

  test("keeps waiting if HEAD succeeds but GET is missing, empty or partial", async () => {
    for (const { status, body } of [
      { status: 404, body: "" },
      { status: 200, body: "" },
      { status: 206, body: bytes },
    ]) {
      const { result } = await check(status, body);
      expect(Result.isSuccess(result) && result.success._tag).toBe("NotYet");
    }
  });

  test("keeps waiting while the registry has no integrity or the lookup times out", async () => {
    for (const answer of [found(JSON.stringify({ tarball: served.url.origin })), NOT_FOUND, TIMED_OUT]) {
      const { result } = await withNpm(answer, (npm) => npm.availability(input, { kind: "base", maybeExpectedIntegrity: Option.none() }));
      expect(Result.isSuccess(result) && result.success._tag).toBe("NotYet");
    }
  });

  test("a refused lookup fails immediately", async () => {
    const { result } = await withNpm(failed("npm error code E403"), (npm) => npm.waitForBase({ ...input, maybeExpectedIntegrity: Option.none() }));
    expect(result).toEqual(Result.fail(`The registry refused access to ${spec}.`));
  });

  test("a refused tarball request fails instead of waiting for propagation", async () => {
    const { result } = await check(403, "");
    expect(result).toEqual(Result.fail(`The registry refused the download of ${spec} (HTTP 403).`));
  });

  test("fails when a complete response has different bytes", async () => {
    const { result } = await check(200, "another tarball");
    expect(Result.isFailure(result) && result.failure).toContain("does not match its registry integrity");
  });

  test("fails when the registry lists a different build", async () => {
    const { result } = await check(200, bytes, Option.some("sha512-other"));
    expect(Result.isFailure(result) && result.failure).toContain("different bytes");
  });
});

describe("versionExists", () => {
  const versionExists = (answer: ProcessResult) => withNpm(answer, (npm) => npm.versionExists({ spec: SPEC, registry: Option.none() }));

  test("is true when the registry lists the version", async () => {
    const { result } = await versionExists(found('"1.0.0-latest-linux-x64"\n'));
    expect(result).toEqual(Result.succeed(true));
  });

  test("is false when the registry has the package but not the version, or no package at all", async () => {
    for (const answer of [NOT_FOUND, failed("npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@test%2fdemo")]) {
      expect((await versionExists(answer)).result).toEqual(Result.succeed(false));
    }
  });

  test("fails on any other npm error rather than guessing", async () => {
    const { result } = await versionExists(TIMED_OUT);
    expect(Result.isFailure(result) && result.failure).toBe(`npm view failed for ${SPEC}:\nnpm error code ETIMEDOUT`);
  });

  test("fails when npm succeeds without printing a version", async () => {
    const { result } = await versionExists(found(""));
    expect(Result.isFailure(result)).toBe(true);
  });

  test("asks the registry the package publishes to, or npm's configured one", async () => {
    const custom = await withNpm(NOT_FOUND, (npm) => npm.versionExists({ spec: SPEC, registry: Option.some(REGISTRY) }));
    expect(custom.argv.slice(-2)).toEqual(["--registry", REGISTRY]);
    expect((await versionExists(NOT_FOUND)).argv).not.toContain("--registry");
  });
});

describe("planRelease", () => {
  const release = { name: "@test/demo", version: "1.0.0", registry: Option.none() };
  const planRelease = async (answer: ProcessResult) => (await withNpm(answer, (npm) => npm.planRelease({ ...release, isPrivate: false }))).result;

  test("plans nothing for a private package, without asking the registry", async () => {
    const { result, argv } = await withNpm(NOT_FOUND, (npm) => npm.planRelease({ ...release, isPrivate: true }));
    expect(result).toEqual(Result.succeed({ deploy: false }));
    expect(argv).toEqual([]);
  });

  test("a listed version with a missing distribution times out without turning the no-op into a publish", async () => {
    const { result, argv } = await withNpm(
      (args) => (args.includes("version") ? found('"1.0.0"') : NOT_FOUND),
      function* (npm) {
        return yield* Effect.scoped(
          Effect.gen(function* () {
            const clock = yield* TestClock.make();
            return yield* pipe(
              effunct(npm.planRelease.bind(npm))({ ...release, isPrivate: false }),
              Effect.provideService(Clock.Clock, { ...clock, sleep: clock.adjust }),
              Effect.provide(Logger.layer([])),
            );
          }),
        );
      },
    );
    expect(Result.isFailure(result) && result.failure).toContain("Could not verify the base tarball");
    expect(argv.filter((arg) => arg === "version")).toHaveLength(1);
    expect(argv.filter((arg) => arg === "dist")).toHaveLength(91);
    expect(argv).not.toContain("publish");
  });

  test("plans a deploy to the version's npm page when the registry does not list it", async () => {
    expect(await planRelease(NOT_FOUND)).toEqual(Result.succeed({ deploy: true, url: "https://www.npmjs.com/package/@test/demo/v/1.0.0" }));
  });

  test("fails when the registry cannot say", async () => {
    expect(Result.isFailure(await planRelease(TIMED_OUT))).toBe(true);
  });
});

describe("publishedIntegrity", () => {
  const publishedIntegrity = (answer: ProcessResult) => withNpm(answer, (npm) => npm.publishedIntegrity({ spec: SPEC, registry: Option.none() }));

  test("is the dist.integrity the registry lists for the version", async () => {
    const { result, argv } = await publishedIntegrity(found('"sha512-abc=="\n'));
    expect(result).toEqual(Result.succeed(Option.some("sha512-abc==")));
    expect(argv).toContain("dist.integrity");
  });

  test("is none when the registry does not list the version", async () => {
    const { result } = await publishedIntegrity(NOT_FOUND);
    expect(result).toEqual(Result.succeed(Option.none()));
  });

  test("fails on any other npm error rather than guessing", async () => {
    const { result } = await publishedIntegrity(TIMED_OUT);
    expect(Result.isFailure(result) && result.failure).toBe(`npm view failed for ${SPEC}:\nnpm error code ETIMEDOUT`);
  });
});

describe("ensureAvailable", () => {
  const ensureAvailable = async (answer: ProcessResult) => (await withNpm(answer, (npm) => npm.ensureAvailable())).result;

  test("is the version npm prints last, after what resolving it printed", async () => {
    expect(await ensureAvailable(found("Resolving dependencies\n11.21.3\n"))).toEqual(Result.succeed("11.21.3"));
  });

  test("fails with what npm printed", async () => {
    expect(await ensureAvailable(TIMED_OUT)).toEqual(Result.fail("Cannot resolve npm@^11.5.1:\nnpm error code ETIMEDOUT"));
  });
});

describe("publish", () => {
  const setVariable = (name: string, maybeValue: Option.Option<string>) =>
    Option.match(maybeValue, {
      onNone: () => {
        delete process.env[name];
      },
      onSome: (value) => {
        process.env[name] = value;
      },
    });
  const setToken = (maybeToken: Option.Option<string>) => setVariable("NPM_TOKEN", maybeToken);
  const maybeOriginalToken = Option.fromUndefinedOr(process.env["NPM_TOKEN"]);
  const maybeOriginalTmp = Option.fromUndefinedOr(process.env["TMPDIR"]);
  afterEach(() => {
    setToken(maybeOriginalToken);
    setVariable("TMPDIR", maybeOriginalTmp);
  });

  /**
   * Publishes with npm exiting `exitCode` after `meanwhile` is given the config file's path; returns the outcome, what was
   * logged, npm's arguments, and the config file they name, as npm saw it.
   */
  async function publish(exitCode: number, meanwhile: (configPath: string) => void = () => {}) {
    const { logs, layer } = capturedLogs();
    const argv: Array<string> = [];
    const configs: Array<{ readonly path: string; readonly text: string }> = [];
    const osPlatform = OSPlatformImpl.mockLayer({
      *spawnProcess({ args }: SpawnProcessInput) {
        argv.push(...args);
        for (const path of Option.toArray(valueOf(args, "--userconfig"))) {
          configs.push({ path, text: readFileSync(path, "utf8") });
          meanwhile(path);
        }
        return { exitCode, stdout: "", stderr: "" };
      },
    });
    const result = await Effect.runPromise(
      pipe(
        effunct(function* () {
          yield* (yield* libraryModules.Npm).publish({ tarballPath: "/demo.tgz", tag: "latest" });
        })(),
        Effect.provide(pipe(NpmImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer))),
        Effect.provide(layer),
        Effect.result,
      ),
    );
    return { result, logs, argv, configs };
  }
  const ARGUMENTS = ["npm@^11.5.1", "publish", "/demo.tgz", "--tag", "latest", "--access", "public"];

  test.each([
    { name: "succeeds", exitCode: 0, failure: [] },
    { name: "fails", exitCode: 1, failure: ["npm publish failed for /demo.tgz with exit code 1"] },
  ])("gives npm the token in a file that is gone once it $name", async ({ exitCode, failure }) => {
    setToken(Option.some("secret"));
    const { result, argv, configs } = await publish(exitCode);
    const { path, text } = Option.getOrThrow(Arr.head(configs));
    expect(Option.toArray(Result.getFailure(result))).toEqual([...failure]);
    expect(argv).toEqual([...ARGUMENTS, "--userconfig", path]);
    expect(text).toBe("//registry.npmjs.org/:_authToken=secret\n");
    expect(existsSync(path)).toBe(false);
  });

  test("says which file still holds the token when it can't delete it, and the release stands", async () => {
    setToken(Option.some("secret"));
    // A folder with something in it in the file's place, which deleting a file leaves alone.
    const { result, logs, configs } = await publish(0, (path) => {
      rmSync(path);
      mkdirSync(join(path, "in-it"), { recursive: true });
    });
    const { path } = Option.getOrThrow(Arr.head(configs));
    rmSync(path, { recursive: true });
    expect(Result.isSuccess(result)).toBe(true);
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^Error: Could not delete ${path}, which holds NPM_TOKEN\\. Delete it: `))]);
    expect(logs.join("\n")).not.toContain("secret");
  });

  test("deletes the token's file when writing it failed, and publishes nothing", async () => {
    setToken(Option.some("secret"));
    setVariable("TMPDIR", Option.some(join(scratch, "not-there")));
    const { result, logs, argv } = await publish(0);
    expect(result).toEqual(Result.fail(expect.stringMatching(new RegExp(`^Cannot write ${join(scratch, "not-there")}/jive-npmrc-`))));
    expect({ logs, argv }).toEqual({ logs: [], argv: [] });
  });

  test.each([
    { name: "unset", maybeToken: Option.none<string>() },
    { name: "empty", maybeToken: Option.some("") },
  ])("names no config when NPM_TOKEN is $name", async ({ maybeToken }) => {
    setToken(maybeToken);
    expect((await publish(0)).argv).toEqual(ARGUMENTS);
  });
});

describe("pack", () => {
  test.skipIf(isRoot)("says which cache is left when it can't be deleted, and the tarball stands", async () => {
    const { logs, layer } = capturedLogs();
    const caches: Array<string> = [];
    const osPlatform = OSPlatformImpl.mockLayer({
      *spawnProcess({ args }: SpawnProcessInput) {
        const cache = Option.getOrThrow(valueOf(args, "--cache"));
        caches.push(cache);
        mkdirSync(join(cache, "closed"));
        writeFileSync(join(cache, "closed", "file"), "");
        chmodSync(join(cache, "closed"), 0o555);
        return found('[{"filename":"demo.tgz","integrity":"sha512-x"}]');
      },
    });
    const packed = await Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.Npm).pack("/demo", "/out");
        })(),
        Effect.provide(pipe(NpmImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer))),
        Effect.provide(layer),
      ),
    );
    const cache = Option.getOrThrow(Arr.head(caches));
    chmodSync(join(cache, "closed"), 0o755);
    rmSync(cache, { recursive: true });
    expect(packed).toEqual({ path: "/out/demo.tgz", integrity: "sha512-x" });
    expect(logs).toEqual([expect.stringMatching(new RegExp(`^Warn: Could not delete npm's temporary cache ${cache}: `))]);
  });

  test("reports the integrity a registry lists once the tarball is published: sha512 of its bytes", async () => {
    const packageDir = mkdtempSync(join(scratch, "package-"));
    const outDir = mkdtempSync(join(scratch, "out-"));
    // npm keeps a compile cache in the temporary folder, which is then removed with the rest of this test's files.
    const host = new OSPlatformImpl();
    const osPlatform = OSPlatformImpl.mockLayer({
      *spawnProcess(spawn: SpawnProcessInput) {
        return yield* host.spawnProcess({ ...spawn, maybeEnv: Option.some({ ...currentEnvironment(), TMPDIR: scratch }) });
      },
    });
    writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "@test/demo", version: "1.0.0-latest-linux-x64" }));
    writeFileSync(join(packageDir, "binary"), "pretend this is a compiled executable");

    const tarball = await Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.Npm).pack(packageDir, outDir);
        })(),
        Effect.provide(pipe(NpmImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer))),
      ),
    );
    expect(tarball.path).toBe(join(outDir, "test-demo-1.0.0-latest-linux-x64.tgz"));
    expect(tarball.integrity).toBe(`sha512-${createHash("sha512").update(readFileSync(tarball.path)).digest("base64")}`);
  }, 120_000);
});

describe("setupPackageRegistry", () => {
  const ENV_KEYS = [
    "CI",
    "GITHUB_ACTIONS",
    "JIVE_ORGANIZATION",
    "GITHUB_REPOSITORY_OWNER",
    "GITHUB_REPOSITORY",
    "GITHUB_WORKFLOW_REF",
    "JIVE_PIPELINE_CONTEXT",
    "JIVE_DEPLOY_ENVIRONMENT",
    "NPM_TOKEN",
    "GITHUB_TOKEN",
    "ACTIONS_ID_TOKEN_REQUEST_URL",
    "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  ] as const;

  const setEnv = (name: string, maybeValue: Option.Option<string>) =>
    Option.match(maybeValue, {
      onNone: () => {
        delete process.env[name];
      },
      onSome: (value) => {
        process.env[name] = value;
      },
    });

  async function withIsolatedEnv<A>(overrides: Readonly<Record<string, string>>, body: () => Promise<A>): Promise<A> {
    const saved = ENV_KEYS.map((key) => [key, Option.fromUndefinedOr(process.env[key])] as const);
    try {
      for (const key of ENV_KEYS) delete process.env[key];
      for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
      return await body();
    } finally {
      for (const [key, maybePrev] of saved) setEnv(key, maybePrev);
    }
  }

  async function runSetup(options: {
    readonly env: Readonly<Record<string, string>>;
    readonly input: SetupPackageRegistryInput;
    readonly maybeJiveBin: Option.Option<string>;
    readonly spawnResult: Result.Result<ProcessResult, string>;
  }) {
    const { logs, layer } = capturedLogs();
    const spawned: Array<{
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly maybeEnv: Option.Option<Readonly<Record<string, string>>>;
      readonly maybeTimeoutMs: Option.Option<number>;
      readonly jiveHomeExistedDuringRun: boolean;
    }> = [];
    const osPlatform = OSPlatformImpl.mockLayer({
      *findExecutable() {
        return options.maybeJiveBin;
      },
      *spawnProcess(spawn: SpawnProcessInput) {
        const maybeJiveHome = Option.flatMap(spawn.maybeEnv, (childEnv) => Rec.get(childEnv, "JIVE_HOME"));
        spawned.push({
          command: spawn.command,
          args: spawn.args,
          maybeEnv: spawn.maybeEnv,
          maybeTimeoutMs: spawn.maybeTimeoutMs,
          jiveHomeExistedDuringRun: Option.exists(maybeJiveHome, (dir) => existsSync(dir)),
        });
        if (Result.isFailure(options.spawnResult)) return yield* Effect.fail(options.spawnResult.failure);
        return options.spawnResult.success;
      },
    });
    const npmLayer = pipe(NpmImpl.Layer, Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer));
    const result = await withIsolatedEnv(options.env, () =>
      Effect.runPromise(
        pipe(
          effunct(function* () {
            yield* (yield* libraryModules.Npm).setupPackageRegistry(options.input);
          })(),
          Effect.provide(npmLayer),
          Effect.provide(layer),
          Effect.result,
        ),
      ),
    );
    return { result, logs, spawned };
  }

  const CI_ENV: Readonly<Record<string, string>> = {
    CI: "true",
    GITHUB_ACTIONS: "true",
    JIVE_ORGANIZATION: "jive-sh",
    GITHUB_REPOSITORY: "jive-sh/jive-abstract-library",
    GITHUB_WORKFLOW_REF: "jive-sh/jive-abstract-library/.github/workflows/pipeline.yml@refs/heads/main",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-secret",
    NPM_TOKEN: "npm_secretvalue12345",
    GITHUB_TOKEN: "ghs_secretvalue",
  };

  test("invokes jive with exact args, isolated JIVE_HOME, stripped secrets, and timeout on success", async () => {
    const { result, logs, spawned } = await runSetup({
      env: CI_ENV,
      input: {
        packageName: "jive-abstract-library",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      spawnResult: Result.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(spawned).toHaveLength(1);
    const call = Option.getOrThrow(Arr.head(spawned));
    expect(call.command).toBe("/usr/local/bin/jive");
    expect(call.args).toEqual([
      "org",
      "jive-sh",
      "on",
      "package-registry.package",
      "setup",
      "--id",
      "jive-abstract-library",
      "--repository",
      "jive-sh/jive-abstract-library",
      "--workflowFile",
      "pipeline.yml",
      "--environment",
      "latest",
    ]);
    expect(call.maybeTimeoutMs).toEqual(Option.some(DEFAULT_PACKAGE_REGISTRY_SETUP_TIMEOUT_MS));
    expect(call.jiveHomeExistedDuringRun).toBe(true);

    const childEnv = Option.getOrThrow(call.maybeEnv);
    expect("NPM_TOKEN" in childEnv).toBe(false);
    expect("GITHUB_TOKEN" in childEnv).toBe(false);
    expect(Rec.get(childEnv, "ACTIONS_ID_TOKEN_REQUEST_TOKEN")).toEqual(Option.some("oidc-request-secret"));
    const jiveHome = Option.getOrThrow(Rec.get(childEnv, "JIVE_HOME"));
    expect(existsSync(jiveHome)).toBe(false);
    expect(logs).toEqual(["Info: Configured npm trusted publishing for jive-abstract-library via jive org jive-sh"]);
  });

  test("falls back to bunx @jive-sh/jive when jive is not on PATH and omits optional flags when absent", async () => {
    const { result, spawned } = await runSetup({
      env: { CI: "true", JIVE_ORGANIZATION: "jive-sh", GITHUB_REPOSITORY: "jive-sh/demo" },
      input: {
        packageName: "@jive-sh/demo",
        maybeEnvironment: Option.none(),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.none(),
      spawnResult: Result.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    });

    expect(Result.isSuccess(result)).toBe(true);
    const call = Option.getOrThrow(Arr.head(spawned));
    expect(call.command).toBe("bunx");
    expect(call.args).toEqual([
      "@jive-sh/jive",
      "org",
      "jive-sh",
      "on",
      "package-registry.package",
      "setup",
      "--id",
      "@jive-sh/demo",
      "--repository",
      "jive-sh/demo",
    ]);
  });

  test("fails open with a single redacted warning when jive exits nonzero or refuses", async () => {
    const { result, logs, spawned } = await runSetup({
      env: CI_ENV,
      input: {
        packageName: "jive-abstract-library",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      spawnResult: Result.succeed({
        exitCode: 1,
        stdout: "",
        stderr: "connector refused:\nmissing grant for Bearer oidc-request-secret with npm_secretvalue12345\n",
      }),
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(spawned).toHaveLength(1);
    const childEnv = Option.getOrThrow(Option.getOrThrow(Arr.head(spawned)).maybeEnv);
    expect(existsSync(Option.getOrThrow(Rec.get(childEnv, "JIVE_HOME")))).toBe(false);
    expect(logs).toHaveLength(1);
    const warning = Option.getOrThrow(Arr.head(logs));
    expect(warning).toMatch(/^Warn: Skipping npm trusted publishing setup for jive-abstract-library \(exit code 1\): /);
    expect(warning).not.toContain("\n");
    expect(warning).not.toContain("oidc-request-secret");
    expect(warning).not.toContain("npm_secretvalue12345");
  });

  test("fails open with a single warning when spawning jive fails", async () => {
    const { result, logs } = await runSetup({
      env: CI_ENV,
      input: {
        packageName: "jive-abstract-library",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.none(),
      spawnResult: Result.fail("Failed to run bunx: ENOENT"),
    });

    expect(Result.isSuccess(result)).toBe(true);
    expect(logs).toEqual(["Warn: Skipping npm trusted publishing setup for jive-abstract-library: Failed to run bunx: ENOENT"]);
  });

  test("skips cleanly without spawning when not in CI or when org/repo context is absent", async () => {
    const outsideCi = await runSetup({
      env: { JIVE_ORGANIZATION: "jive-sh", GITHUB_REPOSITORY: "jive-sh/jive-abstract-library" },
      input: {
        packageName: "jive-abstract-library",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      spawnResult: Result.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(Result.isSuccess(outsideCi.result)).toBe(true);
    expect(outsideCi.spawned).toEqual([]);
    expect(outsideCi.logs).toEqual([]);

    const missingRepo = await runSetup({
      env: { CI: "true", JIVE_ORGANIZATION: "jive-sh" },
      input: {
        packageName: "jive-abstract-library",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
      },
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      spawnResult: Result.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    });
    expect(Result.isSuccess(missingRepo.result)).toBe(true);
    expect(missingRepo.spawned).toEqual([]);
    expect(missingRepo.logs).toEqual([]);
  });
});
