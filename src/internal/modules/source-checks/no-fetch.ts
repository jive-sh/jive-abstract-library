import { Array as Arr, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import {
  type ArrowFunction,
  type CallExpression,
  type ElementAccessExpression,
  type Expression,
  type FunctionDeclaration,
  type FunctionExpression,
  type Identifier,
  type MethodDeclaration,
  type Node,
  type PropertyAccessExpression,
  type SourceFile,
  SyntaxKind,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type Signature, SymbolFlags, type Type, type Symbol as TypeSymbol, TypeFlags, isTypeReference } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt, hasPart, isNode, partsOf } from "./typed-rule";

/*
 * Bans direct calls to global `fetch` (and `globalThis.fetch`, `window.fetch`, `self.fetch`) in TypeScript so package code
 * calls HTTP through Effect's `HttpClient`, while letting a package give a custom `fetch` wrapper to an external library
 * that requires one (such as Convex's `ConvexHttpClient`).
 *
 * A call to global `fetch(...)` is allowed only inside:
 * - a `fetch` wrapper function whose signature matches `typeof fetch` (`(...request: Parameters<typeof fetch>) => Promise<Response>`
 *   or `(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>`), or
 * - a `fetch` helper function taking `Parameters<typeof fetch>` (directly or as a property of an object parameter) and
 *   returning `Promise<Response>` (such as `fetchWithin({ limitMs, request })`).
 *
 * To keep wrappers from becoming a general `fetch` bypass, calling any such wrapper or helper outside a `fetch` wrapper
 * (directly, through `.call` / `.apply` / `.bind`, or through `Reflect.apply`) is refused, and passing or assigning one
 * where a narrower non-`fetch` callable type is expected (such as `Promise.then(wrapper)` or `pipe(url, wrapper)`) is
 * refused too. Test files (`*.test.*`, `*.spec.*`) and test-only folders (`test`, `e2e`) are exempt.
 */

const RULE = "no-fetch";
const HTTP = "Call HTTP through Effect's HttpClient, from effect/http.";
const GLOBAL_FETCH_MESSAGE =
  `${HTTP} To pass a custom fetch to a library that requires one, call fetch inside a function whose parameters` +
  " are typed Parameters<typeof fetch> and that returns Promise<Response>.";
const DIRECT_WRAPPER_CALL_MESSAGE = `${HTTP} A fetch wrapper is only for passing to a library that requires one, not for calling directly.`;
const NARROWED_WRAPPER_MESSAGE = `${HTTP} A fetch wrapper can only be passed where a fetch-shaped function is expected.`;

