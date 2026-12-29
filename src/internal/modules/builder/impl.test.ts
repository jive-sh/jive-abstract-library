import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Array as Arr, Effect, Layer, Option, Result, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { libraryModules } from "../index";
import { DaemonImpl } from "../daemon/impl";
import { GitImpl } from "../git/impl";
import type { Remote } from "../git/interface";
import { OSPlatformImpl } from "../os-platform/impl";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import type { CompileExecutableInput, SpawnProcessInput } from "../os-platform/interface";
import { PackageImpl } from "../package/impl";
import { BuilderImpl } from "./impl";
import { CI_STEP_TIMINGS_ENV } from "../../public/ci-step-timing";
import { parseCiStepTimings } from "../../public/ci-telemetry";
import { PackageJsonSchema, REQUIRED_SCRIPTS, type PackageJson } from "../../public/manifest";

// Tests here start several processes, which on a busy machine wait for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

const scratch = mkdtempSync(join(tmpdir(), "builder-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CLI_FIXTURE = join(import.meta.dir, "..", "shell-completion", "fixture-cli.ts");

describe.skipIf(process.platform === "win32")("finding the commands built with Cli", () => {
  test("asks each entrypoint, counts only the one speaking this protocol, and never runs a daemon", async () => {
    const root = mkdtempSync(join(scratch, "completion-probe-"));
    mkdirSync(join(root, "src", "entrypoints"), { recursive: true });
    mkdirSync(join(root, "src", "daemons"), { recursive: true });
    writeFileSync(join(root, "src", "entrypoints", "built-with-cli.ts"), `import ${JSON.stringify(CLI_FIXTURE)};\n`);
    // Prints the right answer but fails, as a CLI rejecting an unknown flag might after echoing something.
    writeFileSync(join(root, "src", "entrypoints", "other.ts"), `console.log("1"); process.exit(1);\n`);
    // Exits zero with another protocol's answer, as a Cli from a later jive-abstract-library would.
    writeFileSync(join(root, "src", "entrypoints", "newer.ts"), `console.log("2");\n`);
    const daemonRan = join(root, "daemon-ran");
    writeFileSync(join(root, "src", "daemons", "watcher.ts"), `await Bun.write(${JSON.stringify(daemonRan)}, "yes");\n`);

    const found = await Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.Builder).listCompletionCommands(root);
        })(),
        Effect.provide(
          pipe(
            BuilderImpl.Layer,
            Layer.provideMerge(Layer.mergeAll(GitImpl.mockLayer({}), PackageImpl.mockLayer({}), DaemonImpl.mockLayer({}))),
            Layer.provideMerge(OSPlatformImpl.Layer),
            Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );
    expect(found).toEqual(["built-with-cli"]);
    expect(existsSync(daemonRan)).toBe(false);
  });
});

test("a process still running at its timeout is stopped with a nonzero exit", async () => {
  const started = Date.now();
  const result = await Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* (yield* libraryModules.OSPlatform).spawnProcess({
          ...SPAWN_PROCESS_DEFAULTS,
          command: "sleep",
          args: ["10"],
          maybeTimeoutMs: Option.some(300),
        });
      })(),
      Effect.provide(OSPlatformImpl.Layer),
    ),
  );
  expect(result.exitCode).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(5_000);
});

/** A manifest with none of the optional fields, and whatever `fields` and `library` say on top. */
const manifestWith = (input: {
  readonly fields: object;
  readonly library: { readonly daemons: ReadonlyArray<string>; readonly copy: ReadonlyArray<string> };
}) =>
  Schema.decodeUnknownSync(PackageJsonSchema)({
    $schema: "./package.schema.json",
    name: "@acme/docs-only",
    version: "1.2.3",
    license: "MIT",
    scripts: Object.fromEntries(REQUIRED_SCRIPTS.map((script) => [script, "x"])),
    ...input.fields,
    jive: {
      cicd: { deploy: { verb: "Publish", branches: {}, previews: false, sequentially: true }, runsOnPullRequests: false, runsOn: "ubuntu-latest" },
      library: input.library,
    },
  });

/**
 * Builds the package at `root` for this machine as linux-x64, with the compiler replaced by one that keeps the source of
 * the program it is given, as deep in the package's folder as it was, so its imports still resolve.
 */
