import { Array as Arr, Data, Effect, Option, String as Str, pipe } from "effect";
import type { Identifier, Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type Type, isTypeReference } from "typescript7/async";
import { ask } from "./type-checker";
import { type TypedRule, answerPerType, findingAt, isEffects, isNode, partsOf } from "./typed-rule";

const MAYBE = /^maybe(?:[A-Z0-9_$]|$)/;

/** "Option" as a word of a name, as in `repoOption`, `optionRepo` and `getOptionFor`, and not in `optional` or `options`. */
const OPTION_WORD = /(?<=[a-z0-9_$])Option(?![a-z])|^[Oo]ption(?![a-z])/;

/**
 * Whether the file chose this name for a variable or a parameter. A property's name can be set by a schema, a manifest or a
 * flag, so properties are left out, and so is a variable taken out of an object under the property's own name.
 */
function isChosenName(node: Identifier): boolean {
  const { parent } = node;
  if (is.isVariableDeclaration(parent)) return parent.name === node;
  // `constructor(readonly name: string)` declares a property.
  if (is.isParameterDeclaration(parent)) return parent.name === node && !is.isParameterPropertyDeclaration(parent, parent.parent);
  if (!is.isBindingElement(parent)) return false;
  const isRenamed = Option.isSome(Option.fromUndefinedOr(parent.propertyName));
  return isNode(Option.fromUndefinedOr(parent.name), node) && (isRenamed || is.isArrayBindingPattern(parent.parent));
}

/** Whether the file chose this name for a function or a method, one of a class, an object or an interface. */
function isFunctionName(node: Identifier): boolean {
  const { parent } = node;
  const isFunction = is.isFunctionDeclaration(parent) || is.isMethodDeclaration(parent) || is.isMethodSignatureDeclaration(parent);
  return isFunction && isNode(Option.fromUndefinedOr(parent.name), node);
}

/** A name the file chose, and whether it is a variable's or a parameter's, which may hold an Option. */
interface Name {
  readonly node: Identifier;
  readonly canHold: boolean;
}

/**
 * The names this rule reads: those of variables and parameters that don't start with maybe, or have the word Option, but for
 * `_name`, which nothing reads; and those of functions and methods that have the word.
 */
