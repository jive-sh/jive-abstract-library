import { Array as Arr, Cause, Clock, Data, Effect, FileSystem, Option, Order, pipe } from "effect";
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
  InputChange,
  type PhaseTime,
  type PlanInput,
  type PlanResult,
  type RunnableUnit,
  SelectionReason,
  UnitDecision,
  type UnitTarget,
  buildFullRunPlan,
  buildSelectionPlan,
  keyOf,
} from "./plan-types";
import { chainTo, reachFrom } from "./reach";
import { type ProgramGroup, type RevisionGraph, buildRevisionGraph } from "./revision-graph";

const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/**
 * Conventional repository documentation and license files exempted from the unnamed-file full-run fallback only.
 * Any unit that names, loads, or declares one, or runs a computed read or computed command, still runs when it changes.
 */
const EXEMPT_FROM_UNNAMED_FALLBACK = /^(?:LICEN[CS]E(?:\.(?:md|txt))?|(?:README|DESIGN|CHANGELOG|CONTRIBUTING|CODE_OF_CONDUCT|SECURITY|AGENTS|CLAUDE)\.md)$/i;

/** Internal outcome separating registration mistakes (which fail the audit) from analysis errors (which fall back to full run). */
type AnalyzeOutcome = Data.TaggedEnum<{
  Ok: { readonly result: PlanResult };
  RegistrationError: { readonly message: string };
}>;
const AnalyzeOutcome = Data.taggedEnum<AnalyzeOutcome>();

/** One revision's files and the text each had, for the paths that differ. */
interface Revisions {
  readonly candidateFiles: ReadonlySet<string>;
  readonly baselineFiles: ReadonlySet<string>;
  /** The baseline's text of each changed path it had. */
  readonly baselineTexts: ReadonlyMap<string, string>;
  /** Paths the candidate added, which the baseline didn't have. */
  readonly added: ReadonlyArray<string>;
}

/** One distinct `moduleSuffixes` configuration shared by one or more `UnitTarget`s. */
interface SuffixGroup {
  readonly suffixKey: string;
  readonly moduleSuffixes: ReadonlyArray<string>;
}

/** Built revision graph pair for one distinct `moduleSuffixes` configuration. */
interface TargetGraphs {
  readonly candidate: RevisionGraph;
  readonly baseline: RevisionGraph;
}

/** Whether a changed path is a file a literal names, or inside a folder one names. */
const isUnder = (path: string, named: string): boolean => path === named || path.startsWith(`${named}/`);

const normalizeExtraDependency = (dep: string): string => posix.normalize(dep.replaceAll("\\", "/")).replace(/\/+$/, "");

const suffixKeyOf = (moduleSuffixes: ReadonlyArray<string>): string => JSON.stringify(moduleSuffixes);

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

/** Non-code file changes and package changes represented in `SelectionPlan.inputs`. */
function planInputsOf(input: PlanInput): ReadonlyArray<InputChange> {
  const nonCodeFiles = Arr.sort(Arr.dedupe(input.changedFiles.filter((file) => !MODULE_FILE.test(file))), Order.String);
  const packages = Arr.sort(Arr.dedupe(input.changedPackages), Order.String);
  return [...nonCodeFiles.map((path) => InputChange.File({ path })), ...(packages.length > 0 ? [InputChange.Packages({ names: packages })] : [])];
}

/** Distinct `moduleSuffixes` groups across `targets`, in deterministic sorted order. */
function distinctSuffixGroups(targets: ReadonlyArray<UnitTarget>): ReadonlyArray<SuffixGroup> {
  const byKey = new Map<string, SuffixGroup>();
  for (const target of targets) {
    const suffixKey = suffixKeyOf(target.moduleSuffixes);
    if (!byKey.has(suffixKey)) {
      byKey.set(suffixKey, { suffixKey, moduleSuffixes: [...target.moduleSuffixes] });
    }
  }
  return Arr.sortWith([...byKey.values()], ({ suffixKey }) => suffixKey, Order.String);
}

