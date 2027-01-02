/**
 * What measure-selection.ts and break-functions.ts share: the two selections for one change, computed as the audit computes
 * them, and which test files fail when each runs on its own.
 */
import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { libraryModules, type LibraryModules } from "../../modules";
import { SPAWN_PROCESS_DEFAULTS } from "../../modules/os-platform/interface";
import { type SelectionPlan, type SelectionReason, describeDeclaration } from "../../modules/selection-plan/plan-types";
import { resolveAffectedFiles, selectTestsFromGraph } from "../../modules/test-selection/affected-files";
import { readGlobalToolingConfig } from "../../modules/test-selection/impl";
import { TEST_FILE } from "../../modules/test-selection/test-files";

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

/** The rule that made a unit run, the strongest first: a changed declaration's code over a whole file's top level over a widening. */
function ruleOf(reasons: ReadonlyArray<SelectionReason>): string {
  if (reasons.some((reason) => reason._tag === "Reaches" && reason.change.kind._tag !== "ModuleInit")) return "reaches a changed declaration";
  if (reasons.some((reason) => reason._tag === "Reaches")) return "loads a file whose top level changed";
  if (reasons.some((reason) => reason._tag === "ReadsInput")) return "names or loads a changed file";
  if (reasons.some((reason) => reason._tag === "UsesPackage")) return "uses a changed package";
  return pipe(
    Arr.findFirst(reasons, (reason) => reason._tag === "Widened"),
    Option.flatMap((reason) => (reason._tag === "Widened" ? Option.some(`widened: ${reason.why}`) : Option.none())),
    Option.getOrElse(() => "no reason"),
  );
}

/** Where a rule other than reaching a changed declaration came from: the file a top level changed in, the file read, the declaration widened. */
function sourceOf(reasons: ReadonlyArray<SelectionReason>): Option.Option<string> {
  return pipe(
    Arr.findFirst(reasons, (reason) => reason._tag !== "Reaches" || reason.change.kind._tag === "ModuleInit"),
    Option.map((reason) => {
      if (reason._tag === "Reaches") return `top level of ${reason.change.declaration.file}`;
      if (reason._tag === "ReadsInput") return `${reason.path} through ${describeDeclaration(reason.through)}`;
      if (reason._tag === "UsesPackage") return `${reason.name} through ${describeDeclaration(reason.through)}`;
      return describeDeclaration(reason.through);
    }),
  );
}

const countedLines = (values: ReadonlyArray<string>, limit: number): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, Option.getOrElse(Option.fromUndefinedOr(counts.get(value)), () => 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([value, count]) => `- ${count} × ${value}`);
};

/**
 * Why the plans ran what they ran: how many planned test files each rule accounts for, and, for those that run only by a rule
 * wider than reaching a changed declaration, where that rule came from most often.
 */
export function reasonSummary(plans: ReadonlyArray<SelectionPlan>): string {
  const decisions = plans.flatMap((plan) => (plan._tag === "Scoped" ? plan.decisions : []));
  const runs = decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.reasons] : []));
  const fullRuns = plans.flatMap((plan) => (plan._tag === "FullRun" ? [firstLine(plan.why)] : []));
  const wider = runs.filter((reasons) => ruleOf(reasons) !== "reaches a changed declaration");
  return [
    "Planned test files by the rule that made each run:",
    ...countedLines(runs.map(ruleOf), 10),
    ...(fullRuns.length > 0 ? ["Full runs:", ...countedLines(fullRuns, 5)] : []),
    "Where the wider rules came from most often:",
    ...countedLines(Arr.getSomes(wider.map(sourceOf)), 8),
    "Planned test files that only the widest rules account for, the most a narrower rule could drop:",
    ...WIDE_RULE_GROUPS.map(({ label, kinds }) => `- ${runs.filter((reasons) => onlyBy(reasons, kinds)).length} × ${label}`),
  ].join("\n");
}

type WideRule = "folder" | "computed read" | "computed command";

/** The widest rule a reason is, if it is one: a folder around the changed file, or a path or command its code computes. */
const wideRuleOf = (reason: SelectionReason): Option.Option<WideRule> => {
  if (reason._tag === "ReadsInput" && reason.named !== reason.path) return Option.some("folder");
  if (reason._tag === "Widened" && reason.kind === "ComputedRead") return Option.some("computed read");
  if (reason._tag === "Widened" && reason.kind === "ComputedCommand") return Option.some("computed command");
  return Option.none();
};

const onlyBy = (reasons: ReadonlyArray<SelectionReason>, kinds: ReadonlyArray<WideRule>): boolean =>
  reasons.every((reason) => Option.exists(wideRuleOf(reason), (rule) => kinds.includes(rule)));

const WIDE_RULE_GROUPS: ReadonlyArray<{ readonly label: string; readonly kinds: ReadonlyArray<WideRule> }> = [
  { label: "only a folder its code names holds the changed file", kinds: ["folder"] },
  { label: "only a read through a computed path", kinds: ["computed read"] },
  { label: "only a process started by a computed command", kinds: ["computed command"] },
  { label: "only computed reads or commands", kinds: ["computed read", "computed command"] },
  { label: "only folders, computed reads or commands", kinds: ["folder", "computed read", "computed command"] },
];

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

/** A whole-number flag's value: `fallback` when it wasn't given, and a failure naming the flag when it isn't a whole number. */
export const wholeNumberFlag = (input: { readonly name: string; readonly maybeValue: Option.Option<string>; readonly fallback: number }) =>
  Option.match(input.maybeValue, {
    onNone: () => Effect.succeed(input.fallback),
    onSome: (value) => (/^\d+$/.test(value) ? Effect.succeed(Number(value)) : Effect.fail(`--${input.name} takes a whole number, not ${value}`)),
  });