function namesToCheck(source: SourceFile): ReadonlyArray<Name> {
  const names: Array<Name> = [];
  const visit = (node: Node): void => {
    if (is.isIdentifier(node) && !node.text.startsWith("_")) {
      const hasWord = OPTION_WORD.test(node.text);
      if (isChosenName(node) && (hasWord || !MAYBE.test(node.text))) names.push({ node, canHold: true });
      else if (isFunctionName(node) && hasWord) names.push({ node, canHold: false });
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return names;
}

/** Whether a type is Effect's Option, or one of the two types it is made of. */
const isOption = (type: Type): Effect.Effect<boolean, string> =>
  Effect.gen(function* () {
    const maybeAlias = Option.fromUndefinedOr(yield* ask(() => type.getAliasSymbol()));
    if (Option.exists(maybeAlias, (alias) => alias.name === "Option" && isEffects(alias))) return true;
    const symbols = yield* pipe(
      partsOf(type),
      Effect.flatMap(
        Effect.forEach(
          (part) =>
            Effect.map(
              ask(() => part.getSymbol()),
              Option.fromUndefinedOr,
            ),
          { concurrency: "unbounded" },
        ),
      ),
    );
    return symbols.every(Option.exists((symbol) => ["None", "Some"].includes(symbol.name) && isEffects(symbol)));
  });

/** The type argument that is what a call gives in the end, by the type it gives first: an Effect's value, a generator's result, a promise's. */
const RESULT_ARGUMENT: ReadonlyArray<{ readonly name: string; readonly index: number; readonly isEffects: boolean }> = [
  { name: "Effect", index: 0, isEffects: true },
  { name: "Generator", index: 1, isEffects: false },
  { name: "AsyncGenerator", index: 1, isEffects: false },
  { name: "Promise", index: 0, isEffects: false },
];

/** What a call with this return type gives in the end: the type itself, or what the Effect, generator or promise it is gives. */
const resultOf = (input: { readonly checker: Checker; readonly type: Type }): Effect.Effect<Type, string> =>
  Effect.gen(function* () {
    const { checker, type } = input;
    if (!isTypeReference(type)) return type;
    const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
    const maybeWrapper = Option.flatMap(maybeSymbol, (symbol) =>
      Arr.findFirst(RESULT_ARGUMENT, (each) => each.name === symbol.name && (!each.isEffects || isEffects(symbol))),
    );
    if (Option.isNone(maybeWrapper)) return type;
    const typeArguments = yield* ask(() => checker.getTypeArguments(type));
    return Option.getOrElse(Arr.get(typeArguments, maybeWrapper.value.index), () => type);
  });

/** The Options calling a value of this type gives, at once or through an Effect, a generator or a promise. */
const returnedOptions = (input: { readonly checker: Checker; readonly type: Type }): Effect.Effect<ReadonlyArray<Type>, string> =>
  Effect.gen(function* () {
    const signatures = yield* ask(() => input.type.getCallSignatures());
    const results = yield* Effect.forEach(
      signatures,
      (signature) =>
        Effect.flatMap(
          ask(() => signature.getReturnType()),
          (type) => resultOf({ checker: input.checker, type }),
        ),
      { concurrency: "unbounded" },
    );
    return yield* Effect.filter(results, isOption, { concurrency: "unbounded" });
  });

/** What an Option can hold: the type Effect's alias takes, or those its Some and None take. */
const valuesOf = (input: { readonly checker: Checker; readonly option: Type }): Effect.Effect<ReadonlyArray<Type>, string> =>
  Effect.gen(function* () {
    const { checker, option } = input;
    const maybeAlias = Option.fromUndefinedOr(yield* ask(() => option.getAliasSymbol()));
    if (Option.exists(maybeAlias, (alias) => alias.name === "Option" && isEffects(alias))) return yield* ask(() => option.getAliasTypeArguments());
    const argumentsOf = (part: Type) => (isTypeReference(part) ? ask(() => checker.getTypeArguments(part)) : Effect.succeed<ReadonlyArray<Type>>([]));
    const perPart = yield* Effect.forEach(yield* partsOf(option), argumentsOf, { concurrency: "unbounded" });
    return perPart.flatMap((typeArguments) => Option.toArray(Arr.head(typeArguments)));
  });

/**
 * Whether what an Option holds is named for an option itself, as a `ConnectOption` or a `DropdownOption` is. The word in
 * `maybeSelectedOption` or `matchConnectOption` is then that option's, of a menu or a command line, and not Effect's.
 */
const holdsNamedOption = (input: { readonly checker: Checker; readonly option: Type }): Effect.Effect<boolean, string> =>
  Effect.gen(function* () {
    const values = (yield* Effect.forEach(yield* valuesOf(input), partsOf, { concurrency: "unbounded" })).flat();
    const names = yield* Effect.forEach(
      values,
      (value) =>
        Effect.gen(function* () {
          const maybeSymbols = [Option.fromUndefinedOr(yield* ask(() => value.getAliasSymbol())), Option.fromUndefinedOr(yield* ask(() => value.getSymbol()))];
          return Arr.getSomes(maybeSymbols).map(({ name }) => name);
        }),
      { concurrency: "unbounded" },
    );
    return names.flat().some((name) => OPTION_WORD.test(name));
  });

const withoutWord = (name: string): string => Str.uncapitalize(name.replace(OPTION_WORD, ""));

/** What a variable that holds an Option is called instead. None when nothing but the words maybe and Option is left. */
function variableName(input: { readonly name: string; readonly refusesWord: boolean }): Option.Option<string> {
  const rest = input.refusesWord ? withoutWord(input.name) : input.name;
  const renamed = MAYBE.test(rest) ? rest : `maybe${Str.capitalize(rest)}`;
  return renamed === "maybe" ? Option.none() : Option.some(renamed);
}

/** What a function that returns an Option is called instead. None when what is left names no thing, as `to` of `toOption`. */
function functionName(name: string): Option.Option<string> {
  const rest = withoutWord(name);
  return /[A-Z]/.test(rest) ? Option.some(rest) : Option.none();
}

const asIn = (maybeName: Option.Option<string>): string => Option.match(maybeName, { onNone: () => "", onSome: (name) => `, as in ${name}` });

/** What this rule says of a name: of one that holds an Option, and whether its word Option has to go, or of one that returns one. */
type Verdict = Data.TaggedEnum<{ readonly Holds: { readonly refusesWord: boolean }; readonly Returns: {} }>;
const Verdict = Data.taggedEnum<Verdict>();

function messageFor(input: { readonly name: string; readonly verdict: Verdict }): string {
  const { name, verdict } = input;
  if (verdict._tag === "Returns") return `This returns an Option: name it for what it returns, without the word Option${asIn(functionName(name))}.`;
  const without = verdict.refusesWord ? ", without the word Option" : "";
  return `This holds an Option: start its name with maybe${without}${asIn(variableName({ name, refusesWord: verdict.refusesWord }))}.`;
}

/** A name, with the type at it and whether that is an Option. */
interface Typed {
  readonly name: Name;
  readonly type: Type;
  readonly holdsOption: boolean;
}

/** What this rule says of one name; none when the name is right. */
const judge = (input: Typed & { readonly checker: Checker }): Effect.Effect<Option.Option<Verdict>, string> =>
  Effect.gen(function* () {
    const { checker, name, type } = input;
    const hasWord = OPTION_WORD.test(name.node.text);
    if (name.canHold && input.holdsOption) {
      const refusesWord = hasWord && !(yield* holdsNamedOption({ checker, option: type }));
      return refusesWord || !MAYBE.test(name.node.text) ? Option.some(Verdict.Holds({ refusesWord })) : Option.none();
    }
    if (!hasWord) return Option.none();
    const options = yield* returnedOptions({ checker, type });
    const named = yield* Effect.forEach(options, (option) => holdsNamedOption({ checker, option }), { concurrency: "unbounded" });
    return options.length > 0 && !named.some((isNamed) => isNamed) ? Option.some(Verdict.Returns()) : Option.none();
  });

export const maybePrefix: TypedRule = {
  name: "maybe-prefix",
  check: (file) =>
    Effect.gen(function* () {
      const names = namesToCheck(file.source);
      if (names.length === 0) return [];
      const types = yield* ask(() => file.checker.getTypeAtLocation(names.map(({ node }) => node)));
      const holding = yield* answerPerType(types, isOption);
      const verdicts = yield* Effect.forEach(
        Arr.zip(names, Arr.zip(types, holding)),
        ([name, [type, holdsOption]]) =>
          Effect.map(
            judge({ checker: file.checker, name, type, holdsOption }),
            Option.map((verdict) => ({ name, verdict })),
          ),
        { concurrency: "unbounded" },
      );
      return Arr.getSomes(verdicts).map(({ name, verdict }) =>
        findingAt({ rule: "maybe-prefix", file, node: name.node, message: messageFor({ name: name.node.text, verdict }) }),
      );
    }),
};
