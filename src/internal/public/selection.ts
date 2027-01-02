import { type Array as Arr, Data } from "effect";

/** A declaration, named by its file and the declarations it sits in, the same in both revisions whatever line it is on. */
export interface DeclarationId {
  readonly file: string;
  /** Empty for the file's own top level, which runs when the file is loaded. */
  readonly path: ReadonlyArray<string>;
}

/** How a declaration differs between the baseline and the candidate. */
export type ChangeKind = Data.TaggedEnum<{
  Added: {};
  Removed: {};
  /** What runs differs: its syntax with types, comments and layout left out. */
  Body: {};
  /** The file's top level differs: it runs for every unit that loads the file. */
  ModuleInit: {};
  /** Only types differ. Nothing runs differently; the type check still runs. */
  TypesOnly: {};
  /** Its syntax is the same, but these names now resolve to other declarations. */
  Binding: { readonly names: ReadonlyArray<string> };
}>;
export const ChangeKind = Data.taggedEnum<ChangeKind>();

export interface DeclarationChange {
  readonly declaration: DeclarationId;
  readonly kind: ChangeKind;
}

/** A non-code file or dependency package input that changed between the baseline and the candidate. */
export type InputChange = Data.TaggedEnum<{
  File: { readonly path: string };
  Packages: { readonly names: ReadonlyArray<string> };
}>;
export const InputChange = Data.taggedEnum<InputChange>();

/** The revision the candidate was compared against, or why no comparison baseline was available. */
export type Baseline = Data.TaggedEnum<{
  PassedRun: { readonly commitSha: string; readonly runUrl: string };
  LocalBase: { readonly commitSha: string; readonly refName: string };
  Missing: { readonly reason: string };
}>;
export const Baseline = Data.taggedEnum<Baseline>();

/** One build or runtime target whose TypeScript module resolution uses `moduleSuffixes` (TypeScript's own option). */
export interface UnitTarget {
  readonly id: string;
  readonly moduleSuffixes: ReadonlyArray<string>;
}

/** Where a runnable unit starts executing package code. */
export type EntryPoint = Data.TaggedEnum<{
  /** The file's top level runs. */
  Module: { readonly file: string };
  /** Execution starts at a single named export of `file`. */
  Export: { readonly file: string; readonly name: string };
}>;
export const EntryPoint = Data.taggedEnum<EntryPoint>();

/** A test file or registered flow planned by the compiler-resolved selection walk. */
export interface RunnableUnit {
  /** Stable across revisions. */
  readonly id: string;
  /** The `UnitTarget.id` this unit resolves modules against. */
  readonly target: string;
  readonly entryPoints: ReadonlyArray<EntryPoint>;
  /** Extra tracked files or folders this unit reads outside static imports; additive only, never removes a unit. */
  readonly extraDependencies: ReadonlyArray<string>;
}

/** Why a runnable unit was selected to run. */
export type SelectionReason = Data.TaggedEnum<{
  /** Shortest chain from a unit entry point to a changed declaration. */
  Reaches: { readonly change: DeclarationId; readonly via: ReadonlyArray<DeclarationId> };
  /** The unit itself changed. */
  UnitChanged: {};
  /** The unit reads a changed file, snapshot, declared extra dependency, or uses a changed package. */
  ReadsInput: { readonly input: InputChange };
  /** The unit reaches a construct whose dependencies cannot be bounded statically. */
  Widened: { readonly construct: DeclarationId; readonly why: string };
  /** Every unit runs because of a full-run fallback. */
  FullRun: { readonly why: string };
}>;
export const SelectionReason = Data.taggedEnum<SelectionReason>();

export type UnitDecision = Data.TaggedEnum<{
  Run: { readonly unit: RunnableUnit; readonly reasons: Arr.NonEmptyReadonlyArray<SelectionReason> };
  Skip: { readonly unit: RunnableUnit };
}>;
export const UnitDecision = Data.taggedEnum<UnitDecision>();

export interface SelectionTargetPlan {
  readonly target: UnitTarget;
  readonly decisions: ReadonlyArray<UnitDecision>;
}

export interface SelectionCandidate {
  readonly commitSha: string;
  readonly workingTreeFiles: ReadonlyArray<string>;
}

/** The single compiler-resolved selection plan produced by an audit and consumed by every target and runner. */
export interface SelectionPlan {
  readonly baseline: Baseline;
  readonly candidate: SelectionCandidate;
  readonly changes: ReadonlyArray<DeclarationChange>;
  readonly inputs: ReadonlyArray<InputChange>;
  readonly targets: ReadonlyArray<SelectionTargetPlan>;
  /** SHA-256 hex digest of the canonical JSON of this plan: equal inputs give equal digests regardless of order. */
  readonly digest: string;
}
