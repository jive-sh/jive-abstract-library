import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Array as Arr, Clock, Effect, Layer, Logger, Option, Record, Result, Schema, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { NpmImpl } from "../npm/impl";
import { Availability, type PlanReleaseInput, type SetupPackageRegistryInput } from "../npm/interface";
import { EXPECTED_PUBLISH_REGISTRY_ENV } from "../npm/registry-destination";
import { hostNpmPlatformLayer, startStandInRegistry } from "../npm/stand-in-registry";
import { currentEnvironment } from "../os-platform/environment";
import { OSPlatformImpl } from "../os-platform/impl";
import type { SpawnProcessInput } from "../os-platform/interface";
import { DeployerImpl } from "./impl";
import { parseReleaseDownloadTimes } from "./download-times";
import { CI_STEP_TIMINGS_ENV } from "../../public/ci-step-timing";
import { parseCiStepTimings } from "../../public/ci-telemetry";

const scratch = mkdtempSync(join(tmpdir(), "deployer-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PKG = "@test/demo";
const PLATFORMS = ["darwin-arm64", "linux-x64"] as const;

/** Each test starts from `BUILT` and says only what differs. */
interface Release {
  /**
   * How many checks of each platform package find it not yet downloadable; a platform left out never downloads.
   */
  readonly downloadableAfter: Readonly<Record<string, number>>;
  /** The fields the built base package's manifest has beside its name and version. */
  readonly manifestFields: object;
  /** The fake registry, spec (`<name>@<version>`) to integrity, to share it with an earlier run; publishing adds to it. */
  readonly registry: Map<string, string>;
  /** Which build this is. */
  readonly build: string;
  /** A package (`base` or a platform) whose publish fails, as a run cancelled or failing there would stop. */
  readonly maybeFailingPublish: Option.Option<string>;
  /** A package (`base` or a platform) whose pack fails. */
  readonly maybeFailingPack: Option.Option<string>;
  /** Real-time delay per `Npm.publish` call, to expose any overlapping concurrent publishes. */
  readonly publishDelayMs: number;
  /** Whether the registry already knows the package name before the first publish. */
  readonly packageExistsInitially: boolean;
}
const AT_ONCE = { "darwin-arm64": 0, "linux-x64": 0 };
const built = (): Release => ({
  downloadableAfter: AT_ONCE,
  manifestFields: {},
  registry: new Map(),
  build: "a",
  maybeFailingPublish: Option.none(),
  maybeFailingPack: Option.none(),
  publishDelayMs: 0,
  packageExistsInitially: true,
});
/** A registry that already lists the specs, with contents from another build. */
const registryListing = (...specs: ReadonlyArray<string>) => new Map(specs.map((spec) => [spec, "sha512-another-build"]));
const BuiltManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, version: Schema.String }));

/**
 * A built release of `PKG` 1.0.0 with two platform packages, and a fake npm that records each publish and
 * each availability check in `events`. Each tarball's integrity names the build and the folder it was packed
 * from, so two fixtures with the same `build` pack the same bytes.
 */
function release(input: Release) {
  const dir = mkdtempSync(join(scratch, "release-"));
  const write = (folder: string, manifest: object) => {
    mkdirSync(join(dir, "dist", folder), { recursive: true });
    writeFileSync(join(dir, "dist", folder, "package.json"), JSON.stringify(manifest));
  };
  write("base", { name: PKG, version: "1.0.0-local", ...input.manifestFields });
  for (const platform of PLATFORMS) write(platform, { name: `${PKG}-${platform}`, version: `1.0.0-local-${platform}` });

  const events: string[] = [];
  const setupCalls: SetupPackageRegistryInput[] = [];
  const publishOrder: string[] = [];
  let inFlightPublishes = 0;
  let maxInFlightPublishes = 0;
  const registries: Array<Option.Option<string>> = [];
  const checks = new Map<string, number>();
  const listed = input.registry;
  const packed = new Map<string, { spec: string; integrity: string }>();
  const npm = NpmImpl.mockLayer({
    *ensureAvailable() {
      return "11.0.0";
    },
    *pack(packageDir: string) {
      const label = basename(packageDir);
      if (Option.contains(input.maybeFailingPack, label)) return yield* Effect.fail(`npm pack failed for ${label}`);
      const { name, version } = Schema.decodeUnknownSync(BuiltManifest)(readFileSync(join(packageDir, "package.json"), "utf8"));
      const tarball = { path: `${packageDir}.tgz`, integrity: `sha512-${input.build}-${label}` };
      packed.set(tarball.path, { spec: `${name}@${version}`, integrity: tarball.integrity });
      return tarball;
    },
    *setupPackageRegistry(setup: SetupPackageRegistryInput) {
      setupCalls.push(setup);
      events.push(`setup ${setup.packageName}`);
    },
    *publish({ tarballPath }: { tarballPath: string }) {
      const label = basename(tarballPath, ".tgz");
      events.push(`publish ${label}`);
      inFlightPublishes += 1;
      maxInFlightPublishes = Math.max(maxInFlightPublishes, inFlightPublishes);
      publishOrder.push(`start ${label}`);
      if (input.publishDelayMs > 0) {
        yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, input.publishDelayMs)));
      }
      publishOrder.push(`finish ${label}`);
      inFlightPublishes -= 1;
      if (Option.contains(input.maybeFailingPublish, label)) return yield* Effect.fail(`npm publish failed for ${tarballPath} with exit code 1`);
      const { spec, integrity } = Option.getOrThrow(Option.fromUndefinedOr(packed.get(tarballPath)));
      listed.set(spec, integrity);
    },
    *packageExists() {
      return input.packageExistsInitially || listed.size > 0;
    },
    *versionExists({ spec }: { spec: string }) {
      return listed.has(spec);
    },
    *publishedIntegrity({ spec }: { spec: string }) {
      return Option.fromUndefinedOr(listed.get(spec));
    },
    *planRelease({ name, version, registry, isPrivate }: PlanReleaseInput) {
      registries.push(registry);
      events.push(`planRelease ${isPrivate ? "private " : ""}${name}@${version}`);
      return listed.has(`${name}@${version}`)
        ? { deploy: false as const }
        : { deploy: true as const, url: `https://www.npmjs.com/package/${name}/v/${version}` };
    },
    *availability({ spec, registry }: { spec: string; registry: Option.Option<string> }) {
      registries.push(registry);
      const count = Option.getOrElse(Option.fromUndefinedOr(checks.get(spec)), () => 0) + 1;
      checks.set(spec, count);
      events.push(`check ${spec}`);
      const maybeAfter = Record.findFirst(input.downloadableAfter, (_after, platform) => spec.endsWith(platform));
      return Option.exists(maybeAfter, ([, after]) => count > after)
        ? Availability.Downloadable({ tarballUrl: `https://registry.example/${spec}.tgz` })
        : Availability.NotYet({ reason: "the registry does not list it yet" });
    },
  });
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return dir;
    },
  });
  return {
    dir,
    events,
    setupCalls,
    publishOrder,
    maxInFlightPublishes: () => maxInFlightPublishes,
    registries,
    listed,
    layer: pipe(DeployerImpl.Layer, Layer.provideMerge(npm), Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer)),
  };
}

