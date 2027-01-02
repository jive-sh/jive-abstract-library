import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { type Expression, type ForOfStatement, type Node, type PropertyAccessExpression, type SourceFile, SyntaxKind } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import type { Checker, Type, Symbol as TypeSymbol } from "typescript7/async";
import { PACKAGE_JSON_FILE } from "../../common/constants";
import { readManifestFile } from "../package/manifest-file";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt, isNode } from "./typed-rule";

/**
 * Rules for Convex database queries, for a package that declares `convex`:
 * - `no-convex-full-table-scan`: bans `db.query(...)` without `.withIndex(...)` or `.withSearchIndex(...)`,
 *   `.fullTableScan()`, implicit widening of `QueryInitializer` to `Query`/`OrderedQuery`/`AsyncIterable`, and
 *   `.filter(...)` over an unbounded system index (`by_creation_time` / `by_id`).
 * - `no-convex-unbounded-read`: bans `.collect()` and `for await (... of query)` over Convex database queries.
 *
 * A query's type is identified from Convex's own declarations (`QueryInitializer`, `Query`, `OrderedQuery`), so
 * non-Convex `.collect()` methods (for example on Effect streams) and non-Convex `for await` loops are never flagged.
 * They run on the TypeScript 7.1 program the other type-aware rules build. A test reads a whole table of its own test
 * database on purpose, so test files are left out.
 */

type ConvexScanRule = "no-convex-full-table-scan" | "no-convex-unbounded-read";

const CONVEX_SOURCE = /[\\/]convex[\\/](?:dist|src)[\\/]/;
/** A test file, by the names the shared lint settings give one. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** Methods on Convex `QueryInitializer` that trigger a full-table scan when called without `.withIndex(...)` or `.withSearchIndex(...)`. */
const UNINDEXED_SCAN_METHODS: ReadonlyArray<string> = ["order", "filter", "collect", "take", "first", "unique", "paginate"];
const INSPECTED_METHODS: ReadonlySet<string> = new Set(["fullTableScan", ...UNINDEXED_SCAN_METHODS]);

/** Built-in Convex indexes whose unbounded scan reads every document in the table. */
const SYSTEM_INDEXES: ReadonlySet<string> = new Set(["by_creation_time", "by_id"]);

type ConvexQueryKind = "initializer" | "query" | "none";

const isConvexSymbol = (symbol: TypeSymbol): boolean => symbol.declarations.some(({ path }) => CONVEX_SOURCE.test(path));

const mergeKind = (kinds: ReadonlyArray<ConvexQueryKind>): ConvexQueryKind => {
  if (kinds.includes("initializer")) return "initializer";
  if (kinds.includes("query")) return "query";
  return "none";
};

function* baseTypesOf(input: { readonly checker: Checker; readonly type: Type }): EffectGen<ReadonlyArray<Type>, string> {
  const { checker, type } = input;
  if (type.isClassOrInterface()) return yield* ask(() => checker.getBaseTypes(type));
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.isNone(maybeSymbol)) return [];
  const declared = yield* ask(() => checker.getDeclaredTypeOfSymbol(maybeSymbol.value));
  return declared.isClassOrInterface() ? yield* ask(() => checker.getBaseTypes(declared)) : [];
}

/** Whether `type` is a Convex `QueryInitializer`, an indexed/ordered `Query`/`OrderedQuery`, or not a Convex query. */
function* convexQueryKind(input: { readonly checker: Checker; readonly type: Type; readonly seen: ReadonlySet<number> }): EffectGen<ConvexQueryKind, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return "none";
  const nextSeen = new Set([...seen, type.id]);
  const kindsOf = (types: ReadonlyArray<Type>) =>
    Effect.map(
      Effect.forEach(types, (part) => Effect.gen(() => convexQueryKind({ checker, type: part, seen: nextSeen }))),
      mergeKind,
    );
  if (type.isUnionType() || type.isIntersectionType()) return yield* kindsOf(yield* ask(() => type.getTypes()));
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* convexQueryKind({ checker, type: maybeConstraint.value, seen: nextSeen }) : "none";
  }
  const maybeSymbol = Option.filter(Option.fromUndefinedOr(yield* ask(() => type.getSymbol())), isConvexSymbol);
  if (Option.exists(maybeSymbol, (symbol) => symbol.name === "QueryInitializer")) return "initializer";
  if (Option.exists(maybeSymbol, (symbol) => symbol.name === "Query" || symbol.name === "OrderedQuery")) return "query";
  const bases = yield* baseTypesOf({ checker, type });
  return bases.length > 0 ? yield* kindsOf(bases) : "none";
}

