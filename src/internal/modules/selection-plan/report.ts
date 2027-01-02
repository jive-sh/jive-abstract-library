import { Array as Arr, Match, Option, pipe } from "effect";
import { type ChangeKind, type DeclarationKey, type SelectionPlan, type SelectionReason, type UnitDecision, describeDeclaration, keyOf } from "./plan-types";

/*
 * Human-readable formatting for compiler-resolved selection decisions printed during `cicd audit`.
 */

export const describeChangeKind = (kind: ChangeKind): string =>
  pipe(
    kind,
    Match.valueTags({
      Added: () => "added",
      Removed: () => "removed",
      Body: () => "body changed",
      Binding: ({ names }) => `${names.join(", ")} binding changed`,
      ModuleInit: () => "top level changed",
      TypesOnly: () => "types only",
    }),
  );

export const describeSelectionReason = (reason: SelectionReason, changeKinds: ReadonlyMap<DeclarationKey, ChangeKind>): string =>
  pipe(
    reason,
    Match.valueTags({
      Reaches: ({ change }) => {
        const maybeKind = Option.fromUndefinedOr(changeKinds.get(keyOf(change)));
        const suffix = Option.match(maybeKind, { onNone: () => "", onSome: (kind) => ` (${describeChangeKind(kind)})` });
        return `reaches ${describeDeclaration(change)}${suffix}`;
      },
      UnitChanged: () => "unit changed",
      ReadsInput: ({ input }) =>
        pipe(
          input,
          Match.valueTags({
            File: ({ path }) => `reads ${path}`,
            Packages: ({ names }) => `uses changed package(s): ${names.join(", ")}`,
          }),
        ),
      Widened: ({ construct, why }) => `${why} (${describeDeclaration(construct)})`,
      FullRun: ({ why }) => why,
    }),
  );

/** Formats one line per `Run` decision in `decisions`, naming the first reason concisely. */
export function formatDecisionLines(input: { readonly plan: SelectionPlan; readonly decisions: ReadonlyArray<UnitDecision> }): ReadonlyArray<string> {
  const changeKinds = new Map<DeclarationKey, ChangeKind>(input.plan.changes.map((change) => [keyOf(change.declaration), change.kind] as const));
  const lines: Array<string> = [];
  for (const decision of input.decisions) {
    if (decision._tag !== "Run") continue;
    const more = decision.reasons.length - 1;
    const first = Arr.headNonEmpty(decision.reasons);
    lines.push(`  ${decision.unit.id}: ${describeSelectionReason(first, changeKinds)}${more > 0 ? ` (and ${more} more)` : ""}`);
  }
  return lines;
}
