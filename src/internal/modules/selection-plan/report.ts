import { Array as Arr, Match, Option, pipe } from "effect";
import { type ChangeKind, type SelectionPlan, type SelectionReason, describeDeclaration } from "./plan-types";

/*
 * The plan as the audit prints it while today's file graph still decides which tests run, so that every run shows what the
 * function-level plan would have skipped before it is trusted to skip anything.
 */

/** How many changed declarations the report lists before it only counts the rest. */
const LISTED_CHANGES = 40;

const describeKind = (kind: ChangeKind): string =>
  pipe(
    kind,
    Match.valueTags({
      Added: () => "added",
      Removed: () => "removed",
      Body: () => "what runs changed",
      Binding: ({ names }) => `${names.join(", ")} now resolve${names.length === 1 ? "s" : ""} to another declaration`,
      ModuleInit: () => "its top level changed",
      TypesOnly: () => "only types changed",
    }),
  );

const describeReason = (reason: SelectionReason): string =>
  pipe(
    reason,
    Match.valueTags({
      Reaches: ({ change, via }) =>
        `reaches ${describeDeclaration(change.declaration)} (${describeKind(change.kind)}) through ${via.map(describeDeclaration).join(" → ")}`,
      ReadsInput: ({ path, named, through }) =>
        named === path
          ? `reads ${path}, which changed, in ${describeDeclaration(through)}`
          : `names ${named}, which holds ${path}, which changed, in ${describeDeclaration(through)}`,
      UsesPackage: ({ name, through }) => `uses ${name}, whose version changed, in ${describeDeclaration(through)}`,
      Widened: ({ why, through }) => `${why}, in ${describeDeclaration(through)}`,
    }),
  );

/** The report's lines, comparing the plan with the test files today's file graph runs. */
export function reportLines(input: {
  readonly plan: SelectionPlan;
  readonly fileLevelRuns: ReadonlyArray<string>;
  readonly allTestFiles: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const { plan, fileLevelRuns, allTestFiles } = input;
  const heading = "Function-level plan, as a report only: today's file graph still decides which tests run";
  const phases = `  Took ${plan.phases.map(({ phase, ms }) => `${phase} ${Math.round(ms)} ms`).join(", ")}.`;
  if (plan._tag === "FullRun") return [`${heading}. It would run every test file: ${plan.why}`, phases];

  const lines = [`${heading}. Compared with ${plan.baselineCommit}:`, phases];
  const listed = plan.changes.slice(0, LISTED_CHANGES);
  lines.push(plan.changes.length === 0 ? "  No declaration changed." : `  ${plan.changes.length} declaration(s) changed:`);
  for (const change of listed) lines.push(`    ${describeDeclaration(change.declaration)}: ${describeKind(change.kind)}`);
  if (plan.changes.length > listed.length) lines.push(`    and ${plan.changes.length - listed.length} more`);

  const planned = new Set(plan.decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : [])));
  const today = new Set(fileLevelRuns);
  const skippedOnlyByPlan = fileLevelRuns.filter((file) => !planned.has(file));
  const addedByPlan = allTestFiles.filter((file) => planned.has(file) && !today.has(file));
  lines.push(`  It would run ${planned.size} of ${allTestFiles.length} test file(s); today's file graph runs ${today.size}.`);
  if (skippedOnlyByPlan.length > 0) lines.push(`  It would skip ${skippedOnlyByPlan.length} that today's graph runs: ${skippedOnlyByPlan.join(", ")}`);
  if (addedByPlan.length > 0) lines.push(`  It would also run ${addedByPlan.length} that today's graph skips: ${addedByPlan.join(", ")}`);
  for (const decision of plan.decisions) {
    if (decision._tag !== "Run") continue;
    const more = decision.reasons.length - 1;
    for (const first of Option.toArray(Arr.head(decision.reasons))) {
      lines.push(`    ${decision.unit.id}: ${describeReason(first)}${more > 0 ? ` (and ${more} more)` : ""}`);
    }
  }
  return lines;
}
