/**
 * Replays the last `--commits` commits of the checked-out branch (20 by default), oldest first, and prints as markdown, for
 * each: the files it changed against its parent, how many test files today's file graph runs and how many the
 * function-level plan runs, how long each took to decide, and every miss. A miss is a test file that fails at the commit,
 * passed at its parent, and that the plan skipped. It checks each commit out and installs it, runs every test file there, and
 * runs the failing ones again at the parent, so it needs a clean clone with the branch's history, and it ends back on the
 * branch. It exits 1 when there is a miss.
 *
 *   bun run measure-selection --commits 20 > selection.md
 *   bun ../jive-abstract-library/src/internal/commands/maintainer/main.ts measure-selection --commits 15 --plans-only   # any repository: plans, no tests
 */
import { Console, Effect, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { libraryModules } from "../../modules";
import { layerLive } from "../../modules/layer";
import type { PhaseTime, SelectionPlan } from "../../modules/selection-plan/plan-types";
import { runWithLayer } from "../../public/cicd-command";
import { command, flag } from "../../public/cli/tree";
import {
  type EvidenceModules,
  failingTestFiles,
  firstLine,
  installDependencies,
  planRuns,
  reasonSummary,
  runGit,
  selectionsFor,
  wholeNumberFlag,
} from "./selection-evidence";

interface Row {
  readonly commit: string;
  readonly changedFiles: number;
  readonly fileLevelRuns: number;
  readonly fileLevelMs: number;
  readonly planRuns: number;
  readonly planMs: number;
  readonly testFiles: number;
  readonly fullRunWhy: Option.Option<string>;
  readonly misses: ReadonlyArray<string>;
  readonly phases: ReadonlyArray<PhaseTime>;
  readonly plan: SelectionPlan;
}

function* measureCommit(input: { readonly commit: string; readonly parent: string; readonly plansOnly: boolean }): EffectGen<Row, string, EvidenceModules> {
  const { commit, parent, plansOnly } = input;
  // With plans only, the dependencies installed once for the newest commit stay: a lockfile change reaches the plan as changed packages.
  yield* runGit(["checkout", "--detach", "--quiet", ...(plansOnly ? ["--force"] : []), commit]);
  if (!plansOnly) yield* installDependencies();
  const changes = yield* (yield* libraryModules.Git).listFilesChangedSince(parent);
  if (changes._tag === "CommitUnavailable") return yield* Effect.fail(changes.reason);
  const git = yield* libraryModules.Git;
  const selections = yield* selectionsFor({
    baselineCommit: parent,
    changedFiles: changes.files,
    readBaselineFile: (path) => Effect.gen(() => git.readFileAtCommit({ commit: parent, path })),
  });
  const planned = new Set(planRuns({ plan: selections.plan, testFiles: selections.testFiles }));
  const misses: ReadonlyArray<string> = plansOnly ? [] : yield* missesOf({ parent, planned, testFiles: selections.testFiles });

  return {
    commit,
    changedFiles: changes.files.length,
    fileLevelRuns: selections.fileLevel.length,
    fileLevelMs: selections.fileLevelMs,
    planRuns: planned.size,
    planMs: selections.planMs,
    testFiles: selections.testFiles.length,
    fullRunWhy: selections.plan._tag === "FullRun" ? Option.some(selections.plan.why) : Option.none(),
    misses,
    phases: selections.plan.phases,
    plan: selections.plan,
  };
}

/** The test files that fail at the checked-out commit, passed at its parent, and that the plan skipped. */
function* missesOf(input: {
  readonly parent: string;
  readonly planned: ReadonlySet<string>;
  readonly testFiles: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<string>, string, EvidenceModules> {
  const failingHere = yield* failingTestFiles(input.testFiles);
  const skippedFailures = [...failingHere].filter((file) => !input.planned.has(file));
  yield* runGit(["checkout", "--detach", "--quiet", input.parent]);
  yield* installDependencies();
  const failingBefore = yield* failingTestFiles(skippedFailures);
  return skippedFailures.filter((file) => !failingBefore.has(file));
}

const rowLine = (row: Row): string => {
  const plan = Option.match(row.fullRunWhy, { onNone: () => `${row.planRuns} of ${row.testFiles}`, onSome: (why) => `every test (${firstLine(why)})` });
  const phases = row.phases.map(({ phase, ms }) => `${phase} ${Math.round(ms)}`).join(", ");
  const misses = row.misses.length === 0 ? "none" : row.misses.join(", ");
  return (
    `| ${row.commit.slice(0, 7)} | ${row.changedFiles} | ${row.fileLevelRuns} of ${row.testFiles} | ${Math.round(row.fileLevelMs)} | ` +
    `${plan} | ${Math.round(row.planMs)} | ${phases} | ${misses} |`
  );
};

const markdown = (rows: ReadonlyArray<Row>): string => {
  const fewer = rows.filter((row) => row.planRuns < row.fileLevelRuns).length;
  const fileLevelTotal = rows.reduce((total, row) => total + row.fileLevelRuns, 0);
  const plannedTotal = rows.reduce((total, row) => total + row.planRuns, 0);
  return [
    "| Commit | Changed files | File graph runs | Decided in (ms) | Plan runs | Decided in (ms) | Plan phases (ms) | Misses |",
    "| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |",
    ...rows.map(rowLine),
    "",
    `Misses: ${rows.reduce((total, row) => total + row.misses.length, 0)} over ${rows.length} commits.`,
    `The plan runs fewer test files than the file graph for ${fewer} of ${rows.length} commits; ${fileLevelTotal} file-graph runs against ${plannedTotal} planned.`,
    "",
    reasonSummary(rows.map(({ plan }) => plan)),
  ].join("\n");
};

/** With `plansOnly`, it computes both selections and runs no test, so it works in any repository with its dependencies installed once. */
function* program(input: { readonly commitCount: number; readonly plansOnly: boolean }): EffectGen<void, string, EvidenceModules> {
  const { commitCount, plansOnly } = input;
  const branch = yield* runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!plansOnly && (yield* runGit(["status", "--porcelain"])).length > 0) {
    return yield* Effect.fail("Commit or stash your changes first: this checks commits out one by one");
  }
  const commits = (yield* runGit(["rev-list", "--first-parent", "--reverse", `--max-count=${commitCount + 1}`, "HEAD"])).split("\n");
  const rows: Array<Row> = [];
  yield* pipe(
    Effect.gen(function* () {
      for (let index = 1; index < commits.length; index += 1) {
        const maybeCommit = Option.fromUndefinedOr(commits[index]);
        const maybeParent = Option.fromUndefinedOr(commits[index - 1]);
        if (Option.isNone(maybeCommit) || Option.isNone(maybeParent)) continue;
        yield* Effect.log(`Measuring ${maybeCommit.value} against ${maybeParent.value}`);
        rows.push(yield* measureCommit({ commit: maybeCommit.value, parent: maybeParent.value, plansOnly }));
      }
    }),
    Effect.ensuring(
      pipe(
        Effect.gen(function* () {
          yield* runGit(["checkout", "--quiet", ...(plansOnly ? ["--force"] : []), branch]);
          if (!plansOnly) yield* installDependencies();
        }),
        Effect.catchCause(() => Effect.logWarning(`Could not go back to ${branch}: check it out and run bun install`)),
      ),
    ),
  );
  yield* Console.log(markdown(rows));
  if (plansOnly) yield* Console.log("Plans only: no test ran, so the misses above say nothing.");
  if (rows.some((row) => row.misses.length > 0)) return yield* Effect.fail("The plan skipped a test file that the change broke");
}

/** `maintainer measure-selection` (main.ts): the replay above. */
export const measureSelection = command({
  description: "replay the last commits and print what today's file graph and the function-level plan run for each, and every miss",
  flags: {
    commits: flag.string({ description: "How many of the branch's last commits to replay (20 by default)" }),
    "plans-only": flag.boolean({ description: "Compute both selections and run no test, in any repository with its dependencies installed" }),
  },
  *run({ flags }) {
    yield* runWithLayer(layerLive, function* () {
      const commitCount = yield* wholeNumberFlag({ name: "commits", maybeValue: flags.commits, fallback: 20 });
      yield* program({ commitCount, plansOnly: flags["plans-only"] });
    });
  },
});
