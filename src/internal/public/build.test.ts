import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record, Result, Schema, pipe } from "effect";
import { BuilderImpl } from "../modules/builder/impl";
import type { BuildResult } from "../modules/builder/interface";
import { DeployerImpl } from "../modules/deployer/impl";
import { LOCAL_ALIAS_SUFFIX, PACKAGE_SCHEMA_FILE } from "../common/constants";
import { currentEnvironment } from "../modules/os-platform/environment";
import { jsonFileText } from "../modules/package/json";
import { BUILD_TARGET_ENV_VAR_NAME } from "./pipeline-context";
import { FAILING_STEP_MESSAGE, FINISHED_FILE, FINISHED_TEXT, fixtureManifest } from "./build-fixture-cli";
import { buildAndInstall } from "./build";
import { CI_STEP_TIMINGS_ENV } from "./ci-step-timing";
import { parseCiStepTimings } from "./ci-telemetry";
import { REQUIRED_SCRIPTS } from "./manifest";
import { auditPackageManifest, renderPackageSchema } from "./package-schema";

const readSchemaLink = (file: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ $schema: Schema.String })))(readFileSync(join(SCRATCH, file), "utf8")).$schema;

const SCRATCH = join(import.meta.dir, "..", "..", "..", ".scratch", "build-writes-package-schema");
const SCRATCH_SCHEMA_PATH = join(SCRATCH, PACKAGE_SCHEMA_FILE);

/** The scratch package's manifest schema, and the package.schema.json a build writes from it. */
const ScratchManifest = Schema.Struct({ name: Schema.String, version: Schema.String });
const SCRATCH_PACKAGE_SCHEMA = renderPackageSchema(ScratchManifest);

/**
 * Runs `buildAndInstall` in a scratch package with `JIVE_BUILD_TARGET` set to `maybeTarget`. The manifest's `validate`
 * (when `maybeValidate` gives one), a fake compile that reports `built`, `finishBase` and a fake install each record
 * themselves in `steps`, then `validate` and `finishBase` run the effects given for them.
 */