/** Whether `type` is `AsyncIterable` (or extends/unions it). */
function* isAsyncIterableType(input: { readonly checker: Checker; readonly type: Type; readonly seen: ReadonlySet<number> }): EffectGen<boolean, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return false;
  const nextSeen = new Set([...seen, type.id]);
  const anyOf = (types: ReadonlyArray<Type>) =>
    Effect.map(
      Effect.forEach(types, (part) => Effect.gen(() => isAsyncIterableType({ checker, type: part, seen: nextSeen }))),
      (answers) => answers.some((answer) => answer),
    );
  if (type.isUnionType() || type.isIntersectionType()) return yield* anyOf(yield* ask(() => type.getTypes()));
  if (Option.exists(Option.fromUndefinedOr(yield* ask(() => type.getSymbol())), (symbol) => symbol.name === "AsyncIterable")) return true;
  return yield* anyOf(yield* baseTypesOf({ checker, type }));
}

const unwrapParens = (expr: Expression): Expression => (is.isParenthesizedExpression(expr) ? unwrapParens(expr.expression) : expr);

/** If `expr` is a call chain originating from `.withIndex("by_creation_time")` or `.withIndex("by_id")` with no range callback, returns that index name. */
function unboundedSystemIndexName(expr: Expression): Option.Option<string> {
  const inner = unwrapParens(expr);
  if (!is.isCallExpression(inner) || !is.isPropertyAccessExpression(inner.expression)) return Option.none();
  const method = inner.expression.name.text;
  if (method === "withIndex") {
    if (inner.arguments.length !== 1) return Option.none();
    return Option.flatMap(Arr.head(inner.arguments), (arg) =>
      is.isStringLiteral(arg) && SYSTEM_INDEXES.has(arg.text) ? Option.some(arg.text) : Option.none(),
    );
  }
  if (method === "order" || method === "filter") {
    return unboundedSystemIndexName(inner.expression.expression);
  }
  return Option.none();
}

/** Whether `expr` is itself a `.filter(...)` call on another expression, used to avoid duplicate full-table scan findings along one chain. */
function filterReceiver(expr: Expression): Option.Option<Expression> {
  const inner = unwrapParens(expr);
  if (is.isCallExpression(inner) && is.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
    return Option.some(inner.expression.expression);
  }
  return Option.none();
}

/** Where a query can be handed to something that expects another type, so that TypeScript widens it. */
const isWideningCandidate = (node: Expression): boolean => {
  if (!is.isCallExpression(node) && !is.isIdentifier(node) && !is.isPropertyAccessExpression(node)) return false;
  const { parent } = node;
  if (is.isVariableDeclaration(parent)) return Option.isSome(Option.fromUndefinedOr(parent.type)) && isNode(Option.fromUndefinedOr(parent.initializer), node);
  if (is.isReturnStatement(parent)) return isNode(Option.fromUndefinedOr(parent.expression), node);
  if (is.isArrowFunction(parent)) return !is.isBlock(parent.body) && parent.body === node;
  if (is.isCallExpression(parent)) return parent.arguments.some((arg) => arg === node);
  if (is.isBinaryExpression(parent)) return parent.operatorToken.kind === SyntaxKind.EqualsToken && parent.right === node;
  if (is.isPropertyAssignment(parent)) return parent.initializer === node;
  return false;
};

interface MethodCallSite {
  readonly access: PropertyAccessExpression;
  readonly method: string;
  readonly receiver: Expression;
}

/** The places in a file whose types decide a finding. */
interface Places {
  readonly methodCalls: ReadonlyArray<MethodCallSite>;
  readonly forAwaits: ReadonlyArray<ForOfStatement>;
  readonly wideningSites: ReadonlyArray<Expression>;
}

