import { Array as Arr, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import { type Expression, type Node, type SourceFile, SyntaxKind, type YieldExpression } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type Type, type Symbol as TypeSymbol, TypeFlags, isTypeReference } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt, isEffects, isNode, partsOf } from "./typed-rule";

/*
 * An Effect does nothing until something runs it, and so does a generator whose steps are Effects: Effect.fn.Return, and
 * effective-modules' EffectGen, which every module method returns. A type check says nothing when one is made and dropped, so
 * these rules do. Effect's own diagnostics (@effect/tsgo) have rules for the same mistakes, but two of them look only inside
 * Effect.gen and Effect.fn, never in a class's generator methods, and the one for a dropped value reports an Effect but not a
 * generator, which is what a module method returns (jive-abstract-library#43). They read a generator's type arguments, which
 * Bun 1.5 doesn't give a rule of ours either, so they stay here until it does.
 */

/** What `yield*` runs. */
type Yieldable = "Effect" | "generator";
/** What does nothing until something runs it. A Stream is run by one of its run functions, not by `yield*`. */
type Runnable = Yieldable | "Stream";

const NOT_RUN: Readonly<Record<Runnable, string>> = {
  Effect: "Nothing runs this Effect: write yield* in front of it, or return it or assign it.",
  Stream: "Nothing runs this Stream: yield* one of Stream's run functions on it, such as Stream.runDrain, or return it or assign it.",
  generator: "Nothing runs this generator, whose steps are Effects: write yield* in front of it, or return it or assign it.",
};
const HANDED_BACK: Readonly<Record<Yieldable, string>> = {
  Effect: "yield hands this Effect back without running it: write yield*, which runs it and gives its result.",
  generator: "yield hands this generator back without running it: write yield*, which runs it and gives its result.",
};
const NEVER_SUCCEEDS = "This never succeeds, so the code after it never runs, but TypeScript doesn't know that: write return yield* instead.";

const isYieldable = (runnable: Runnable): runnable is Yieldable => runnable !== "Stream";

/** Operators that store their right side, which is then run, or not, where it is read. */
const ASSIGNMENTS: ReadonlyArray<SyntaxKind> = [
  SyntaxKind.EqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.BarBarEqualsToken,
];

const withoutParentheses = (node: Expression): Expression => (is.isParenthesizedExpression(node) ? withoutParentheses(node.expression) : node);

const isAssignment = (node: Expression): boolean => is.isBinaryExpression(node) && ASSIGNMENTS.includes(node.operatorToken.kind);

/**
 * Whether code comes after a statement before its function ends: later in its block, after the statement it is a branch of,
 * or in the next turn of a loop around it.
 */
function isFollowed(statement: Node): boolean {
  const { parent } = statement;
  if (is.isSourceFile(parent) || is.isFunctionLike(parent)) return false;
  if (is.isIterationStatement(parent, false)) return true;
  if (is.isBlock(parent) || is.isCaseClause(parent) || is.isDefaultClause(parent) || is.isModuleBlock(parent)) {
    if (!isNode(Arr.last(parent.statements), statement)) return true;
    return !is.isFunctionLike(parent.parent) && isFollowed(parent);
  }
  return isFollowed(parent);
}

/** A `yield` or `yield*` with what it yields. */
interface Yield {
  readonly node: YieldExpression;
  readonly yielded: Expression;
}

/** The places in a file each rule reads the types of. */
interface Places {
  /** Expressions that are statements of their own, but assignments, whose value is kept, and yields, whose value is what comes back. */
  readonly statements: ReadonlyArray<Expression>;
  /** `yield value`, without the star. */
  readonly bareYields: ReadonlyArray<Yield>;
  /** `yield* value` as a statement of its own, with code after it. */
  readonly followedYields: ReadonlyArray<Yield>;
}