const keptProgram = (root: string) => join(root, "kept", "program", "multi-call.ts");
const buildWith = (input: { readonly root: string; readonly manifest: PackageJson; readonly maybeRemote: Option.Option<Remote> }) =>
  Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* (yield* libraryModules.Builder).build({ localOnly: true, maybeTarget: Option.none() });
      })(),
      Effect.result,
      Effect.provide(
        pipe(
          BuilderImpl.Layer,
          Layer.provideMerge(
            Layer.mergeAll(
              GitImpl.mockLayer({
                *getRemoteOrigin() {
                  return input.maybeRemote;
                },
              }),
              PackageImpl.mockLayer({
                *load() {
                  return input.manifest;
                },
              }),
              DaemonImpl.mockLayer({
                *discoverNames() {
                  return input.manifest.jive.library.daemons;
                },
              }),
              OSPlatformImpl.mockLayer({
                *getCurrentDirectory() {
                  return input.root;
                },
                *getCurrentPlatform() {
                  return { os: "linux", cpu: "x64" };
                },
                *getExecutablePath() {
                  return process.execPath;
                },
                *spawnProcess({ args }: SpawnProcessInput) {
                  // As tsc, whose output folder follows --outDir, emits a source file and its tests, one of each extension.
                  const maybeOutDir = Arr.get(args, args.indexOf("--outDir") + 1);
                  if (args.includes("--outDir") && Option.isSome(maybeOutDir)) {
                    mkdirSync(maybeOutDir.value, { recursive: true });
                    for (const file of [
                      "index.js",
                      ...["js", "mjs", "cjs", "jsx"].flatMap((extension) => [`a.test.${extension}`, `a.test.${extension}.map`]),
                    ]) {
                      writeFileSync(join(maybeOutDir.value, file), "");
                    }
                  }
                  return { exitCode: 0, stdout: "not the protocol", stderr: "" };
                },
                *compileExecutable({ entrypoint, outfile }: CompileExecutableInput) {
                  mkdirSync(dirname(keptProgram(input.root)), { recursive: true });
                  copyFileSync(entrypoint, keptProgram(input.root));
                  writeFileSync(outfile, "");
                },
              }),
            ),
          ),
          Layer.provideMerge(BunFileSystem.layer),
        ),
      ),
    ),
  );

