/**
 * Breaks this package's code on purpose, one place at a time, and checks that the function-level plan for that one change runs
 * every test file that then fails: a check of the plan that needs no history. It spreads `--count` breaks (30 by default) over
 * every kind of edge the plan follows, round robin, starting at `--seed`, and of those runs shard `--shard` out of `--shards`,
 * so CI can split the work. After each break every test file runs on its own. It prints a markdown table, with what today's
 * file graph would run beside what the plan runs and how long each phase of the plan took, and exits 1 when the plan skipped a
 * test file that the break made fail. It needs a clean checkout.
 *
 *   bun run break-functions --count 30 --shard 0 --shards 4
 *   bun run break-functions --top-level-calls --count 20   # only methods, and values beside them, in objects top-level calls make
 */
import { Array as Arr, Console, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import * as ts from "typescript";
import { libraryModules } from "../../modules";
import { layerLive } from "../../modules/layer";
import type { PhaseTime, SelectionPlan } from "../../modules/selection-plan/plan-types";
import { TEST_FILE } from "../../modules/test-selection/test-files";
import { runWithLayer } from "../../public/cicd-command";
import { command, flag } from "../../public/cli/tree";
import { type EvidenceModules, failingTestFiles, firstLine, planRuns, reasonSummary, runGit, selectionsFor, wholeNumberFlag } from "./selection-evidence";

const THROW = 'throw new Error("broken on purpose by break-functions");';
const SOURCE = /^src\/.*\.(?:[cm]?ts|tsx)$/;
const NOT_SAMPLED = /(?:\.d\.[cm]?ts$|^src\/template\/)/;

/** The kinds of place a break goes, one per kind of edge the plan follows. */
const KINDS = [
  "function",
  "method of a class that implements an interface",
  "other method",
  "accessor",
  "constructor",
  "method of an object literal",
  "arrow function in a constant",
  "top level",
  "constant value",
  "method in an object passed to a top-level call",
  "value beside a method in an object passed to a top-level call",
] as const;
type Kind = (typeof KINDS)[number];

/** One place to break, and the edit that breaks it: the text from `start` to `end` becomes `text`. */
interface Target {
  readonly file: string;
  readonly name: string;
  readonly kind: Kind;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

interface Outcome {
  readonly target: Target;
  readonly fileLevel: number;
  readonly planned: number;
  readonly fullRunWhy: Option.Option<string>;
  readonly failing: ReadonlyArray<string>;
  readonly misses: ReadonlyArray<string>;
  readonly phases: ReadonlyArray<PhaseTime>;
  readonly plan: SelectionPlan;
}

const implementsAnInterface = (node: ts.Node): boolean =>
  ts.isClassLike(node) &&
  Option.exists(Option.fromUndefinedOr(node.heritageClauses), (clauses) => clauses.some((clause) => clause.token === ts.SyntaxKind.ImplementsKeyword));

/** Whether an object literal is written in a call that a top-level constant's initializer makes as the file loads, as `command({ ... })`. */
function isInTopLevelCall(literal: ts.ObjectLiteralExpression): boolean {
  let sawCall = false;
  for (let current: ts.Node = literal; !ts.isSourceFile(current); current = current.parent) {
    const { parent } = current;
    if (ts.isFunctionLike(parent) || ts.isClassLike(parent)) return false;
    if (ts.isCallExpression(parent)) sawCall = true;
    if (ts.isVariableDeclaration(parent)) return sawCall && ts.isSourceFile(parent.parent.parent.parent);
  }
  return false;
}

/** The kind of a function-like declaration with a block body, by where it sits. */
function kindOf(node: ts.Node): Option.Option<Kind> {
  if (ts.isFunctionDeclaration(node)) return Option.some("function");
  if (ts.isConstructorDeclaration(node)) return Option.some("constructor");
  if (ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) return Option.some("accessor");
  if (ts.isMethodDeclaration(node)) {
    if (ts.isObjectLiteralExpression(node.parent)) {
      return Option.some(isInTopLevelCall(node.parent) ? "method in an object passed to a top-level call" : "method of an object literal");
    }
    return Option.some(implementsAnInterface(node.parent) ? "method of a class that implements an interface" : "other method");
  }
  const isTopLevelConstant = ts.isVariableDeclaration(node.parent) && ts.isSourceFile(node.parent.parent.parent.parent);
  if ((ts.isArrowFunction(node) || ts.isFunctionExpression(node)) && isTopLevelConstant) return Option.some("arrow function in a constant");
  return Option.none();
}

/** Every place of every kind in `text`. */
function targetsIn(input: { readonly file: string; readonly text: string }): ReadonlyArray<Target> {
  const source = ts.createSourceFile(input.file, input.text, ts.ScriptTarget.Latest, true);
  const found: Array<Target> = [];
  const nameOf = (node: ts.SignatureDeclaration): string => {
    if (ts.isVariableDeclaration(node.parent)) return node.parent.name.getText(source);
    return Option.match(Option.fromUndefinedOr(ts.getNameOfDeclaration(node)), { onNone: () => "constructor", onSome: (named) => named.getText(source) });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node)
    ) {
      const maybeBody = Option.filter(Option.fromUndefinedOr(node.body), ts.isBlock);
      for (const kind of Option.toArray(kindOf(node))) {
        for (const body of Option.toArray(maybeBody)) {
          const at = body.getStart(source) + 1;
          found.push({ file: input.file, name: nameOf(node), kind, start: at, end: at, text: `\n${THROW}\n` });
        }
      }
    }
    // A value written beside a method in such an object runs as the file loads: it throws there.
    if (
      ts.isPropertyAssignment(node) &&
      ts.isObjectLiteralExpression(node.parent) &&
      isInTopLevelCall(node.parent) &&
      node.parent.properties.some(ts.isMethodDeclaration) &&
      !ts.isFunctionLike(node.initializer)
    ) {
      const start = node.initializer.getStart(source);
      const name = node.name.getText(source);
      found.push({
        file: input.file,
        name,
        kind: "value beside a method in an object passed to a top-level call",
        start,
        end: node.initializer.end,
        text: `(() => { ${THROW} })()`,
      });
    }
    // A string or number a top-level constant holds: what reads it sees another value.
    if (ts.isVariableDeclaration(node) && ts.isSourceFile(node.parent.parent.parent) && ts.isIdentifier(node.name)) {
      for (const initializer of Option.toArray(Option.fromUndefinedOr(node.initializer))) {
        if (ts.isStringLiteral(initializer) || ts.isNoSubstitutionTemplateLiteral(initializer)) {
          const start = initializer.getStart(source);
          found.push({ file: input.file, name: node.name.text, kind: "constant value", start, end: initializer.end, text: '"broken on purpose"' });
        } else if (ts.isNumericLiteral(initializer)) {
          const start = initializer.getStart(source);
          found.push({ file: input.file, name: node.name.text, kind: "constant value", start, end: initializer.end, text: "-987654321" });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  found.push({ file: input.file, name: "(top level)", kind: "top level", start: input.text.length, end: input.text.length, text: `\n${THROW}\n` });
  return found;
}

/**
 * `count` targets taken round robin over the kinds, each kind's spread evenly over the package from `seed`, then those of one
 * shard.
 */
function sample(input: {
  readonly targets: ReadonlyArray<Target>;
  readonly count: number;
  readonly seed: number;
  readonly shard: number;
  readonly shards: number;
  readonly kinds: ReadonlyArray<Kind>;
}): ReadonlyArray<Target> {
  const perKind = Math.ceil(input.count / input.kinds.length);
  const spread = input.kinds.map((kind) => {
    const ofKind = input.targets.filter((target) => target.kind === kind);
    const stride = Math.max(1, Math.floor(ofKind.length / perKind));
    return ofKind.filter((_, index) => index % stride === input.seed % stride).slice(0, perKind);
  });
  const interleaved: Array<Target> = [];
  for (let round = 0; round < perKind; round += 1) {
    for (const ofKind of spread) for (const target of Option.toArray(Arr.get(ofKind, round))) interleaved.push(target);
  }
  return interleaved.slice(0, input.count).filter((_, index) => index % input.shards === input.shard);
}

function* breakOne(input: {
  readonly target: Target;
  readonly head: string;
  readonly testFiles: ReadonlyArray<string>;
  readonly alreadyFailing: ReadonlySet<string>;
}): EffectGen<Outcome, string, EvidenceModules> {
  const { target, head, testFiles, alreadyFailing } = input;
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const path = resolve(rootDir, target.file);
  const original = yield* pipe(
    fs.readFileString(path),
    Effect.mapError((e) => e.message),
  );
  const git = yield* libraryModules.Git;
  const measure = Effect.gen(function* () {
    yield* pipe(
      fs.writeFileString(path, `${original.slice(0, target.start)}${target.text}${original.slice(target.end)}`),
      Effect.mapError((e) => e.message),
    );
    const selections = yield* selectionsFor({
      baselineCommit: head,
      changedFiles: [target.file],
      readBaselineFile: (file) =>
        file === target.file ? Effect.succeed(Option.some(original)) : Effect.gen(() => git.readFileAtCommit({ commit: head, path: file })),
    });
    const planned = new Set(planRuns({ plan: selections.plan, testFiles: selections.testFiles }));
    const failing = [...(yield* failingTestFiles(testFiles))].filter((file) => !alreadyFailing.has(file));
    return {
      target,
      fileLevel: selections.fileLevel.length,
      planned: planned.size,
      fullRunWhy: selections.plan._tag === "FullRun" ? Option.some(selections.plan.why) : Option.none(),
      failing,
      misses: failing.filter((file) => !planned.has(file)),
      phases: selections.plan.phases,
      plan: selections.plan,
    } satisfies Outcome;
  });
  return yield* Effect.ensuring(
    measure,
    pipe(
      fs.writeFileString(path, original),
      Effect.catchCause(() => Effect.logError(`Could not restore ${target.file}: run git checkout -- ${target.file}`)),
    ),
  );
}

/** Each phase's median and longest time over the breaks. */
function phaseSummary(outcomes: ReadonlyArray<Outcome>): string {
  const names = Arr.dedupe(outcomes.flatMap(({ phases }) => phases.map(({ phase }) => phase)));
  return names
    .map((name) => {
      const times = outcomes.flatMap(({ phases }) => phases.filter(({ phase }) => phase === name).map(({ ms }) => ms)).sort((a, b) => a - b);
      const median = Option.getOrElse(Arr.get(times, Math.floor(times.length / 2)), () => 0);
      const longest = Option.getOrElse(Arr.last(times), () => 0);
      return `${name}: median ${Math.round(median)} ms, longest ${Math.round(longest)} ms`;
    })
    .join("; ");
}

interface Options {
  readonly count: number;
  readonly seed: number;
  readonly shard: number;
  readonly shards: number;
  readonly topLevelCallsOnly: boolean;
  readonly fileFilters: ReadonlyArray<string>;
}

function* program(options: Options): EffectGen<void, string, EvidenceModules> {
  if ((yield* runGit(["status", "--porcelain"])).length > 0) {
    return yield* Effect.fail("Commit or stash your changes first: this edits source files one at a time");
  }
  const head = yield* runGit(["rev-parse", "HEAD"]);
  const tracked = yield* (yield* libraryModules.Git).listTrackedFiles();
  const testFiles = tracked.filter((file) => TEST_FILE.test(file));
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const sources = tracked
    .filter(
      (file) =>
        SOURCE.test(file) &&
        !TEST_FILE.test(file) &&
        !NOT_SAMPLED.test(file) &&
        (options.fileFilters.length === 0 || options.fileFilters.some((filter) => file.includes(filter))),
    )
    .sort();
  const targets = (yield* Effect.forEach(sources, (file) =>
    pipe(
      fs.readFileString(resolve(rootDir, file)),
      Effect.map((text) => targetsIn({ file, text })),
      Effect.mapError((e) => e.message),
    ),
  )).flat();
  const sampled = sample({
    targets,
    count: options.count,
    seed: options.seed,
    shard: options.shard,
    shards: options.shards,
    kinds: options.topLevelCallsOnly ? KINDS.filter((kind) => kind.includes("object passed to a top-level call")) : KINDS,
  });
  yield* Effect.log(`Running every test file once unbroken, to leave out failures that were already there`);
  const alreadyFailing = yield* failingTestFiles(testFiles);
  const outcomes: Array<Outcome> = [];
  for (const target of sampled) {
    yield* Effect.log(`Breaking ${target.file} › ${target.name} (${target.kind})`);
    outcomes.push(yield* breakOne({ target, head, testFiles, alreadyFailing }));
  }
  const fewer = outcomes.filter(({ planned, fileLevel }) => planned < fileLevel);
  const fileLevelTotal = outcomes.reduce((total, { fileLevel }) => total + fileLevel, 0);
  const plannedTotal = outcomes.reduce((total, { planned }) => total + planned, 0);
  yield* Console.log(
    [
      "| Broken | Kind | File graph runs | Plan runs | Then failing | Misses |",
      "| --- | --- | ---: | ---: | ---: | --- |",
      ...outcomes.map(
        ({ target, fileLevel, planned, fullRunWhy: maybeFullRunWhy, failing, misses }) =>
          `| ${target.file} › ${target.name} | ${target.kind} | ${fileLevel} of ${testFiles.length} | ` +
          `${Option.match(maybeFullRunWhy, { onNone: () => `${planned}`, onSome: (why) => `every test (${firstLine(why)})` })} | ` +
          `${failing.length} | ${misses.length === 0 ? "none" : misses.join(", ")} |`,
      ),
      "",
      `Misses: ${outcomes.reduce((total, outcome) => total + outcome.misses.length, 0)} over ${outcomes.length} breaks.`,
      `The plan runs fewer test files than the file graph for ${fewer.length} of ${outcomes.length} breaks; ` +
        `${fileLevelTotal} file-graph runs against ${plannedTotal} planned.`,
      `Phases: ${phaseSummary(outcomes)}.`,
      "",
      reasonSummary(outcomes.map(({ plan }) => plan)),
    ].join("\n"),
  );
  if (outcomes.some((outcome) => outcome.misses.length > 0)) return yield* Effect.fail("The plan skipped a test file that a break made fail");
}

/** `maintainer break-functions` (main.ts): the check above. */
export const breakFunctions = command({
  description: "break this package's code one place at a time and fail if the function-level plan skips a test file a break made fail",
  flags: {
    count: flag.string({ description: "How many breaks to spread over every kind of place, round robin (30 by default)" }),
    seed: flag.string({ description: "Where in each kind's list the round robin starts (0 by default)" }),
    shard: flag.string({ description: "Which share of the breaks this run makes, from 0 (0 by default)" }),
    shards: flag.string({ description: "How many shares the breaks are split into (1 by default)" }),
    "top-level-calls": flag.boolean({ description: "Break only methods, and the values beside them, in objects that top-level calls make" }),
    files: flag.string({ description: "Comma-separated path substrings to restrict which source files are broken" }),
  },
  *run({ flags }) {
    yield* runWithLayer(layerLive, function* () {
      const count = yield* wholeNumberFlag({ name: "count", maybeValue: flags.count, fallback: 30 });
      const seed = yield* wholeNumberFlag({ name: "seed", maybeValue: flags.seed, fallback: 0 });
      const shard = yield* wholeNumberFlag({ name: "shard", maybeValue: flags.shard, fallback: 0 });
      const shards = yield* wholeNumberFlag({ name: "shards", maybeValue: flags.shards, fallback: 1 });
      const fileFilters = Option.match(flags.files, {
        onNone: () => [],
        onSome: (value) =>
          value
            .split(",")
            .map((part) => part.trim())
            .filter((part) => part.length > 0),
      });
      yield* program({ count, seed, shard, shards, topLevelCallsOnly: flags["top-level-calls"], fileFilters });
    });
  },
});