function placesIn(source: SourceFile): Places {
  const statements: Array<Expression> = [];
  const bareYields: Array<Yield> = [];
  const followedYields: Array<Yield> = [];
  const visit = (node: Node): void => {
    if (is.isExpressionStatement(node)) {
      const value = withoutParentheses(node.expression);
      if (!is.isYieldExpression(value) && !isAssignment(value)) statements.push(node.expression);
      if (is.isYieldExpression(value) && Option.isSome(Option.fromUndefinedOr(value.asteriskToken)) && isFollowed(node)) {
        for (const yielded of Option.toArray(Option.fromUndefinedOr(value.expression))) followedYields.push({ node: value, yielded });
      }
    }
    if (is.isYieldExpression(node) && Option.isNone(Option.fromUndefinedOr(node.asteriskToken))) {
      for (const yielded of Option.toArray(Option.fromUndefinedOr(node.expression))) bareYields.push({ node, yielded });
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return { statements, bareYields, followedYields };
}

const isEffectsNamed = (maybeSymbol: Option.Option<TypeSymbol>, name: string): boolean =>
  Option.exists(maybeSymbol, (symbol) => symbol.name === name && isEffects(symbol));

/**
 * What of the runnable kinds a type is. A generator is one only when its steps are Effects, which is what `yield*` of an
 * Effect makes a generator's step type, so an iterator, whose steps are other values, is none. Of a union, the first part
 * that is one.
 */
function* runnableOf(input: { readonly checker: Checker; readonly type: Type }): EffectGen<Option.Option<Runnable>, string> {
  const { checker } = input;
  for (const part of yield* partsOf(input.type)) {
    const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => part.getSymbol()));
    if (isEffectsNamed(maybeSymbol, "Effect")) return Option.some<Runnable>("Effect");
    if (isEffectsNamed(maybeSymbol, "Stream")) return Option.some<Runnable>("Stream");
    if (!Option.exists(maybeSymbol, (symbol) => symbol.name === "Generator") || !isTypeReference(part)) continue;
    const maybeStep = Arr.head(yield* ask(() => checker.getTypeArguments(part)));
    if (Option.isNone(maybeStep)) continue;
    for (const step of yield* partsOf(maybeStep.value)) {
      if (isEffectsNamed(Option.fromUndefinedOr(yield* ask(() => step.getSymbol())), "Effect")) return Option.some<Runnable>("generator");
    }
  }
  return Option.none();
}

/** The runnable kind of each node's type, in their order. */
function* runnablesAt(input: { readonly file: CheckedFile; readonly nodes: ReadonlyArray<Node> }): EffectGen<ReadonlyArray<Option.Option<Runnable>>, string> {
  const { file, nodes } = input;
  if (nodes.length === 0) return [];
  const types = yield* ask(() => file.checker.getTypeAtLocation(nodes));
  return yield* answerPerType(types, (type) => Effect.gen(() => runnableOf({ checker: file.checker, type })));
}

const noFloatingEffectCheck = (file: CheckedFile): Effect.Effect<ReadonlyArray<Finding>, string> =>
  Effect.gen(function* () {
    const { statements } = placesIn(file.source);
    const runnables = yield* runnablesAt({ file, nodes: statements });
    return Arr.zip(statements, runnables).flatMap(([node, maybeRunnable]) =>
      Option.toArray(Option.map(maybeRunnable, (runnable) => findingAt({ rule: "no-floating-effect", file, node, message: NOT_RUN[runnable] }))),
    );
  });

const yieldStarCheck = (file: CheckedFile): Effect.Effect<ReadonlyArray<Finding>, string> =>
  Effect.gen(function* () {
    const { bareYields } = placesIn(file.source);
    const runnables = yield* runnablesAt({ file, nodes: bareYields.map(({ yielded }) => yielded) });
    return Arr.zip(bareYields, runnables).flatMap(([{ node }, maybeRunnable]) =>
      Option.toArray(
        Option.map(Option.filter(maybeRunnable, isYieldable), (runnable) => findingAt({ rule: "yield-star", file, node, message: HANDED_BACK[runnable] })),
      ),
    );
  });

const returnYieldStarCheck = (file: CheckedFile): Effect.Effect<ReadonlyArray<Finding>, string> =>
  Effect.gen(function* () {
    const { followedYields } = placesIn(file.source);
    if (followedYields.length === 0) return [];
    const results = yield* ask(() => file.checker.getTypeAtLocation(followedYields.map(({ node }) => node)));
    const runnables = yield* runnablesAt({ file, nodes: followedYields.map(({ yielded }) => yielded) });
    return Arr.zip(followedYields, Arr.zip(results, runnables)).flatMap(([{ node }, [result, maybeRunnable]]) =>
      (result.flags & TypeFlags.Never) !== 0 && Option.exists(maybeRunnable, isYieldable)
        ? [findingAt({ rule: "return-yield-star", file, node, message: NEVER_SUCCEEDS })]
        : [],
    );
  });

/** A statement whose Effect, Stream or generator of Effects nobody yields, returns or assigns: it never runs. */
export class NoFloatingEffect implements TypedRule {
  readonly name = "no-floating-effect";

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* noFloatingEffectCheck(file);
  }
}

/** `yield` without its star of an Effect or a generator of Effects, which hands it back instead of running it. */
export class YieldStar implements TypedRule {
  readonly name = "yield-star";

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* yieldStarCheck(file);
  }
}

/** `yield*` of what can only fail, as a statement with code after it, which TypeScript takes to run on. */
export class ReturnYieldStar implements TypedRule {
  readonly name = "return-yield-star";

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* returnYieldStarCheck(file);
  }
}
