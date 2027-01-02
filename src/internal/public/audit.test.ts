import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Record, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { DELEGATED_AUDIT_ENV, NODE_MODULES_DIR, PACKAGE_SCHEMA_FILE, PACKAGE_SCHEMA_REF, RENOVATE_CONFIG_FILE, RENOVATE_PRESET } from "../common/constants";
import { currentEnvironment } from "../modules/os-platform/environment";
import { jsonFileText } from "../modules/package/json";
import { BUILD_TARGET_ENV_VAR_NAME } from "./pipeline-context";
import { TSCONFIG_FILE } from "../modules/typescript/tsconfig";
import { BuilderImpl } from "../modules/builder/impl";
import { DaemonImpl } from "../modules/daemon/impl";
import { GitImpl } from "../modules/git/impl";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import type { SpawnProcessInput } from "../modules/os-platform/interface";
import { PackageImpl } from "../modules/package/impl";
import { GitHubActionsPipelineHistoryImpl } from "../modules/pipeline-history/impl";
import { SourceChecksImpl } from "../modules/source-checks/impl";
import { SelectionPlanImpl } from "../modules/selection-plan/impl";
import { TestSelectionImpl } from "../modules/test-selection/impl";
import { AuditBuildTargetMode, AuditPhaseTrigger, BaseAuditMode, resolveAuditContext, runAuditSuite } from "./audit";
import { CI_STEP_TIMINGS_ENV } from "./ci-step-timing";
import { listCopyablePaths } from "./copy";
import { makePackageJsonSchema } from "./manifest";
import { renderPackageSchema } from "./package-schema";
import { EntryPoint, type SelectionPlan } from "./selection";
import { AUDIT_BASE_ENV, AUDIT_FULL_ENV } from "./test-selection";

setDefaultTimeout(60_000);

const PACKAGE_ROOT = resolve(import.meta.dir, "../../..");
const ENTRYPOINT = resolve(PACKAGE_ROOT, "src/entrypoints/jive-library.ts");
const NODE_MODULES = resolve(PACKAGE_ROOT, NODE_MODULES_DIR);
/** The shared tsconfig, by path, since the package under audit can't reach this package by its name. */
const SHARED_TSCONFIG = resolve(PACKAGE_ROOT, TSCONFIG_FILE);

const tempDirs: Array<string> = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string> }): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...input.args], { cwd: input.cwd });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

const BASE_MANIFEST = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "sample-local-audit",
  version: "1.0.0",
  license: "MIT",
  type: "module",
  scripts: {
    "jive:cicd:build:plan": "jive-library cicd build-plan",
    "jive:cicd:build": "jive-library cicd build",
    "jive:cicd:audit": "jive-library cicd audit",
    "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
    "jive:cicd:deploy": "jive-library cicd deploy",
  },
  jive: {
    library: {
      copy: [] as const,
    },
  },
};

async function writeFreshSchema(dir: string): Promise<void> {
  const copyablePaths = await Effect.runPromise(pipe(listCopyablePaths({ rootDir: dir, extraReservedPaths: [] }), Effect.provide(BunFileSystem.layer)));
  writeFileSync(join(dir, PACKAGE_SCHEMA_FILE), renderPackageSchema(makePackageJsonSchema({ copyablePaths })));
}

/**
 * Creates a real local git repository with `src/types.ts`, `src/a.ts` (type-imports `types.ts`), `src/b.ts`,
 * `src/a.test.ts`, and `src/b.test.ts`, plus an optional `origin/main` ref pointing at the initial commit.
 */