function placesIn(source: SourceFile): Places {
  const methodCalls: Array<MethodCallSite> = [];
  const forAwaits: Array<ForOfStatement> = [];
  const wideningSites: Array<Expression> = [];
  const visit = (node: Node): void => {
    if (is.isTypeNode(node)) return;
    if (is.isCallExpression(node) && is.isPropertyAccessExpression(node.expression) && INSPECTED_METHODS.has(node.expression.name.text)) {
      methodCalls.push({ access: node.expression, method: node.expression.name.text, receiver: node.expression.expression });
    }
    if (is.isForOfStatement(node) && Option.isSome(Option.fromUndefinedOr(node.awaitModifier))) forAwaits.push(node);
    if (is.isExpression(node) && isWideningCandidate(node)) wideningSites.push(node);
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return { methodCalls, forAwaits, wideningSites };
}

const FULL_TABLE = "no-convex-full-table-scan";
const UNBOUNDED = "no-convex-unbounded-read";

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  if (TEST_FILE.test(file.path)) return [];
  const { methodCalls, forAwaits, wideningSites } = placesIn(file.source);
  if (methodCalls.length === 0 && forAwaits.length === 0 && wideningSites.length === 0) return [];
  const { checker } = file;
  const kindsAt = (nodes: ReadonlyArray<Node>): Effect.Effect<ReadonlyArray<ConvexQueryKind>, string> =>
    nodes.length === 0
      ? Effect.succeed([])
      : Effect.flatMap(
          ask(() => checker.getTypeAtLocation(nodes)),
          (types) => answerPerType(types, (type) => Effect.gen(() => convexQueryKind({ checker, type, seen: new Set() }))),
        );
  const isChainedFilterOnInitializer = (expr: Expression): Effect.Effect<boolean, string> =>
    Option.match(filterReceiver(expr), {
      onNone: () => Effect.succeed(false),
      onSome: (innerReceiver) => Effect.map(kindsAt([innerReceiver]), (kinds) => kinds.includes("initializer")),
    });
  const at = (input: { readonly rule: ConvexScanRule; readonly node: Node; readonly message: string }): Finding => findingAt({ ...input, file });

  const findings: Array<Finding> = [];
  const receiverKinds = yield* kindsAt(methodCalls.map(({ receiver }) => receiver));
  for (const [{ access, method, receiver }, receiverKind] of Arr.zip(methodCalls, receiverKinds)) {
    if (method === "fullTableScan" && receiverKind === "initializer") {
      findings.push(
        at({
          rule: FULL_TABLE,
          node: access.name,
          message: "Full-table scan is banned: query through .withIndex(...) or .withSearchIndex(...) instead of .fullTableScan().",
        }),
      );
      continue;
    }
    if (UNINDEXED_SCAN_METHODS.includes(method) && receiverKind === "initializer" && !(yield* isChainedFilterOnInitializer(receiver))) {
      findings.push(
        at({
          rule: FULL_TABLE,
          node: access.name,
          message: `Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) before .${method}(...).`,
        }),
      );
    }
    if (method === "filter" && receiverKind === "query") {
      for (const systemIndex of Option.toArray(unboundedSystemIndexName(receiver))) {
        findings.push(
          at({
            rule: FULL_TABLE,
            node: access.name,
            message: `Full-table scan is banned: filtering over an unbounded ${systemIndex} index scans the full table; add an index for the filtered field and pass a range to .withIndex(...).`,
          }),
        );
      }
    }
    if (method === "collect" && receiverKind !== "none") {
      findings.push(
        at({
          rule: UNBOUNDED,
          node: access.name,
          message: "Unbounded Convex read is banned: use .take(n), .paginate(...), .first(), or .unique() instead of .collect().",
        }),
      );
    }
  }

  const loopKinds = yield* kindsAt(forAwaits.map(({ expression }) => expression));
  for (const [loop, exprKind] of Arr.zip(forAwaits, loopKinds)) {
    if (exprKind === "initializer" && !(yield* isChainedFilterOnInitializer(loop.expression))) {
      findings.push(
        at({
          rule: FULL_TABLE,
          node: loop.expression,
          message: "Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) on this Convex query.",
        }),
      );
    }
    if (exprKind !== "none") {
      findings.push(
        at({
          rule: UNBOUNDED,
          node: loop.expression,
          message: "Unbounded Convex async iteration is banned: use .take(n), .paginate(...), .first(), or .unique() instead of for await over a Convex query.",
        }),
      );
    }
  }

  const wideningKinds = yield* kindsAt(wideningSites);
  for (const [expr, kind] of Arr.zip(wideningSites, wideningKinds)) {
    if (kind !== "initializer" || (yield* isChainedFilterOnInitializer(expr))) continue;
    const maybeExpected = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(expr)));
    if (Option.isNone(maybeExpected)) continue;
    const expectedKind = yield* convexQueryKind({ checker, type: maybeExpected.value, seen: new Set() });
    if (expectedKind === "initializer") continue;
    if (expectedKind === "query" || (yield* isAsyncIterableType({ checker, type: maybeExpected.value, seen: new Set() }))) {
      findings.push(
        at({
          rule: FULL_TABLE,
          node: expr,
          message: "Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) before passing or returning this Convex query.",
        }),
      );
    }
  }

  return findings;
}

/** Both Convex query rules, on one file at a time of the program the type-aware rules build. */
export class ConvexQueries implements TypedRule {
  readonly name = "convex-queries";

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}

const Dependencies = Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown));
const Manifest = Schema.Struct({
  dependencies: Dependencies,
  devDependencies: Dependencies,
  peerDependencies: Dependencies,
  optionalDependencies: Dependencies,
});

/**
 * Whether the package's package.json declares `convex`, in any of its dependencies: only then can it have Convex queries. A
 * folder without a package.json, which `jive-library lint` may be run in, declares nothing.
 */
export function* declaresConvex(rootDir: string): EffectGen<boolean, string, FileSystem.FileSystem> {
  const path = resolve(rootDir, PACKAGE_JSON_FILE);
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* pipe(
    fs.exists(path),
    Effect.mapError((e) => `Can't tell whether ${path} is there: ${e.message}`),
  );
  if (!exists) return false;
  const manifest = yield* pipe(
    Schema.decodeUnknownEffect(Manifest)(yield* readManifestFile(path)),
    Effect.mapError((e) => `${path} can't be read: ${e.message}`),
  );
  return [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies, manifest.optionalDependencies].some((maybeDeclared) =>
    Option.exists(maybeDeclared, (declared) => Object.hasOwn(declared, "convex")),
  );
}
