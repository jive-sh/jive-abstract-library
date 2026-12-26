import { Array as Arr, Effect, Option, String as Str, pipe } from "effect";
import type { Identifier, Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import type { Type } from "typescript7/async";
import { ask } from "./type-checker";
import { type TypedRule, answerPerType, findingAt, isEffects, isNode, partsOf } from "./typed-rule";

const MAYBE = /^maybe(?:[A-Z0-9_$]|$)/;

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

/** The names a file chose for its variables and parameters, but for `_name`, which nothing reads, and `maybeName`. */
function namesToCheck(source: SourceFile): ReadonlyArray<Identifier> {
  const names: Array<Identifier> = [];
  const visit = (node: Node): void => {
    if (is.isIdentifier(node) && isChosenName(node) && !node.text.startsWith("_") && !MAYBE.test(node.text)) names.push(node);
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

export const maybePrefix: TypedRule = {
  name: "maybe-prefix",
  check: (file) =>
    Effect.gen(function* () {
      const names = namesToCheck(file.source);
      if (names.length === 0) return [];
      const types = yield* ask(() => file.checker.getTypeAtLocation(names));
      return Arr.zip(names, yield* answerPerType(types, isOption))
        .filter(([, holdsOption]) => holdsOption)
        .map(([node]) =>
          findingAt({ rule: "maybe-prefix", file, node, message: `This holds an Option: start its name with maybe, as in maybe${Str.capitalize(node.text)}.` }),
        );
    }),
};