async function makeLocalGitPackage(input: { readonly withOriginMain: boolean }): Promise<{ readonly dir: string; readonly baseCommit: string }> {
  const dir = mkdtempSync(join(tmpdir(), "local-audit-test-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "src"), { recursive: true });
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  writeFileSync(join(dir, ".gitignore"), `node_modules\ndist\n${PACKAGE_SCHEMA_FILE}\n`);
  writeFileSync(join(dir, "package.json"), jsonFileText(BASE_MANIFEST));
  writeFileSync(join(dir, RENOVATE_CONFIG_FILE), `${JSON.stringify({ extends: [RENOVATE_PRESET] })}\n`);
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: SHARED_TSCONFIG, include: ["src"] }));
  writeFileSync(join(dir, "src", "types.ts"), "export interface Alpha {\n  readonly count: number;\n}\n");
  writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 1 };\n');
  writeFileSync(join(dir, "src", "b.ts"), "export const b: number = 2;\n");
  writeFileSync(
    join(dir, "src", "a.test.ts"),
    'import { expect, test } from "bun:test";\nimport { a } from "./a";\n\ntest("a count is positive", () => {\n  expect(a.count).toBeGreaterThan(0);\n});\n',
  );
  writeFileSync(
    join(dir, "src", "b.test.ts"),
    'import { expect, test } from "bun:test";\nimport { b } from "./b";\n\ntest("b is positive", () => {\n  expect(b).toBeGreaterThan(0);\n});\n',
  );
  await writeFreshSchema(dir);
  git({ cwd: dir, args: ["init", "--quiet", "-b", "main"] });
  git({ cwd: dir, args: ["add", "."] });
  git({ cwd: dir, args: ["commit", "--quiet", "-m", "initial"] });
  const baseCommit = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
  if (input.withOriginMain) {
    git({ cwd: dir, args: ["update-ref", "refs/remotes/origin/main", baseCommit] });
  }
  return { dir, baseCommit };
}

/** Runs `jive-library cicd audit` locally (outside GitHub Actions) in `dir`. */
async function runLocalAudit(input: {
  readonly dir: string;
  readonly extraArgs: ReadonlyArray<string>;
  readonly envOverrides: Readonly<Record<string, string>>;
}) {
  const baseEnv = pipe(
    currentEnvironment(),
    Record.remove("GITHUB_ACTIONS"),
    Record.remove(BUILD_TARGET_ENV_VAR_NAME),
    Record.remove(DELEGATED_AUDIT_ENV),
    Record.remove(AUDIT_FULL_ENV),
    Record.remove(AUDIT_BASE_ENV),
  );
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", "audit", ...input.extraArgs], {
    cwd: input.dir,
    env: {
      ...baseEnv,
      NODE_DISABLE_COMPILE_CACHE: "1",
      ...input.envOverrides,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

function makeLayerForDir(dir: string) {
  const realOs = new OSPlatformImpl();
  const osLayer = OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return dir;
    },
    *getCurrentPlatform() {
      return yield* realOs.getCurrentPlatform();
    },
    *getExecutablePath() {
      return yield* realOs.getExecutablePath();
    },
    *findExecutable(name: string) {
      return yield* realOs.findExecutable(name);
    },
    *readEnv(name: string) {
      return name === "GITHUB_ACTIONS" ? Option.none() : yield* realOs.readEnv(name);
    },
    *spawnProcess(spawn: SpawnProcessInput) {
      const maybeCwd = Option.isSome(spawn.maybeCwd) ? spawn.maybeCwd : Option.some(dir);
      return yield* realOs.spawnProcess({ ...spawn, maybeCwd });
    },
  });

  return pipe(
    SourceChecksImpl.Layer,
    Layer.provideMerge(SelectionPlanImpl.Layer),
    Layer.provideMerge(TestSelectionImpl.Layer),
    Layer.provideMerge(GitHubActionsPipelineHistoryImpl.Layer),
    Layer.provideMerge(BuilderImpl.Layer),
    Layer.provideMerge(DaemonImpl.Layer),
    Layer.provideMerge(PackageImpl.Layer),
    Layer.provideMerge(GitImpl.Layer),
    Layer.provideMerge(osLayer),
    Layer.provideMerge(BunFileSystem.layer),
    Layer.provideMerge(FetchHttpClient.layer),
  );
}