describe("building a package with commands", () => {
  /** A package with a command and a daemon, each of which prints its own name. */
  const makeCommands = () => {
    const root = mkdtempSync(join(scratch, "commands-"));
    for (const file of ["entrypoints/widget", "daemons/watcher"]) {
      mkdirSync(join(root, "src", file, ".."), { recursive: true });
      writeFileSync(join(root, "src", `${file}.ts`), `console.log(${JSON.stringify(`ran ${file}`)}, process.argv.slice(2).join());\n`);
    }
    return root;
  };
  const library = { daemons: ["watcher"], copy: [] };
  const manifestFile = (root: string, folder: string) => readFileSync(join(root, "dist", folder, "package.json"), "utf8");

  test.each([
    { fields: { private: true }, says: { private: true } },
    { fields: { private: false }, says: {} },
    { fields: {}, says: {} },
  ])("every manifest of a package with $fields says $says", async ({ fields, says }) => {
    const root = makeCommands();
    expect(Result.isSuccess(await buildWith({ root, manifest: manifestWith({ library, fields }), maybeRemote: Option.none() }))).toBe(true);
    const Said = Schema.fromJsonString(Schema.Struct({ private: Schema.optionalKey(Schema.Boolean) }));
    for (const folder of ["base", "linux-x64"]) expect(Schema.decodeUnknownSync(Said)(manifestFile(root, folder))).toEqual(says);
  });

  test("writes a manifest with exactly the fields the package has, in the order npm shows them", async () => {
    const root = makeCommands();
    const manifest = manifestWith({
      library,
      fields: {
        name: "@acme/widget",
        description: "A widget.",
        type: "module",
        dependencies: { a: "^1.0.0" },
        peerDependencies: { b: "2" },
        peerDependenciesMeta: { b: { optional: true } },
        publishConfig: { access: "public" },
      },
    });
    const maybeRemote = Option.some({ owner: "acme", repo: "widget", packageJsonUrl: "git+https://github.com/acme/widget.git" });
    expect(Result.isSuccess(await buildWith({ root, manifest, maybeRemote }))).toBe(true);
    expect(manifestFile(root, "base")).toBe(`{
  "name": "@acme/widget",
  "version": "1.2.3-local",
  "license": "MIT",
  "type": "module",
  "description": "A widget.",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/acme/widget.git"
  },
  "publishConfig": {
    "access": "public"
  },
  "files": [
    "commands",
    "bin",
    "postinstall.cjs"
  ],
  "scripts": {
    "postinstall": "node ./postinstall.cjs"
  },
  "bin": {
    "watcher": "./commands/watcher",
    "widget": "./commands/widget"
  },
  "optionalDependencies": {
    "@acme/widget-linux-x64": "1.2.3-local-linux-x64"
  },
  "jive": {
    "daemons": [
      "watcher"
    ],
    "completionCommands": []
  },
  "dependencies": {
    "a": "^1.0.0"
  },
  "peerDependencies": {
    "b": "2"
  },
  "peerDependenciesMeta": {
    "b": {
      "optional": true
    }
  }
}
`);
    expect(manifestFile(root, "linux-x64")).toBe(`{
  "name": "@acme/widget",
  "version": "1.2.3-local-linux-x64",
  "type": "module",
  "license": "MIT",
  "os": [
    "linux"
  ],
  "cpu": [
    "x64"
  ],
  "files": [
    "multi-call-binary"
  ],
  "description": "A widget.",
  "repository": {
    "type": "git",
    "url": "git+https://github.com/acme/widget.git"
  },
  "publishConfig": {
    "access": "public"
  }
}
`);
  });

  test("leaves out of the manifest what the package doesn't say", async () => {
    const root = makeCommands();
    expect(Result.isSuccess(await buildWith({ root, manifest: manifestWith({ library, fields: {} }), maybeRemote: Option.none() }))).toBe(true);
    const Manifest = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
    expect(Object.keys(Schema.decodeUnknownSync(Manifest)(manifestFile(root, "base")))).toEqual([
      "name",
      "version",
      "license",
      "type",
      "files",
      "scripts",
      "bin",
      "optionalDependencies",
      "jive",
    ]);
  });

  test("compiles one program that runs the command it is called as, and refuses any other name", async () => {
    const root = makeCommands();
    expect(Result.isSuccess(await buildWith({ root, manifest: manifestWith({ library, fields: {} }), maybeRemote: Option.none() }))).toBe(true);
    const callAs = (argv0: string) => {
      const { exitCode, stdout, stderr } = Bun.spawnSync({ cmd: [process.execPath, keptProgram(root), "one", "two"], argv0, cwd: root });
      return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
    };
    expect(callAs("widget")).toEqual({ exitCode: 0, stdout: "ran entrypoints/widget one,two\n", stderr: "" });
    expect(callAs("/anywhere/bin/watcher")).toEqual({ exitCode: 0, stdout: "ran daemons/watcher one,two\n", stderr: "" });
    expect(callAs("toString")).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: 'Unknown @acme/docs-only command "toString". Expected one of: watcher, widget\n',
    });
  });
});

