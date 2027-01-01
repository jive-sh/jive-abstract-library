import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import * as ts from "typescript";
import { PACKAGE_JSON_FILE } from "../../common/constants";
import { readManifestFile } from "../../common/manifest-file";
import { parseTsconfig } from "../../common/typescript";
import { type PackageFiles, findTsconfigs } from "./package-files";
import type { Finding } from "./typed-rule";

/**
 * Rules for Convex database queries, for a package that declares `convex`:
 * - `no-convex-full-table-scan`: bans `db.query(...)` without `.withIndex(...)` or `.withSearchIndex(...)`,
 *   `.fullTableScan()`, implicit widening of `QueryInitializer` to `Query`/`OrderedQuery`/`AsyncIterable`, and
 *   `.filter(...)` over an unbounded system index (`by_creation_time` / `by_id`).
 * - `no-convex-unbounded-read`: bans `.collect()` and `for await (... of query)` over Convex database queries.
 *
 * A query's type is identified from Convex's own declarations (`QueryInitializer`, `Query`, `OrderedQuery`), so
 * non-Convex `.collect()` methods (for example on Effect streams) and non-Convex `for await` loops are never flagged.
 * They run on TypeScript 5.9's API, as they did in jive-abstract-backend-convex, where they were first written.
 */

type ConvexScanRule = "no-convex-full-table-scan" | "no-convex-unbounded-read";

const CONVEX_SOURCE = /[\\/]convex[\\/](?:dist|src)[\\/]/;

/** Methods on Convex `QueryInitializer` that trigger a full-table scan when called without `.withIndex(...)` or `.withSearchIndex(...)`. */
const UNINDEXED_SCAN_METHODS: ReadonlyArray<string> = ["order", "filter", "collect", "take", "first", "unique", "paginate"];
const INSPECTED_METHODS: ReadonlySet<string> = new Set(["fullTableScan", ...UNINDEXED_SCAN_METHODS]);

/** Built-in Convex indexes whose unbounded scan reads every document in the table. */
const SYSTEM_INDEXES: ReadonlySet<string> = new Set(["by_creation_time", "by_id"]);

type ConvexQueryKind = "initializer" | "query" | "none";

const isConvexSymbol = (symbol: ts.Symbol): boolean =>
  Option.exists(Option.fromUndefinedOr(symbol.getDeclarations()), (decls) => decls.some((decl) => CONVEX_SOURCE.test(decl.getSourceFile().fileName)));

const mergeKind = (kinds: ReadonlyArray<ConvexQueryKind>): ConvexQueryKind => {
  if (kinds.includes("initializer")) return "initializer";
  if (kinds.includes("query")) return "query";
  return "none";
};

const baseTypesOf = (checker: ts.TypeChecker, type: ts.Type): ReadonlyArray<ts.BaseType> => {
  if (type.isClassOrInterface()) return checker.getBaseTypes(type);
  const maybeSymbol = Option.fromUndefinedOr(type.getSymbol());
  if (Option.isNone(maybeSymbol)) return [];
  const declared = checker.getDeclaredTypeOfSymbol(maybeSymbol.value);
  return declared.isClassOrInterface() ? checker.getBaseTypes(declared) : [];
};

/** Whether `type` is a Convex `QueryInitializer`, an indexed/ordered `Query`/`OrderedQuery`, or not a Convex query. */
function convexQueryKind(checker: ts.TypeChecker, type: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): ConvexQueryKind {
  if (seen.has(type)) return "none";
  const nextSeen = new Set(seen);
  nextSeen.add(type);
  if (type.isUnionOrIntersection()) {
    return mergeKind(type.types.map((part) => convexQueryKind(checker, part, nextSeen)));
  }
  if ((type.flags & ts.TypeFlags.TypeParameter) !== 0) {
    const maybeConstraint = Option.fromUndefinedOr(checker.getBaseConstraintOfType(type));
    return Option.isSome(maybeConstraint) ? convexQueryKind(checker, maybeConstraint.value, nextSeen) : "none";
  }
  const maybeSymbol = Option.fromUndefinedOr(type.getSymbol());
  if (Option.isSome(maybeSymbol) && isConvexSymbol(maybeSymbol.value)) {
    if (maybeSymbol.value.name === "QueryInitializer") return "initializer";
    if (maybeSymbol.value.name === "Query" || maybeSymbol.value.name === "OrderedQuery") return "query";
  }
  const bases = baseTypesOf(checker, type);
  if (bases.length > 0) {
    return mergeKind(bases.map((base) => convexQueryKind(checker, base, nextSeen)));
  }
  return "none";
}

