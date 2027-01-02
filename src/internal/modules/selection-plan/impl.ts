import { Array as Arr, Cause, Clock, Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { posix, resolve } from "node:path";
import { API, type CreateSnapshotProgramParams, type Program } from "typescript7/async";
import { createFileSystemLayer } from "typescript7/fs";
import { libraryModules, type LibraryModules } from "../index";
import { ask, compilerPath, groupByTsconfig } from "../source-checks/type-checker";
import { expandTypePackageNames } from "../test-selection/dependency-diff";
import { declarationChanges } from "./changes";
import type { ISelectionPlan } from "./interface";
import {
  type DeclarationChange,
  type PhaseTime,
  type PlanInput,
  type RunnableUnit,
  SelectionPlan,
  SelectionReason,
  UnitDecision,
  keyOf,
  moduleIdOf,
} from "./plan-types";
import { chainTo, reachFrom } from "./reach";
import { type ProgramGroup, type RevisionGraph, buildRevisionGraph } from "./revision-graph";

const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/**
 * Conventional repository documentation and license files exempted from the unnamed-file full-run fallback only.
 * Any unit that names, loads, or declares one, or runs a computed read or computed command, still runs when it changes.
 */
const EXEMPT_FROM_UNNAMED_FALLBACK = /^(?:LICEN[CS]E(?:\.(?:md|txt))?|(?:README|DESIGN|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AGENTS|CLAUDE)\.md)$/i;

/** One revision's files and the text each had, for the paths that differ. */
interface Revisions {
  readonly candidateFiles: ReadonlySet<string>;
  readonly baselineFiles: ReadonlySet<string>;
  /** The baseline's text of each changed path it had. */
  readonly baselineTexts: ReadonlyMap<string, string>;
  /** Paths the candidate added, which the baseline didn't have. */
  readonly added: ReadonlyArray<string>;
}

/** Whether a changed path is a file a literal names, or inside a folder one names. */
const isUnder = (path: string, named: string): boolean => path === named || path.startsWith(`${named}/`);

/** Runs `step` and records how long it took under `phase`. */
const timed = <A, E>(input: { readonly phases: Array<PhaseTime>; readonly phase: string; readonly step: Effect.Effect<A, E> }): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const result = yield* input.step;
    input.phases.push({ phase: input.phase, ms: (yield* Clock.currentTimeMillis) - start });
    return result;
  });

/** Where `bun test` keeps a test file's snapshots. */
const snapshotOf = (testFile: string): string => posix.join(posix.dirname(testFile), "__snapshots__", `${posix.basename(testFile)}.snap`);

