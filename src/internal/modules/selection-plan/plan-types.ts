import { Data, type Effect, type Option } from "effect";

/** A declaration, named by its file and the declarations it sits in, the same in both revisions whatever line it is on. */
export interface DeclarationId {
  readonly file: string;
  /** Empty for the file's own top level, which runs when the file is loaded. */
  readonly path: ReadonlyArray<string>;
}

/** One string per declaration, for maps and sets. Each part is its own JSON string, so two ids never make the same key. */
export type DeclarationKey = string;

export const keyOf = (id: DeclarationId): DeclarationKey => JSON.stringify([id.file, ...id.path]);

export const moduleIdOf = (file: string): DeclarationId => ({ file, path: [] });

/** `src/a.ts › Billing › warningText`, or `src/a.ts › (top level)`. */
export const describeDeclaration = (id: DeclarationId): string => [id.file, ...(id.path.length === 0 ? ["(top level)"] : id.path)].join(" › ");

/** How a declaration differs between the baseline and the candidate. */
export type ChangeKind = Data.TaggedEnum<{
  Added: {};
  Removed: {};
  /** What runs differs: its syntax with types, comments and layout left out. */
  Body: {};
  /** Its syntax is the same, but these names now resolve to other declarations. */
  Binding: { readonly names: ReadonlyArray<string> };
  /** The file's top level differs: it runs for every test that loads the file. */
  ModuleInit: {};
  /** Only types differ. Nothing runs differently; the type check still runs. */
  TypesOnly: {};
}>;
export const ChangeKind = Data.taggedEnum<ChangeKind>();

export interface DeclarationChange {
  readonly declaration: DeclarationId;
  readonly kind: ChangeKind;
}

/** A test file, or in a later step a registered flow, with where it starts running the package's code. */
export interface RunnableUnit {
  /** Stable across revisions: a test file's path. */
  readonly id: string;
  /** Files whose top level runs when the unit starts: the test file, and every `bunfig.toml` preload. */
  readonly entryFiles: ReadonlyArray<string>;
}

/** Why a unit runs. */
export type SelectionReason = Data.TaggedEnum<{
  /** It reaches a changed declaration; `via` is the shortest chain from the unit's entry to it. */
  Reaches: { readonly change: DeclarationChange; readonly via: ReadonlyArray<DeclarationId> };
  /** It names a changed file or a folder around one, reads it as a module, or owns a changed snapshot. */
  ReadsInput: {
    readonly path: string;
    /** The path its code names: `path` itself, or a folder around it. */
    readonly named: string;
    readonly through: DeclarationId;
  };
  /** It uses a dependency whose version changed. */
  UsesPackage: { readonly name: string; readonly through: DeclarationId };
  /** What it reads or runs can't be worked out from its code, so any change of that kind could reach it. */
  Widened: { readonly why: string; readonly kind: "ComputedRead" | "ComputedCommand" | "ComputedCode" | "Generated"; readonly through: DeclarationId };
}>;
export const SelectionReason = Data.taggedEnum<SelectionReason>();

export type UnitDecision = Data.TaggedEnum<{
  Run: { readonly unit: RunnableUnit; readonly reasons: ReadonlyArray<SelectionReason> };
  Skip: { readonly unit: RunnableUnit };
}>;
export const UnitDecision = Data.taggedEnum<UnitDecision>();

/** How long one phase of the analysis took, in milliseconds. */
export interface PhaseTime {
  readonly phase: string;
  readonly ms: number;
}

/** What the function-level analysis decided, for every test file, and how long each phase it got through took. */
export type SelectionPlan = Data.TaggedEnum<{
  /** Every unit runs, because of `why`. */
  FullRun: { readonly why: string; readonly phases: ReadonlyArray<PhaseTime> };
  Scoped: {
    readonly baselineCommit: string;
    readonly changes: ReadonlyArray<DeclarationChange>;
    readonly decisions: ReadonlyArray<UnitDecision>;
    readonly phases: ReadonlyArray<PhaseTime>;
  };
}>;
export const SelectionPlan = Data.taggedEnum<SelectionPlan>();

/** What the plan is computed from. */
export interface PlanInput {
  readonly rootDir: string;
  /** The package's files in the candidate, `/`-separated from `rootDir`. */
  readonly candidateFiles: ReadonlyArray<string>;
  /** Every path that differs from the baseline: added, changed and deleted. */
  readonly changedFiles: ReadonlyArray<string>;
  readonly baselineCommit: string;
  /** A path's text in the baseline; none when it didn't exist there. */
  readonly readBaselineFile: (path: string) => Effect.Effect<Option.Option<string>, string>;
  /** Dependencies whose resolved version changed, from the `package.json` and `bun.lock` comparison. */
  readonly changedPackages: ReadonlyArray<string>;
  readonly units: ReadonlyArray<RunnableUnit>;
}