/**
 * Deploys to `latest` and returns the outcome and what was logged. With `writeJobSummary`, the deploy is given a job
 * summary file in the fixture's folder, which `readJobSummary` reads. The deploy's own sleep moves the test clock on by
 * its length and ends at once: a clock moved from outside would have to guess when the deploy's file work, which takes
 * real time, has reached that sleep, and one moved too early leaves the deploy asleep forever.
 */
async function deploy(fixture: ReturnType<typeof release>, writeJobSummary = false) {
  const jobSummaryPath = join(fixture.dir, "job-summary.md");
  if (writeJobSummary) writeFileSync(jobSummaryPath, "Earlier step's summary\n");
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  const result = await Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const testClock = yield* TestClock.make();
        return yield* pipe(
          Effect.result(
            effunct(function* () {
              yield* (yield* libraryModules.Deployer).deploy({
                environment: "latest",
                sourceCommitSha: "abcdef1234",
                maybeJobSummaryPath: writeJobSummary ? Option.some(jobSummaryPath) : Option.none(),
                maybeRepository: Option.some({ owner: "test-org", name: "demo" }),
              });
            })(),
          ),
          Effect.provideService(Clock.Clock, { ...testClock, sleep: testClock.adjust }),
        );
      }),
      Effect.scoped,
      Effect.provide(fixture.layer),
      Effect.provide(Logger.layer([capture])),
    ),
  );
  return { result, logs, readJobSummary: () => readFileSync(jobSummaryPath, "utf8") };
}

describe("publishing a release", () => {
  test("publishes the base package only after every platform package downloads, logging the wait", async () => {
    const fixture = release({ ...built(), downloadableAfter: { "darwin-arm64": 0, "linux-x64": 2 } });
    const { result, logs } = await deploy(fixture, true);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.events).toEqual([
      `setup ${PKG}`,
      "publish darwin-arm64",
      "publish linux-x64",
      `check ${PKG}@1.0.0-latest-darwin-arm64`,
      `check ${PKG}@1.0.0-latest-linux-x64`,
      `check ${PKG}@1.0.0-latest-linux-x64`,
      `check ${PKG}@1.0.0-latest-linux-x64`,
      "publish base",
    ]);
    expect(logs).toContain(
      "Waiting for npm's registry to serve all 2 platform packages before publishing the base package (checking every 10 seconds, for up to 15 minutes)",
    );
    expect(logs).toContain(`  Still waiting after 0s for linux-x64 (${PKG}@1.0.0-latest-linux-x64): the registry does not list it yet`);
    expect(logs).toContain(`  - linux-x64 downloads after 20s: https://registry.example/${PKG}@1.0.0-latest-linux-x64.tgz`);
  });

  test("leaves the base package unpublished when a platform package never downloads", async () => {
    const fixture = release({ ...built(), downloadableAfter: { "darwin-arm64": 0 } });
    const { result, readJobSummary } = await deploy(fixture, true);
    expect(fixture.events).not.toContain("publish base");
    expect(Result.isFailure(result) && result.failure).toBe(
      "After 15 minutes the registry still does not serve every platform package, so the base package was not published:" +
        ` linux-x64 (${PKG}@1.0.0-latest-linux-x64): the registry does not list it yet`,
    );
    expect(readJobSummary()).toContain("| darwin-arm64 | 0s |\n| linux-x64 | not downloadable after 15 minutes |\n");
  });

  test("appends each platform package's download time to the job summary, slowest last", async () => {
    const fixture = release({ ...built(), downloadableAfter: { "darwin-arm64": 1, "linux-x64": 0 } });
    const { result, readJobSummary } = await deploy(fixture, true);
    expect(Result.isSuccess(result)).toBe(true);
    expect(readJobSummary()).toBe(
      [
        "Earlier step's summary",
        `### Platform package download times: ${PKG}@1.0.0`,
        "",
        "Seconds from publishing every platform package until each downloads from the registry (checked every 10 seconds, for up to 15 minutes).",
        "",
        "| Platform | Downloads after |",
        "| --- | --- |",
        "| linux-x64 | 0s |",
        "| darwin-arm64 | 10s |",
        "",
      ].join("\n"),
    );
  });

  test("logs download times that read back as the release's times", async () => {
    const fixture = release({ ...built(), downloadableAfter: { "darwin-arm64": 0, "linux-x64": 2 } });
    const { logs } = await deploy(fixture);
    expect(parseReleaseDownloadTimes(logs)).toEqual([
      {
        packageName: PKG,
        version: "1.0.0",
        distTag: "latest",
        downloads: [
          { platform: "darwin-arm64", seconds: 0 },
          { platform: "linux-x64", seconds: 20 },
        ],
      },
    ]);
  });

  test("publishes platform packages sequentially so npm never receives concurrent publishes for the same package", async () => {
    const fixture = release({ ...built(), publishDelayMs: 20 });
    const { result, logs } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.maxInFlightPublishes()).toBe(1);
    expect(fixture.publishOrder).toEqual(["start darwin-arm64", "finish darwin-arm64", "start linux-x64", "finish linux-x64", "start base", "finish base"]);
    expect(logs).toContain("Publishing 2 platform package(s) sequentially");
  });

  test("waits for a brand-new package to become visible after the first platform publish, then publishes remaining platforms sequentially", async () => {
    const fixture = release({ ...built(), packageExistsInitially: false, publishDelayMs: 20 });
    const { result, logs } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.maxInFlightPublishes()).toBe(1);
    expect(fixture.publishOrder).toEqual(["start darwin-arm64", "finish darwin-arm64", "start linux-x64", "finish linux-x64", "start base", "finish base"]);
    expect(logs).toContain(`${PKG} does not exist on the registry yet, so darwin-arm64 publishes first to create it`);
    expect(logs).toContain(`Registry shows ${PKG} (check 1)`);
    expect(logs).toContain("Publishing 1 platform package(s) sequentially");
  });

  test("checks the registry the package publishes to", async () => {
    const fixture = release({ ...built(), manifestFields: { publishConfig: { registry: "https://registry.example/" } } });
    const { result, logs } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.registries).toEqual([Option.some("https://registry.example/"), Option.some("https://registry.example/")]);
    expect(logs).toContain(
      "Waiting for https://registry.example/ to serve all 2 platform packages before publishing the base package (checking every 10 seconds, for up to 15 minutes)",
    );
  });
});