describe("copying jive.library.copy into the base package", () => {
  const build = (root: string, copy: ReadonlyArray<string>) =>
    buildWith({ root, manifest: manifestWith({ fields: {}, library: { daemons: [], copy } }), maybeRemote: Option.none() });
  const Published = Schema.fromJsonString(
    Schema.Struct({
      files: Schema.Array(Schema.String),
      exports: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  );
  const publishedBy = (root: string) => Schema.decodeUnknownSync(Published)(readFileSync(join(root, "dist", "base", "package.json"), "utf8"));

  const makePackage = () => {
    const root = mkdtempSync(join(scratch, "copy-"));
    for (const file of ["README.md", "LICENSE", "tsconfig.json", "docs/guide.md", "docs/images/logo.svg"]) {
      mkdirSync(join(root, file, ".."), { recursive: true });
      writeFileSync(join(root, file), `contents of ${file}\n`);
    }
    return root;
  };

  test("copies each file and folder verbatim and lists each in files and exports", async () => {
    const root = makePackage();
    const result = await build(root, ["README.md", "LICENSE", "tsconfig.json", "docs"]);
    expect(Result.isSuccess(result)).toBe(true);
    const base = join(root, "dist", "base");
    for (const file of ["README.md", "LICENSE", "tsconfig.json", "docs/guide.md", "docs/images/logo.svg"]) {
      expect({ file, text: readFileSync(join(base, file), "utf8") }).toEqual({ file, text: `contents of ${file}\n` });
    }
    expect(publishedBy(root)).toEqual({
      files: ["README.md", "LICENSE", "tsconfig.json", "docs"],
      exports: Option.some({
        "./README.md": "./README.md",
        "./LICENSE": "./LICENSE",
        "./tsconfig.json": "./tsconfig.json",
        "./docs/*": "./docs/*",
      }),
    });
  });

  test("ships no README or LICENSE that copy does not list", async () => {
    const root = makePackage();
    const result = await build(root, []);
    expect(Result.isSuccess(result)).toBe(true);
    expect(publishedBy(root)).toEqual({ files: [], exports: Option.none() });
    expect(existsSync(join(root, "dist", "base", "README.md"))).toBe(false);
  });

  test("fails, building nothing, on a reserved or missing entry", async () => {
    const root = makePackage();
    const result = await build(root, ["package.json", "CHANGELOG.md"]);
    expect(Option.getOrThrow(Result.getFailure(result))).toContain('"package.json" is reserved');
    expect(Option.getOrThrow(Result.getFailure(result))).toContain('"CHANGELOG.md" does not exist in the package');
    expect(existsSync(join(root, "dist"))).toBe(false);
  });

  // The emit step is where an earlier builder wrote include and exclude into tsconfig.json. Here tsc is a fake.
  test("leaves the package's tsconfig.json as it was", async () => {
    const root = makePackage();
    writeFileSync(join(root, "tsconfig.json"), `{ "extends": "jive-abstract-library/tsconfig.json" }\n`);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 42;\n");
    expect(Result.isSuccess(await build(root, []))).toBe(true);
    expect(existsSync(join(root, "dist", "build-temp"))).toBe(false);
    expect(readFileSync(join(root, "tsconfig.json"), "utf8")).toBe(`{ "extends": "jive-abstract-library/tsconfig.json" }\n`);
  });

  test("ships no test, as source, emitted or as a source map, whatever TypeScript extension it has", async () => {
    const root = makePackage();
    mkdirSync(join(root, "src"), { recursive: true });
    const extensions = ["ts", "tsx", "mts", "cts"];
    for (const file of ["index.ts", "tests.ts", ...extensions.map((extension) => `a.test.${extension}`)]) writeFileSync(join(root, "src", file), "");
    expect(Result.isSuccess(await build(root, []))).toBe(true);
    expect(readdirSync(join(root, "dist", "base", "src")).toSorted()).toEqual(["index.ts", "tests.ts"]);
    expect(readdirSync(join(root, "dist", "base", "dist"))).toEqual(["index.js"]);
  });
});

describe("incremental build artifact reuse", () => {
  const runTrackedBuild = async (input: { readonly root: string; readonly manifest: PackageJson; readonly counters: { tsc: number; compile: number } }) =>
    Effect.runPromise(
      pipe(
        effunct(function* () {
          return yield* (yield* libraryModules.Builder).build({ localOnly: true, maybeTarget: Option.none() });
        })(),
        Effect.result,
        Effect.provide(
          pipe(
            BuilderImpl.Layer,
            Layer.provideMerge(
              Layer.mergeAll(
                GitImpl.mockLayer({
                  *getRemoteOrigin() {
                    return Option.none();
                  },
                }),
                PackageImpl.mockLayer({
                  *load() {
                    return input.manifest;
                  },
                }),
                DaemonImpl.mockLayer({
                  *discoverNames() {
                    return input.manifest.jive.library.daemons;
                  },
                }),
                OSPlatformImpl.mockLayer({
                  *getCurrentDirectory() {
                    return input.root;
                  },
                  *getCurrentPlatform() {
                    return { os: "linux", cpu: "x64" };
                  },
                  *getExecutablePath() {
                    return process.execPath;
                  },
                  *spawnProcess({ args }: SpawnProcessInput) {
                    const maybeOutDir = Arr.get(args, args.indexOf("--outDir") + 1);
                    if (args.includes("--outDir") && Option.isSome(maybeOutDir)) {
                      input.counters.tsc += 1;
                      mkdirSync(maybeOutDir.value, { recursive: true });
                      writeFileSync(join(maybeOutDir.value, "index.js"), "export const answer = 42;\n");
                    }
                    return { exitCode: 0, stdout: "not the protocol", stderr: "" };
                  },
                  *compileExecutable({ outfile }: CompileExecutableInput) {
                    input.counters.compile += 1;
                    writeFileSync(outfile, "binary-bytes");
                  },
                }),
              ),
            ),
            Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );

  test("skips recompilation when inputs are unchanged or only package.json version bumps without source importing package.json", async () => {
    const root = mkdtempSync(join(scratch, "incremental-build-"));
    mkdirSync(join(root, "src", "entrypoints"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, "src", "entrypoints", "tool.ts"), "console.log('tool');\n");
    writeFileSync(join(root, "README.md"), "# v1\n");

    const counters = { tsc: 0, compile: 0 };
    const manifestV1 = manifestWith({ fields: { version: "1.0.0" }, library: { daemons: [], copy: ["README.md"] } });
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV1, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 1, compile: 1 });

    // Second build with identical inputs reuses compiled artifacts without calling tsc or compileExecutable.
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV1, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 1, compile: 1 });

    // Version-only bump (no src file imports package.json) skips compilation and updates manifests.
    const manifestV2 = manifestWith({ fields: { version: "1.1.0" }, library: { daemons: [], copy: ["README.md"] } });
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV2, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 1, compile: 1 });
    expect(readFileSync(join(root, "dist", "base", "package.json"), "utf8")).toContain('"version": "1.1.0-local"');
    expect(readFileSync(join(root, "dist", "linux-x64", "package.json"), "utf8")).toContain('"version": "1.1.0-local-linux-x64"');

    // Editing a source file invalidates compileHash and triggers a full rebuild.
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 43;\n");
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV2, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 2, compile: 2 });
  });

  test("recompiles on a package.json version bump when a source file imports package.json", async () => {
    const root = mkdtempSync(join(scratch, "incremental-build-pkg-import-"));
    mkdirSync(join(root, "src", "entrypoints"), { recursive: true });
    writeFileSync(join(root, "src", "entrypoints", "cli.ts"), 'import { version } from "../../package.json";\nconsole.log(version);\n');

    const counters = { tsc: 0, compile: 0 };
    const manifestV1 = manifestWith({ fields: { version: "1.0.0" }, library: { daemons: [], copy: [] } });
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV1, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 0, compile: 1 });

    const manifestV2 = manifestWith({ fields: { version: "1.1.0" }, library: { daemons: [], copy: [] } });
    expect(Result.isSuccess(await runTrackedBuild({ root, manifest: manifestV2, counters }))).toBe(true);
    expect(counters).toEqual({ tsc: 0, compile: 2 });
  });
});

