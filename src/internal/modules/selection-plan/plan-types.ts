import { Array as Arr, type Effect, Match, Option, Order, pipe } from "effect";
import { createHash } from "node:crypto";
import {
  type Baseline,
  ChangeKind,
  type DeclarationChange,
  type DeclarationId,
  EntryPoint,
  InputChange,
  type RunnableUnit,
  type SelectionCandidate,
  type SelectionPlan,
  SelectionReason,
  type SelectionTargetPlan,
  UnitDecision,
  type UnitTarget,
} from "../../public/selection";

export {
  ChangeKind,
  EntryPoint,
  InputChange,
  SelectionReason,
  UnitDecision,
  type Baseline,
  type DeclarationChange,
  type DeclarationId,
  type RunnableUnit,
  type SelectionCandidate,
  type SelectionPlan,
  type SelectionTargetPlan,
  type UnitTarget,
};

/** Default target id used for ordinary test files when no custom targets are registered. */
export const DEFAULT_TARGET_ID = "base";

/** Default target used for ordinary test files when no custom targets are registered. */
export const DEFAULT_UNIT_TARGET: UnitTarget = { id: DEFAULT_TARGET_ID, moduleSuffixes: [] };

/** One string per declaration, for maps and sets. Each part is its own JSON string, so two ids never make the same key. */
export type DeclarationKey = string;

export const keyOf = (id: DeclarationId): DeclarationKey => JSON.stringify([id.file, ...id.path]);

export const moduleIdOf = (file: string): DeclarationId => ({ file, path: [] });

/** `src/a.ts › Billing › warningText`, or `src/a.ts › (top level)`. */
export const describeDeclaration = (id: DeclarationId): string => [id.file, ...(id.path.length === 0 ? ["(top level)"] : id.path)].join(" › ");

/** How long one phase of the analysis took, in milliseconds. */
export interface PhaseTime {
  readonly phase: string;
  readonly ms: number;
}

/** Internal result returned by `ISelectionPlan.plan`, pairing the public `SelectionPlan` with timing and fallback metadata. */
export interface PlanResult {
  readonly plan: SelectionPlan;
  readonly phases: ReadonlyArray<PhaseTime>;
  readonly maybeFullRunReason: Option.Option<string>;
}

/** What the plan is computed from. */
export interface PlanInput {
  readonly rootDir: string;
  /** The package's files in the candidate, `/`-separated from `rootDir`. */
  readonly candidateFiles: ReadonlyArray<string>;
  /** Every path that differs from the baseline: added, changed and deleted. */
  readonly changedFiles: ReadonlyArray<string>;
  readonly baseline: Baseline;
  readonly candidate: SelectionCandidate;
  /** A path's text in the baseline; none when it didn't exist there. */
  readonly readBaselineFile: (path: string) => Effect.Effect<Option.Option<string>, string>;
  /** Dependencies whose resolved version changed, from the `package.json` and `bun.lock` comparison. */
  readonly changedPackages: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<UnitTarget>;
  readonly units: ReadonlyArray<RunnableUnit>;
}

type CanonicalJson = string | number | boolean | ReadonlyArray<CanonicalJson> | { readonly [key: string]: CanonicalJson };

