import { Effect, HashMap, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { Node } from "typescript7/ast";
import type { Checker, Symbol as TypeSymbol, Type, TypeFlags } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";

/** What a rule finds at one place. */
export interface Finding {
  readonly rule: string;
  readonly path: string;
  /** From 1, as an editor counts. */
  readonly line: number;
  readonly column: number;
  readonly lineText: string;
  readonly message: string;
}

/** Findings in file, line and column order. */
export const byPlace = (findings: ReadonlyArray<Finding>): ReadonlyArray<Finding> =>
  findings.toSorted((a, b) => (a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1));

/** A rule that needs types, one TypeScript file at a time: each rule is a class that implements it. */
export interface TypedRule {
  readonly name: string;
  /** What the rule finds in `file`, whose checker is the one of the program the file is in. */
  check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string>;
}

export function findingAt(input: { readonly rule: string; readonly file: CheckedFile; readonly node: Node; readonly message: string }): Finding {
  const { rule, file, node, message } = input;
  const start = node.getStart(file.source);
  const { line, character } = file.source.getLineAndCharacterOfPosition(start);
  const lineText = file.source.text.slice(start - character).replace(/[\r\n\u2028\u2029][^]*$/, "");
  return { rule, path: file.path, line: line + 1, column: character + 1, lineText, message };
}

/** Whether a part of the syntax tree that may not be there is `node` itself. */
export const isNode = (maybePart: Option.Option<Node>, node: Node): boolean => Option.exists(maybePart, (part) => part === node);

/** Which of the two a value can be. */
export interface Absence {
  readonly isNull: boolean;
  readonly isUndefined: boolean;
}

/** The words of a finding about one, and Effect's function that makes the value an Option. */
export function messageOf({ isNull, isUndefined }: Absence): { readonly can: string; readonly converter: string } {
  if (isNull && isUndefined) return { can: "can be null or undefined", converter: "Option.fromNullishOr" };
  return isNull ? { can: "can be null", converter: "Option.fromNullOr" } : { can: "can be undefined", converter: "Option.fromUndefinedOr" };
}

/** The types a union is made of, or the type itself. */
export const partsOf = (type: Type): Effect.Effect<ReadonlyArray<Type>, string> => (type.isUnionType() ? ask(() => type.getTypes()) : Effect.succeed([type]));

export const hasPart = (type: Type, flag: TypeFlags): Effect.Effect<boolean, string> =>
  Effect.map(partsOf(type), (parts) => parts.some((part) => (part.flags & flag) !== 0));

/** Direct base types of a class, interface, or instantiated type reference to one. */
export function* baseTypesOf(input: { readonly checker: Checker; readonly type: Type }): EffectGen<ReadonlyArray<Type>, string> {
  const { checker, type } = input;
  if (type.isClassOrInterface()) return yield* ask(() => checker.getBaseTypes(type));
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.isNone(maybeSymbol)) return [];
  const declared = yield* ask(() => checker.getDeclaredTypeOfSymbol(maybeSymbol.value));
  return declared.isClassOrInterface() ? yield* ask(() => checker.getBaseTypes(declared)) : [];
}

const EFFECT_SOURCE = /[\\/]effect[\\/](?:dist|src)[\\/]/;

/** Whether Effect declares it, whatever name it was imported under. */
export const isEffects = (symbol: TypeSymbol): boolean => symbol.declarations.some(({ path }) => EFFECT_SOURCE.test(path));

/** An answer for each type, in their order. One file reads the same few types over and over, so each is asked about once. */
export const answerPerType = <A>(types: ReadonlyArray<Type>, answer: (type: Type) => Effect.Effect<A, string>): Effect.Effect<ReadonlyArray<A>, string> =>
  Effect.gen(function* () {
    const byId = HashMap.fromIterable(types.map((type) => [type.id, type] as const));
    const answers = yield* Effect.forEach(byId, ([id, type]) => Effect.map(answer(type), (found) => [id, found] as const), { concurrency: "unbounded" });
    const answerById = HashMap.fromIterable(answers);
    return types.map((type) => HashMap.getUnsafe(answerById, type.id));
  });