describe("CI step timings during build", () => {
  interface TimingBuildOptions {
    readonly root: string;
    readonly localOnly: boolean;
    readonly failCompletionProbe: boolean;
    readonly failTsc: boolean;
    readonly maybeFailPlatformTarget: Option.Option<string>;
  }

  const runBuildWithTimings = async (options: TimingBuildOptions) => {
    const timingsFile = join(options.root, "step-timings.jsonl");
    const maybePrev = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
    process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
    const manifest = manifestWith({ fields: { version: "1.0.0" }, library: { daemons: [], copy: [] } });
    try {
      const result = await Effect.runPromise(
        pipe(
          effunct(function* () {
            return yield* (yield* libraryModules.Builder).build({ localOnly: options.localOnly, maybeTarget: Option.none() });
          })(),
          Effect.result,
          Effect.provide(
            pipe(
              BuilderImpl.Layer,
              Layer.provideMerge(
                Layer.mergeAll(
                  GitImpl.mockLayer({
                    *getRemoteOrigin() {
                      return Option.none();
                    },
                  }),
                  PackageImpl.mockLayer({
                    *load() {
                      return manifest;
                    },
                  }),
                  DaemonImpl.mockLayer({
                    *discoverNames() {
                      return [];
                    },
                  }),
                  OSPlatformImpl.mockLayer({
                    *getCurrentDirectory() {
                      return options.root;
                    },
                    *getCurrentPlatform() {
                      return { os: "linux", cpu: "x64" };
                    },
                    *getExecutablePath() {
                      return process.execPath;
                    },
                    *spawnProcess({ args }: SpawnProcessInput) {
                      if (args.includes("--completion-protocol")) {
                        if (options.failCompletionProbe) return yield* Effect.fail("completion probe crashed");
                        return { exitCode: 0, stdout: "not the protocol", stderr: "" };
                      }
                      const maybeOutDir = Arr.get(args, args.indexOf("--outDir") + 1);
                      if (args.includes("--outDir") && Option.isSome(maybeOutDir)) {
                        if (options.failTsc) return { exitCode: 2, stdout: "TS2322 error", stderr: "" };
                        mkdirSync(maybeOutDir.value, { recursive: true });
                        writeFileSync(join(maybeOutDir.value, "index.js"), "export const answer = 42;\n");
                      }
                      return { exitCode: 0, stdout: "", stderr: "" };
                    },
                    *compileExecutable({ outfile, target }: CompileExecutableInput) {
                      if (Option.contains(options.maybeFailPlatformTarget, target)) {
                        return yield* Effect.fail(`compile failed for ${target}`);
                      }
                      writeFileSync(outfile, "binary-bytes");
                    },
                  }),
                ),
              ),
              Layer.provideMerge(BunFileSystem.layer),
            ),
          ),
        ),
      );
      const timings = existsSync(timingsFile) ? parseCiStepTimings(readFileSync(timingsFile, "utf8")) : [];
      return { result, timings };
    } finally {
      if (Option.isSome(maybePrev)) {
        process.env[CI_STEP_TIMINGS_ENV] = maybePrev.value;
      } else {
        Reflect.deleteProperty(process.env, CI_STEP_TIMINGS_ENV);
      }
    }
  };

  const makeCliProject = () => {
    const root = mkdtempSync(join(scratch, "build-timings-cli-"));
    mkdirSync(join(root, "src", "entrypoints"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, "src", "entrypoints", "tool.ts"), "console.log('tool');\n");
    return root;
  };

  test("records build:completions, build:base, and all 5 build:compile:<platform> timings on a full build", async () => {
    const root = makeCliProject();
    const { result, timings } = await runBuildWithTimings({
      root,
      localOnly: false,
      failCompletionProbe: false,
      failTsc: false,
      maybeFailPlatformTarget: Option.none(),
    });
    expect(Result.isSuccess(result)).toBe(true);
    expect(timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "build:completions", outcome: "success" },
      { step: "build:base", outcome: "success" },
      { step: "build:compile:darwin-arm64", outcome: "success" },
      { step: "build:compile:darwin-x64", outcome: "success" },
      { step: "build:compile:linux-arm64", outcome: "success" },
      { step: "build:compile:linux-x64", outcome: "success" },
      { step: "build:compile:windows-x64", outcome: "success" },
    ]);
    for (const entry of timings) {
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
      expect(Option.isSome(entry.maybeStartedAtMs)).toBe(true);
    }
  });

  test("omits build:completions and build:compile:<platform> when a package has no entrypoints", async () => {
    const root = mkdtempSync(join(scratch, "build-timings-lib-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 42;\n");
    const { result, timings } = await runBuildWithTimings({
      root,
      localOnly: false,
      failCompletionProbe: false,
      failTsc: false,
      maybeFailPlatformTarget: Option.none(),
    });
    expect(Result.isSuccess(result)).toBe(true);
    expect(timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([{ step: "build:base", outcome: "success" }]);
  });

  test("records failure outcomes for build:completions, build:base, and build:compile:<platform>", async () => {
    const failProbe = await runBuildWithTimings({
      root: makeCliProject(),
      localOnly: false,
      failCompletionProbe: true,
      failTsc: false,
      maybeFailPlatformTarget: Option.none(),
    });
    expect(Result.isFailure(failProbe.result)).toBe(true);
    expect(failProbe.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([{ step: "build:completions", outcome: "failure" }]);

    const failBase = await runBuildWithTimings({
      root: makeCliProject(),
      localOnly: false,
      failCompletionProbe: false,
      failTsc: true,
      maybeFailPlatformTarget: Option.none(),
    });
    expect(Result.isFailure(failBase.result)).toBe(true);
    expect(failBase.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "build:completions", outcome: "success" },
      { step: "build:base", outcome: "failure" },
    ]);

    const failPlatform = await runBuildWithTimings({
      root: makeCliProject(),
      localOnly: false,
      failCompletionProbe: false,
      failTsc: false,
      maybeFailPlatformTarget: Option.some("bun-linux-arm64"),
    });
    expect(Result.isFailure(failPlatform.result)).toBe(true);
    expect(failPlatform.timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "build:completions", outcome: "success" },
      { step: "build:base", outcome: "success" },
      { step: "build:compile:darwin-arm64", outcome: "success" },
      { step: "build:compile:darwin-x64", outcome: "success" },
      { step: "build:compile:linux-arm64", outcome: "failure" },
    ]);
  });
});