/** Whether `type` is `AsyncIterable` (or extends/unions it). */
function isAsyncIterableType(checker: ts.TypeChecker, type: ts.Type, seen: ReadonlySet<ts.Type> = new Set()): boolean {
  if (seen.has(type)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(type);
  if (type.isUnionOrIntersection()) {
    return type.types.some((part) => isAsyncIterableType(checker, part, nextSeen));
  }
  const maybeSymbol = Option.fromUndefinedOr(type.getSymbol());
  if (Option.exists(maybeSymbol, (symbol) => symbol.name === "AsyncIterable")) return true;
  return baseTypesOf(checker, type).some((base) => isAsyncIterableType(checker, base, nextSeen));
}

const unwrapParens = (expr: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(expr) ? unwrapParens(expr.expression) : expr);

/** If `expr` is a call chain originating from `.withIndex("by_creation_time")` or `.withIndex("by_id")` with no range callback, returns that index name. */
function unboundedSystemIndexName(expr: ts.Expression): Option.Option<string> {
  const inner = unwrapParens(expr);
  if (!ts.isCallExpression(inner) || !ts.isPropertyAccessExpression(inner.expression)) return Option.none();
  const method = inner.expression.name.text;
  if (method === "withIndex") {
    if (inner.arguments.length !== 1) return Option.none();
    const maybeFirst = Arr.head(inner.arguments);
    if (Option.exists(maybeFirst, (arg) => ts.isStringLiteral(arg) && SYSTEM_INDEXES.has(arg.text))) {
      return Option.flatMap(maybeFirst, (arg) => (ts.isStringLiteral(arg) ? Option.some(arg.text) : Option.none()));
    }
    return Option.none();
  }
  if (method === "order" || method === "filter") {
    return unboundedSystemIndexName(inner.expression.expression);
  }
  return Option.none();
}

/** Whether `expr` is itself a `.filter(...)` call on another expression, used to avoid duplicate full-table scan findings along one chain. */
function filterReceiver(expr: ts.Expression): Option.Option<ts.Expression> {
  const inner = unwrapParens(expr);
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
    return Option.some(inner.expression.expression);
  }
  return Option.none();
}

const isNode = (maybePart: Option.Option<ts.Node>, node: ts.Node): boolean => Option.exists(maybePart, (part) => part === node);

const isWideningCandidate = (node: ts.Expression): boolean => {
  if (!ts.isCallExpression(node) && !ts.isIdentifier(node) && !ts.isPropertyAccessExpression(node)) return false;
  const { parent } = node;
  if (ts.isVariableDeclaration(parent)) return Option.isSome(Option.fromUndefinedOr(parent.type)) && isNode(Option.fromUndefinedOr(parent.initializer), node);
  if (ts.isReturnStatement(parent)) return isNode(Option.fromUndefinedOr(parent.expression), node);
  if (ts.isArrowFunction(parent)) return !ts.isBlock(parent.body) && parent.body === node;
  if (ts.isCallExpression(parent)) return parent.arguments.some((arg) => arg === node);
  if (ts.isBinaryExpression(parent)) return parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === node;
  if (ts.isPropertyAssignment(parent)) return parent.initializer === node;
  return false;
};

interface MethodCallSite {
  readonly access: ts.PropertyAccessExpression;
  readonly method: string;
  readonly receiver: ts.Expression;
}

function findingAt(input: {
  readonly rule: ConvexScanRule;
  readonly path: string;
  readonly source: ts.SourceFile;
  readonly node: ts.Node;
  readonly message: string;
}): Finding {
  const { rule, path, source, node, message } = input;
  const start = node.getStart(source);
  const { line, character } = source.getLineAndCharacterOfPosition(start);
  const lineText = source.text.slice(start - character).replace(/[\r\n\u2028\u2029][^]*$/, "");
  return {
    rule,
    path,
    line: line + 1,
    column: character + 1,
    lineText,
    message,
  };
}