describe("running a release again after an earlier run stopped partway", () => {
  test("publishes what the earlier run left out, skipping platform packages it published with the same contents", async () => {
    const registry = new Map<string, string>();
    const first = release({ ...built(), registry, maybeFailingPublish: Option.some("linux-x64") });
    const { result: firstResult } = await deploy(first);
    expect(Result.isFailure(firstResult)).toBe(true);
    expect([...registry.keys()]).toEqual([`${PKG}@1.0.0-latest-darwin-arm64`]);

    const rerun = release({ ...built(), registry });
    const { result, logs } = await deploy(rerun);
    expect(Result.isSuccess(result)).toBe(true);
    expect(rerun.events).toEqual([
      `setup ${PKG}`,
      "publish linux-x64",
      `check ${PKG}@1.0.0-latest-darwin-arm64`,
      `check ${PKG}@1.0.0-latest-linux-x64`,
      "publish base",
    ]);
    expect(logs).toContain("  - darwin-arm64 is already on npm's registry with this build's contents, so it is not published again");
    expect(logs).toContain("Published 2 packages");
    expect([...registry.keys()].sort()).toEqual([`${PKG}@1.0.0`, `${PKG}@1.0.0-latest-darwin-arm64`, `${PKG}@1.0.0-latest-linux-x64`]);
  });

  test("publishes only the base package when the earlier run published every platform package", async () => {
    const registry = new Map<string, string>();
    const first = release({ ...built(), registry, maybeFailingPublish: Option.some("base") });
    await deploy(first);

    const rerun = release({ ...built(), registry });
    const { result } = await deploy(rerun);
    expect(Result.isSuccess(result)).toBe(true);
    expect(rerun.events.filter((event) => event.startsWith("publish"))).toEqual(["publish base"]);
  });

  test("fails before publishing anything when a published platform package holds another build", async () => {
    const registry = new Map<string, string>();
    const first = release({ ...built(), registry, maybeFailingPublish: Option.some("linux-x64") });
    await deploy(first);

    const rerun = release({ ...built(), registry, build: "b" });
    const { result } = await deploy(rerun);
    expect(rerun.events).toEqual([]);
    expect(Result.isFailure(result) && result.failure).toBe(
      "npm's registry already lists 1 of this release's platform packages with contents other than this build's, so nothing was published:" +
        ` darwin-arm64 (${PKG}@1.0.0-latest-darwin-arm64): npm's registry has sha512-a-darwin-arm64, this build is sha512-b-darwin-arm64.` +
        " npm never replaces a published version, so release this build under a new version in package.json.",
    );
  });

  test("publishes nothing when the base package is already listed, since an earlier run finished the release", async () => {
    const fixture = release({ ...built(), registry: registryListing(`${PKG}@1.0.0`) });
    const { result, logs } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.events).toEqual([]);
    expect(logs).toContain(`${PKG}@1.0.0 is already on npm's registry, so an earlier run released it and there is nothing to publish`);
  });
});

test("a deploy of a private package fails before it packs or publishes anything", async () => {
  const fixture = release({ ...built(), manifestFields: { private: true } });
  expect((await deploy(fixture)).result).toEqual(Result.fail(`${PKG} is marked private in its package.json, so it is never published`));
  expect(fixture.events).toEqual([]);
  expect(existsSync(join(fixture.dir, "dist", "base.tgz"))).toBe(false);
});