/** Validates target references and file existence for every registered unit. */
function validateStaticRegistration(input: PlanInput): Option.Option<string> {
  const targetIds = new Set(input.targets.map((target) => target.id));
  const candidateFiles = new Set(input.candidateFiles);
  for (const unit of input.units) {
    if (!targetIds.has(unit.target)) {
      return Option.some(`unit ${unit.id}: unknown target "${unit.target}"`);
    }
    for (const entry of unit.entryPoints) {
      if (entry._tag === "Module" && !candidateFiles.has(entry.file)) {
        return Option.some(`unit ${unit.id}: entry point file ${entry.file} does not exist`);
      }
      if (entry._tag === "Export" && !candidateFiles.has(entry.file)) {
        return Option.some(`unit ${unit.id}: ${entry.file} has no export ${entry.name}`);
      }
    }
  }
  return Option.none();
}

/** Validates every `EntryPoint.Export` against the resolved candidate graph of its target. */
function validateExportEntryPoints(input: {
  readonly planInput: PlanInput;
  readonly candidateBySuffix: ReadonlyMap<string, RevisionGraph>;
}): Option.Option<string> {
  const targetById = new Map(input.planInput.targets.map((target) => [target.id, target] as const));
  for (const unit of input.planInput.units) {
    const maybeTarget = Option.fromUndefinedOr(targetById.get(unit.target));
    if (Option.isNone(maybeTarget)) return Option.some(`unit ${unit.id}: unknown target "${unit.target}"`);
    const maybeGraph = Option.fromUndefinedOr(input.candidateBySuffix.get(suffixKeyOf(maybeTarget.value.moduleSuffixes)));
    for (const entry of unit.entryPoints) {
      if (entry._tag !== "Export") continue;
      const maybeTargets = pipe(
        maybeGraph,
        Option.flatMap((graph) => Option.fromUndefinedOr(graph.exportsOfFile.get(entry.file))),
        Option.flatMap((exports) => Option.fromUndefinedOr(exports.get(entry.name))),
        Option.filter((targets) => targets.length > 0),
      );
      if (Option.isNone(maybeTargets)) {
        return Option.some(`unit ${unit.id}: ${entry.file} has no export ${entry.name}`);
      }
    }
  }
  return Option.none();
}

