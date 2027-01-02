import { Array as Arr, Option } from "effect";
import { type DeclarationId, type DeclarationKey, type EntryPoint, canonicalizeEntryPoints, keyOf, moduleIdOf } from "./plan-types";
import type { RevisionGraph } from "./revision-graph";

/*
 * What a unit can run, from the entry points it starts at. A method runs only once something refers to it, or to a member it
 * implements or overrides, while its class has been made: that is how a call through an interface or an Effect service tag
 * reaches the implementations the unit actually provides and no others (rapid type analysis). What makes one is reaching its
 * owner: a class, or the top level of a file whose load-time expressions write an object with methods.
 */

export interface Reach {
  /** Each reached declaration, with the one that reached it first: none for the entry points' roots. */
  readonly parents: ReadonlyMap<DeclarationKey, Option.Option<DeclarationKey>>;
  /** Every file whose top level runs, code or not. */
  readonly loadedFiles: ReadonlySet<string>;
}

export function reachFrom(input: { readonly graph: RevisionGraph; readonly entryPoints: ReadonlyArray<EntryPoint> }): Reach {
  const { graph } = input;
  const parents = new Map<DeclarationKey, Option.Option<DeclarationKey>>();
  const loadedFiles = new Set<string>();
  const queue: Array<DeclarationKey> = [];
  const made = new Set<DeclarationKey>();
  /** Members waiting for their class to be made, by class. */
  const waiting = new Map<DeclarationKey, Array<{ readonly member: DeclarationKey; readonly parent: DeclarationKey }>>();
  const namesUsed = new Set<string>();

  const add = (key: DeclarationKey, maybeParent: Option.Option<DeclarationKey>) => {
    if (parents.has(key) || !graph.declarations.has(key)) return;
    parents.set(key, maybeParent);
    queue.push(key);
  };
  const addWhenMade = (member: DeclarationKey, owner: DeclarationKey, parent: DeclarationKey) => {
    if (made.has(owner)) {
      add(member, Option.some(parent));
      return;
    }
    Option.match(Option.fromUndefinedOr(waiting.get(owner)), {
      onNone: () => {
        waiting.set(owner, [{ member, parent }]);
      },
      onSome: (members) => {
        members.push({ member, parent });
      },
    });
  };
  const load = (file: string, maybeParent: Option.Option<DeclarationKey>) => {
    loadedFiles.add(file);
    add(keyOf(moduleIdOf(file)), maybeParent);
  };
  /** A member of a class or interface is used: every class member that runs in its place, once that class is made. */
  const use = (member: DeclarationKey, parent: DeclarationKey) => {
    for (const implementation of Option.getOrElse(Option.fromUndefinedOr(graph.implementations.get(member)), () => [])) {
      addWhenMade(implementation.member, implementation.owner, parent);
    }
  };

  for (const entry of canonicalizeEntryPoints(input.entryPoints)) {
    if (entry._tag === "Module") {
      load(entry.file, Option.none());
      continue;
    }
    load(entry.file, Option.none());
    const maybeExports = Option.fromUndefinedOr(graph.exportsOfFile.get(entry.file));
    const maybeTargets = Option.flatMap(maybeExports, (exports) => Option.fromUndefinedOr(exports.get(entry.name)));
    for (const target of Option.getOrElse(maybeTargets, () => [])) {
      if (target._tag === "Declaration") {
        add(target.key, Option.none());
      } else {
        load(target.file, Option.none());
        for (const declaration of Option.getOrElse(Option.fromUndefinedOr(graph.declarationsOfFile.get(target.file)), () => [])) {
          add(declaration, Option.none());
        }
      }
    }
  }

  // An array visits what is pushed while it is walked.
  for (const key of queue) {
    const maybeFacts = Option.fromUndefinedOr(graph.declarations.get(key));
    if (Option.isNone(maybeFacts)) continue;
    const facts = maybeFacts.value;
    const maybeHere = Option.some(key);
    load(facts.id.file, maybeHere);
    if (!made.has(key)) {
      made.add(key);
      for (const { member, parent } of Option.getOrElse(Option.fromUndefinedOr(waiting.get(key)), () => [])) add(member, Option.some(parent));
      waiting.delete(key);
      for (const member of Option.getOrElse(Option.fromUndefinedOr(graph.calledByLanguage.get(key)), () => [])) add(member, maybeHere);
      for (const name of namesUsed) {
        for (const named of Option.getOrElse(Option.fromUndefinedOr(graph.membersNamed.get(name)), () => [])) {
          if (named.owner === key) add(named.member, maybeHere);
        }
      }
    }
    for (const file of facts.loads) load(file, maybeHere);
    for (const file of facts.wholeFiles) {
      for (const declaration of Option.getOrElse(Option.fromUndefinedOr(graph.declarationsOfFile.get(file)), () => [])) add(declaration, maybeHere);
    }
    for (const reference of facts.references) {
      add(reference, maybeHere);
      use(reference, key);
    }
    for (const name of facts.memberNames) {
      namesUsed.add(name);
      for (const named of Option.getOrElse(Option.fromUndefinedOr(graph.membersNamed.get(name)), () => [])) addWhenMade(named.member, named.owner, key);
    }
    for (const owner of facts.allMembersOf) {
      for (const member of Option.getOrElse(Option.fromUndefinedOr(graph.membersOf.get(owner)), () => [])) {
        add(member, maybeHere);
        use(member, key);
      }
    }
  }
  return { parents, loadedFiles };
}

/** The declarations from a unit's entry to `key`, entry first. */
export function chainTo(input: { readonly graph: RevisionGraph; readonly reach: Reach; readonly key: DeclarationKey }): ReadonlyArray<DeclarationId> {
  const { graph, reach } = input;
  const chain: Array<DeclarationId> = [];
  const seen = new Set<DeclarationKey>();
  let maybeCurrent = Option.some(input.key);
  while (Option.isSome(maybeCurrent) && !seen.has(maybeCurrent.value)) {
    const current = maybeCurrent.value;
    seen.add(current);
    for (const facts of Option.toArray(Option.fromUndefinedOr(graph.declarations.get(current)))) chain.push(facts.id);
    maybeCurrent = Option.flatten(Option.fromUndefinedOr(reach.parents.get(current)));
  }
  return Arr.reverse(chain);
}