/** Test files and test-only folders, matching the exemptions in bunfig.toml. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const TEST_FOLDER = /(?:^|\/)(?:test|e2e)\//;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

const GLOBAL_OBJECTS: ReadonlySet<string> = new Set(["globalThis", "window", "self"]);
const INDIRECT_CALL_METHODS: ReadonlySet<string> = new Set(["call", "apply", "bind"]);

type FetchSignatureKind = "wrapper" | "helper" | "none";
type FunctionNode = ArrowFunction | FunctionExpression | FunctionDeclaration | MethodDeclaration;

interface FetchShape {
  readonly inputType: Type;
  readonly initNonNull: Type;
}

interface FetchEnv {
  readonly globalSymbol: TypeSymbol;
  readonly shapes: ReadonlyArray<FetchShape>;
}

const isAmbientSymbol = (symbol: TypeSymbol): boolean => symbol.declarations.length > 0 && symbol.declarations.every(({ path }) => DECLARATION_FILE.test(path));

const isGlobalObjectSymbol = (maybeSymbol: Option.Option<TypeSymbol>): boolean =>
  Option.match(maybeSymbol, {
    onNone: () => true,
    onSome: (symbol) => (symbol.flags & SymbolFlags.Alias) === 0 && (symbol.declarations.length === 0 || isAmbientSymbol(symbol)),
  });

const isFunctionNode = (node: Node): node is FunctionNode =>
  is.isArrowFunction(node) || is.isFunctionExpression(node) || is.isFunctionDeclaration(node) || is.isMethodDeclaration(node);

const unwrapParens = (node: Expression): Expression => (is.isParenthesizedExpression(node) ? unwrapParens(node.expression) : node);

function isCalleeOfCall(node: Node): boolean {
  let current: Node = node;
  while (is.isParenthesizedExpression(current.parent)) current = current.parent;
  return is.isCallExpression(current.parent) && current.parent.expression === current;
}

function enclosingCall(node: Node): Option.Option<CallExpression> {
  let current: Node = node;
  while (is.isParenthesizedExpression(current.parent)) current = current.parent;
  return is.isCallExpression(current.parent) && current.parent.expression === current ? Option.some(current.parent) : Option.none();
}

/** Whether an identifier is read for its value here, rather than naming a declaration or property. */
function isReadIdentifier(node: Identifier): boolean {
  const { parent } = node;
  if (is.isPropertyAccessExpression(parent)) return parent.expression === node;
  if (is.isShorthandPropertyAssignment(parent)) return true;
  if (is.isExportSpecifier(parent)) {
    return Option.match(Option.fromUndefinedOr(parent.propertyName), {
      onNone: () => parent.name === node,
      onSome: (property) => property === node,
    });
  }
  if (
    is.isPropertyAssignment(parent) ||
    is.isVariableDeclaration(parent) ||
    is.isParameterDeclaration(parent) ||
    is.isPropertyDeclaration(parent) ||
    is.isEnumMember(parent)
  ) {
    return isNode(Option.fromUndefinedOr(parent.initializer), node);
  }
  if (is.isBindingElement(parent)) return isNode(Option.fromUndefinedOr(parent.initializer), node);
  if ("name" in parent && parent.name === node) return false;
  return (
    is.isExpression(parent) ||
    is.isStatement(parent) ||
    is.isTemplateSpan(parent) ||
    is.isSpreadAssignment(parent) ||
    is.isComputedPropertyName(parent) ||
    is.isCaseClause(parent) ||
    is.isJsxExpression(parent) ||
    is.isExportAssignment(parent)
  );
}

/** Whether `node` is an expression handed to a position that may impose a narrower callable contextual type. */
function isNarrowingCandidate(node: Expression): boolean {
  const { parent } = node;
  if (is.isVariableDeclaration(parent)) return Option.isSome(Option.fromUndefinedOr(parent.type)) && isNode(Option.fromUndefinedOr(parent.initializer), node);
  if (is.isReturnStatement(parent)) return isNode(Option.fromUndefinedOr(parent.expression), node);
  if (is.isArrowFunction(parent)) return !is.isBlock(parent.body) && parent.body === node;
  if (is.isCallExpression(parent)) return parent.arguments.some((arg) => arg === node);
  if (is.isNewExpression(parent)) return Option.exists(Option.fromUndefinedOr(parent.arguments), (args) => args.some((arg) => arg === node));
  if (is.isBinaryExpression(parent)) return parent.operatorToken.kind === SyntaxKind.EqualsToken && parent.right === node;
  if (is.isPropertyAssignment(parent)) return parent.initializer === node;
  if (is.isSatisfiesExpression(parent)) return parent.expression === node;
  return false;
}

interface GlobalObjectFetch {
  readonly node: PropertyAccessExpression | ElementAccessExpression;
  readonly object: Identifier;
}

interface GlobalDestructuredFetch {
  readonly node: Node;
  readonly object: Identifier;
}

interface IndirectCall {
  readonly call: CallExpression;
  readonly target: Expression;
}

interface NarrowingSite {
  readonly node: Node;
  readonly typed: Node;
  readonly expected: Expression;
}