describe("planning a release", () => {
  const plan = (fixture: ReturnType<typeof release>, environment: string) =>
    Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.Deployer).plan({ environment, sourceCommitSha: "abcdef1234" });
        })(),
        Effect.provide(fixture.layer),
        Effect.provide(Logger.layer([])),
      ),
    );

  test("asks npm about the base package at this environment's version, and returns its answer", async () => {
    const fixture = release({ ...built(), registry: registryListing(`${PKG}@1.0.0`) });
    expect(await plan(fixture, "latest")).toEqual({ deploy: false });
    expect(fixture.events).toEqual([`planRelease ${PKG}@1.0.0`]);
  });

  test.each([
    { value: true, asked: `planRelease private ${PKG}@1.0.0` },
    { value: "true", asked: `planRelease private ${PKG}@1.0.0` },
    { value: false, asked: `planRelease ${PKG}@1.0.0` },
  ])("says whether the build is private when its manifest says $value", async ({ value, asked }) => {
    const fixture = release({ ...built(), manifestFields: { private: value } });
    await plan(fixture, "latest");
    expect(fixture.events).toEqual([asked]);
  });

  test("checks the version the environment stamps", async () => {
    const fixture = release({ ...built(), registry: registryListing(`${PKG}@1.0.0`) });
    expect(await plan(fixture, "preview")).toEqual({ deploy: true, url: `https://www.npmjs.com/package/${PKG}/v/1.0.0-preview-abcdef12` });
    expect(fixture.events).toEqual([`planRelease ${PKG}@1.0.0-preview-abcdef12`]);
  });

  test("asks the registry the package publishes to, or npm's configured one", async () => {
    const custom = release({ ...built(), manifestFields: { publishConfig: { registry: "https://registry.example/" } } });
    await plan(custom, "latest");
    expect(custom.registries).toEqual([Option.some("https://registry.example/")]);
    const configured = release(built());
    await plan(configured, "latest");
    expect(configured.registries).toEqual([Option.none()]);
  });

  test.each([
    { name: "no build", text: "{}", failure: "dist/base/package.json has no name or version — run the build first" },
    {
      name: "a release's stamp rather than a build's",
      text: '{"name":"x","version":"1.0.0"}',
      failure: 'dist/base/package.json version "1.0.0" is not a local build — run the build first',
    },
  ])("fails on a dist/ that holds $name", async ({ text, failure }) => {
    const fixture = release(built());
    writeFileSync(join(fixture.dir, "dist", "base", "package.json"), text);
    expect((await deploy(fixture)).result).toEqual(Result.fail(failure));
  });
});

describe("installing the build on this machine", () => {
  /** Installs a build on a linux-x64 machine, recording what npm and the installer are asked for. */
  async function installLocally(fixture: ReturnType<typeof release>, installerExitCode: number) {
    const asked: Array<string> = [];
    const logs: Array<string> = [];
    const machine = Layer.mergeAll(
      OSPlatformImpl.mockLayer({
        *getCurrentDirectory() {
          return fixture.dir;
        },
        *getCurrentPlatform() {
          return { os: "linux", cpu: "x64" };
        },
        *spawnProcess({ command, args }: SpawnProcessInput) {
          asked.push([command, ...args].join(" "));
          return { exitCode: installerExitCode, stdout: "", stderr: "" };
        },
      }),
      NpmImpl.mockLayer({
        *ensureAvailable() {
          return "11.0.0";
        },
        *pack(packageDir: string) {
          asked.push(`pack ${packageDir}`);
          writeFileSync(`${packageDir}.tgz`, "");
          return { path: `${packageDir}.tgz`, integrity: "sha512-a" };
        },
        *installTarball({ alias, tarballPath }: { alias: string; tarballPath: string }) {
          asked.push(`install ${alias} from ${tarballPath}`);
        },
      }),
    );
    const result = await Effect.runPromise(
      pipe(
        effunct(function* () {
          yield* (yield* libraryModules.Deployer).installLocally();
        })(),
        Effect.result,
        Effect.provide(pipe(DeployerImpl.Layer, Layer.provideMerge(machine), Layer.provideMerge(BunFileSystem.layer))),
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              logs.push(String(message));
            }),
          ]),
        ),
      ),
    );
    return { result, asked, logs };
  }

  /** A build whose install left the package's installer where the deploy looks for it. */
  const installed = () => {
    const fixture = release(built());
    const installer = join(fixture.dir, "node_modules", `${PKG}-local`, "postinstall.cjs");
    mkdirSync(join(installer, ".."), { recursive: true });
    writeFileSync(installer, "");
    return { fixture, installer };
  };

  test("installs the base package and this machine's platform package, then runs the installer without registering daemons", async () => {
    const { fixture, installer } = installed();
    const { result, asked, logs } = await installLocally(fixture, 0);
    const dist = (folder: string) => join(fixture.dir, "dist", folder);
    expect(Result.isSuccess(result)).toBe(true);
    expect(asked).toEqual([
      `pack ${dist("base")}`,
      `install ${PKG}-local from ${dist("base.tgz")}`,
      `install ${PKG}-linux-x64 from ${dist("linux-x64")}`,
      `node ${installer} --repair-only`,
    ]);
    expect(readFileSync(join(dist("base"), "package.json"), "utf8")).toBe(
      `{\n  "name": "${PKG}",\n  "version": "1.0.0-local",\n  "optionalDependencies": {\n    "${PKG}-linux-x64": "file:${dist("linux-x64")}"\n  }\n}\n`,
    );
    expect(readFileSync(join(dist("linux-x64"), "package.json"), "utf8")).toBe(`{\n  "name": "${PKG}-linux-x64",\n  "version": "1.0.0-local-linux-x64"\n}\n`);
    expect(logs).toEqual([
      `Installing ${PKG}`,
      "Commit unknown, built from version 1.0.0 in dist",
      "Packages (local-only, no tags):",
      "  - base: 1.0.0-local",
      "  - linux-x64: 1.0.0-local-linux-x64",
      "Installing npm 11.0.0",
      "Packing 1 package",
      "  - base packed",
      `Installed ${PKG}-local@1.0.0-local locally`,
      `Installed ${PKG}-linux-x64 locally`,
    ]);
  });

  test("fails when the installer does", async () => {
    expect((await installLocally(installed().fixture, 3)).result).toEqual(Result.fail("postinstall.cjs failed with exit code 3"));
  });
});