export class SelectionPlanImpl
  extends implementing(libraryModules.SelectionPlan).uses(libraryModules.OSPlatform, FileSystem.FileSystem)
  implements ISelectionPlan
{
  *plan(input: PlanInput): EffectGen<PlanResult, string> {
    const phases: Array<PhaseTime> = [];
    const maybeStaticError = validateStaticRegistration(input);
    if (Option.isSome(maybeStaticError)) {
      return yield* Effect.fail(maybeStaticError.value);
    }

    const inputs = planInputsOf(input);
    const fullRun = (why: string): PlanResult => ({
      plan: buildFullRunPlan({
        baseline: input.baseline,
        candidate: input.candidate,
        targets: input.targets,
        units: input.units,
        inputs,
        why,
      }),
      phases,
      maybeFullRunReason: Option.some(why),
    });

    const hasExportEntryPoints = input.units.some((unit) => unit.entryPoints.some((entry) => entry._tag === "Export"));

    if (input.baseline._tag === "Missing") {
      if (hasExportEntryPoints) {
        yield* this.validateExportsOnly({ input, phases });
      }
      return fullRun(input.baseline.reason);
    }

    if (input.changedFiles.length === 0 && input.changedPackages.length === 0) {
      if (hasExportEntryPoints) {
        yield* this.validateExportsOnly({ input, phases });
      }
      return {
        plan: buildSelectionPlan({
          baseline: input.baseline,
          candidate: input.candidate,
          changes: [],
          inputs,
          targets: input.targets.map((target) => ({
            target,
            decisions: input.units.filter((unit) => unit.target === target.id).map((unit) => UnitDecision.Skip({ unit })),
          })),
        }),
        phases,
        maybeFullRunReason: Option.none(),
      };
    }

    const outcome = yield* pipe(
      Effect.gen(() => this.analyze({ input, phases, inputs, fullRun })),
      Effect.catchCause((cause) =>
        Effect.succeed(AnalyzeOutcome.Ok({ result: fullRun(`the function-level analysis failed, so every test runs: ${Cause.pretty(cause)}`) })),
      ),
    );
    if (outcome._tag === "RegistrationError") {
      return yield* Effect.fail(outcome.message);
    }
    return outcome.result;
  }

  /** Opens candidate-only programs to validate registered `EntryPoint.Export` declarations when full diff analysis is skipped. */
  private *validateExportsOnly(input: { readonly input: PlanInput; readonly phases: Array<PhaseTime> }): EffectGen<void, string> {
    const planInput = input.input;
    const suffixGroups = distinctSuffixGroups(planInput.targets);
    if (suffixGroups.length === 0) return;
    const fs = this.getDependency(FileSystem.FileSystem);
    const realRootDir = yield* pipe(
      fs.realPath(planInput.rootDir),
      Effect.mapError((e) => e.message),
    );
    const candidateFiles = new Set(planInput.candidateFiles);
    const candidateBySuffix = yield* this.buildCandidateGraphsOnly({
      rootDir: planInput.rootDir,
      realRootDir,
      candidateFiles,
      suffixGroups,
      phases: input.phases,
    });
    const maybeExportError = validateExportEntryPoints({ planInput, candidateBySuffix });
    if (Option.isSome(maybeExportError)) {
      return yield* Effect.fail(maybeExportError.value);
    }
  }

  private *analyze(input: {
    readonly input: PlanInput;
    readonly phases: Array<PhaseTime>;
    readonly inputs: ReadonlyArray<InputChange>;
    readonly fullRun: (why: string) => PlanResult;
  }): EffectGen<AnalyzeOutcome, string> {
    const { phases, inputs, fullRun } = input;
    const planInput = input.input;
    const suffixGroups = distinctSuffixGroups(planInput.targets);
    const revisions = yield* timed({ phases, phase: "baseline files", step: Effect.gen(() => this.readRevisions(planInput)) });
    const fs = this.getDependency(FileSystem.FileSystem);
    const realRootDir = yield* pipe(
      fs.realPath(planInput.rootDir),
      Effect.mapError((e) => e.message),
    );
    const graphsBySuffix = yield* this.buildGraphs({ rootDir: planInput.rootDir, realRootDir, revisions, suffixGroups, phases });

    const candidateBySuffix = new Map([...graphsBySuffix].map(([key, graphs]) => [key, graphs.candidate] as const));
    const maybeExportError = validateExportEntryPoints({ planInput, candidateBySuffix });
    if (Option.isSome(maybeExportError)) {
      return AnalyzeOutcome.RegistrationError({ message: maybeExportError.value });
    }

    const analyzedCandidate = new Set<string>();
    const analyzedBaseline = new Set<string>();
    for (const graphs of graphsBySuffix.values()) {
      for (const file of graphs.candidate.analyzedFiles) analyzedCandidate.add(file);
      for (const file of graphs.baseline.analyzedFiles) analyzedBaseline.add(file);
    }
    const unanalyzed = Arr.sort(
      planInput.changedFiles.filter((file) => MODULE_FILE.test(file) && !analyzedCandidate.has(file) && !analyzedBaseline.has(file)),
      Order.String,
    );
    if (unanalyzed.length > 0) {
      return AnalyzeOutcome.Ok({ result: fullRun(`TypeScript 7.1 read no program holding ${unanalyzed.join(", ")}, so every test runs`) });
    }

    const computed = yield* timed({
      phases,
      phase: "decisions",
      step: Effect.sync(() => {
        const changesBySuffix = new Map<string, ReadonlyArray<DeclarationChange>>();
        const allChanges: Array<DeclarationChange> = [];
        for (const [suffixKey, graphs] of graphsBySuffix) {
          const found = declarationChanges({ baseline: graphs.baseline, candidate: graphs.candidate });
          changesBySuffix.set(suffixKey, found);
          allChanges.push(...found);
        }

        const readByAUnit = new Set<string>();
        const targetPlans = planInput.targets.map((target) => {
          const suffixKey = suffixKeyOf(target.moduleSuffixes);
          const maybeGraphs = Option.fromUndefinedOr(graphsBySuffix.get(suffixKey));
          const changes = Option.getOrElse(Option.fromUndefinedOr(changesBySuffix.get(suffixKey)), () => []);
          const targetUnits = planInput.units.filter((unit) => unit.target === target.id);
          const decisions = targetUnits.map((unit) => {
            if (Option.isNone(maybeGraphs)) return UnitDecision.Skip({ unit });
            const outcome = this.decide({
              unit,
              input: planInput,
              revisions,
              candidate: maybeGraphs.value.candidate,
              baseline: maybeGraphs.value.baseline,
              changes,
            });
            if (outcome.decision._tag === "Run") {
              for (const path of outcome.coveredFiles) readByAUnit.add(path);
            }
            return outcome.decision;
          });
          return { target, decisions };
        });

        return { changes: allChanges, targetPlans, readByAUnit };
      }),
    });

    // A changed file that isn't code is covered only by a unit that reads it: a declaration naming it that no unit reaches, or
    // a unit that reads some other file, says nothing about who else reads this one.
    const unread = Arr.sort(
      planInput.changedFiles.filter(
        (file) => !MODULE_FILE.test(file) && !EXEMPT_FROM_UNNAMED_FALLBACK.test(posix.basename(file)) && !computed.readByAUnit.has(file),
      ),
      Order.String,
    );
    if (unread.length > 0) {
      return AnalyzeOutcome.Ok({
        result: fullRun(`no test names or loads ${unread.join(", ")}, so no test can be ruled out and every test runs`),
      });
    }

    return AnalyzeOutcome.Ok({
      result: {
        plan: buildSelectionPlan({
          baseline: planInput.baseline,
          candidate: planInput.candidate,
          changes: computed.changes,
          inputs,
          targets: computed.targetPlans,
        }),
        phases,
        maybeFullRunReason: Option.none(),
      },
    });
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

  /** Candidate-only graphs per distinct `moduleSuffixes` group, used to validate registered exports when baseline comparison is skipped. */
  private *buildCandidateGraphsOnly(input: {
    readonly rootDir: string;
    readonly realRootDir: string;
    readonly candidateFiles: ReadonlySet<string>;
    readonly suffixGroups: ReadonlyArray<SuffixGroup>;
    readonly phases: Array<PhaseTime>;
  }): EffectGen<ReadonlyMap<string, RevisionGraph>, string> {
    const { rootDir, realRootDir, candidateFiles, suffixGroups, phases } = input;
    const tsserverPath = yield* this.provided(compilerPath());
    const codeFiles = [...candidateFiles].filter((file) => MODULE_FILE.test(file)).sort();
    const candidateGroups = yield* this.provided(groupByTsconfig({ rootDir, files: codeFiles }));
    const absoluteIn = (dir: string, file: string) => resolve(dir, file).replaceAll("\\", "/");

    const use = (api: API) =>
      Effect.gen(function* () {
        const parsedConfigs = yield* Effect.forEach(
          Object.entries(candidateGroups).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ([tsconfig, files]) =>
            Effect.map(
              ask(() => api.parseConfigFile(tsconfig)),
              ({ options }) => ({ files, options }),
            ),
        );
        const specs = suffixGroups.flatMap(({ suffixKey, moduleSuffixes }) =>
          parsedConfigs.map(({ files, options }) => ({
            suffixKey,
            files,
            params: {
              rootFiles: files.map((file) => absoluteIn(rootDir, file)),
              compilerOptions: {
                ...options,
                ...(moduleSuffixes.length > 0 ? { moduleSuffixes: [...moduleSuffixes] } : {}),
                strictNullChecks: true,
                noUncheckedIndexedAccess: true,
                noEmit: true,
                allowJs: true,
                resolveJsonModule: true,
              },
            } satisfies CreateSnapshotProgramParams,
          })),
        );
        const snapshot = yield* timed({
          phases,
          phase: "programs",
          step: ask(() => api.createSnapshot({ createPrograms: specs.map(({ params }) => params) })),
        });
        const groupsBySuffix = new Map<string, Array<ProgramGroup>>();
        for (const [index, spec] of specs.entries()) {
          const maybeProgram = Arr.get(snapshot.operation.createdPrograms, index);
          if (Option.isNone(maybeProgram)) return yield* Effect.fail(`TypeScript 7.1 made no program for ${spec.files.join(", ")}`);
          const group: ProgramGroup = { program: maybeProgram.value, checker: maybeProgram.value.getProject().checker, files: spec.files };
          Option.match(Option.fromUndefinedOr(groupsBySuffix.get(spec.suffixKey)), {
            onNone: () => {
              groupsBySuffix.set(spec.suffixKey, [group]);
            },
            onSome: (existing) => {
              existing.push(group);
            },
          });
        }
        const result = new Map<string, RevisionGraph>();
        for (const { suffixKey } of suffixGroups) {
          const groups = Option.getOrElse(Option.fromUndefinedOr(groupsBySuffix.get(suffixKey)), () => []);
          const graph = yield* Effect.gen(() => buildRevisionGraph({ rootDir, realRootDir, files: candidateFiles, groups }));
          result.set(suffixKey, graph);
        }
        return result;
      });

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => new API({ cwd: rootDir, tsserverPath })),
      use,
      (api) => Effect.promise(() => api.close()),
    );
  }

  /** Both revisions' graphs per distinct `moduleSuffixes` group, from two snapshots of one TypeScript 7.1 process. */
  private *buildGraphs(input: {
    readonly rootDir: string;
    readonly realRootDir: string;
    readonly revisions: Revisions;
    readonly suffixGroups: ReadonlyArray<SuffixGroup>;
    readonly phases: Array<PhaseTime>;
  }): EffectGen<ReadonlyMap<string, TargetGraphs>, string> {
    const { rootDir, realRootDir, revisions, suffixGroups, phases } = input;
    if (suffixGroups.length === 0) return new Map();
    const tsserverPath = yield* this.provided(compilerPath());
    const codeOf = (files: ReadonlySet<string>) => [...files].filter((file) => MODULE_FILE.test(file)).sort();
    const candidateGroups = yield* this.provided(groupByTsconfig({ rootDir, files: codeOf(revisions.candidateFiles) }));
    const baselineGroups = yield* this.provided(groupByTsconfig({ rootDir, files: codeOf(revisions.baselineFiles) }));
    const absoluteIn = (dir: string, file: string) => resolve(dir, file).replaceAll("\\", "/");
    const bothRoots = (file: string) => Arr.dedupe([absoluteIn(rootDir, file), absoluteIn(realRootDir, file)]);

    const use = (api: API) =>
      Effect.gen(function* () {
        const specsOf = (groups: Record<string, ReadonlyArray<string>>) =>
          Effect.map(
            Effect.forEach(
              Object.entries(groups).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
              ([tsconfig, files]) =>
                Effect.map(
                  ask(() => api.parseConfigFile(tsconfig)),
                  ({ options }) => ({ files, options }),
                ),
            ),
            (parsedConfigs) =>
              suffixGroups.flatMap(({ suffixKey, moduleSuffixes }) =>
                parsedConfigs.map(({ files, options }) => ({
                  suffixKey,
                  files,
                  params: {
                    rootFiles: files.map((file) => absoluteIn(rootDir, file)),
                    // As the typed rules check, and with JavaScript and JSON read too, since a test runs those whether or not they are type-checked.
                    compilerOptions: {
                      ...options,
                      ...(moduleSuffixes.length > 0 ? { moduleSuffixes: [...moduleSuffixes] } : {}),
                      strictNullChecks: true,
                      noUncheckedIndexedAccess: true,
                      noEmit: true,
                      allowJs: true,
                      resolveJsonModule: true,
                    },
                  } satisfies CreateSnapshotProgramParams,
                })),
              ),
          );
        const opened = yield* timed({
          phases,
          phase: "programs",
          step: Effect.gen(function* () {
            const candidateSpecs = yield* specsOf(candidateGroups);
            const baselineSpecs = yield* specsOf(baselineGroups);
            const candidateSnapshot = yield* ask(() => api.createSnapshot({ createPrograms: candidateSpecs.map(({ params }) => params) }));
            const baselineSnapshot = yield* ask(() =>
              api.createSnapshot({
                fileSystem: createFileSystemLayer(
                  [...revisions.baselineTexts].flatMap(([file, text]) => bothRoots(file).map((path) => [path, text] as const)),
                  { removedPaths: revisions.added.flatMap(bothRoots) },
                ),
                createPrograms: baselineSpecs.map(({ params }) => params),
              }),
            );
            return { candidateSpecs, baselineSpecs, candidateSnapshot, baselineSnapshot };
          }),
        });
        const { candidateSpecs, baselineSpecs, candidateSnapshot, baselineSnapshot } = opened;
        const partitionGroups = (
          specs: ReadonlyArray<{ readonly suffixKey: string; readonly files: ReadonlyArray<string> }>,
          created: ReadonlyArray<Program>,
        ): Effect.Effect<ReadonlyMap<string, ReadonlyArray<ProgramGroup>>, string> =>
          Effect.gen(function* () {
            const bySuffix = new Map<string, Array<ProgramGroup>>();
            for (const [index, spec] of specs.entries()) {
              const maybeProgram = Arr.get(created, index);
              if (Option.isNone(maybeProgram)) return yield* Effect.fail(`TypeScript 7.1 made no program for ${spec.files.join(", ")}`);
              const group: ProgramGroup = { program: maybeProgram.value, checker: maybeProgram.value.getProject().checker, files: spec.files };
              Option.match(Option.fromUndefinedOr(bySuffix.get(spec.suffixKey)), {
                onNone: () => {
                  bySuffix.set(spec.suffixKey, [group]);
                },
                onSome: (existing) => {
                  existing.push(group);
                },
              });
            }
            return bySuffix;
          });
        const candidateBySuffix = yield* partitionGroups(candidateSpecs, candidateSnapshot.operation.createdPrograms);
        const baselineBySuffix = yield* partitionGroups(baselineSpecs, baselineSnapshot.operation.createdPrograms);
        const candidateGraphs = yield* timed({
          phases,
          phase: "candidate graph",
          step: Effect.forEach(suffixGroups, ({ suffixKey }) =>
            Effect.map(
              Effect.gen(() =>
                buildRevisionGraph({
                  rootDir,
                  realRootDir,
                  files: revisions.candidateFiles,
                  groups: Option.getOrElse(Option.fromUndefinedOr(candidateBySuffix.get(suffixKey)), () => []),
                }),
              ),
              (graph) => [suffixKey, graph] as const,
            ),
          ),
        });
        const baselineGraphs = yield* timed({
          phases,
          phase: "baseline graph",
          step: Effect.forEach(suffixGroups, ({ suffixKey }) =>
            Effect.map(
              Effect.gen(() =>
                buildRevisionGraph({
                  rootDir,
                  realRootDir,
                  files: revisions.baselineFiles,
                  groups: Option.getOrElse(Option.fromUndefinedOr(baselineBySuffix.get(suffixKey)), () => []),
                }),
              ),
              (graph) => [suffixKey, graph] as const,
            ),
          ),
        });
        const candidateMap = new Map(candidateGraphs);
        const baselineMap = new Map(baselineGraphs);
        const combined = new Map<string, TargetGraphs>();
        for (const { suffixKey } of suffixGroups) {
          const maybeCandidate = Option.fromUndefinedOr(candidateMap.get(suffixKey));
          const maybeBaseline = Option.fromUndefinedOr(baselineMap.get(suffixKey));
          if (Option.isSome(maybeCandidate) && Option.isSome(maybeBaseline)) {
            combined.set(suffixKey, { candidate: maybeCandidate.value, baseline: maybeBaseline.value });
          }
        }
        return combined;
      });

    return yield* Effect.acquireUseRelease(
      Effect.sync(() => new API({ cwd: rootDir, tsserverPath })),
      use,
      (api) => Effect.promise(() => api.close()),
    );
  }

  /** Whether one unit runs, with every reason it must and the non-code files it covers. */
  private decide(input: {
    readonly unit: RunnableUnit;
    readonly input: PlanInput;
    readonly revisions: Revisions;
    readonly candidate: RevisionGraph;
    readonly baseline: RevisionGraph;
    readonly changes: ReadonlyArray<DeclarationChange>;
  }): { readonly decision: UnitDecision; readonly coveredFiles: ReadonlySet<string> } {
    const { unit, revisions, candidate, baseline, changes } = input;
    const changedFiles = Arr.sort(Arr.dedupe(input.input.changedFiles), Order.String);
    const changedPackages = new Set(input.input.changedPackages.flatMap(expandTypePackageNames));
    const nonCodeChanges = changedFiles.filter((file) => !MODULE_FILE.test(file));
    const candidateEntries = unit.entryPoints.filter((entry) => revisions.candidateFiles.has(entry.file));
    const baselineEntries = unit.entryPoints.filter((entry) => revisions.baselineFiles.has(entry.file));
    const sides = [
      { graph: candidate, reach: reachFrom({ graph: candidate, entryPoints: candidateEntries }) },
      { graph: baseline, reach: reachFrom({ graph: baseline, entryPoints: baselineEntries }) },
    ];
    const reasons: Array<SelectionReason> = [];
    const given = new Set<string>();
    const coveredFiles = new Set<string>();
    const matchedPackages = new Set<string>();
    /** Each reason once: many declarations a unit reaches may name the same file or use the same package. */
    const give = (what: string, reason: SelectionReason) => {
      if (given.has(what)) return;
      given.add(what);
      reasons.push(reason);
    };

    if (!MODULE_FILE.test(unit.id) && changedFiles.includes(unit.id)) {
      give("unit-changed", SelectionReason.UnitChanged());
      coveredFiles.add(unit.id);
    }

    for (const change of changes) {
      if (change.kind._tag === "TypesOnly") continue;
      const key = keyOf(change.declaration);
      const sideIndexes = change.kind._tag === "Added" ? [0] : change.kind._tag === "Removed" ? [1] : [0, 1];
      const maybeSide = Arr.findFirst(sideIndexes, (index) => Option.exists(Arr.get(sides, index), ({ reach }) => reach.parents.has(key)));
      for (const index of Option.toArray(maybeSide)) {
        for (const { graph, reach } of Option.toArray(Arr.get(sides, index))) {
          if (change.declaration.file === unit.id) {
            give("unit-changed", SelectionReason.UnitChanged());
          } else {
            give(`change:${key}`, SelectionReason.Reaches({ change: change.declaration, via: chainTo({ graph, reach, key }) }));
          }
        }
      }
    }

    for (const { graph, reach } of sides) {
      for (const key of reach.parents.keys()) {
        for (const facts of Option.toArray(Option.fromUndefinedOr(graph.declarations.get(key)))) {
          const construct = facts.id;
          for (const path of changedFiles) {
            if (facts.readsPaths.includes(path)) {
              give(`input:${path}`, SelectionReason.ReadsInput({ input: InputChange.File({ path }) }));
              coveredFiles.add(path);
            }
            for (const _named of Option.toArray(Arr.findFirst(facts.readsPaths, (folder) => folder !== path && isUnder(path, folder)))) {
              give(`input:${path}`, SelectionReason.ReadsInput({ input: InputChange.File({ path }) }));
              coveredFiles.add(path);
            }
          }
          for (const path of nonCodeChanges) {
            if (facts.loads.includes(path)) {
              give(`input:${path}`, SelectionReason.ReadsInput({ input: InputChange.File({ path }) }));
              coveredFiles.add(path);
            }
          }
          for (const name of facts.packages) {
            if (changedPackages.has(name)) matchedPackages.add(name);
          }
          for (const widening of facts.widenings) {
            const widened = (why: string) => SelectionReason.Widened({ construct, why });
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

    // Additive per-unit extraDependencies: covers ONLY this unit, never another unit and never removes a unit.
    for (const rawDep of unit.extraDependencies) {
      const dep = normalizeExtraDependency(rawDep);
      for (const path of changedFiles) {
        if (dep === "." || dep === "" || isUnder(path, dep)) {
          give(`input:${path}`, SelectionReason.ReadsInput({ input: InputChange.File({ path }) }));
          if (!MODULE_FILE.test(path)) coveredFiles.add(path);
        }
      }
    }

    const snapshot = snapshotOf(unit.id);
    if (changedFiles.includes(snapshot)) {
      give(`input:${snapshot}`, SelectionReason.ReadsInput({ input: InputChange.File({ path: snapshot }) }));
      coveredFiles.add(snapshot);
    }

    if (matchedPackages.size > 0) {
      const names = Arr.sort([...matchedPackages], Order.String);
      give("packages", SelectionReason.ReadsInput({ input: InputChange.Packages({ names }) }));
    }

    return {
      decision: Arr.isReadonlyArrayNonEmpty(reasons) ? UnitDecision.Run({ unit, reasons }) : UnitDecision.Skip({ unit }),
      coveredFiles,
    };
  }
}