describe("local git affected-test selection and full fallback", () => {
  test("runs only affected tests for working-tree edits against origin/main and logs skipped tests", async () => {
    const { dir, baseCommit } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 42 };\n');

    const { exitCode, output } = await runLocalAudit({ dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain(`1 file(s) changed locally since ${baseCommit} (origin/main):\n  src/a.ts`);
    expect(output).toContain("Running 1 of 2 test files:\n  src/a.test.ts: reaches src/a.ts › a (body changed)");
    expect(output).toContain("Skipped 1 unaffected test file(s): src/b.test.ts");
    expect(output).toContain("Ran 1 test across 1 file.");
  });

  test("discovers and runs brand-new untracked test files locally", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(
      join(dir, "src", "new.test.ts"),
      'import { expect, test } from "bun:test";\n\ntest("new untracked test runs", () => {\n  expect(1 + 1).toBe(2);\n});\n',
    );

    const { exitCode, output } = await runLocalAudit({ dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("Running 1 of 3 test files:\n  src/new.test.ts: unit changed");
    expect(output).toContain("Skipped 2 unaffected test file(s): src/a.test.ts, src/b.test.ts");
    expect(output).toContain("Ran 1 test across 1 file.");
  });

  test("falls back to full test suite when --all or JIVE_AUDIT_FULL=1 is passed, without scanning dist/*.test.js", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    // Put a failing compiled test inside gitignored dist/ to prove full audit never executes built artifacts.
    mkdirSync(join(dir, "dist", "base"), { recursive: true });
    writeFileSync(
      join(dir, "dist", "base", "broken.test.js"),
      'import { test } from "bun:test";\ntest("must not run", () => { throw new Error("dist test ran"); });\n',
    );
    writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 9 };\n');

    const withFlag = await runLocalAudit({ dir, extraArgs: ["--all"], envOverrides: {} });
    expect({ exitCode: withFlag.exitCode, output: withFlag.output }).toMatchObject({ exitCode: 0 });
    expect(withFlag.output).toContain("Running every test file: --all was passed");
    expect(withFlag.output).toContain("Ran 2 tests across 2 files.");
    expect(withFlag.output).not.toContain("dist test ran");

    const withEnv = await runLocalAudit({ dir, extraArgs: [], envOverrides: { [AUDIT_FULL_ENV]: "1" } });
    expect({ exitCode: withEnv.exitCode, output: withEnv.output }).toMatchObject({ exitCode: 0 });
    expect(withEnv.output).toContain(`Running every test file: ${AUDIT_FULL_ENV} is set`);
    expect(withEnv.output).toContain("Ran 2 tests across 2 files.");
  });

  test("falls back to full test suite when tsconfig.json changes or no remote base branch exists", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: SHARED_TSCONFIG, include: ["src"] }) + "\n");

    const tsconfigChanged = await runLocalAudit({ dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode: tsconfigChanged.exitCode, output: tsconfigChanged.output }).toMatchObject({ exitCode: 0 });
    expect(tsconfigChanged.output).toContain("Running every test file: tsconfig.json changed");
    expect(tsconfigChanged.output).toContain("Ran 2 tests across 2 files.");

    const noRemote = await makeLocalGitPackage({ withOriginMain: false });
    const fallback = await runLocalAudit({ dir: noRemote.dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode: fallback.exitCode, output: fallback.output }).toMatchObject({ exitCode: 0 });
    expect(fallback.output).toContain("no remote base branch (origin/main or origin/master) was found");
    expect(fallback.output).toContain("Ran 2 tests across 2 files.");
  });
});