export class SelectionPlanImpl
  extends implementing(libraryModules.SelectionPlan).uses(libraryModules.OSPlatform, FileSystem.FileSystem)
  implements ISelectionPlan
{
  *plan(input: PlanInput): EffectGen<SelectionPlan> {
    const phases: Array<PhaseTime> = [];
    return yield* pipe(
      Effect.gen(() => this.analyze({ input, phases })),
      Effect.catchCause((cause) =>
        Effect.succeed(SelectionPlan.FullRun({ why: `the function-level analysis failed, so every test runs: ${Cause.pretty(cause)}`, phases })),
      ),
    );
  }

  private *analyze(input: { readonly input: PlanInput; readonly phases: Array<PhaseTime> }): EffectGen<SelectionPlan, string> {
    const { phases } = input;
    const planInput = input.input;
    const revisions = yield* timed({ phases, phase: "baseline files", step: Effect.gen(() => this.readRevisions(planInput)) });
    const fs = this.getDependency(FileSystem.FileSystem);
    const realRootDir = yield* pipe(
      fs.realPath(planInput.rootDir),
      Effect.mapError((e) => e.message),
    );
    const graphs = yield* this.buildGraphs({ rootDir: planInput.rootDir, realRootDir, revisions, phases });
    const { candidate, baseline } = graphs;

    const unanalyzed = planInput.changedFiles.filter(
      (file) => MODULE_FILE.test(file) && !candidate.analyzedFiles.has(file) && !baseline.analyzedFiles.has(file),
    );
    if (unanalyzed.length > 0) {
      return SelectionPlan.FullRun({ why: `TypeScript 7.1 read no program holding ${unanalyzed.join(", ")}, so every test runs`, phases });
    }
    const { changes, decisions } = yield* timed({
      phases,
      phase: "decisions",
      step: Effect.sync(() => {
        const found = declarationChanges({ baseline, candidate });
        const decide = (unit: RunnableUnit) => this.decide({ unit, input: planInput, revisions, candidate, baseline, changes: found });
        return { changes: found, decisions: planInput.units.map(decide) };
      }),
    });

    // A changed file that isn't code is covered only by a unit that reads it: a declaration naming it that no unit reaches, or
    // a unit that reads some other file, says nothing about who else reads this one.
    const readByAUnit = new Set(
      decisions.flatMap((decision) =>
        decision._tag === "Run" ? decision.reasons.flatMap((reason) => (reason._tag === "ReadsInput" ? [reason.path] : [])) : [],
      ),
    );
    const unread = planInput.changedFiles.filter(
      (file) => !MODULE_FILE.test(file) && !EXEMPT_FROM_UNNAMED_FALLBACK.test(posix.basename(file)) && !readByAUnit.has(file),
    );
    if (unread.length > 0) {
      return SelectionPlan.FullRun({ why: `no test names or loads ${unread.join(", ")}, so no test can be ruled out and every test runs`, phases });
    }
    return SelectionPlan.Scoped({ baselineCommit: planInput.baselineCommit, changes, decisions, phases });
  }

  /** Runs a step with the modules this one has. */
  private provided<A>(step: EffectGen<A, string, LibraryModules.OSPlatform | FileSystem.FileSystem>): Effect.Effect<A, string> {
    return pipe(
      Effect.gen(() => step),
      Effect.provideService(libraryModules.OSPlatform, this.dependencies.OSPlatform),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
  }

  /** The files of both revisions, from the candidate's files and the baseline's text of each changed path. */
  private *readRevisions(input: PlanInput): EffectGen<Revisions, string> {
    const changed = yield* Effect.forEach(input.changedFiles, (file) => Effect.map(input.readBaselineFile(file), (maybeText) => ({ file, maybeText })), {
      concurrency: "unbounded",
    });
    const candidateFiles = new Set(input.candidateFiles);
    const added = changed.filter(({ file, maybeText }) => Option.isNone(maybeText) && candidateFiles.has(file)).map(({ file }) => file);
    const baselineTexts = new Map(changed.flatMap(({ file, maybeText }) => Option.toArray(Option.map(maybeText, (text) => [file, text] as const))));
    const baselineFiles = new Set([...input.candidateFiles.filter((file) => !added.includes(file)), ...baselineTexts.keys()]);
    return { candidateFiles, baselineFiles, baselineTexts, added };
  }

  /** Both revisions' graphs, from two snapshots of one TypeScript 7.1 process: the checkout, and the checkout with the baseline's text laid over it. */
  private *buildGraphs(input: {
    readonly rootDir: string;
    readonly realRootDir: string;
    readonly revisions: Revisions;
    readonly phases: Array<PhaseTime>;
  }): EffectGen<{ readonly candidate: RevisionGraph; readonly baseline: RevisionGraph }, string> {
    const { rootDir, realRootDir, revisions, phases } = input;
    const tsserverPath = yield* this.provided(compilerPath());
    const codeOf = (files: ReadonlySet<string>) => [...files].filter((file) => MODULE_FILE.test(file)).sort();
    const candidateGroups = yield* this.provided(groupByTsconfig({ rootDir, files: codeOf(revisions.candidateFiles) }));
    const baselineGroups = yield* this.provided(groupByTsconfig({ rootDir, files: codeOf(revisions.baselineFiles) }));
    const absoluteIn = (dir: string, file: string) => resolve(dir, file).replaceAll("\\", "/");
    const bothRoots = (file: string) => Arr.dedupe([absoluteIn(rootDir, file), absoluteIn(realRootDir, file)]);

    const use = (api: API) =>
      Effect.gen(function* () {
        const programsOf = (groups: Record<string, ReadonlyArray<string>>) =>
          Effect.forEach(Object.entries(groups), ([tsconfig, files]) =>
            Effect.map(
              ask(() => api.parseConfigFile(tsconfig)),
              ({ options }): { readonly files: ReadonlyArray<string>; readonly params: CreateSnapshotProgramParams } => ({
                files,
                params: {
                  rootFiles: files.map((file) => absoluteIn(rootDir, file)),
                  // As the typed rules check, and with JavaScript and JSON read too, since a test runs those whether or not they are type-checked.
                  compilerOptions: { ...options, strictNullChecks: true, noUncheckedIndexedAccess: true, noEmit: true, allowJs: true, resolveJsonModule: true },
                },
              }),
            ),
          );
        const opened = yield* timed({
          phases,
          phase: "programs",
          step: Effect.gen(function* () {
            const candidatePrograms = yield* programsOf(candidateGroups);
            const baselinePrograms = yield* programsOf(baselineGroups);
            const candidateSnapshot = yield* ask(() => api.createSnapshot({ createPrograms: candidatePrograms.map(({ params }) => params) }));
            const baselineSnapshot = yield* ask(() =>
              api.createSnapshot({
                fileSystem: createFileSystemLayer(
                  [...revisions.baselineTexts].flatMap(([file, text]) => bothRoots(file).map((path) => [path, text] as const)),
                  { removedPaths: revisions.added.flatMap(bothRoots) },
                ),
                createPrograms: baselinePrograms.map(({ params }) => params),
              }),
            );
            return { candidatePrograms, baselinePrograms, candidateSnapshot, baselineSnapshot };
          }),
        });
        const { candidatePrograms, baselinePrograms, candidateSnapshot, baselineSnapshot } = opened;
        const groupsOf = (
          programs: ReadonlyArray<{ readonly files: ReadonlyArray<string> }>,
          created: ReadonlyArray<Program>,
        ): Effect.Effect<ReadonlyArray<ProgramGroup>, string> =>
          Effect.forEach(programs, ({ files }, index) =>
            Option.match(Arr.get(created, index), {
              onNone: () => Effect.fail(`TypeScript 7.1 made no program for ${files.join(", ")}`),
              onSome: (program) => Effect.succeed({ program, checker: program.getProject().checker, files }),
            }),
          );
        const candidateGroupsOpened = yield* groupsOf(candidatePrograms, candidateSnapshot.operation.createdPrograms);
        const candidate = yield* timed({
          phases,
          phase: "candidate graph",
          step: Effect.gen(() => buildRevisionGraph({ rootDir, realRootDir, files: revisions.candidateFiles, groups: candidateGroupsOpened })),
        });
        const baselineGroupsOpened = yield* groupsOf(baselinePrograms, baselineSnapshot.operation.createdPrograms);
        const baseline = yield* timed({
          phases,
          phase: "baseline graph",
          step: Effect.gen(() => buildRevisionGraph({ rootDir, realRootDir, files: revisions.baselineFiles, groups: baselineGroupsOpened })),
        });
        return { candidate, baseline };
      });

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => new API({ cwd: rootDir, tsserverPath })),
      use,
      (api) => Effect.promise(() => api.close()),
    );
  }

  /** Whether one unit runs, with every reason it must. */
  private decide(input: {
    readonly unit: RunnableUnit;
    readonly input: PlanInput;
    readonly revisions: Revisions;
    readonly candidate: RevisionGraph;
    readonly baseline: RevisionGraph;
    readonly changes: ReadonlyArray<DeclarationChange>;
  }): UnitDecision {
    const { unit, revisions, candidate, baseline, changes } = input;
    const { changedFiles } = input.input;
    const changedPackages = new Set(input.input.changedPackages.flatMap(expandTypePackageNames));
    const nonCodeChanges = changedFiles.filter((file) => !MODULE_FILE.test(file));
    const sides = [
      { graph: candidate, reach: reachFrom({ graph: candidate, entryFiles: unit.entryFiles.filter((file) => revisions.candidateFiles.has(file)) }) },
      { graph: baseline, reach: reachFrom({ graph: baseline, entryFiles: unit.entryFiles.filter((file) => revisions.baselineFiles.has(file)) }) },
    ];
    const reasons: Array<SelectionReason> = [];
    const given = new Set<string>();
    /** Each reason once: many declarations a unit reaches may name the same file or use the same package. */
    const give = (what: string, reason: SelectionReason) => {
      if (given.has(what)) return;
      given.add(what);
      reasons.push(reason);
    };

    for (const change of changes) {
      if (change.kind._tag === "TypesOnly") continue;
      const key = keyOf(change.declaration);
      const sideIndexes = change.kind._tag === "Added" ? [0] : change.kind._tag === "Removed" ? [1] : [0, 1];
      const maybeSide = Arr.findFirst(sideIndexes, (index) => Option.exists(Arr.get(sides, index), ({ reach }) => reach.parents.has(key)));
      for (const index of Option.toArray(maybeSide)) {
        for (const { graph, reach } of Option.toArray(Arr.get(sides, index))) {
          give(`change:${key}`, SelectionReason.Reaches({ change, via: chainTo({ graph, reach, key }) }));
        }
      }
    }

    for (const { graph, reach } of sides) {
      for (const key of reach.parents.keys()) {
        for (const facts of Option.toArray(Option.fromUndefinedOr(graph.declarations.get(key)))) {
          const through = facts.id;
          for (const path of changedFiles) {
            // Named by itself and named through a folder are kept apart, so that the evidence can tell how often only a folder does.
            if (facts.readsPaths.includes(path)) give(`input:${path}`, SelectionReason.ReadsInput({ path, named: path, through }));
            for (const named of Option.toArray(Arr.findFirst(facts.readsPaths, (folder) => folder !== path && isUnder(path, folder)))) {
              give(`folder:${path}`, SelectionReason.ReadsInput({ path, named, through }));
            }
          }
          for (const path of nonCodeChanges) {
            if (facts.loads.includes(path)) give(`input:${path}`, SelectionReason.ReadsInput({ path, named: path, through }));
          }
          for (const name of facts.packages) {
            if (changedPackages.has(name)) give(`package:${name}`, SelectionReason.UsesPackage({ name, through }));
          }
          for (const widening of facts.widenings) {
            const widened = (why: string) => SelectionReason.Widened({ why, kind: widening._tag, through });
            if (widening._tag === "ComputedRead" && nonCodeChanges.length > 0) {
              give("computed-read", widened("it reads a file through a path its code computes, and a file that isn't code changed"));
            }
            if (widening._tag === "ComputedCommand" && changedFiles.length > 0) {
              give("computed-command", widened("it starts a process whose code its source doesn't name"));
            }
            if (widening._tag === "ComputedCode" && changedFiles.length > 0) {
              give("computed-code", widened("it loads or evaluates code its source doesn't name"));
            }
            if (widening._tag === "Generated" && changedFiles.length > 0) {
              give(`generated:${widening.file}`, widened(`it uses ${widening.file}, which git doesn't track, so it may change with anything`));
            }
          }
        }
      }
    }

    const snapshot = snapshotOf(unit.id);
    if (changedFiles.includes(snapshot)) {
      give(`input:${snapshot}`, SelectionReason.ReadsInput({ path: snapshot, named: snapshot, through: moduleIdOf(unit.id) }));
    }

    return reasons.length > 0 ? UnitDecision.Run({ unit, reasons }) : UnitDecision.Skip({ unit });
  }
}