describe("target-scoped builds and post-matrix base assembly (JIVE_BUILD_TARGET)", () => {
  const runTargetBuild = async (input: {
    readonly root: string;
    readonly maybeTarget: Option.Option<string>;
    readonly compiledTargets: Array<string>;
    readonly timingsFile: string;
  }) => {
    const manifest = manifestWith({ fields: { version: "1.0.0" }, library: { daemons: [], copy: [] } });
    const maybePrev = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
    process.env[CI_STEP_TIMINGS_ENV] = input.timingsFile;
    try {
      const result = await Effect.runPromise(
        pipe(
          effunct(function* () {
            return yield* (yield* libraryModules.Builder).build({ localOnly: false, maybeTarget: input.maybeTarget });
          })(),
          Effect.result,
          Effect.provide(
            pipe(
              BuilderImpl.Layer,
              Layer.provideMerge(
                Layer.mergeAll(
                  GitImpl.mockLayer({
                    *getRemoteOrigin() {
                      return Option.none();
                    },
                  }),
                  PackageImpl.mockLayer({
                    *load() {
                      return manifest;
                    },
                  }),
                  DaemonImpl.mockLayer({
                    *discoverNames() {
                      return [];
                    },
                  }),
                  OSPlatformImpl.mockLayer({
                    *getCurrentDirectory() {
                      return input.root;
                    },
                    *getCurrentPlatform() {
                      return { os: "linux", cpu: "x64" };
                    },
                    *getExecutablePath() {
                      return process.execPath;
                    },
                    *spawnProcess({ args }: SpawnProcessInput) {
                      const maybeOutDir = Arr.get(args, args.indexOf("--outDir") + 1);
                      if (args.includes("--outDir") && Option.isSome(maybeOutDir)) {
                        mkdirSync(maybeOutDir.value, { recursive: true });
                        writeFileSync(join(maybeOutDir.value, "index.js"), "export const answer = 42;\n");
                      }
                      return { exitCode: 0, stdout: "not the protocol", stderr: "" };
                    },
                    *compileExecutable({ outfile, target }: CompileExecutableInput) {
                      input.compiledTargets.push(target);
                      writeFileSync(outfile, `compiled-${target}`);
                    },
                  }),
                ),
              ),
              Layer.provideMerge(BunFileSystem.layer),
            ),
          ),
        ),
      );
      const timings = existsSync(input.timingsFile) ? parseCiStepTimings(readFileSync(input.timingsFile, "utf8")) : [];
      return { result, timings };
    } finally {
      if (Option.isSome(maybePrev)) {
        process.env[CI_STEP_TIMINGS_ENV] = maybePrev.value;
      } else {
        Reflect.deleteProperty(process.env, CI_STEP_TIMINGS_ENV);
      }
    }
  };

  const makeCliRoot = (label: string) => {
    const root = mkdtempSync(join(scratch, label));
    mkdirSync(join(root, "src", "entrypoints"), { recursive: true });
    writeFileSync(join(root, "src", "index.ts"), "export const answer = 42;\n");
    writeFileSync(join(root, "src", "entrypoints", "tool.ts"), "console.log('tool');\n");
    return root;
  };

  test("JIVE_BUILD_TARGET=darwin-arm64 compiles only dist/darwin-arm64/ without dist/base/", async () => {
    const root = makeCliRoot("target-cross-");
    const compiledTargets: Array<string> = [];
    const { result, timings } = await runTargetBuild({
      root,
      maybeTarget: Option.some("darwin-arm64"),
      compiledTargets,
      timingsFile: join(root, "timings.jsonl"),
    });
    expect(result).toEqual(Result.succeed({ platforms: ["darwin-arm64"] }));
    expect(compiledTargets).toEqual(["bun-darwin-arm64"]);
    expect(existsSync(join(root, "dist", "darwin-arm64", "multi-call-binary"))).toBe(true);
    expect(existsSync(join(root, "dist", "darwin-arm64", "package.json"))).toBe(true);
    expect(existsSync(join(root, "dist", "base"))).toBe(false);
    expect(timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([{ step: "build:compile:darwin-arm64", outcome: "success" }]);
  });

  test("JIVE_BUILD_TARGET=linux-x64 builds dist/base/ and dist/linux-x64/ only", async () => {
    const root = makeCliRoot("target-primary-");
    const compiledTargets: Array<string> = [];
    const { result, timings } = await runTargetBuild({
      root,
      maybeTarget: Option.some("linux-x64"),
      compiledTargets,
      timingsFile: join(root, "timings.jsonl"),
    });
    expect(result).toEqual(Result.succeed({ platforms: ["linux-x64"] }));
    expect(compiledTargets).toEqual(["bun-linux-x64"]);
    expect(existsSync(join(root, "dist", "base", "package.json"))).toBe(true);
    expect(existsSync(join(root, "dist", "linux-x64", "multi-call-binary"))).toBe(true);
    expect(existsSync(join(root, "dist", "darwin-arm64"))).toBe(false);
    expect(timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "build:completions", outcome: "success" },
      { step: "build:base", outcome: "success" },
      { step: "build:compile:linux-x64", outcome: "success" },
    ]);
  });

  test.skipIf(process.platform === "win32")(
    "JIVE_BUILD_TARGET=base assembles dist/base/ without wiping existing platform dirs, restores 0755 on 0644 binaries, and never recompiles",
    async () => {
      const root = makeCliRoot("target-assemble-");
      // Simulate downloaded matrix artifacts with GitHub Actions zip-stripped 0644 permissions.
      for (const id of ["linux-x64", "darwin-arm64"]) {
        const dir = join(root, "dist", id);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "@acme/docs-only", version: `1.0.0-local-${id}` }));
        const binPath = join(dir, "multi-call-binary");
        writeFileSync(binPath, `precompiled-${id}`);
        chmodSync(binPath, 0o644);
      }
      const winDir = join(root, "dist", "windows-x64");
      mkdirSync(winDir, { recursive: true });
      writeFileSync(join(winDir, "package.json"), JSON.stringify({ name: "@acme/docs-only", version: "1.0.0-local-windows-x64" }));
      writeFileSync(join(winDir, "multi-call-binary.exe"), "precompiled-windows-x64");

      expect(statSync(join(root, "dist", "linux-x64", "multi-call-binary")).mode & 0o777).toBe(0o644);

      const compiledTargets: Array<string> = [];
      const { result, timings } = await runTargetBuild({
        root,
        maybeTarget: Option.some("base"),
        compiledTargets,
        timingsFile: join(root, "timings.jsonl"),
      });

      expect(result).toEqual(Result.succeed({ platforms: ["darwin-arm64", "linux-x64", "windows-x64"] }));
      expect(compiledTargets).toEqual([]);
      expect(existsSync(join(root, "dist", "base", "package.json"))).toBe(true);
      expect(readFileSync(join(root, "dist", "linux-x64", "multi-call-binary"), "utf8")).toBe("precompiled-linux-x64");
      expect(readFileSync(join(root, "dist", "darwin-arm64", "multi-call-binary"), "utf8")).toBe("precompiled-darwin-arm64");
      expect(readFileSync(join(root, "dist", "windows-x64", "multi-call-binary.exe"), "utf8")).toBe("precompiled-windows-x64");
      expect(statSync(join(root, "dist", "linux-x64", "multi-call-binary")).mode & 0o777).toBe(0o755);
      expect(statSync(join(root, "dist", "darwin-arm64", "multi-call-binary")).mode & 0o777).toBe(0o755);
      expect(timings.map(({ step, outcome }) => ({ step, outcome }))).toEqual([
        { step: "build:completions", outcome: "success" },
        { step: "build:base", outcome: "success" },
      ]);
    },
  );

  test("rejects an unrecognized JIVE_BUILD_TARGET", async () => {
    const root = makeCliRoot("target-invalid-");
    const { result } = await runTargetBuild({
      root,
      maybeTarget: Option.some("solaris-sparc"),
      compiledTargets: [],
      timingsFile: join(root, "timings.jsonl"),
    });
    expect(Option.getOrThrow(Result.getFailure(result))).toContain('Unknown JIVE_BUILD_TARGET "solaris-sparc"');
  });
});