const serializeCanonical = (value: CanonicalJson): string => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(serializeCanonical).join(",")}]`;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${serializeCanonical(item)}`).join(",")}}`;
};

const canonicalDeclarationId = (id: DeclarationId): CanonicalJson => ({ file: id.file, path: id.path });

const canonicalChangeKind = (kind: ChangeKind): CanonicalJson =>
  pipe(
    kind,
    Match.valueTags({
      Added: () => ({ _tag: "Added" }),
      Removed: () => ({ _tag: "Removed" }),
      Body: () => ({ _tag: "Body" }),
      ModuleInit: () => ({ _tag: "ModuleInit" }),
      TypesOnly: () => ({ _tag: "TypesOnly" }),
      Binding: ({ names }) => ({ _tag: "Binding", names: Arr.sort(Arr.dedupe(names), Order.String) }),
    }),
  );

const canonicalInputChange = (input: InputChange): CanonicalJson =>
  pipe(
    input,
    Match.valueTags({
      File: ({ path }) => ({ _tag: "File", path }),
      Packages: ({ names }) => ({ _tag: "Packages", names: Arr.sort(Arr.dedupe(names), Order.String) }),
    }),
  );

const canonicalBaseline = (baseline: Baseline): CanonicalJson =>
  pipe(
    baseline,
    Match.valueTags({
      PassedRun: ({ commitSha, runUrl }) => ({ _tag: "PassedRun", commitSha, runUrl }),
      LocalBase: ({ commitSha, refName }) => ({ _tag: "LocalBase", commitSha, refName }),
      Missing: ({ reason }) => ({ _tag: "Missing", reason }),
    }),
  );

const canonicalEntryPoint = (entry: EntryPoint): CanonicalJson =>
  pipe(
    entry,
    Match.valueTags({
      Module: ({ file }) => ({ _tag: "Module", file }),
      Export: ({ file, name }) => ({ _tag: "Export", file, name }),
    }),
  );

const canonicalUnit = (unit: RunnableUnit): CanonicalJson => ({
  id: unit.id,
  target: unit.target,
  entryPoints: canonicalizeEntryPoints(unit.entryPoints).map(canonicalEntryPoint),
  extraDependencies: Arr.sort(Arr.dedupe(unit.extraDependencies), Order.String),
});

const canonicalReason = (reason: SelectionReason): CanonicalJson =>
  pipe(
    reason,
    Match.valueTags({
      Reaches: ({ change, via }) => ({ _tag: "Reaches", change: canonicalDeclarationId(change), via: via.map(canonicalDeclarationId) }),
      UnitChanged: () => ({ _tag: "UnitChanged" }),
      ReadsInput: ({ input }) => ({ _tag: "ReadsInput", input: canonicalInputChange(input) }),
      Widened: ({ construct, why }) => ({ _tag: "Widened", construct: canonicalDeclarationId(construct), why }),
      FullRun: ({ why }) => ({ _tag: "FullRun", why }),
    }),
  );

const canonicalDecision = (decision: UnitDecision): CanonicalJson =>
  pipe(
    decision,
    Match.valueTags({
      Run: ({ unit, reasons }) => ({ _tag: "Run", unit: canonicalUnit(unit), reasons: reasons.map(canonicalReason) }),
      Skip: ({ unit }) => ({ _tag: "Skip", unit: canonicalUnit(unit) }),
    }),
  );

const entryPointSortKey = (entry: EntryPoint): string =>
  entry._tag === "Module" ? JSON.stringify(["Module", entry.file]) : JSON.stringify(["Export", entry.file, entry.name]);

export const canonicalizeEntryPoints = (entryPoints: ReadonlyArray<EntryPoint>): ReadonlyArray<EntryPoint> => {
  const seen = new Set<string>();
  const unique: Array<EntryPoint> = [];
  for (const entry of entryPoints) {
    const key = entryPointSortKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return Arr.sortWith(unique, entryPointSortKey, Order.String);
};

export const canonicalizeUnit = (unit: RunnableUnit): RunnableUnit => ({
  id: unit.id,
  target: unit.target,
  entryPoints: canonicalizeEntryPoints(unit.entryPoints),
  extraDependencies: Arr.sort(Arr.dedupe(unit.extraDependencies), Order.String),
});

export const canonicalizeChanges = (changes: ReadonlyArray<DeclarationChange>): ReadonlyArray<DeclarationChange> => {
  const normalized = changes.map((change): DeclarationChange => {
    if (change.kind._tag !== "Binding") return change;
    return { declaration: change.declaration, kind: ChangeKind.Binding({ names: Arr.sort(Arr.dedupe(change.kind.names), Order.String) }) };
  });
  const seen = new Set<string>();
  const unique: Array<DeclarationChange> = [];
  for (const change of normalized) {
    const key = serializeCanonical({ declaration: canonicalDeclarationId(change.declaration), kind: canonicalChangeKind(change.kind) });
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(change);
  }
  return Arr.sortWith(unique, (change) => JSON.stringify([keyOf(change.declaration), change.kind._tag]), Order.String);
};

export const canonicalizeInputs = (inputs: ReadonlyArray<InputChange>): ReadonlyArray<InputChange> => {
  const files = Arr.sort(Arr.dedupe(inputs.flatMap((input) => (input._tag === "File" ? [input.path] : []))), Order.String);
  const packages = Arr.sort(Arr.dedupe(inputs.flatMap((input) => (input._tag === "Packages" ? [...input.names] : []))), Order.String);
  return [...files.map((path) => InputChange.File({ path })), ...(packages.length > 0 ? [InputChange.Packages({ names: packages })] : [])];
};

const canonicalizeReasons = (reasons: Arr.NonEmptyReadonlyArray<SelectionReason>): Arr.NonEmptyReadonlyArray<SelectionReason> => {
  const pairs = reasons.map((reason) => ({ key: serializeCanonical(canonicalReason(reason)), reason }));
  const sorted = Arr.sortWith(pairs, ({ key }) => key, Order.String);
  const deduped: Array<SelectionReason> = [];
  const seen = new Set<string>();
  for (const pair of sorted) {
    if (seen.has(pair.key)) continue;
    seen.add(pair.key);
    deduped.push(pair.reason);
  }
  return Arr.isReadonlyArrayNonEmpty(deduped) ? deduped : reasons;
};

/** Builds a deterministically ordered `SelectionPlan` with its canonical-JSON SHA-256 `digest`. */
export function buildSelectionPlan(input: {
  readonly baseline: Baseline;
  readonly candidate: SelectionCandidate;
  readonly changes: ReadonlyArray<DeclarationChange>;
  readonly inputs: ReadonlyArray<InputChange>;
  readonly targets: ReadonlyArray<SelectionTargetPlan>;
}): SelectionPlan {
  const candidate: SelectionCandidate = {
    commitSha: input.candidate.commitSha,
    workingTreeFiles: Arr.sort(Arr.dedupe(input.candidate.workingTreeFiles), Order.String),
  };
  const changes = canonicalizeChanges(input.changes);
  const inputs = canonicalizeInputs(input.inputs);
  const targets: ReadonlyArray<SelectionTargetPlan> = Arr.sortWith(
    input.targets.map((targetPlan) => ({
      target: { id: targetPlan.target.id, moduleSuffixes: [...targetPlan.target.moduleSuffixes] },
      decisions: Arr.sortWith(
        targetPlan.decisions.map((decision) =>
          decision._tag === "Run"
            ? UnitDecision.Run({ unit: canonicalizeUnit(decision.unit), reasons: canonicalizeReasons(decision.reasons) })
            : UnitDecision.Skip({ unit: canonicalizeUnit(decision.unit) }),
        ),
        (decision) => decision.unit.id,
        Order.String,
      ),
    })),
    ({ target }) => target.id,
    Order.String,
  );

  const canonicalPayload: CanonicalJson = {
    baseline: canonicalBaseline(input.baseline),
    candidate: { commitSha: candidate.commitSha, workingTreeFiles: candidate.workingTreeFiles },
    changes: changes.map((change) => ({ declaration: canonicalDeclarationId(change.declaration), kind: canonicalChangeKind(change.kind) })),
    inputs: inputs.map(canonicalInputChange),
    targets: targets.map(({ target, decisions }) => ({
      target: { id: target.id, moduleSuffixes: target.moduleSuffixes },
      decisions: decisions.map(canonicalDecision),
    })),
  };
  const digest = createHash("sha256").update(serializeCanonical(canonicalPayload)).digest("hex");

  return {
    baseline: input.baseline,
    candidate,
    changes,
    inputs,
    targets,
    digest,
  };
}

/** Builds a full-run `SelectionPlan` where every unit across every target runs with `SelectionReason.FullRun({ why })`. */
export function buildFullRunPlan(input: {
  readonly baseline: Baseline;
  readonly candidate: SelectionCandidate;
  readonly targets: ReadonlyArray<UnitTarget>;
  readonly units: ReadonlyArray<RunnableUnit>;
  readonly inputs: ReadonlyArray<InputChange>;
  readonly why: string;
}): SelectionPlan {
  const reason = SelectionReason.FullRun({ why: input.why });
  const unitsByTarget = new Map<string, Array<RunnableUnit>>();
  for (const unit of input.units) {
    Option.match(Option.fromUndefinedOr(unitsByTarget.get(unit.target)), {
      onNone: () => {
        unitsByTarget.set(unit.target, [unit]);
      },
      onSome: (existing) => {
        existing.push(unit);
      },
    });
  }
  return buildSelectionPlan({
    baseline: input.baseline,
    candidate: input.candidate,
    changes: [],
    inputs: input.inputs,
    targets: input.targets.map((target) => {
      const targetUnits = Option.getOrElse(Option.fromUndefinedOr(unitsByTarget.get(target.id)), () => []);
      return {
        target,
        decisions: targetUnits.map((unit) => UnitDecision.Run({ unit, reasons: [reason] })),
      };
    }),
  });
}
