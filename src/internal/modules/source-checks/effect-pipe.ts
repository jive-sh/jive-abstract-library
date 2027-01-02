import { Array as Arr, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { Expression, Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, SymbolFlags, type Type } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, baseTypesOf, findingAt, isEffects } from "./typed-rule";

/**
 * Bans method-style `.pipe(...)` chains on Effect `Pipeable` values (`Effect`, `Option`, `Result`, `Stream`, `Layer`,
 * `Schema`, `Schedule`, `HttpClientRequest` and the rest). Functional `pipe(value, ...)` and namespace-qualified
 * `Function.pipe(value, ...)` / `e.pipe(value, ...)` calls are accepted, as are unrelated `.pipe(...)` methods such as
 * Node.js streams or custom classes.
 */

const RULE = "no-effect-pipe-method";
const EFFECT_PIPEABLE_SOURCE = /[\\/]effect[\\/](?:dist|src)[\\/]Pipeable\./;
const MESSAGE = "Method-style .pipe(...) on an Effect value is banned: use pipe(value, ...) or Function.pipe(value, ...) instead.";

interface PipeCallSite {
  readonly receiver: Expression;
  readonly reportNode: Node;
  readonly maybePropertyName: Option.Option<Node>;
}

const unwrapParens = (expr: Expression): Expression => (is.isParenthesizedExpression(expr) ? unwrapParens(expr.expression) : expr);

function pipeCallSitesIn(source: SourceFile): ReadonlyArray<PipeCallSite> {
  const sites: Array<PipeCallSite> = [];
  const visit = (node: Node): void => {
    if (is.isTypeNode(node)) return;
    if (is.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (is.isPropertyAccessExpression(callee) && callee.name.text === "pipe") {
        sites.push({ receiver: callee.expression, reportNode: callee.name, maybePropertyName: Option.some(callee.name) });
      } else if (is.isElementAccessExpression(callee) && is.isStringLiteral(callee.argumentExpression) && callee.argumentExpression.text === "pipe") {
        sites.push({ receiver: callee.expression, reportNode: callee.argumentExpression, maybePropertyName: Option.none() });
      }
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return sites;
}

/** Whether `type` is Effect's `Pipeable` interface or inherits, intersects, unions, or is constrained by it. */
function* isEffectPipeable(input: { readonly checker: Checker; readonly type: Type; readonly seen: ReadonlySet<number> }): EffectGen<boolean, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return false;
  const nextSeen = new Set([...seen, type.id]);
  const anyOf = (types: ReadonlyArray<Type>) =>
    Effect.map(
      Effect.forEach(types, (part) => Effect.gen(() => isEffectPipeable({ checker, type: part, seen: nextSeen })), { concurrency: "unbounded" }),
      (answers) => answers.some((answer) => answer),
    );
  if (type.isUnionType() || type.isIntersectionType()) return yield* anyOf(yield* ask(() => type.getTypes()));
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* isEffectPipeable({ checker, type: maybeConstraint.value, seen: nextSeen }) : false;
  }
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.exists(maybeSymbol, (symbol) => symbol.name === "Pipeable" && isEffects(symbol))) return true;
  return yield* anyOf(yield* baseTypesOf({ checker, type }));
}

/** Whether a `.pipe` property access resolves directly to the method declared on Effect's `Pipeable` interface. */
function* isPipeableMethodSymbol(input: { readonly checker: Checker; readonly node: Node }): EffectGen<boolean, string> {
  const { checker, node } = input;
  const maybeLocal = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(node)));
  if (Option.isNone(maybeLocal)) return false;
  const symbol = (maybeLocal.value.flags & SymbolFlags.Alias) === 0 ? maybeLocal.value : yield* ask(() => checker.getAliasedSymbol(maybeLocal.value));
  return symbol.declarations.some(({ path }) => EFFECT_PIPEABLE_SOURCE.test(path));
}

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  const sites = pipeCallSitesIn(file.source);
  if (sites.length === 0) return [];
  const { checker } = file;
  const receiverTypes = yield* ask(() => checker.getTypeAtLocation(sites.map(({ receiver }) => receiver)));
  const pipeables = yield* answerPerType(receiverTypes, (type) => Effect.gen(() => isEffectPipeable({ checker, type, seen: new Set() })));
  const matched = yield* Effect.filter(
    Arr.zip(sites, pipeables),
    ([site, isPipeable]) =>
      isPipeable
        ? Effect.succeed(true)
        : Option.match(site.maybePropertyName, {
            onNone: () => Effect.succeed(false),
            onSome: (node) => Effect.gen(() => isPipeableMethodSymbol({ checker, node })),
          }),
    { concurrency: "unbounded" },
  );
  return matched.map(([site]) => findingAt({ rule: RULE, file, node: site.reportNode, message: MESSAGE }));
}

/** Method-style `.pipe(...)` chains on Effect values, which should use `pipe(...)` or `Function.pipe(...)`. */
export class NoEffectPipeMethod implements TypedRule {
  readonly name = RULE;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}