interface Places {
  readonly globalObjectFetches: ReadonlyArray<GlobalObjectFetch>;
  readonly globalDestructuredFetches: ReadonlyArray<GlobalDestructuredFetch>;
  readonly bareFetchReads: ReadonlyArray<Identifier>;
  readonly calls: ReadonlyArray<CallExpression>;
  readonly indirectCalls: ReadonlyArray<IndirectCall>;
  readonly narrowingSites: ReadonlyArray<NarrowingSite>;
}

function placesIn(source: SourceFile): Places {
  const globalObjectFetches: Array<GlobalObjectFetch> = [];
  const globalDestructuredFetches: Array<GlobalDestructuredFetch> = [];
  const bareFetchReads: Array<Identifier> = [];
  const calls: Array<CallExpression> = [];
  const indirectCalls: Array<IndirectCall> = [];
  const narrowingSites: Array<NarrowingSite> = [];

  const visit = (node: Node): void => {
    if (is.isTypeNode(node) && !is.isExpressionWithTypeArguments(node)) return;

    if (is.isPropertyAccessExpression(node) && node.name.text === "fetch" && is.isIdentifier(node.expression) && GLOBAL_OBJECTS.has(node.expression.text)) {
      globalObjectFetches.push({ node, object: node.expression });
    } else if (
      is.isElementAccessExpression(node) &&
      is.isIdentifier(node.expression) &&
      GLOBAL_OBJECTS.has(node.expression.text) &&
      is.isStringLiteral(node.argumentExpression) &&
      node.argumentExpression.text === "fetch"
    ) {
      globalObjectFetches.push({ node, object: node.expression });
    }

    if (is.isVariableDeclaration(node) && is.isObjectBindingPattern(node.name)) {
      const maybeInit = Option.fromUndefinedOr(node.initializer);
      if (Option.isSome(maybeInit) && is.isIdentifier(maybeInit.value) && GLOBAL_OBJECTS.has(maybeInit.value.text)) {
        for (const element of node.name.elements) {
          const maybeProp = Option.fromUndefinedOr(element.propertyName);
          const isFetchProp = Option.match(maybeProp, {
            onNone: () => Option.exists(Option.fromUndefinedOr(element.name), (name) => is.isIdentifier(name) && name.text === "fetch"),
            onSome: (prop) => (is.isIdentifier(prop) || is.isStringLiteral(prop)) && prop.text === "fetch",
          });
          if (isFetchProp) globalDestructuredFetches.push({ node: element, object: maybeInit.value });
        }
      }
    }

    if (is.isIdentifier(node) && node.text === "fetch" && isReadIdentifier(node)) {
      bareFetchReads.push(node);
    }

    if (is.isCallExpression(node)) {
      calls.push(node);
      if (is.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (method === "apply" && is.isIdentifier(node.expression.expression) && node.expression.expression.text === "Reflect") {
          for (const target of Option.toArray(Arr.head(node.arguments))) indirectCalls.push({ call: node, target });
        } else if (INDIRECT_CALL_METHODS.has(method)) {
          indirectCalls.push({ call: node, target: node.expression.expression });
        }
      }
    }

    if (is.isShorthandPropertyAssignment(node) && is.isIdentifier(node.name)) {
      narrowingSites.push({ node: node.name, typed: node, expected: node.name });
    } else if (is.isExpression(node) && isNarrowingCandidate(node)) {
      narrowingSites.push({ node, typed: node, expected: node });
    }

    node.forEachChild(visit);
  };

  source.forEachChild(visit);
  return { globalObjectFetches, globalDestructuredFetches, bareFetchReads, calls, indirectCalls, narrowingSites };
}

