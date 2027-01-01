/**
 * What measure-selection.ts and break-functions.ts share: the two selections for one change, computed as the audit computes
 * them, and which test files fail when each runs on its own.
 */
import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { libraryModules, type LibraryModules } from "../src/internal/modules";
import { SPAWN_PROCESS_DEFAULTS } from "../src/internal/modules/os-platform/interface";
import type { SelectionPlan } from "../src/internal/modules/selection-plan/plan-types";
import { resolveAffectedFiles, selectTestsFromGraph } from "../src/internal/modules/test-selection/affected-files";
import { readGlobalToolingConfig } from "../src/internal/modules/test-selection/impl";
import { TEST_FILE } from "../src/internal/modules/test-selection/test-files";

export type EvidenceModules =
  LibraryModules.OSPlatform | LibraryModules.Git | LibraryModules.TestSelection | LibraryModules.SelectionPlan | FileSystem.FileSystem;

/** Both selections for one change, and how long each took. */
export interface Selections {
  readonly testFiles: ReadonlyArray<string>;
  /** What today's file graph runs. */
  readonly fileLevel: ReadonlyArray<string>;
  readonly fileLevelMs: number;
  readonly plan: SelectionPlan;
  readonly planMs: number;
}

/** The test files the plan runs: all of them for a full run. */
export const planRuns = (input: { readonly plan: SelectionPlan; readonly testFiles: ReadonlyArray<string> }): ReadonlyArray<string> =>
  input.plan._tag === "FullRun" ? input.testFiles : input.plan.decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : []));

/** Both selections for the change from `baselineCommit` to the working tree, whose changed paths are `changedFiles`. */
export function* selectionsFor(input: {
  readonly baselineCommit: string;
  readonly changedFiles: ReadonlyArray<string>;
  readonly readBaselineFile: (path: string) => Effect.Effect<Option.Option<string>, string>;
}): EffectGen<Selections, string, EvidenceModules> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const candidateFiles = yield* (yield* libraryModules.Git).listFiles();
  const testFiles = candidateFiles.filter((file) => TEST_FILE.test(file));

  const fileLevelStart = performance.now();
  const impact = yield* (yield* libraryModules.TestSelection).analyzeChanges({
    changedFiles: input.changedFiles,
    maybeBaseCommit: Option.some(input.baselineCommit),
  });
  const { affected, maybeGraph } = yield* resolveAffectedFiles({ trackedFiles: candidateFiles, impact });
  const fileSelection = selectTestsFromGraph({ affected, maybeGraph, trackedFiles: candidateFiles });
  const fileLevel = fileSelection._tag === "Everything" ? testFiles : fileSelection.testFiles;
  const fileLevelMs = performance.now() - fileLevelStart;

  const planStart = performance.now();
  const { localPreloadFiles } = yield* Effect.gen(() => readGlobalToolingConfig(rootDir));
  const plan = yield* (yield* libraryModules.SelectionPlan).plan({
    rootDir,
    candidateFiles,
    // As the audit passes it: package.json and bun.lock are settled by their structural comparison.
    changedFiles: impact._tag === "Scoped" ? impact.dirtyFiles : input.changedFiles,
    baselineCommit: input.baselineCommit,
    readBaselineFile: input.readBaselineFile,
    changedPackages: impact._tag === "Scoped" ? impact.dirtyPackages : [],
    units: testFiles.map((id) => ({ id, entryFiles: [id, ...localPreloadFiles] })),
  });
  const planMs = performance.now() - planStart;
  return { testFiles, fileLevel, fileLevelMs, plan, planMs };
}

/** The test files among `testFiles` that fail when `bun test` runs each on its own, one after another, as the audit runs them. */
export function* failingTestFiles(testFiles: ReadonlyArray<string>): EffectGen<ReadonlySet<string>, string, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const failing = new Set<string>();
  for (const file of testFiles) {
    const { exitCode } = yield* osPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["test", `./${file}`],
      stdout: "ignore",
      stderr: "ignore",
    });
    if (exitCode !== 0) failing.add(file);
  }
  return failing;
}

/** Runs `git` in the package and gives what it printed, failing with its output when it fails. */
export function* runGit(args: ReadonlyArray<string>): EffectGen<string, string, LibraryModules.OSPlatform> {
  const { exitCode, stdout, stderr } = yield* (yield* libraryModules.OSPlatform).spawnProcess({ ...SPAWN_PROCESS_DEFAULTS, command: "git", args });
  return exitCode === 0 ? stdout.trim() : yield* Effect.fail(`git ${args.join(" ")} exited ${exitCode}:\n${stderr.trim()}`);
}

/** Installs the dependencies the checked-out commit's lockfile names. */
export function* installDependencies(): EffectGen<void, string, LibraryModules.OSPlatform> {
  const { exitCode, stderr } = yield* (yield* libraryModules.OSPlatform).spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: "bun",
    args: ["install", "--frozen-lockfile"],
  });
  if (exitCode !== 0) return yield* Effect.fail(`bun install exited ${exitCode}:\n${stderr.trim()}`);
}

/** The first line of a text, for a table cell. */
export const firstLine = (text: string): string => Option.getOrElse(Arr.head(text.split("\n")), () => text);

/** The value after `--name` on the command line, as a whole number; `fallback` when it isn't there. */
export const numberFlag = (name: string, fallback: number): number =>
  pipe(
    Option.fromUndefinedOr(process.argv[process.argv.indexOf(`--${name}`) + 1]),
    Option.filter(() => process.argv.includes(`--${name}`)),
    Option.map(Number),
    Option.filter(Number.isInteger),
    Option.getOrElse(() => fallback),
  );