async function runBuild(input: {
  readonly maybeTarget: Option.Option<string>;
  readonly built: BuildResult;
  readonly maybeValidate: Option.Option<Effect.Effect<void, string>>;
  readonly finishBase: Effect.Effect<void, string>;
}) {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const buildInputs: Array<{ readonly localOnly: boolean; readonly maybeTarget: Option.Option<string> }> = [];
  const basePackageDirs: string[] = [];
  const timingsFile = join(SCRATCH, "build-timings.jsonl");
  const maybePrevTimings = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
  const maybePrevTarget = Option.fromUndefinedOr(process.env[BUILD_TARGET_ENV_VAR_NAME]);
  const previous = process.cwd();
  process.chdir(SCRATCH);
  process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
  if (Option.isSome(input.maybeTarget)) {
    process.env[BUILD_TARGET_ENV_VAR_NAME] = input.maybeTarget.value;
  } else {
    Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
  }
  try {
    const result = await Effect.runPromise(
      pipe(
        Effect.gen(() =>
          buildAndInstall({
            maybeManifest: Option.map(input.maybeValidate, (validate) => ({
              schema: ScratchManifest,
              maybeJsonSchema: Option.none(),
              validate: () =>
                Effect.andThen(
                  Effect.sync(() => steps.push("validate")),
                  validate,
                ),
            })),
            finishBase: ({ basePackageDir }) =>
              Effect.andThen(
                Effect.sync(() => {
                  steps.push("finish-base");
                  basePackageDirs.push(basePackageDir);
                }),
                input.finishBase,
              ),
          }),
        ),
        Effect.result,
        Effect.provide(
          pipe(
            Layer.mergeAll(
              BuilderImpl.mockLayer({
                *build(buildInput) {
                  steps.push("build");
                  buildInputs.push(buildInput);
                  return input.built;
                },
              }),
              DeployerImpl.mockLayer({
                *installLocally() {
                  steps.push("install");
                },
              }),
            ),
            Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );
    return {
      maybeFailure: Result.isFailure(result) ? Option.some(result.failure) : Option.none(),
      steps,
      buildInputs,
      basePackageDirs,
      maybeSchemaText: existsSync(SCRATCH_SCHEMA_PATH) ? Option.some(readFileSync(SCRATCH_SCHEMA_PATH, "utf8")) : Option.none(),
      timedSteps: existsSync(timingsFile) ? parseCiStepTimings(readFileSync(timingsFile, "utf8")).map(({ step, outcome }) => ({ step, outcome })) : [],
    };
  } finally {
    if (Option.isSome(maybePrevTimings)) {
      process.env[CI_STEP_TIMINGS_ENV] = maybePrevTimings.value;
    } else {
      Reflect.deleteProperty(process.env, CI_STEP_TIMINGS_ENV);
    }
    if (Option.isSome(maybePrevTarget)) {
      process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePrevTarget.value;
    } else {
      Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
    }
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
}

const maybeLocalTarget = Option.none<string>();
const maybeBaseTarget = Option.some("base");
const NO_COMMANDS: BuildResult = { platforms: [], hasCommands: false };
const maybeValidate = Option.some(Effect.void);

test("a local build (JIVE_BUILD_TARGET unset) checks package.json, compiles with localOnly=true, runs finishBase on dist/base, then installs", async () => {
  const run = await runBuild({ maybeTarget: maybeLocalTarget, built: NO_COMMANDS, maybeValidate, finishBase: Effect.void });
  expect(run.maybeFailure).toEqual(Option.none());
  expect(run.steps).toEqual(["validate", "build", "finish-base", "install"]);
  expect(run.buildInputs).toEqual([{ localOnly: true, maybeTarget: Option.none() }]);
  expect(run.basePackageDirs).toEqual([resolve(SCRATCH, "dist", "base")]);
  expect(run.maybeSchemaText).toEqual(Option.some(SCRATCH_PACKAGE_SCHEMA));
  expect(run.timedSteps).toEqual([
    { step: "build:compile", outcome: "success" },
    { step: "build:install-local", outcome: "success" },
  ]);
});

test("a local build has written the manifest's package.schema.json, and linked package.json to it, before finishBase runs", async () => {
  const seen: string[] = [];
  const run = await runBuild({
    maybeTarget: maybeLocalTarget,
    built: NO_COMMANDS,
    maybeValidate,
    finishBase: Effect.sync(() => {
      seen.push(readFileSync(SCRATCH_SCHEMA_PATH, "utf8"), readSchemaLink("package.json"));
    }),
  });
  expect(run.maybeFailure).toEqual(Option.none());
  expect(seen).toEqual([SCRATCH_PACKAGE_SCHEMA, `./${PACKAGE_SCHEMA_FILE}`]);
});

test.each([{ target: "darwin-arm64" }, { target: "linux-x64" }])(
  "the platform leg JIVE_BUILD_TARGET=$target checks package.json and compiles that target only: no package.schema.json, finishBase or install",
  async ({ target }) => {
    const run = await runBuild({
      maybeTarget: Option.some(target),
      built: { platforms: [target], hasCommands: true },
      maybeValidate,
      finishBase: Effect.void,
    });
    expect(run.maybeFailure).toEqual(Option.none());
    expect(run.steps).toEqual(["validate", "build"]);
    expect(run.buildInputs).toEqual([{ localOnly: false, maybeTarget: Option.some(target) }]);
    expect(run.maybeSchemaText).toEqual(Option.none());
  },
);

test("a platform leg whose manifest check fails fails before the compile, writing no package.schema.json", async () => {
  const run = await runBuild({
    maybeTarget: Option.some("linux-x64"),
    built: { platforms: ["linux-x64"], hasCommands: true },
    maybeValidate: Option.some(Effect.fail("copy names template")),
    finishBase: Effect.void,
  });
  expect(run.maybeFailure).toEqual(Option.some("copy names template"));
  expect(run.steps).toEqual(["validate"]);
  expect(run.maybeSchemaText).toEqual(Option.none());
});

test("the base leg of a package with commands, without the host platform folder, runs finishBase and skips the install", async () => {
  const run = await runBuild({ maybeTarget: maybeBaseTarget, built: { platforms: [], hasCommands: true }, maybeValidate, finishBase: Effect.void });
  expect(run.maybeFailure).toEqual(Option.none());
  expect(run.steps).toEqual(["validate", "build", "finish-base"]);
  expect(run.maybeSchemaText).toEqual(Option.some(SCRATCH_PACKAGE_SCHEMA));
});

test("the base leg of a package without commands runs finishBase, then installs", async () => {
  const run = await runBuild({ maybeTarget: maybeBaseTarget, built: NO_COMMANDS, maybeValidate, finishBase: Effect.void });
  expect(run.maybeFailure).toEqual(Option.none());
  expect(run.steps).toEqual(["validate", "build", "finish-base", "install"]);
});

test("a failing manifest check fails the build before the compile, with the manifest's package.schema.json written", async () => {
  const run = await runBuild({
    maybeTarget: maybeLocalTarget,
    built: NO_COMMANDS,
    maybeValidate: Option.some(Effect.fail("copy names template")),
    finishBase: Effect.void,
  });
  expect(run.maybeFailure).toEqual(Option.some("copy names template"));
  expect(run.steps).toEqual(["validate"]);
  expect(run.maybeSchemaText).toEqual(Option.some(SCRATCH_PACKAGE_SCHEMA));
});

test("a failing finishBase fails the build with its message, installs nothing and leaves the manifest's package.schema.json", async () => {
  const run = await runBuild({
    maybeTarget: maybeLocalTarget,
    built: NO_COMMANDS,
    maybeValidate,
    finishBase: Effect.andThen(
      Effect.sync(() => writeFileSync(SCRATCH_SCHEMA_PATH, "{}\n")),
      Effect.fail("template step failed"),
    ),
  });
  expect(run.maybeFailure).toEqual(Option.some("template step failed"));
  expect(run.steps).toEqual(["validate", "build", "finish-base"]);
  expect(run.timedSteps).toEqual([{ step: "build:compile", outcome: "success" }]);
  expect(run.maybeSchemaText).toEqual(Option.some(SCRATCH_PACKAGE_SCHEMA));
});

test("a build without a manifest checks and writes nothing of it", async () => {
  const run = await runBuild({ maybeTarget: maybeLocalTarget, built: NO_COMMANDS, maybeValidate: Option.none(), finishBase: Effect.void });
  expect(run.maybeFailure).toEqual(Option.none());
  expect(run.steps).toEqual(["build", "finish-base", "install"]);
  expect(run.maybeSchemaText).toEqual(Option.none());
});

// A real abstract's CLI, built with defineBuildCommand, building and installing a package of its own.
const FIXTURE_CLI = join(import.meta.dir, "build-fixture-cli.ts");
const FIXTURE_NAME = "define-build-command-fixture";
const fixtures = mkdtempSync(join(tmpdir(), "define-build-command-"));
afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

/**
 * Writes a package with no source or commands that ships its `extras` folder and has a `jive.fixture` block, and runs
 * the fixture CLI's `command` in it.
 */
async function buildFixturePackage(command: string) {
  const dir = writeFixturePackage();
  const { exitCode, output } = await runInPackage({ dir, cmd: ["bun", FIXTURE_CLI, "cicd", command] });
  return { dir, exitCode, output, installedDir: join(dir, "node_modules", `${FIXTURE_NAME}${LOCAL_ALIAS_SUFFIX}`) };
}

/** A package with no source or commands that ships its `extras` folder and has a `jive.fixture` block, which this library's schema doesn't know. */
function writeFixturePackage(): string {
  const dir = mkdtempSync(join(fixtures, "package-"));
  writeFileSync(
    join(dir, "package.json"),
    jsonFileText({
      $schema: `./${PACKAGE_SCHEMA_FILE}`,
      name: FIXTURE_NAME,
      private: true,
      version: "1.0.0",
      license: "MIT",
      scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
      jive: { library: { copy: ["extras"] }, fixture: { greeting: "hello" } },
    }),
  );
  mkdirSync(join(dir, "extras"));
  writeFileSync(join(dir, "extras", "README.md"), "Shipped with the package.\n");
  return dir;
}

/** Runs `cmd` in `dir`, without the pipeline's build target and timings file. */
async function runInPackage(input: { readonly dir: string; readonly cmd: ReadonlyArray<string> }) {
  const child = Bun.spawn([...input.cmd], {
    cwd: input.dir,
    env: pipe(currentEnvironment(), Record.remove(BUILD_TARGET_ENV_VAR_NAME), Record.remove(CI_STEP_TIMINGS_ENV)),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

/** This library's own command, from source. */
const LIBRARY_CLI = join(import.meta.dir, "..", "..", "entrypoints", "jive-library.ts");

/**
 * Puts in `dir` what an install of an abstract that builds with `runLibraryHook("build")` leaves: the abstract's command,
 * bundled as an abstract's package has it, and this library beside it, whose command runs this library from source.
 */
async function installAbstractIn(dir: string): Promise<string> {
  const program = join(dir, "hook-program.ts");
  writeFileSync(
    program,
    `import { Effect, Layer } from "effect";
import { BunRuntime } from "@effect/platform-bun";
import { makeCicdCommandFactory, runLibraryHook } from ${JSON.stringify(join(import.meta.dir, "..", "..", "index.ts"))};
const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty);
const build = makeCicdCommand("build", "the library's build", function* () { yield* runLibraryHook("build"); });
BunRuntime.runMain(Effect.gen(() => build.run({ flags: {}, args: [] })));`,
  );
  const outdir = join(dir, "node_modules", "jive-abstract-sample", "dist");
  const { success, logs } = await Bun.build({
    entrypoints: [program],
    target: "bun",
    outdir,
    plugins: [
      {
        name: "packages from this repository",
        setup: (build) => {
          build.onResolve({ filter: /^(?:effect|@effect\/platform-bun)$/ }, ({ path }) => ({ path: Bun.resolveSync(path, import.meta.dir) }));
        },
      },
    ],
  });
  if (!success) throw new Error(logs.join("\n"));
  rmSync(program);
  const library = join(dir, "node_modules", "jive-abstract-library");
  mkdirSync(join(library, "commands"), { recursive: true });
  writeFileSync(join(library, "package.json"), "{}\n");
  writeFileSync(join(library, "commands", "jive-library"), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(LIBRARY_CLI)} "$@"\n`, {
    mode: 0o755,
  });
  return join(outdir, "hook-program.js");
}

test("an abstract's runLibraryHook(\"build\") builds a package with a jive block of the abstract's own, which a direct jive-library build refuses", async () => {
  const direct = await runInPackage({ dir: writeFixturePackage(), cmd: ["bun", LIBRARY_CLI, "cicd", "build"] });
  expect({ exitCode: direct.exitCode, output: direct.output }).toMatchObject({ exitCode: 1 });
  expect(direct.output).toContain("package.json's jive.fixture is not a setting");

  const dir = writeFixturePackage();
  const abstract = await installAbstractIn(dir);
  const hooked = await runInPackage({ dir, cmd: ["bun", abstract] });
  expect({ exitCode: hooked.exitCode, output: hooked.output }).toMatchObject({ exitCode: 0 });
  expect(hooked.output).toContain("Running jive-abstract-library's build hook");
  expect(hooked.output).toContain("Build complete");
  // The abstract writes its own package.schema.json: the library's would lack its block.
  expect(existsSync(join(dir, PACKAGE_SCHEMA_FILE))).toBe(false);
  expect(readFileSync(join(dir, "dist", "base", "extras", "README.md"), "utf8")).toBe("Shipped with the package.\n");
}, 180_000);

/** The manifest check the fixture's audit runs (`defineAuditCommand` with the same manifest), run in `dir`; `None` when it passes. */
async function auditFixtureManifest(dir: string): Promise<Option.Option<string>> {
  const previous = process.cwd();
  process.chdir(dir);
  try {
    const result = await Effect.runPromise(
      pipe(
        auditPackageManifest({ rootDir: dir, schema: fixtureManifest.schema, maybeJsonSchema: fixtureManifest.maybeJsonSchema }, fixtureManifest.validate),
        Effect.result,
        Effect.provide(BunFileSystem.layer),
      ),
    );
    return Result.isFailure(result) ? Option.some(result.failure) : Option.none();
  } finally {
    process.chdir(previous);
  }
}

test("a file finishBase adds to dist/base is in the package an abstract's build installs, and its audit accepts the package.schema.json", async () => {
  const build = await buildFixturePackage("build");
  expect({ exitCode: build.exitCode, output: build.output }).toMatchObject({ exitCode: 0 });
  expect(readFileSync(join(build.dir, "dist", "base", FINISHED_FILE), "utf8")).toBe(FINISHED_TEXT);
  expect(readFileSync(join(build.installedDir, FINISHED_FILE), "utf8")).toBe(FINISHED_TEXT);
  expect(readFileSync(join(build.dir, PACKAGE_SCHEMA_FILE), "utf8")).toContain('"greeting"');
  expect(await auditFixtureManifest(build.dir)).toEqual(Option.none());
}, 120_000);

test("a failing finishBase fails an abstract's build with nothing installed, and its audit accepts the package.schema.json left", async () => {
  const build = await buildFixturePackage("build-failing");
  expect({ exitCode: build.exitCode, output: build.output }).toMatchObject({ exitCode: 1 });
  expect(build.output).toContain(`✗ ${FAILING_STEP_MESSAGE}`);
  expect(existsSync(join(build.dir, "dist", "base", "package.json"))).toBe(true);
  expect(existsSync(build.installedDir)).toBe(false);
  expect(readFileSync(join(build.dir, PACKAGE_SCHEMA_FILE), "utf8")).toContain('"greeting"');
  expect(await auditFixtureManifest(build.dir)).toEqual(Option.none());
}, 120_000);

const GeneratedBaseManifest = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.Array(Schema.String),
    exports: Schema.Record(Schema.String, Schema.Unknown),
    repository: Schema.Struct({ type: Schema.Literal("git"), url: Schema.NonEmptyString }),
  }),
);

test("a clean consumer package with unrelated npm metadata builds and generates files, exports, and repository", async () => {
  const dir = writeFixturePackage();
  writeFileSync(
    join(dir, "package.json"),
    jsonFileText({
      $schema: `./${PACKAGE_SCHEMA_FILE}`,
      name: FIXTURE_NAME,
      private: true,
      version: "1.0.0",
      license: "MIT",
      description: "Clean fixture package",
      keywords: ["fixture", "jive"],
      homepage: "https://example.com/fixture",
      bugs: { url: "https://github.com/acme/fixture/issues" },
      author: "Acme Contributors",
      engines: { bun: ">=1.5.0" },
      scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
      jive: { library: { copy: ["extras"] }, fixture: { greeting: "hello" } },
    }),
  );
  const gitInit = Bun.spawnSync(["git", "init", "--quiet"], { cwd: dir });
  expect(gitInit.exitCode).toBe(0);
  const gitRemote = Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/acme/fixture.git"], { cwd: dir });
  expect(gitRemote.exitCode).toBe(0);

  const built = await runInPackage({ dir, cmd: ["bun", FIXTURE_CLI, "cicd", "build"] });
  expect({ exitCode: built.exitCode, output: built.output }).toMatchObject({ exitCode: 0 });
  const generated = Schema.decodeUnknownSync(GeneratedBaseManifest)(readFileSync(join(dir, "dist", "base", "package.json"), "utf8"));
  expect(generated.files).toContain("extras");
  expect(generated.exports["./extras/*"]).toBe("./extras/*");
  expect(generated.repository).toEqual({ type: "git", url: "git+https://github.com/acme/fixture.git" });
  expect(await auditFixtureManifest(dir)).toEqual(Option.none());
}, 120_000);

test.each([
  { field: "files", value: ["dist"] },
  { field: "exports", value: { ".": "./dist/index.js" } },
  { field: "repository", value: { type: "git", url: "git+https://github.com/acme/fixture.git" } },
])(
  "both direct library and helper-based builds reject hand-written $field in source package.json",
  async ({ field, value }) => {
    const dir = writeFixturePackage();
    writeFileSync(
      join(dir, "package.json"),
      jsonFileText({
        $schema: `./${PACKAGE_SCHEMA_FILE}`,
        name: FIXTURE_NAME,
        private: true,
        version: "1.0.0",
        license: "MIT",
        scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
        [field]: value,
        jive: { library: { copy: ["extras"] }, fixture: { greeting: "hello" } },
      }),
    );

    const fixtureBuild = await runInPackage({ dir, cmd: ["bun", FIXTURE_CLI, "cicd", "build"] });
    expect({ exitCode: fixtureBuild.exitCode, output: fixtureBuild.output }).toMatchObject({ exitCode: 1 });
    expect(fixtureBuild.output).toContain(`package.json must not set "${field}"`);

    const libraryDir = mkdtempSync(join(fixtures, "library-"));
    writeFileSync(
      join(libraryDir, "package.json"),
      jsonFileText({
        $schema: `./${PACKAGE_SCHEMA_FILE}`,
        name: "direct-library-fixture",
        private: true,
        version: "1.0.0",
        license: "MIT",
        scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "exit 1"])),
        [field]: value,
        jive: { library: { copy: [] } },
      }),
    );
    const directBuild = await runInPackage({ dir: libraryDir, cmd: ["bun", LIBRARY_CLI, "cicd", "build"] });
    expect({ exitCode: directBuild.exitCode, output: directBuild.output }).toMatchObject({ exitCode: 1 });
    expect(directBuild.output).toContain(`package.json must not set "${field}"`);
  },
  120_000,
);