function* resolveFetchEnv(checker: Checker): EffectGen<Option.Option<FetchEnv>, string> {
  const maybeGlobal = Option.fromUndefinedOr(yield* ask(() => checker.resolveName("fetch", SymbolFlags.Value)));
  if (Option.isNone(maybeGlobal)) return Option.none();
  const fetchType = yield* ask(() => checker.getTypeOfSymbol(maybeGlobal.value));
  const signatures = yield* ask(() => fetchType.getCallSignatures());
  const shapes: Array<FetchShape> = [];
  for (const signature of signatures) {
    const [inputType, initType] = yield* Effect.all([ask(() => checker.getParameterType(signature, 0)), ask(() => checker.getParameterType(signature, 1))]);
    const initNonNull = yield* ask(() => initType.getNonNullableType());
    if ((inputType.flags & TypeFlags.Any) === 0 && (initNonNull.flags & TypeFlags.Any) === 0) {
      shapes.push({ inputType, initNonNull });
    }
  }
  return Option.some({ globalSymbol: maybeGlobal.value, shapes });
}

function* isInputType(input: { readonly checker: Checker; readonly candidate: Type; readonly expected: Type }): EffectGen<boolean, string> {
  const { checker, candidate, expected } = input;
  if ((candidate.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) !== 0) return false;
  const [fromExpected, toExpected] = yield* Effect.all([
    ask(() => checker.isTypeAssignableTo(expected, candidate)),
    ask(() => checker.isTypeAssignableTo(candidate, expected)),
  ]);
  return fromExpected && toExpected;
}

function* isInitType(input: { readonly checker: Checker; readonly candidateNonNull: Type; readonly expectedNonNull: Type }): EffectGen<boolean, string> {
  const { checker, candidateNonNull, expectedNonNull } = input;
  if ((candidateNonNull.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never)) !== 0) return false;
  const [maybeSignal, maybeMethod, maybeHeaders] = yield* Effect.all([
    Effect.map(
      ask(() => candidateNonNull.getProperty("signal")),
      Option.fromUndefinedOr,
    ),
    Effect.map(
      ask(() => candidateNonNull.getProperty("method")),
      Option.fromUndefinedOr,
    ),
    Effect.map(
      ask(() => candidateNonNull.getProperty("headers")),
      Option.fromUndefinedOr,
    ),
  ]);
  if (Option.isNone(maybeSignal) || Option.isNone(maybeMethod) || Option.isNone(maybeHeaders)) return false;
  const [toExpected, fromExpected] = yield* Effect.all([
    ask(() => checker.isTypeAssignableTo(candidateNonNull, expectedNonNull)),
    ask(() => checker.isTypeAssignableTo(expectedNonNull, candidateNonNull)),
  ]);
  return toExpected || fromExpected;
}

function* isPromiseOfResponse(input: { readonly checker: Checker; readonly type: Type }): EffectGen<boolean, string> {
  const { checker, type } = input;
  if (!isTypeReference(type)) return false;
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (!Option.exists(maybeSymbol, (symbol) => symbol.name === "Promise")) return false;
  const typeArguments = yield* ask(() => checker.getTypeArguments(type));
  const maybeInner = Arr.head(typeArguments);
  if (Option.isNone(maybeInner)) return false;
  const maybeResponse = Option.fromUndefinedOr(yield* ask(() => maybeInner.value.getSymbol()));
  return Option.exists(maybeResponse, (symbol) => symbol.name === "Response" && isAmbientSymbol(symbol));
}

function* isFetchTupleType(input: { readonly checker: Checker; readonly type: Type; readonly shapes: ReadonlyArray<FetchShape> }): EffectGen<boolean, string> {
  const { checker, type, shapes } = input;
  if (!(yield* ask(() => checker.isTupleType(type))) || !isTypeReference(type)) return false;
  const elements = yield* ask(() => checker.getTypeArguments(type));
  if (elements.length !== 2) return false;
  const maybeFirst = Arr.get(elements, 0);
  const maybeSecond = Arr.get(elements, 1);
  if (Option.isNone(maybeFirst) || Option.isNone(maybeSecond)) return false;
  const secondNonNull = yield* ask(() => maybeSecond.value.getNonNullableType());
  for (const shape of shapes) {
    if (
      (yield* isInputType({ checker, candidate: maybeFirst.value, expected: shape.inputType })) &&
      (yield* isInitType({ checker, candidateNonNull: secondNonNull, expectedNonNull: shape.initNonNull }))
    ) {
      return true;
    }
  }
  return false;
}