describe("CI step timings during deploy", () => {
  async function deployWithTimings(fixture: ReturnType<typeof release>) {
    const timingsFile = join(fixture.dir, "deploy-timings.jsonl");
    const maybePrev = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
    process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
    try {
      const { result } = await deploy(fixture);
      const timings = existsSync(timingsFile) ? parseCiStepTimings(readFileSync(timingsFile, "utf8")) : [];
      return { result, timings };
    } finally {
      if (Option.isSome(maybePrev)) {
        process.env[CI_STEP_TIMINGS_ENV] = maybePrev.value;
      } else {
        Reflect.deleteProperty(process.env, CI_STEP_TIMINGS_ENV);
      }
    }
  }

  test("records deploy:pack, deploy:publish:<platform>, deploy:wait-npm, and deploy:publish:base on success", async () => {
    const existing = await deployWithTimings(release(built()));
    expect(Result.isSuccess(existing.result)).toBe(true);
    expect(existing.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "deploy:pack", outcome: "success" },
      { step: "deploy:publish:darwin-arm64", outcome: "success" },
      { step: "deploy:publish:linux-x64", outcome: "success" },
      { step: "deploy:wait-npm", outcome: "success" },
      { step: "deploy:publish:base", outcome: "success" },
    ]);
    for (const entry of existing.timings) {
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
      expect(Option.isSome(entry.maybeStartedAtMs)).toBe(true);
    }

    const brandNew = await deployWithTimings(release({ ...built(), packageExistsInitially: false }));
    expect(Result.isSuccess(brandNew.result)).toBe(true);
    expect(brandNew.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "deploy:pack", outcome: "success" },
      { step: "deploy:publish:darwin-arm64", outcome: "success" },
      { step: "deploy:publish:linux-x64", outcome: "success" },
      { step: "deploy:wait-npm", outcome: "success" },
      { step: "deploy:publish:base", outcome: "success" },
    ]);
  });

  test("records failure outcomes for deploy:pack, deploy:publish:<platform>, deploy:wait-npm, and deploy:publish:base", async () => {
    const failedPack = await deployWithTimings(release({ ...built(), maybeFailingPack: Option.some("linux-x64") }));
    expect(Result.isFailure(failedPack.result)).toBe(true);
    expect(failedPack.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([{ step: "deploy:pack", outcome: "failure" }]);

    const failedPlatformPublish = await deployWithTimings(release({ ...built(), maybeFailingPublish: Option.some("linux-x64") }));
    expect(Result.isFailure(failedPlatformPublish.result)).toBe(true);
    expect(failedPlatformPublish.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "deploy:pack", outcome: "success" },
      { step: "deploy:publish:darwin-arm64", outcome: "success" },
      { step: "deploy:publish:linux-x64", outcome: "failure" },
    ]);

    const failedWait = await deployWithTimings(release({ ...built(), downloadableAfter: { "darwin-arm64": 0 } }));
    expect(Result.isFailure(failedWait.result)).toBe(true);
    expect(failedWait.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "deploy:pack", outcome: "success" },
      { step: "deploy:publish:darwin-arm64", outcome: "success" },
      { step: "deploy:publish:linux-x64", outcome: "success" },
      { step: "deploy:wait-npm", outcome: "failure" },
    ]);

    const failedBasePublish = await deployWithTimings(release({ ...built(), maybeFailingPublish: Option.some("base") }));
    expect(Result.isFailure(failedBasePublish.result)).toBe(true);
    expect(failedBasePublish.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "deploy:pack", outcome: "success" },
      { step: "deploy:publish:darwin-arm64", outcome: "success" },
      { step: "deploy:publish:linux-x64", outcome: "success" },
      { step: "deploy:wait-npm", outcome: "success" },
      { step: "deploy:publish:base", outcome: "failure" },
    ]);
  });
});

test.skipIf(process.platform === "win32")(
  "deploy restores 0755 on all non-Windows multi-call-binary files before packing so executable bits survive into tarballs",
  async () => {
    const fixture = release(built());
    const darwinBin = join(fixture.dir, "dist", "darwin-arm64", "multi-call-binary");
    const linuxBin = join(fixture.dir, "dist", "linux-x64", "multi-call-binary");
    for (const bin of [darwinBin, linuxBin]) {
      writeFileSync(bin, "#!/bin/sh\necho ok\n");
      chmodSync(bin, 0o644);
      expect(statSync(bin).mode & 0o777).toBe(0o644);
    }

    const { result } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(statSync(darwinBin).mode & 0o777).toBe(0o755);
    expect(statSync(linuxBin).mode & 0o777).toBe(0o755);
  },
);

