import { Array as Arr, Option, Order, pipe } from "effect";
import { ChangeKind, type DeclarationChange, type DeclarationKey } from "./plan-types";
import type { DeclarationFacts, RevisionGraph } from "./revision-graph";

const isTypeRole = (facts: DeclarationFacts): boolean => facts.role._tag === "Type" || facts.role._tag === "TypeMember";

/** The names whose meaning differs, when two declarations hold the same names in the same order. */
function renamedBindings(input: { readonly baseline: DeclarationFacts; readonly candidate: DeclarationFacts }): ReadonlyArray<string> {
  const { baseline, candidate } = input;
  if (baseline.bindings.length !== candidate.bindings.length) return Arr.dedupe(candidate.bindings.map(({ name }) => name));
  return pipe(
    Arr.zip(baseline.bindings, candidate.bindings),
    Arr.filter(([before, after]) => before.target !== after.target),
    Arr.map(([, after]) => after.name),
    Arr.dedupe,
  );
}

/** How one declaration present in both revisions changed, if it did. */
function changeOf(input: { readonly baseline: DeclarationFacts; readonly candidate: DeclarationFacts }): Option.Option<ChangeKind> {
  const { baseline, candidate } = input;
  if (candidate.role._tag === "Module" && baseline.runtimeText !== candidate.runtimeText) return Option.some(ChangeKind.ModuleInit());
  if (!isTypeRole(candidate) && baseline.runtimeText !== candidate.runtimeText) return Option.some(ChangeKind.Body());
  if (!isTypeRole(candidate)) {
    const names = renamedBindings(input);
    if (names.length > 0) return Option.some(ChangeKind.Binding({ names }));
  }
  if (baseline.fullText !== candidate.fullText) return Option.some(ChangeKind.TypesOnly());
  return Option.none();
}

/**
 * Every declaration that differs between the two revisions, in a stable order. A declaration only one revision has is added
 * or removed; one that only types read is a types-only change either way.
 */
export function declarationChanges(input: { readonly baseline: RevisionGraph; readonly candidate: RevisionGraph }): ReadonlyArray<DeclarationChange> {
  const { baseline, candidate } = input;
  const keys: ReadonlyArray<DeclarationKey> = Arr.sort(Arr.dedupe([...baseline.declarations.keys(), ...candidate.declarations.keys()]), Order.String);
  return keys.flatMap((key) => {
    const maybeBefore = Option.fromUndefinedOr(baseline.declarations.get(key));
    const maybeAfter = Option.fromUndefinedOr(candidate.declarations.get(key));
    if (Option.isSome(maybeBefore) && Option.isSome(maybeAfter)) {
      const declaration = maybeAfter.value.id;
      return Option.toArray(Option.map(changeOf({ baseline: maybeBefore.value, candidate: maybeAfter.value }), (kind) => ({ declaration, kind })));
    }
    if (Option.isSome(maybeAfter)) {
      return [{ declaration: maybeAfter.value.id, kind: isTypeRole(maybeAfter.value) ? ChangeKind.TypesOnly() : ChangeKind.Added() }];
    }
    if (Option.isSome(maybeBefore)) {
      return [{ declaration: maybeBefore.value.id, kind: isTypeRole(maybeBefore.value) ? ChangeKind.TypesOnly() : ChangeKind.Removed() }];
    }
    return [];
  });
}