describe("extensible audit context, lint extensions, phases, and scratch lifecycle", () => {
  test("resolveAuditContext includes import-type dependents in affectedFiles while keeping runtime selectAffected precise", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "types.ts"), "export interface Alpha {\n  readonly count: number;\n  readonly kind: string;\n}\n");
    writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 1, kind: "ok" };\n');

    const layer = makeLayerForDir(dir);
    const context = await Effect.runPromise(pipe(resolveAuditContext({ forceFullAudit: false, globalInputMatchers: [] }), Effect.provide(layer)));

    expect(context.isFullAudit).toBe(false);
    expect(context.changedFiles).toEqual(["src/a.ts", "src/types.ts"]);
    expect(context.affectedFiles).toContain("src/types.ts");
    expect(context.affectedFiles).toContain("src/a.ts");
    expect(context.affectedFiles).toContain("src/a.test.ts");
    expect(context.affectedFiles).not.toContain("src/b.ts");
    expect(context.affectedFiles).not.toContain("src/b.test.ts");

    const selected = context.selectAffected(["src/a.test.ts", "src/b.test.ts"]);
    expect(selected).toEqual({ _tag: "Affected", testFiles: ["src/a.test.ts"], total: 2 });
  });

  test("type-only edit marks type-importing file affected for lint extensions while leaving runtime-erased test unaffected", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "types.ts"), "export interface Alpha {\n  readonly count: number;\n}\n// comment\n");

    const layer = makeLayerForDir(dir);
    const context = await Effect.runPromise(pipe(resolveAuditContext({ forceFullAudit: false, globalInputMatchers: [] }), Effect.provide(layer)));

    expect(context.isFullAudit).toBe(false);
    expect(context.affectedFiles).toContain("src/types.ts");
    expect(context.affectedFiles).toContain("src/a.ts");
    expect(context.selectAffected(["src/a.test.ts", "src/b.test.ts"])).toEqual({ _tag: "Affected", testFiles: [], total: 2 });
  });

  test("runAuditSuite runs matching phases and lint extensions, skips unmatched ones, records step timings, and cleans up scratch dirs", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 7 };\n');

    const observedLintCalls: Array<Option.Option<ReadonlyArray<string>>> = [];
    const observedPhaseCalls: Array<{ readonly id: string; readonly matched: ReadonlyArray<string>; readonly isFull: boolean }> = [];
    let capturedScratchDir = "";

    const timingsFile = join(dir, ".timings.jsonl");
    const maybePreviousTimingsEnv = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
    process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
    try {
      const result = await Effect.runPromise(
        pipe(
          runAuditSuite({
            maybeManifest: Option.none(),
            globalInputMatchers: [],
            lintExtensions: [
              {
                id: "ts-custom-lint",
                timingStep: "audit:custom-lint",
                match: (path) => path.endsWith(".ts"),
                run: ({ maybeFiles }) =>
                  Effect.sync(() => {
                    observedLintCalls.push(maybeFiles);
                  }),
              },
              {
                id: "sql-custom-lint",
                timingStep: "audit:sql-lint",
                match: (path) => path.endsWith(".sql"),
                run: ({ maybeFiles }) =>
                  Effect.sync(() => {
                    observedLintCalls.push(maybeFiles);
                  }),
              },
            ],
            phases: [
              {
                id: "always-check",
                timingStep: "audit:always-check",
                trigger: AuditPhaseTrigger.Always(),
                run: ({ context, matchedFiles }) =>
                  context.withScratchDir("phase-probe", (scratchDir) =>
                    Effect.sync(() => {
                      capturedScratchDir = scratchDir;
                      expect(existsSync(scratchDir)).toBe(true);
                      expect(scratchDir.startsWith(join(dir, "dist"))).toBe(false);
                      observedPhaseCalls.push({ id: "always-check", matched: matchedFiles, isFull: context.isFullAudit });
                    }),
                  ),
              },
              {
                id: "only-b-phase",
                timingStep: "audit:only-b",
                trigger: AuditPhaseTrigger.OnAffectedFiles({ match: (path) => path === "src/b.ts" }),
                run: ({ context, matchedFiles }) =>
                  Effect.sync(() => {
                    observedPhaseCalls.push({ id: "only-b-phase", matched: matchedFiles, isFull: context.isFullAudit });
                  }),
              },
              {
                id: "affected-candidates-phase",
                timingStep: "audit:affected-candidates",
                trigger: AuditPhaseTrigger.OnAffectedCandidates({
                  candidates: (files) => files.filter((file) => file.endsWith(".test.ts")),
                }),
                run: ({ context, matchedFiles }) =>
                  Effect.sync(() => {
                    observedPhaseCalls.push({ id: "affected-candidates-phase", matched: matchedFiles, isFull: context.isFullAudit });
                  }),
              },
            ],
            buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
            baseAuditMode: BaseAuditMode.InProcess(),
            forceFullAudit: false,
          }),
          Effect.provide(makeLayerForDir(dir)),
          Effect.result,
        ),
      );
      expect(Result.isSuccess(result)).toBe(true);
    } finally {
      if (Option.isSome(maybePreviousTimingsEnv)) {
        process.env[CI_STEP_TIMINGS_ENV] = maybePreviousTimingsEnv.value;
      } else {
        delete process.env[CI_STEP_TIMINGS_ENV];
      }
    }

    // Scratch directory was deleted cleanly after the phase finished.
    expect(capturedScratchDir.length).toBeGreaterThan(0);
    expect(existsSync(capturedScratchDir)).toBe(false);

    // Only ts-custom-lint ran (scoped to affected .ts files); sql-custom-lint was skipped.
    expect(observedLintCalls).toEqual([Option.some(["src/a.test.ts", "src/a.ts"])]);

    // always-check and affected-candidates-phase ran; only-b-phase was skipped.
    expect(observedPhaseCalls.map((call) => call.id)).toEqual(["always-check", "affected-candidates-phase"]);
    expect(observedPhaseCalls.filter((call) => call.id === "affected-candidates-phase")).toEqual([
      { id: "affected-candidates-phase", matched: ["src/a.test.ts"], isFull: false },
    ]);

    // Timings file recorded both core steps and custom phase/lint steps.
    const timingLines = readFileSync(timingsFile, "utf8").trim().split("\n");
    expect(timingLines.some((line) => line.includes('"step":"audit:custom-lint"'))).toBe(true);
    expect(timingLines.some((line) => line.includes('"step":"audit:always-check"'))).toBe(true);
    expect(timingLines.some((line) => line.includes('"step":"audit:affected-candidates"'))).toBe(true);
    expect(timingLines.some((line) => line.includes('"step":"audit:only-b"'))).toBe(false);
  });

  test("globalInputMatchers triggers full audit across phases and lint extensions", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "custom.config.json"), "{}\n");

    const layer = makeLayerForDir(dir);
    const matchers = [(path: string) => path === "custom.config.json"];
    const context = await Effect.runPromise(pipe(resolveAuditContext({ forceFullAudit: false, globalInputMatchers: matchers }), Effect.provide(layer)));

    expect(context.isFullAudit).toBe(true);
    expect(context.maybeAffectedFiles).toEqual(Option.none());
    expect(context.maybeFullAuditReason).toEqual(Option.some("global audit input custom.config.json changed"));
    expect(context.selection.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("active audit runs only the test of the changed function when two independent functions share a file, and skips tests and tsc on version-only bump", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "shared.ts"), 'export function alpha(): string {\n  return "a1";\n}\nexport function beta(): string {\n  return "b1";\n}\n');
    writeFileSync(
      join(dir, "src", "alpha.test.ts"),
      'import { expect, test } from "bun:test";\nimport { alpha } from "./shared";\n\ntest("alpha", () => {\n  expect(alpha()).toBe("a2");\n});\n',
    );
    writeFileSync(
      join(dir, "src", "beta.test.ts"),
      'import { expect, test } from "bun:test";\nimport { beta } from "./shared";\n\ntest("beta", () => {\n  expect(beta()).toBe("b1");\n});\n',
    );
    await writeFreshSchema(dir);
    git({ cwd: dir, args: ["add", "."] });
    git({ cwd: dir, args: ["commit", "--quiet", "-m", "add shared functions"] });
    const head = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
    git({ cwd: dir, args: ["update-ref", "refs/remotes/origin/main", head] });

    // Edit only `alpha` in src/shared.ts: active selection runs only src/alpha.test.ts and skips src/beta.test.ts.
    writeFileSync(join(dir, "src", "shared.ts"), 'export function alpha(): string {\n  return "a2";\n}\nexport function beta(): string {\n  return "b1";\n}\n');
    const active = await runLocalAudit({ dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode: active.exitCode, output: active.output }).toMatchObject({ exitCode: 0 });
    expect(active.output).toContain("Running 1 of 4 test files:\n  src/alpha.test.ts: reaches src/shared.ts › alpha (body changed)");
    expect(active.output).toContain("Skipped 3 unaffected test file(s): src/a.test.ts, src/b.test.ts, src/beta.test.ts");
    expect(active.output).toContain("Ran 1 test across 1 file.");

    // Commit and test version-only bump: skips both tests and tsc.
    git({ cwd: dir, args: ["commit", "--quiet", "-am", "update alpha"] });
    const vBase = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
    git({ cwd: dir, args: ["update-ref", "refs/remotes/origin/main", vBase] });
    writeFileSync(join(dir, "package.json"), jsonFileText({ ...BASE_MANIFEST, version: "1.0.1" }));
    const versionOnly = await runLocalAudit({ dir, extraArgs: [], envOverrides: {} });
    expect({ exitCode: versionOnly.exitCode, output: versionOnly.output }).toMatchObject({ exitCode: 0 });
    expect(versionOnly.output).toContain("package.json changed only metadata field(s): version — 0 files marked dirty");
    expect(versionOnly.output).toContain("None of the 4 test files depends on a changed file, so no test runs");
    expect(versionOnly.output).toContain(`Skipping type-check: no TypeScript, JavaScript, config, or dependency inputs changed since ${vBase}`);
    expect(versionOnly.output).not.toContain("Ran ");
  });

  test("missing registered entry point fails the audit with a clear message", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "a.ts"), 'import type { Alpha } from "./types";\nexport const a: Alpha = { count: 9 };\n');

    const runWithMissingExport = (forceFullAudit: boolean) =>
      Effect.runPromise(
        pipe(
          runAuditSuite({
            maybeManifest: Option.none(),
            globalInputMatchers: [],
            lintExtensions: [],
            phases: [],
            buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
            baseAuditMode: BaseAuditMode.InProcess(),
            forceFullAudit,
            registerUnits: (_trackedFiles) =>
              Effect.succeed({
                targets: [{ id: "base", moduleSuffixes: [] }],
                units: [
                  {
                    id: "e2e/a.e2e.ts",
                    target: "base",
                    entryPoints: [EntryPoint.Export({ file: "src/a.ts", name: "Missing" })],
                    extraDependencies: [],
                  },
                ],
              }),
          }),
          Effect.provide(makeLayerForDir(dir)),
          Effect.result,
        ),
      );

    expect(await runWithMissingExport(false)).toEqual(Result.fail("unit e2e/a.e2e.ts: src/a.ts has no export Missing"));
    expect(await runWithMissingExport(true)).toEqual(Result.fail("unit e2e/a.e2e.ts: src/a.ts has no export Missing"));
  });

  test("AuditBuildTargetMode.Custom receives { target, context } with context.selection for registered targets", async () => {
    const { dir } = await makeLocalGitPackage({ withOriginMain: true });
    writeFileSync(join(dir, "src", "x.ts"), 'export const label = (): string => "base";\n');
    writeFileSync(join(dir, "src", "x.web.ts"), 'export const label = (): string => "web-v1";\n');
    writeFileSync(join(dir, "src", "x.android.ts"), 'export const label = (): string => "android-v1";\n');
    writeFileSync(join(dir, "src", "app.ts"), 'import { label } from "./x";\nexport function Screen(): string {\n  return label();\n}\n');
    await writeFreshSchema(dir);
    git({ cwd: dir, args: ["add", "."] });
    git({ cwd: dir, args: ["commit", "--quiet", "-m", "add platform files"] });
    const head = git({ cwd: dir, args: ["rev-parse", "HEAD"] });
    git({ cwd: dir, args: ["update-ref", "refs/remotes/origin/main", head] });

    // Edit only src/x.web.ts: web target unit runs, android-1 target unit is skipped.
    writeFileSync(join(dir, "src", "x.web.ts"), 'export const label = (): string => "web-v2";\n');

    let maybeObserved = Option.none<{ readonly target: string; readonly selection: SelectionPlan }>();
    const maybePreviousTarget = Option.fromUndefinedOr(process.env[BUILD_TARGET_ENV_VAR_NAME]);
    process.env[BUILD_TARGET_ENV_VAR_NAME] = "android-1";
    try {
      const outcome = await Effect.runPromise(
        pipe(
          runAuditSuite({
            maybeManifest: Option.none(),
            globalInputMatchers: [],
            lintExtensions: [],
            phases: [],
            buildTargetMode: AuditBuildTargetMode.Custom({
              handle: ({ target, context }) =>
                Effect.sync(() => {
                  maybeObserved = Option.some({ target, selection: context.selection });
                  return "handled" as const;
                }),
            }),
            baseAuditMode: BaseAuditMode.InProcess(),
            forceFullAudit: false,
            registerUnits: (_trackedFiles) =>
              Effect.succeed({
                targets: [
                  { id: "web", moduleSuffixes: [".web", ""] },
                  { id: "android-1", moduleSuffixes: [".android", ".native", ""] },
                ],
                units: [
                  { id: "e2e/web.e2e.ts", target: "web", entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "Screen" })], extraDependencies: [] },
                  {
                    id: "e2e/android.yaml",
                    target: "android-1",
                    entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "Screen" })],
                    extraDependencies: [],
                  },
                ],
              }),
          }),
          Effect.provide(makeLayerForDir(dir)),
          Effect.result,
        ),
      );
      expect(Result.isSuccess(outcome)).toBe(true);
    } finally {
      if (Option.isSome(maybePreviousTarget)) {
        process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePreviousTarget.value;
      } else {
        delete process.env[BUILD_TARGET_ENV_VAR_NAME];
      }
    }

    expect(Option.isSome(maybeObserved)).toBe(true);
    const observed = Option.getOrThrow(maybeObserved);
    expect(observed.target).toBe("android-1");
    expect(observed.selection.digest).toMatch(/^[0-9a-f]{64}$/);
    const runsIn = (id: string) =>
      observed.selection.targets
        .filter(({ target }) => target.id === id)
        .flatMap(({ decisions }) => decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : [])));
    expect(runsIn("web")).toEqual(["e2e/web.e2e.ts"]);
    expect(runsIn("android-1")).toEqual([]);
  });
});