describe("npm trusted publishing setup during deploy", () => {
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

  test("calls setupPackageRegistry once per unique package name before any publish", async () => {
    const fixture = release(built());
    const { result } = await deploy(fixture);
    expect(Result.isSuccess(result)).toBe(true);
    expect(fixture.setupCalls).toEqual([
      {
        packageName: PKG,
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.some({ owner: "test-org", name: "demo" }),
      },
    ]);
    const setupIndex = fixture.events.indexOf(`setup ${PKG}`);
    const firstPublishIndex = fixture.events.findIndex((event) => event.startsWith("publish "));
    expect(setupIndex).toBe(0);
    expect(firstPublishIndex).toBeGreaterThan(setupIndex);
  });

  const isNpmSubcommand = (args: ReadonlyArray<string>, subcommand: string): boolean => Option.contains(Arr.get(args, 1), subcommand);

  async function runEndToEndDeploy(options: {
    readonly env: Readonly<Record<string, string>>;
    readonly maybeRepository: Option.Option<{ readonly owner: string; readonly name: string }>;
    readonly maybeJiveBin: Option.Option<string>;
    readonly setupOutcome: Result.Result<{ readonly exitCode: number; readonly stderr: string }, string>;
  }) {
    const dir = mkdtempSync(join(scratch, "e2e-setup-"));
    const write = (folder: string, manifest: object) => {
      mkdirSync(join(dir, "dist", folder), { recursive: true });
      writeFileSync(join(dir, "dist", folder, "package.json"), JSON.stringify(manifest));
    };
    write("base", { name: PKG, version: "1.0.0-local" });
    for (const platform of PLATFORMS) write(platform, { name: `${PKG}-${platform}`, version: `1.0.0-local-${platform}` });

    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("", { status: 200 }) });
    const commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    const logs: Array<string> = [];
    const capture = Logger.make(({ logLevel, message }) => {
      logs.push(`${logLevel}: ${Array.isArray(message) ? message.join(" ") : String(message)}`);
    });

    const osPlatform = OSPlatformImpl.mockLayer({
      *getCurrentDirectory() {
        return dir;
      },
      *findExecutable() {
        return options.maybeJiveBin;
      },
      *spawnProcess({ command, args }: SpawnProcessInput) {
        commands.push({ command, args });
        if (args.includes("package-registry.package")) {
          if (Result.isFailure(options.setupOutcome)) return yield* Effect.fail(options.setupOutcome.failure);
          return { exitCode: options.setupOutcome.success.exitCode, stdout: "", stderr: options.setupOutcome.success.stderr };
        }
        if (isNpmSubcommand(args, "--version")) return { exitCode: 0, stdout: "11.5.1\n", stderr: "" };
        if (isNpmSubcommand(args, "pack")) {
          const packageDir = Option.getOrThrow(Arr.get(args, 2));
          const label = basename(packageDir);
          return { exitCode: 0, stdout: JSON.stringify([{ filename: `${label}.tgz`, integrity: `sha512-${label}` }]), stderr: "" };
        }
        if (isNpmSubcommand(args, "view")) {
          const field = Option.getOrThrow(Arr.get(args, 3));
          if (field === "name") return { exitCode: 0, stdout: JSON.stringify(PKG), stderr: "" };
          if (field === "dist.tarball") return { exitCode: 0, stdout: JSON.stringify(`${server.url.origin}/pkg.tgz`), stderr: "" };
          return { exitCode: 1, stdout: "", stderr: "npm error code E404" };
        }
        if (isNpmSubcommand(args, "publish")) return { exitCode: 0, stdout: "", stderr: "" };
        return yield* Effect.fail(`Unexpected spawn: ${command} ${args.join(" ")}`);
      },
    });

    const layer = pipe(
      DeployerImpl.Layer,
      Layer.provideMerge(NpmImpl.Layer),
      Layer.provideMerge(osPlatform),
      Layer.provideMerge(BunFileSystem.layer),
      Layer.provideMerge(FetchHttpClient.layer),
    );

    try {
      const result = await withIsolatedEnv(options.env, () =>
        Effect.runPromise(
          pipe(
            Effect.result(
              effunct(function* () {
                yield* (yield* libraryModules.Deployer).deploy({
                  environment: "latest",
                  sourceCommitSha: "abcdef1234",
                  maybeJobSummaryPath: Option.none(),
                  maybeRepository: options.maybeRepository,
                });
              })(),
            ),
            Effect.provide(layer),
            Effect.provide(Logger.layer([capture])),
          ),
        ),
      );
      return { result, commands, logs };
    } finally {
      await server.stop(true);
    }
  }

  test("invokes jive org <org> on package-registry.package setup once before npm publish and succeeds", async () => {
    const { result, commands } = await runEndToEndDeploy({
      env: {
        GITHUB_ACTIONS: "true",
        JIVE_ORGANIZATION: "jive-sh",
        GITHUB_REPOSITORY: "jive-sh/demo",
        GITHUB_WORKFLOW_REF: "jive-sh/demo/.github/workflows/pipeline.yml@refs/heads/main",
      },
      maybeRepository: Option.some({ owner: "jive-sh", name: "demo" }),
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      setupOutcome: Result.succeed({ exitCode: 0, stderr: "" }),
    });

    expect(Result.isSuccess(result)).toBe(true);
    const setupCalls = commands.filter(({ args }) => args.includes("package-registry.package"));
    const publishCalls = commands.filter(({ args }) => isNpmSubcommand(args, "publish"));
    expect(setupCalls).toEqual([
      {
        command: "/usr/local/bin/jive",
        args: [
          "org",
          "jive-sh",
          "on",
          "package-registry.package",
          "setup",
          "--id",
          PKG,
          "--repository",
          "jive-sh/demo",
          "--workflowFile",
          "pipeline.yml",
          "--environment",
          "latest",
        ],
      },
    ]);
    expect(publishCalls).toHaveLength(3);
    const setupIndex = commands.findIndex(({ args }) => args.includes("package-registry.package"));
    const firstPublishIndex = commands.findIndex(({ args }) => isNpmSubcommand(args, "publish"));
    expect(setupIndex).toBeGreaterThanOrEqual(0);
    expect(firstPublishIndex).toBeGreaterThan(setupIndex);
  });

  test("fails open on setup refusal or unavailable jive, logs a concise warning, and still runs npm publish", async () => {
    const refused = await runEndToEndDeploy({
      env: {
        CI: "true",
        JIVE_ORGANIZATION: "jive-sh",
        GITHUB_REPOSITORY: "jive-sh/demo",
        NPM_TOKEN: "npm_secretshouldnotleak",
      },
      maybeRepository: Option.some({ owner: "jive-sh", name: "demo" }),
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      setupOutcome: Result.succeed({ exitCode: 1, stderr: "npm connector is not bound (token npm_secretshouldnotleak)" }),
    });

    expect(Result.isSuccess(refused.result)).toBe(true);
    expect(refused.commands.filter(({ args }) => isNpmSubcommand(args, "publish"))).toHaveLength(3);
    const refusedWarnings = refused.logs.filter((line) => line.startsWith("Warn: Skipping npm trusted publishing setup"));
    expect(refusedWarnings).toHaveLength(1);
    expect(Option.getOrThrow(Arr.head(refusedWarnings))).not.toContain("npm_secretshouldnotleak");

    const unavailable = await runEndToEndDeploy({
      env: {
        CI: "true",
        JIVE_ORGANIZATION: "jive-sh",
        GITHUB_REPOSITORY: "jive-sh/demo",
      },
      maybeRepository: Option.some({ owner: "jive-sh", name: "demo" }),
      maybeJiveBin: Option.none(),
      setupOutcome: Result.fail("Failed to run bunx: ENOENT"),
    });

    expect(Result.isSuccess(unavailable.result)).toBe(true);
    expect(unavailable.commands.filter(({ args }) => isNpmSubcommand(args, "publish"))).toHaveLength(3);
    expect(unavailable.logs).toContain(`Warn: Skipping npm trusted publishing setup for ${PKG}: Failed to run bunx: ENOENT`);
  });

  test("skips package-registry setup cleanly when org/repo CI context is absent and still runs npm publish", async () => {
    const outsideCi = await runEndToEndDeploy({
      env: {},
      maybeRepository: Option.none(),
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      setupOutcome: Result.succeed({ exitCode: 0, stderr: "" }),
    });
    expect(Result.isSuccess(outsideCi.result)).toBe(true);
    expect(outsideCi.commands.filter(({ args }) => args.includes("package-registry.package"))).toEqual([]);
    expect(outsideCi.commands.filter(({ args }) => isNpmSubcommand(args, "publish"))).toHaveLength(3);

    const missingContextInCi = await runEndToEndDeploy({
      env: { CI: "true" },
      maybeRepository: Option.none(),
      maybeJiveBin: Option.some("/usr/local/bin/jive"),
      setupOutcome: Result.succeed({ exitCode: 0, stderr: "" }),
    });
    expect(Result.isSuccess(missingContextInCi.result)).toBe(true);
    expect(missingContextInCi.commands.filter(({ args }) => args.includes("package-registry.package"))).toEqual([]);
    expect(missingContextInCi.commands.filter(({ args }) => isNpmSubcommand(args, "publish"))).toHaveLength(3);
  });
});

