import { Array as Arr, Effect, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { Expression, Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type Type, TypeFlags } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt, hasPart, messageOf, partsOf } from "./typed-rule";

/*
 * Finds an object that is passed on whole though any of its properties can be null or undefined, as `{ ...process.env }`: no
 * property is read, so no-inferred-nullish has nothing to report. Only an object with an index signature counts, one that
 * holds properties under any name, as `{ [name: string]: string | undefined }`. One whose own known properties can be
 * undefined doesn't: a library takes and gives those whole (a JSON Web Key, a compiler's host), and there copying one is right.
 */

/** An object that an object literal takes in, as a spread or as a property's value, an array holds or a function returns. */
interface TakenObject {
  readonly node: Node;
  /** The node to ask the type of: for `{ env }` it is the property. */
  readonly typed: Node;
  /** The expression whose expected type is where the object goes: the literal for a spread, and otherwise the object itself. */
  readonly expected: Expression;
}

function takenObjects(source: SourceFile): ReadonlyArray<TakenObject> {
  const taken: Array<TakenObject> = [];
  const take = (node: Expression): void => {
    // An object written out right here is reported at what it takes in.
    if (!is.isObjectLiteralExpression(node)) taken.push({ node, typed: node, expected: node });
  };
  const visit = (node: Node): void => {
    if (is.isSpreadAssignment(node) && is.isObjectLiteralExpression(node.parent))
      taken.push({ node: node.expression, typed: node.expression, expected: node.parent });
    if (is.isPropertyAssignment(node)) take(node.initializer);
    if (is.isArrayLiteralExpression(node)) node.elements.filter((element) => !is.isSpreadElement(element)).forEach(take);
    if (is.isArrowFunction(node) && !is.isBlock(node.body)) take(node.body);
    if (is.isReturnStatement(node)) Option.map(Option.fromUndefinedOr(node.expression), take);
    if (is.isShorthandPropertyAssignment(node) && is.isIdentifier(node.name)) taken.push({ node: node.name, typed: node, expected: node.name });
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return taken;
}

/** What an object's properties under any name are, if it has such; none for JSON, where null is data and not absence. */
const valuesUnderAnyName = (input: { readonly checker: Checker; readonly object: Type }): Effect.Effect<ReadonlyArray<Type>, string> =>
  Effect.gen(function* () {
    const signatures = yield* ask(() => input.checker.getIndexInfosOfType(input.object));
    // An array's signature is under numbers.
    const values = signatures.filter(({ keyType }) => (keyType.flags & TypeFlags.String) !== 0).map(({ valueType }) => valueType);
    // A property of JSON can be such an object again.
    const parts = yield* Effect.forEach(values, partsOf);
    return parts.flat().some(({ id }) => id === input.object.id) ? [] : values;
  });

/** Whether a type holds properties under any name, and which of null and undefined they can be. */
const absenceUnderAnyName = (checker: Checker) => (type: Type) =>
  Effect.gen(function* () {
    // A value that can be null itself, as any JSON can, is no-inferred-nullish's to report.
    if (yield* hasPart(type, TypeFlags.Null | TypeFlags.Undefined)) return { isNull: false, isUndefined: false };
    const objects = (yield* partsOf(type)).filter((part) => (part.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0);
    const values = yield* Effect.forEach(objects, (object) => valuesUnderAnyName({ checker, object }), { concurrency: "unbounded" });
    const can = (flag: TypeFlags) =>
      Effect.map(
        Effect.forEach(values.flat(), (value) => hasPart(value, flag)),
        (each) => each.includes(true),
      );
    return yield* Effect.all({ isNull: can(TypeFlags.Null), isUndefined: can(TypeFlags.Undefined) });
  });

/** Whether the place an object goes to is declared as the object's own type: a library's options given back to it. */
const isGivenBack = (input: { readonly checker: Checker; readonly type: Type; readonly expected: Expression }): Effect.Effect<boolean, string> =>
  Effect.gen(function* () {
    const maybeExpected = Option.fromUndefinedOr(yield* ask(() => input.checker.getContextualType(input.expected)));
    if (Option.isNone(maybeExpected)) return false;
    const [own, places] = yield* Effect.all([partsOf(input.type), partsOf(maybeExpected.value)]);
    return places.some((place) => own.some(({ id }) => id === place.id));
  });

export class NoNullableObject implements TypedRule {
  readonly name = "no-nullable-object";

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    const { source, checker } = file;
    const taken = takenObjects(source);
    if (taken.length === 0) return [];
    const types = yield* ask(() => checker.getTypeAtLocation(taken.map(({ typed }) => typed)));
    const absences = yield* answerPerType(types, absenceUnderAnyName(checker));
    const nullable = pipe(
      Arr.zipWith(Arr.zip(taken, types), absences, ([object, type], absence) => ({ ...object, type, absence })),
      Arr.filter(({ absence }) => absence.isNull || absence.isUndefined),
    );
    const reported = yield* Effect.filter(nullable, ({ type, expected }) => Effect.map(isGivenBack({ checker, type, expected }), (given) => !given), {
      concurrency: "unbounded",
    });
    return reported.map(({ node, absence }) => {
      const { can, converter } = messageOf(absence);
      const message = `Any property of this object ${can}, and it is passed on whole: keep those that are set with Record.getSomes(Record.map(object, ${converter})).`;
      return findingAt({ rule: "no-nullable-object", file, node, message });
    });
  }
}