function* signatureKind(input: {
  readonly checker: Checker;
  readonly signature: Signature;
  readonly shapes: ReadonlyArray<FetchShape>;
}): EffectGen<FetchSignatureKind, string> {
  const { checker, signature, shapes } = input;
  const returnType = yield* ask(() => signature.getReturnType());
  if (!(yield* isPromiseOfResponse({ checker, type: returnType }))) return "none";

  // Form A1: rest parameter typed `Parameters<typeof fetch>`.
  if (signature.hasRestParameter && signature.parameters.length === 1) {
    const params = yield* ask(() => signature.getParameters());
    const maybeParam = Arr.head(params);
    if (Option.isSome(maybeParam)) {
      const paramType = yield* ask(() => checker.getTypeOfSymbol(maybeParam.value));
      if (yield* isFetchTupleType({ checker, type: paramType, shapes })) return "wrapper";
    }
  }

  // Form A2: expanded 2-parameter fetch signature `(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>`.
  if (signature.parameters.length === 2) {
    const [param0, param1, params] = yield* Effect.all([
      ask(() => checker.getParameterType(signature, 0)),
      ask(() => checker.getParameterType(signature, 1)),
      ask(() => signature.getParameters()),
    ]);
    const maybeSecondSymbol = Arr.get(params, 1);
    const isOptionalSecond =
      Option.exists(maybeSecondSymbol, (symbol) => (symbol.flags & SymbolFlags.Optional) !== 0) || (yield* hasPart(param1, TypeFlags.Undefined));
    if (isOptionalSecond) {
      const param1NonNull = yield* ask(() => param1.getNonNullableType());
      for (const shape of shapes) {
        if (
          (yield* isInputType({ checker, candidate: param0, expected: shape.inputType })) &&
          (yield* isInitType({ checker, candidateNonNull: param1NonNull, expectedNonNull: shape.initNonNull }))
        ) {
          return "wrapper";
        }
      }
    }
  }

  // Form B: helper taking `Parameters<typeof fetch>` directly or as a property of an object parameter, returning `Promise<Response>`.
  const params = yield* ask(() => signature.getParameters());
  for (const param of params) {
    const paramType = yield* ask(() => checker.getTypeOfSymbol(param));
    if (yield* isFetchTupleType({ checker, type: paramType, shapes })) return "helper";
    if ((paramType.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
      const properties = yield* ask(() => paramType.getProperties());
      for (const property of properties) {
        const propertyType = yield* ask(() => checker.getTypeOfSymbol(property));
        if (yield* isFetchTupleType({ checker, type: propertyType, shapes })) return "helper";
      }
    }
  }

  return "none";
}

function* callSignaturesOf(type: Type): EffectGen<ReadonlyArray<Signature>, string> {
  const direct = yield* ask(() => type.getCallSignatures());
  if (direct.length > 0) return direct;
  if (type.isUnionType() || type.isIntersectionType()) {
    const parts = yield* ask(() => type.getTypes());
    const perPart = yield* Effect.forEach(parts, (part) => Effect.gen(() => callSignaturesOf(part)), { concurrency: "unbounded" });
    return perPart.flat();
  }
  return [];
}

function* typeFetchKind(input: {
  readonly checker: Checker;
  readonly type: Type;
  readonly shapes: ReadonlyArray<FetchShape>;
}): EffectGen<FetchSignatureKind, string> {
  const { checker, type, shapes } = input;
  const signatures = yield* callSignaturesOf(type);
  if (signatures.length === 0) return "none";
  let foundHelper = false;
  for (const signature of signatures) {
    const kind = yield* signatureKind({ checker, signature, shapes });
    if (kind === "wrapper") return "wrapper";
    if (kind === "helper") foundHelper = true;
  }
  return foundHelper ? "helper" : "none";
}

function* isInsideFetchWrapper(input: {
  readonly checker: Checker;
  readonly node: Node;
  readonly shapes: ReadonlyArray<FetchShape>;
  readonly cache: Map<Node, FetchSignatureKind>;
}): EffectGen<boolean, string> {
  const { checker, shapes, cache } = input;
  for (let current: Node = input.node.parent; !is.isSourceFile(current); current = current.parent) {
    if (!isFunctionNode(current)) continue;
    const maybeCached = Option.fromUndefinedOr(cache.get(current));
    const kind = Option.isSome(maybeCached)
      ? maybeCached.value
      : yield* Effect.gen(function* () {
          const signature = yield* ask(() => checker.getSignatureFromDeclaration(current));
          const computed = yield* signatureKind({ checker, signature, shapes });
          cache.set(current, computed);
          return computed;
        });
    if (kind !== "none") return true;
  }
  return false;
}

function* isNarrowedToNonFetchCallable(input: {
  readonly checker: Checker;
  readonly expected: Expression;
  readonly shapes: ReadonlyArray<FetchShape>;
}): EffectGen<boolean, string> {
  const { checker, expected, shapes } = input;
  const maybeContextual = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(expected)));
  if (Option.isNone(maybeContextual)) return false;
  const nonNull = yield* ask(() => maybeContextual.value.getNonNullableType());
  const parts = yield* partsOf(nonNull);
  const perPart = yield* Effect.forEach(parts, (part) => Effect.gen(() => callSignaturesOf(part)), { concurrency: "unbounded" });
  const signatures = perPart.flat();
  if (signatures.length === 0) return false;
  for (const signature of signatures) {
    if ((yield* signatureKind({ checker, signature, shapes })) !== "none") return false;
  }
  return true;
}

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  if (TEST_FILE.test(file.path) || TEST_FOLDER.test(file.path)) return [];
  const { checker, source } = file;
  const maybeEnv = yield* resolveFetchEnv(checker);
  if (Option.isNone(maybeEnv)) return [];
  const { globalSymbol, shapes } = maybeEnv.value;
  const places = placesIn(source);

  const findings: Array<Finding> = [];
  const wrapperCache = new Map<Node, FetchSignatureKind>();
  const globalFetchNodes = new Set<Node>();
  const globalFetchCalls = new Set<CallExpression>();
  const reportedNodes = new Set<Node>();

  const report = (node: Node, message: string): void => {
    if (reportedNodes.has(node)) return;
    reportedNodes.add(node);
    findings.push(findingAt({ rule: RULE, file, node, message }));
  };

  // 1a. `globalThis.fetch`, `window.fetch`, `self.fetch` (dot and bracket forms).
  if (places.globalObjectFetches.length > 0) {
    const objectSymbols = (yield* ask(() => checker.getSymbolAtLocation(places.globalObjectFetches.map(({ object }) => object)))).map(Option.fromUndefinedOr);
    for (const [{ node }, maybeSymbol] of Arr.zip(places.globalObjectFetches, objectSymbols)) {
      if (!isGlobalObjectSymbol(maybeSymbol)) continue;
      globalFetchNodes.add(node);
      for (const call of Option.toArray(enclosingCall(node))) globalFetchCalls.add(call);
      const allowed = isCalleeOfCall(node) && (yield* isInsideFetchWrapper({ checker, node, shapes, cache: wrapperCache }));
      if (!allowed) report(node, GLOBAL_FETCH_MESSAGE);
    }
  }

  // 1b. Destructuring `fetch` from `globalThis`, `window` or `self`.
  if (places.globalDestructuredFetches.length > 0) {
    const objectSymbols = (yield* ask(() => checker.getSymbolAtLocation(places.globalDestructuredFetches.map(({ object }) => object)))).map(
      Option.fromUndefinedOr,
    );
    for (const [{ node }, maybeSymbol] of Arr.zip(places.globalDestructuredFetches, objectSymbols)) {
      if (isGlobalObjectSymbol(maybeSymbol)) report(node, GLOBAL_FETCH_MESSAGE);
    }
  }

  // 1c. Bare `fetch` value reads.
  if (places.bareFetchReads.length > 0) {
    const readSymbols = (yield* ask(() => checker.getSymbolAtLocation(places.bareFetchReads))).map(Option.fromUndefinedOr);
    for (const [node, maybeSymbol] of Arr.zip(places.bareFetchReads, readSymbols)) {
      if (Option.isNone(maybeSymbol)) continue;
      const symbol = maybeSymbol.value;
      const isGlobalFetch = (symbol.flags & SymbolFlags.Alias) === 0 && (symbol.id === globalSymbol.id || isAmbientSymbol(symbol));
      if (!isGlobalFetch) continue;
      globalFetchNodes.add(node);
      for (const call of Option.toArray(enclosingCall(node))) globalFetchCalls.add(call);
      const allowed = isCalleeOfCall(node) && (yield* isInsideFetchWrapper({ checker, node, shapes, cache: wrapperCache }));
      if (!allowed) report(node, GLOBAL_FETCH_MESSAGE);
    }
  }

  // 2a. Direct calls to a `fetch` wrapper or `fetch` helper outside a `fetch` wrapper.
  const otherCalls = places.calls.filter((call) => !globalFetchCalls.has(call));
  if (otherCalls.length > 0) {
    const calleeTypes = yield* ask(() => checker.getTypeAtLocation(otherCalls.map((call) => call.expression)));
    const kinds = yield* answerPerType(calleeTypes, (type) => Effect.gen(() => typeFetchKind({ checker, type, shapes })));
    for (const [call, kind] of Arr.zip(otherCalls, kinds)) {
      if (kind === "none") continue;
      if (!(yield* isInsideFetchWrapper({ checker, node: call, shapes, cache: wrapperCache }))) {
        report(call, DIRECT_WRAPPER_CALL_MESSAGE);
      }
    }
  }

  // 2b. Indirect calls through `.call(...)`, `.apply(...)`, `.bind(...)` or `Reflect.apply(...)`.
  if (places.indirectCalls.length > 0) {
    const targetTypes = yield* ask(() => checker.getTypeAtLocation(places.indirectCalls.map(({ target }) => target)));
    const kinds = yield* answerPerType(targetTypes, (type) => Effect.gen(() => typeFetchKind({ checker, type, shapes })));
    for (const [{ call }, kind] of Arr.zip(places.indirectCalls, kinds)) {
      if (kind === "none") continue;
      if (!(yield* isInsideFetchWrapper({ checker, node: call, shapes, cache: wrapperCache }))) {
        report(call, DIRECT_WRAPPER_CALL_MESSAGE);
      }
    }
  }

  // 3. Passing or assigning a `fetch` wrapper/helper where a narrower non-`fetch` callable type is expected.
  const candidates = places.narrowingSites.filter(({ node }) => !globalFetchNodes.has(is.isExpression(node) ? unwrapParens(node) : node));
  if (candidates.length > 0) {
    const siteTypes = yield* ask(() => checker.getTypeAtLocation(candidates.map(({ typed }) => typed)));
    const kinds = yield* answerPerType(siteTypes, (type) => Effect.gen(() => typeFetchKind({ checker, type, shapes })));
    for (const [{ node, expected }, kind] of Arr.zip(candidates, kinds)) {
      if (kind === "none") continue;
      if (yield* isNarrowedToNonFetchCallable({ checker, expected, shapes })) {
        report(node, NARROWED_WRAPPER_MESSAGE);
      }
    }
  }

  return findings;
}

/** Bans direct `fetch` and `fetch`-wrapper bypasses in TypeScript while allowing typed wrappers passed to external libraries. */
export class NoFetch implements TypedRule {
  readonly name = RULE;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}