describe("publishing end-to-end against an isolated stand-in test registry", () => {
  const ISOLATED_ENV_KEYS = [
    EXPECTED_PUBLISH_REGISTRY_ENV,
    "NPM_TOKEN",
    "npm_config_registry",
    "NPM_CONFIG_REGISTRY",
    "CI",
    "GITHUB_ACTIONS",
    "JIVE_ORGANIZATION",
    "GITHUB_REPOSITORY_OWNER",
    "GITHUB_REPOSITORY",
    "GITHUB_WORKFLOW_REF",
    "JIVE_PIPELINE_CONTEXT",
    "JIVE_DEPLOY_ENVIRONMENT",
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

  async function withIsolatedPublishEnv<A>(overrides: Readonly<Record<string, string>>, body: () => Promise<A>): Promise<A> {
    const saved = ISOLATED_ENV_KEYS.map((key) => [key, Option.fromUndefinedOr(process.env[key])] as const);
    try {
      for (const key of ISOLATED_ENV_KEYS) delete process.env[key];
      for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
      return await body();
    } finally {
      for (const [key, maybePrev] of saved) setEnv(key, maybePrev);
    }
  }

  function writeBuiltRelease(input: {
    readonly dir: string;
    readonly name: string;
    readonly maybeBaseRegistry: Option.Option<string>;
    readonly maybePlatformRegistry: Option.Option<string>;
  }) {
    const write = (folder: string, manifest: object) => {
      mkdirSync(join(input.dir, "dist", folder), { recursive: true });
      writeFileSync(join(input.dir, "dist", folder, "package.json"), JSON.stringify(manifest));
    };
    const publishConfigOf = (maybeRegistry: Option.Option<string>) =>
      Option.match(maybeRegistry, {
        onNone: () => ({}),
        onSome: (registry) => ({ publishConfig: { access: "public", registry } }),
      });
    write("base", { name: input.name, version: "1.0.0-local", license: "MIT", ...publishConfigOf(input.maybeBaseRegistry) });
    write("linux-x64", {
      name: `${input.name}-linux-x64`,
      version: "1.0.0-local-linux-x64",
      license: "MIT",
      os: ["linux"],
      cpu: ["x64"],
      files: ["multi-call-binary"],
      ...publishConfigOf(input.maybePlatformRegistry),
    });
    writeFileSync(join(input.dir, "dist", "linux-x64", "multi-call-binary"), "#!/bin/sh\necho ok\n");
  }

  async function runRealDeploy(input: { readonly dir: string; readonly envOverrides: Readonly<Record<string, string>> }) {
    const logs: Array<string> = [];
    const capture = Logger.make(({ logLevel, message }) => {
      logs.push(`${logLevel}: ${Array.isArray(message) ? message.join(" ") : String(message)}`);
    });
    const childEnv: Record<string, string> = {
      ...pipe(
        currentEnvironment(),
        Record.remove("NPM_TOKEN"),
        Record.remove("GITHUB_TOKEN"),
        Record.remove("ACTIONS_ID_TOKEN_REQUEST_URL"),
        Record.remove("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
        Record.remove("JIVE_ORGANIZATION"),
        Record.remove("GITHUB_REPOSITORY"),
        Record.remove("GITHUB_ACTIONS"),
        Record.remove("npm_config_registry"),
        Record.remove("NPM_CONFIG_REGISTRY"),
      ),
      TMPDIR: scratch,
      npm_config_cache: join(input.dir, "npm-cache"),
      npm_config_update_notifier: "false",
      BUN_CONFIG_REGISTRY: "http://127.0.0.1:1/",
      ...input.envOverrides,
    };
    const layer = pipe(
      DeployerImpl.Layer,
      Layer.provideMerge(NpmImpl.Layer),
      Layer.provideMerge(hostNpmPlatformLayer({ cwd: input.dir, env: childEnv })),
      Layer.provideMerge(BunFileSystem.layer),
      Layer.provideMerge(FetchHttpClient.layer),
    );
    const result = await withIsolatedPublishEnv(input.envOverrides, () =>
      Effect.runPromise(
        pipe(
          Effect.result(
            effunct(function* () {
              yield* (yield* libraryModules.Deployer).deploy({
                environment: "latest",
                sourceCommitSha: "abcdef1234",
                maybeJobSummaryPath: Option.none(),
                maybeRepository: Option.none(),
              });
            })(),
          ),
          Effect.provide(layer),
          Effect.provide(Logger.layer([capture])),
        ),
      ),
    );
    return { result, logs };
  }

  test("stops before any write when the resolved registry destination is missing or mismatched, then publishes cleanly to the verified stand-in registry", async () => {
    const standIn = startStandInRegistry({ token: "deployer-stand-in-test-token" });
    const packageName = "stand-in-deployer-fixture";

    try {
      // Negative test 1: missing destination stops before any write.
      const missingDir = mkdtempSync(join(scratch, "stand-in-missing-"));
      writeBuiltRelease({
        dir: missingDir,
        name: packageName,
        maybeBaseRegistry: Option.none(),
        maybePlatformRegistry: Option.none(),
      });
      const missing = await runRealDeploy({
        dir: missingDir,
        envOverrides: { [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url, NPM_TOKEN: standIn.token },
      });
      expect(Result.isFailure(missing.result)).toBe(true);
      expect(Result.isFailure(missing.result) && missing.result.failure).toContain("Refusing to write");
      expect(Result.isFailure(missing.result) && missing.result.failure).toContain("is missing");
      expect(standIn.writes).toEqual([]);

      // Negative test 2: mismatched base destination stops before any write.
      const mismatchedBaseDir = mkdtempSync(join(scratch, "stand-in-mismatch-base-"));
      writeBuiltRelease({
        dir: mismatchedBaseDir,
        name: packageName,
        maybeBaseRegistry: Option.some("https://registry.npmjs.org/"),
        maybePlatformRegistry: Option.some(standIn.url),
      });
      const mismatchedBase = await runRealDeploy({
        dir: mismatchedBaseDir,
        envOverrides: { [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url, NPM_TOKEN: standIn.token },
      });
      expect(Result.isFailure(mismatchedBase.result)).toBe(true);
      expect(Result.isFailure(mismatchedBase.result) && mismatchedBase.result.failure).toContain("Refusing to write");
      expect(Result.isFailure(mismatchedBase.result) && mismatchedBase.result.failure).toContain("does not match stand-in test registry");
      expect(standIn.writes).toEqual([]);

      // Negative test 3: mismatched platform destination stops before any write.
      const mismatchedPlatformDir = mkdtempSync(join(scratch, "stand-in-mismatch-platform-"));
      writeBuiltRelease({
        dir: mismatchedPlatformDir,
        name: packageName,
        maybeBaseRegistry: Option.some(standIn.url),
        maybePlatformRegistry: Option.some("http://127.0.0.1:1/"),
      });
      const mismatchedPlatform = await runRealDeploy({
        dir: mismatchedPlatformDir,
        envOverrides: { [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url, NPM_TOKEN: standIn.token },
      });
      expect(Result.isFailure(mismatchedPlatform.result)).toBe(true);
      expect(Result.isFailure(mismatchedPlatform.result) && mismatchedPlatform.result.failure).toContain("Refusing to write");
      expect(Result.isFailure(mismatchedPlatform.result) && mismatchedPlatform.result.failure).toContain("does not match stand-in test registry");
      expect(standIn.writes).toEqual([]);

      // Positive test: verified destination publishes platform + base through real npm pack, npm publish, npm view and HEAD tarball verification.
      const validDir = mkdtempSync(join(scratch, "stand-in-valid-"));
      writeBuiltRelease({
        dir: validDir,
        name: packageName,
        maybeBaseRegistry: Option.some(standIn.url),
        maybePlatformRegistry: Option.some(standIn.url),
      });
      const published = await runRealDeploy({
        dir: validDir,
        envOverrides: {
          [EXPECTED_PUBLISH_REGISTRY_ENV]: standIn.url,
          NPM_TOKEN: standIn.token,
          npm_config_registry: standIn.url,
        },
      });
      expect(Result.isSuccess(published.result)).toBe(true);
      expect(published.logs.some((line) => line.includes(`Verified resolved registry destination ${standIn.url}`))).toBe(true);
      expect(standIn.writes).toHaveLength(2);
      expect(standIn.publishedVersions(packageName)).toEqual(["1.0.0-latest-linux-x64", "1.0.0"]);
      expect(standIn.distTags(packageName)).toEqual({
        "latest-linux-x64": "1.0.0-latest-linux-x64",
        latest: "1.0.0",
      });
      expect(standIn.tarballDownloads.some((entry) => entry.method === "HEAD" && entry.status === 200)).toBe(true);
    } finally {
      await standIn.stop();
    }
  }, 120_000);
});
