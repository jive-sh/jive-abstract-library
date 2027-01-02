import { Array as Arr, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { Expression, Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, SymbolFlags, type Type } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, baseTypesOf, findingAt, isEffects } from "./typed-rule";

/**
 * Bans method-style `.pipe(...)` chains on Effect values (`Effect`, `Option`, `Result`, `Stream`, `Layer`, `Schema`,
 * `Config`, `Exit`, `Schedule`, `HttpClientRequest` and the rest). Functional `pipe(value, ...)` and namespace-qualified
 * `Function.pipe(value, ...)` / `e.pipe(value, ...)` calls are accepted, as are unrelated `.pipe(...)` methods such as
 * Node.js streams, custom classes, and third-party libraries (such as `effect-qb`) that mix in `effect/Pipeable`.
 */

const RULE = "no-effect-pipe-method";
const MESSAGE = "Method-style .pipe(...) on an Effect value is banned: use pipe(value, ...) or Function.pipe(value, ...) instead.";

interface PipeCallSite {
  readonly receiver: Expression;
  readonly reportNode: Node;
}

interface PipeFlags {
  readonly hasEffectType: boolean;
  readonly hasPipeable: boolean;
}

const NONE: PipeFlags = { hasEffectType: false, hasPipeable: false };
const BOTH: PipeFlags = { hasEffectType: true, hasPipeable: true };
const isMatch = ({ hasEffectType, hasPipeable }: PipeFlags): boolean => hasEffectType && hasPipeable;

const mergeFlags = (parts: ReadonlyArray<PipeFlags>): PipeFlags => ({
  hasEffectType: parts.some(({ hasEffectType }) => hasEffectType),
  hasPipeable: parts.some(({ hasPipeable }) => hasPipeable),
});

const unwrapParens = (expr: Expression): Expression => (is.isParenthesizedExpression(expr) ? unwrapParens(expr.expression) : expr);

function pipeCallSitesIn(source: SourceFile): ReadonlyArray<PipeCallSite> {
  const sites: Array<PipeCallSite> = [];
  const visit = (node: Node): void => {
    if (is.isTypeNode(node)) return;
    if (is.isCallExpression(node)) {
      const callee = unwrapParens(node.expression);
      if (is.isPropertyAccessExpression(callee) && callee.name.text === "pipe") {
        sites.push({ receiver: callee.expression, reportNode: callee.name });
      } else if (is.isElementAccessExpression(callee) && is.isStringLiteral(callee.argumentExpression) && callee.argumentExpression.text === "pipe") {
        sites.push({ receiver: callee.expression, reportNode: callee.argumentExpression });
      }
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return sites;
}

/**
 * Classifies whether `type` is an Effect-declared value that inherits Effect's `Pipeable` interface.
 *
 * Requiring both a non-`Pipeable` Effect type and `Pipeable` excludes module namespaces (`e.pipe(...)`,
 * `Function.pipe(...)`) as well as third-party or user types (such as `effect-qb`'s `Column` and `Query`) that merely
 * mix in `effect/Pipeable`.
 */
function* effectPipeFlags(input: { readonly checker: Checker; readonly type: Type; readonly seen: ReadonlySet<number> }): EffectGen<PipeFlags, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return NONE;
  const nextSeen = new Set([...seen, type.id]);
  if (type.isUnionType()) {
    const parts = yield* Effect.forEach(
      yield* ask(() => type.getTypes()),
      (part) => Effect.gen(() => effectPipeFlags({ checker, type: part, seen: nextSeen })),
      { concurrency: "unbounded" },
    );
    return parts.some(isMatch) ? BOTH : NONE;
  }
  if (type.isIntersectionType()) {
    const parts = yield* Effect.forEach(
      yield* ask(() => type.getTypes()),
      (part) => Effect.gen(() => effectPipeFlags({ checker, type: part, seen: nextSeen })),
      { concurrency: "unbounded" },
    );
    return mergeFlags(parts);
  }
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* effectPipeFlags({ checker, type: maybeConstraint.value, seen: nextSeen }) : NONE;
  }
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.exists(maybeSymbol, (symbol) => symbol.name === "Pipeable" && isEffects(symbol))) {
    return { hasEffectType: false, hasPipeable: true };
  }
  const isOwnEffectType = Option.exists(
    maybeSymbol,
    (symbol) => isEffects(symbol) && (symbol.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) === 0,
  );
  const bases = yield* Effect.forEach(
    yield* baseTypesOf({ checker, type }),
    (base) => Effect.gen(() => effectPipeFlags({ checker, type: base, seen: nextSeen })),
    { concurrency: "unbounded" },
  );
  return mergeFlags([{ hasEffectType: isOwnEffectType, hasPipeable: false }, ...bases]);
}

function* isEffectPipeReceiver(input: { readonly checker: Checker; readonly type: Type }): EffectGen<boolean, string> {
  return isMatch(yield* effectPipeFlags({ ...input, seen: new Set() }));
}

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  const sites = pipeCallSitesIn(file.source);
  if (sites.length === 0) return [];
  const { checker } = file;
  const receiverTypes = yield* ask(() => checker.getTypeAtLocation(sites.map(({ receiver }) => receiver)));
  const matched = yield* answerPerType(receiverTypes, (type) => Effect.gen(() => isEffectPipeReceiver({ checker, type })));
  return Arr.zip(sites, matched)
    .filter(([, isEffectPipe]) => isEffectPipe)
    .map(([site]) => findingAt({ rule: RULE, file, node: site.reportNode, message: MESSAGE }));
}

/** Method-style `.pipe(...)` chains on Effect values, which should use `pipe(...)` or `Function.pipe(...)`. */
export class NoEffectPipeMethod implements TypedRule {
  readonly name = RULE;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}