function checkSourceFile(input: { readonly path: string; readonly source: ts.SourceFile; readonly checker: ts.TypeChecker }): ReadonlyArray<Finding> {
  const { path, source, checker } = input;
  const methodCalls: Array<MethodCallSite> = [];
  const forAwaits: Array<ts.ForOfStatement> = [];
  const wideningSites: Array<ts.Expression> = [];

  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && INSPECTED_METHODS.has(node.expression.name.text)) {
      methodCalls.push({
        access: node.expression,
        method: node.expression.name.text,
        receiver: node.expression.expression,
      });
    }
    if (ts.isForOfStatement(node) && Option.isSome(Option.fromUndefinedOr(node.awaitModifier))) {
      forAwaits.push(node);
    }
    if (ts.isExpression(node) && isWideningCandidate(node)) {
      wideningSites.push(node);
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(source, visit);

  if (methodCalls.length === 0 && forAwaits.length === 0 && wideningSites.length === 0) return [];

  const kindCache = new Map<ts.Type, ConvexQueryKind>();
  const kindOfType = (type: ts.Type): ConvexQueryKind => {
    const maybeCached = Option.fromUndefinedOr(kindCache.get(type));
    if (Option.isSome(maybeCached)) return maybeCached.value;
    const computed = convexQueryKind(checker, type);
    kindCache.set(type, computed);
    return computed;
  };
  const kindOfNode = (node: ts.Node): ConvexQueryKind => kindOfType(checker.getTypeAtLocation(node));
  const isChainedFilterOnInitializer = (expr: ts.Expression): boolean =>
    Option.exists(filterReceiver(expr), (innerReceiver) => kindOfNode(innerReceiver) === "initializer");

  const findings: Array<Finding> = [];

  for (const { access, method, receiver } of methodCalls) {
    const receiverKind = kindOfNode(receiver);
    if (method === "fullTableScan" && receiverKind === "initializer") {
      findings.push(
        findingAt({
          rule: "no-convex-full-table-scan",
          path,
          source,
          node: access.name,
          message: "Full-table scan is banned: query through .withIndex(...) or .withSearchIndex(...) instead of .fullTableScan().",
        }),
      );
      continue;
    }
    if (UNINDEXED_SCAN_METHODS.includes(method) && receiverKind === "initializer") {
      if (!isChainedFilterOnInitializer(receiver)) {
        findings.push(
          findingAt({
            rule: "no-convex-full-table-scan",
            path,
            source,
            node: access.name,
            message: `Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) before .${method}(...).`,
          }),
        );
      }
    }
    if (method === "filter" && receiverKind === "query") {
      const maybeSystemIndex = unboundedSystemIndexName(receiver);
      if (Option.isSome(maybeSystemIndex)) {
        findings.push(
          findingAt({
            rule: "no-convex-full-table-scan",
            path,
            source,
            node: access.name,
            message: `Full-table scan is banned: filtering over an unbounded ${maybeSystemIndex.value} index scans the full table; add an index for the filtered field and pass a range to .withIndex(...).`,
          }),
        );
      }
    }
    if (method === "collect" && receiverKind !== "none") {
      findings.push(
        findingAt({
          rule: "no-convex-unbounded-read",
          path,
          source,
          node: access.name,
          message: "Unbounded Convex read is banned: use .take(n), .paginate(...), .first(), or .unique() instead of .collect().",
        }),
      );
    }
  }

  for (const loop of forAwaits) {
    const exprKind = kindOfNode(loop.expression);
    if (exprKind === "initializer" && !isChainedFilterOnInitializer(loop.expression)) {
      findings.push(
        findingAt({
          rule: "no-convex-full-table-scan",
          path,
          source,
          node: loop.expression,
          message: "Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) on this Convex query.",
        }),
      );
    }
    if (exprKind !== "none") {
      findings.push(
        findingAt({
          rule: "no-convex-unbounded-read",
          path,
          source,
          node: loop.expression,
          message: "Unbounded Convex async iteration is banned: use .take(n), .paginate(...), .first(), or .unique() instead of for await over a Convex query.",
        }),
      );
    }
  }

  for (const expr of wideningSites) {
    if (kindOfNode(expr) !== "initializer" || isChainedFilterOnInitializer(expr)) continue;
    const maybeExpected = Option.fromUndefinedOr(checker.getContextualType(expr));
    if (Option.isNone(maybeExpected)) continue;
    const expectedKind = kindOfType(maybeExpected.value);
    if (expectedKind === "initializer") continue;
    if (expectedKind === "query" || isAsyncIterableType(checker, maybeExpected.value)) {
      findings.push(
        findingAt({
          rule: "no-convex-full-table-scan",
          path,
          source,
          node: expr,
          message: "Full-table scan is banned: call .withIndex(...) or .withSearchIndex(...) before passing or returning this Convex query.",
        }),
      );
    }
  }

  return findings;
}

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Without a tsconfig.json: what reads a Convex query's types. */
const DEFAULT_COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strictNullChecks: true,
  noEmit: true,
  skipLibCheck: true,
};

/**
 * Every full-table scan and unbounded read in `files`, each file with the options of the tsconfig.json nearest to it, as the
 * type-aware rules have them.
 */
export function* findConvexScanProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem> {
  const { rootDir } = input;
  const files = input.files.filter((file) => !DECLARATION_FILE.test(file));
  const perFile = yield* findTsconfigs({ rootDir, files });
  const groups = Arr.groupBy(perFile, ({ maybeTsconfig }) => Option.getOrElse(maybeTsconfig, () => ""));
  const findings: Array<Finding> = [];
  for (const [tsconfig, group] of Object.entries(groups)) {
    const options = tsconfig === "" ? DEFAULT_COMPILER_OPTIONS : (yield* parseTsconfig({ path: tsconfig, extendedConfigCache: new Map() })).options;
    const program = ts.createProgram(
      group.map(({ file }) => resolve(rootDir, file)),
      { ...options, strictNullChecks: true, noEmit: true, skipLibCheck: true },
    );
    const checker = program.getTypeChecker();
    for (const { file } of group) {
      const maybeSource = Option.fromUndefinedOr(program.getSourceFile(resolve(rootDir, file)));
      if (Option.isSome(maybeSource)) findings.push(...checkSourceFile({ path: file, source: maybeSource.value, checker }));
    }
  }
  return findings.toSorted((a, b) => (a.path === b.path ? a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule) : a.path < b.path ? -1 : 1));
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
