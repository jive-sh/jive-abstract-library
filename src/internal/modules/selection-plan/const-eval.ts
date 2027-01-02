import { Array as Arr, Data, Effect, Option, pipe } from "effect";
import { posix } from "node:path";
import * as ts from "typescript";
import {
  type ArrayLiteralExpression,
  type ArrowFunction,
  type CallExpression,
  type Expression,
  type FunctionDeclaration,
  type FunctionExpression,
  type MethodDeclaration,
  type NewExpression,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type TaggedTemplateExpression,
  NodeFlags,
  SyntaxKind,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { barePackageName } from "../test-selection/dependency-diff";
import { calleeNameOf, innerExpression } from "./syntax";

/*
 * Constant path evaluation (Rule 2.1), straight-forwarding syntax checks (Rule 2.2), and inline `bun -e` module parsing
 * (Rule 2.3). Every evaluator here is strictly conservative: anything it cannot prove constant returns `Option.none()` so
 * the caller falls back to widening.
 */

/** Virtual POSIX root representing the package root when evaluating `import.meta.dir`, `__dirname`, and `import.meta.url`. */
export const VIRTUAL_ROOT = "/__jive_pkg_root__";
/** Sentinel returned for `process.execPath` so `classifyCommand` sees `"bun"` without colliding with any tracked path. */
export const RUNTIME_BUN = "/__jive_runtime__/bun";

const NODE_PATH_DECL = /\/(?:@types\/node|bun-types)\/(?:.*\/)?path\.d\.ts$/;
const NODE_URL_DECL = /\/(?:@types\/node|bun-types)\/(?:.*\/)?url\.d\.ts$/;
const OS_PLATFORM_INTERFACE = /(?:^|\/)os-platform\/interface\.(?:d\.)?ts$/;
const INLINE_FS_READ = /^(?:read|exists|stat|lstat|access|opendir|open|createReadStream|watch|glob|cp|copyFile|realpath)/;
const INLINE_MODULE_EXTENSIONS: ReadonlyArray<string> = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
const INLINE_INDEX_FILES: ReadonlyArray<string> = ["index.ts", "index.tsx", "index.mts", "index.cts", "index.js", "index.jsx", "index.mjs", "index.cjs"];

/** Resolved target summary needed by constant evaluation. */
export interface EvalTarget {
  readonly isDeclaration: boolean;
  readonly declaredIn: string;
}

/** Single-declaration lookup result for following `const` bindings and helper parameters. */
export interface SingleDeclaration {
  readonly node: Node;
  readonly file: string;
}

/** Context for Rule 2.1 constant string evaluation. */
export interface EvalContext {
  readonly file: string;
  readonly resolveTargets: (node: Node) => Effect.Effect<ReadonlyArray<EvalTarget>, string>;
  readonly resolveSingleDeclaration: (node: Node) => Effect.Effect<Option.Option<SingleDeclaration>, string>;
  /** Parameter values substituted for a 1-level local helper call site, keyed by `${file}:${paramDecl.pos}`. */
  readonly paramBindings: ReadonlyMap<string, string>;
  /** Declarations currently being evaluated, to guard against cycles. */
  readonly visiting: ReadonlySet<string>;
}

/** What is known about a spawned process's working directory (`cwd` / `maybeCwd`). */
export type CwdState = Data.TaggedEnum<{
  /** No `cwd` option was provided; the process inherits the caller's working directory. */
  Omitted: {};
  /** A constant `cwd` string evaluated by Rule 2.1. */
  Constant: { readonly path: string };
  /** A dynamic `cwd` or dynamic options object/spread was passed. */
  NonConstant: {};
}>;
export const CwdState = Data.taggedEnum<CwdState>();

/** A callable declaration that can forward a classified call or act as a 1-level local helper. */
export type CallableDeclaration = ArrowFunction | FunctionDeclaration | FunctionExpression | MethodDeclaration;

/** What a constant path string for a `Reads` call points to. */
export type ReadPathKind = Data.TaggedEnum<{
  readonly Tracked: { readonly paths: ReadonlyArray<string> };
  readonly Generated: { readonly file: string };
  readonly Outside: {};
}>;
export const ReadPathKind = Data.taggedEnum<ReadPathKind>();

/** Evaluated command words and working directory for a process-starting call. */
export interface EvaluatedCommand {
  readonly words: ReadonlyArray<Option.Option<string>>;
  readonly cwdState: CwdState;
}

/** What an inline `bun -e` module string loads, reads, uses, or widens to. */
export interface InlineCodeAnalysis {
  readonly loads: ReadonlyArray<string>;
  readonly wholeFiles: ReadonlyArray<string>;
  readonly readsPaths: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<string>;
  readonly memberNames: ReadonlyArray<string>;
  readonly generated: ReadonlyArray<string>;
  readonly computedCode: boolean;
  readonly computedRead: boolean;
  readonly computedCommand: boolean;
}

const dirOfVirtualFile = (file: string): string => posix.dirname(posix.join(VIRTUAL_ROOT, file));

const unwrap = (node: Expression): Expression => {
  let current = node;
  for (;;) {
    const maybeInner = innerExpression(current);
    if (Option.isNone(maybeInner)) return current;
    current = maybeInner.value;
  }
};

const isImportMetaProperty = (node: Expression, property: string): boolean => {
  const inner = unwrap(node);
  return (
    is.isPropertyAccessExpression(inner) &&
    is.isMetaProperty(inner.expression) &&
    inner.expression.keywordToken === SyntaxKind.ImportKeyword &&
    is.isIdentifier(inner.name) &&
    inner.name.text === property
  );
};

/** Evaluates `new URL(constantLiteral, import.meta.url)` to its POSIX pathname under `VIRTUAL_ROOT`. */
function evalImportMetaUrl(expr: Expression, ctx: EvalContext, decodePercent: boolean): Effect.Effect<Option.Option<string>, string> {
  return Effect.gen(function* () {
    const inner = unwrap(expr);
    if (is.isIdentifier(inner)) {
      const maybeDecl = yield* ctx.resolveSingleDeclaration(inner);
      if (Option.isNone(maybeDecl)) return Option.none();
      const { node: decl, file: declFile } = maybeDecl.value;
      if (
        !is.isVariableDeclaration(decl) ||
        !is.isIdentifier(decl.name) ||
        !is.isVariableDeclarationList(decl.parent) ||
        (decl.parent.flags & NodeFlags.Const) === 0
      ) {
        return Option.none();
      }
      const maybeInit = Option.fromUndefinedOr(decl.initializer);
      if (Option.isNone(maybeInit)) return Option.none();
      const declId = `${declFile}:${decl.pos}`;
      if (ctx.visiting.has(declId)) return Option.none();
      return yield* evalImportMetaUrl(maybeInit.value, { ...ctx, file: declFile, visiting: new Set([...ctx.visiting, declId]) }, decodePercent);
    }
    if (!is.isNewExpression(inner) || !is.isIdentifier(inner.expression) || inner.expression.text !== "URL") {
      return Option.none();
    }
    const targets = yield* ctx.resolveTargets(inner.expression);
    if (targets.some((target) => target.isDeclaration)) return Option.none();
    const maybeArgs = Option.fromUndefinedOr(inner.arguments);
    if (Option.isNone(maybeArgs) || maybeArgs.value.length !== 2) return Option.none();
    const maybeFirst = Arr.get(maybeArgs.value, 0);
    const maybeSecond = Arr.get(maybeArgs.value, 1);
    if (Option.isNone(maybeFirst) || Option.isNone(maybeSecond)) return Option.none();
    if (is.isSpreadElement(maybeFirst.value) || !isImportMetaProperty(maybeSecond.value, "url")) return Option.none();
    const maybeRelative = yield* evalConstString(maybeFirst.value, ctx);
    if (Option.isNone(maybeRelative)) return Option.none();
    try {
      const resolved = new URL(maybeRelative.value, `file://${posix.join(VIRTUAL_ROOT, ctx.file)}`);
      if (resolved.protocol !== "file:" || resolved.host !== "") return Option.none();
      return Option.some(decodePercent ? decodeURIComponent(resolved.pathname) : resolved.pathname);
    } catch {
      return Option.none();
    }
  });
}

/**
 * Rule 2.1: Evaluates an expression built solely from string literals, `const` bindings to evaluable strings,
 * `import.meta.dir`, `import.meta.dirname`, `__dirname`, `fileURLToPath(new URL(literal, import.meta.url))`,
 * `new URL(literal, import.meta.url).pathname`, `process.execPath`, template literals, `+`, `JSON.stringify` of
 * evaluable constants, and symbol-verified `node:path` `join`/`resolve`/`dirname`.
 * Stops at `let`, parameters (unless explicitly bound for a 1-level helper call site), object/array properties,
 * `process.cwd()`, environment variables, or any other call.
 */
export function evalConstString(expr: Expression, ctx: EvalContext): Effect.Effect<Option.Option<string>, string> {
  return Effect.gen(function* () {
    const inner = unwrap(expr);
    if (is.isStringLiteral(inner) || is.isNoSubstitutionTemplateLiteral(inner)) return Option.some(inner.text);

    if (is.isTemplateExpression(inner)) {
      let text = inner.head.text;
      for (const span of inner.templateSpans) {
        const maybePart = yield* evalConstString(span.expression, ctx);
        if (Option.isNone(maybePart)) return Option.none();
        text += maybePart.value + span.literal.text;
      }
      return Option.some(text);
    }

    if (is.isBinaryExpression(inner) && inner.operatorToken.kind === SyntaxKind.PlusToken) {
      const maybeLeft = yield* evalConstString(inner.left, ctx);
      if (Option.isNone(maybeLeft)) return Option.none();
      const maybeRight = yield* evalConstString(inner.right, ctx);
      if (Option.isNone(maybeRight)) return Option.none();
      return Option.some(maybeLeft.value + maybeRight.value);
    }

    if (is.isPropertyAccessExpression(inner) && is.isIdentifier(inner.name)) {
      if (isImportMetaProperty(inner, "dir") || isImportMetaProperty(inner, "dirname")) {
        return Option.some(dirOfVirtualFile(ctx.file));
      }
      if (is.isIdentifier(inner.expression) && inner.expression.text === "process" && inner.name.text === "execPath") {
        const targets = yield* ctx.resolveTargets(inner.expression);
        return targets.some((target) => target.isDeclaration) ? Option.none() : Option.some(RUNTIME_BUN);
      }
      if (inner.name.text === "pathname") {
        return yield* evalImportMetaUrl(inner.expression, ctx, false);
      }
      return Option.none();
    }

    if (is.isIdentifier(inner)) {
      if (inner.text === "__dirname") {
        const targets = yield* ctx.resolveTargets(inner);
        if (!targets.some((target) => target.isDeclaration)) return Option.some(dirOfVirtualFile(ctx.file));
      }
      const maybeDecl = yield* ctx.resolveSingleDeclaration(inner);
      if (Option.isNone(maybeDecl)) return Option.none();
      const { node: decl, file: declFile } = maybeDecl.value;
      const declId = `${declFile}:${decl.pos}`;
      const maybeBound = Option.fromUndefinedOr(ctx.paramBindings.get(declId));
      if (Option.isSome(maybeBound)) return maybeBound;
      if (
        !is.isVariableDeclaration(decl) ||
        !is.isIdentifier(decl.name) ||
        !is.isVariableDeclarationList(decl.parent) ||
        (decl.parent.flags & NodeFlags.Const) === 0
      ) {
        return Option.none();
      }
      const maybeInit = Option.fromUndefinedOr(decl.initializer);
      if (Option.isNone(maybeInit) || ctx.visiting.has(declId)) return Option.none();
      return yield* evalConstString(maybeInit.value, {
        ...ctx,
        file: declFile,
        visiting: new Set([...ctx.visiting, declId]),
      });
    }

    if (is.isCallExpression(inner)) {
      if (inner.arguments.some(is.isSpreadElement)) return Option.none();
      if (
        inner.arguments.length === 1 &&
        is.isPropertyAccessExpression(inner.expression) &&
        is.isIdentifier(inner.expression.expression) &&
        inner.expression.expression.text === "JSON" &&
        is.isIdentifier(inner.expression.name) &&
        inner.expression.name.text === "stringify"
      ) {
        const targets = yield* ctx.resolveTargets(inner.expression.expression);
        if (targets.some((target) => target.isDeclaration)) return Option.none();
        const maybeArg = Arr.head(inner.arguments);
        if (Option.isNone(maybeArg)) return Option.none();
        const maybeValue = yield* evalConstString(maybeArg.value, ctx);
        return Option.map(maybeValue, (value) => JSON.stringify(value));
      }

      const maybeCallee = calleeNameOf(inner.expression);
      if (Option.isNone(maybeCallee)) return Option.none();
      const callee = maybeCallee.value;

      if (callee.text === "fileURLToPath" && inner.arguments.length === 1) {
        const targets = yield* ctx.resolveTargets(callee);
        const isNodeUrl =
          targets.some((target) => !target.isDeclaration && NODE_URL_DECL.test(target.declaredIn.replaceAll("\\", "/").toLowerCase())) &&
          !targets.some((target) => target.isDeclaration);
        if (!isNodeUrl) return Option.none();
        const maybeArg = Arr.head(inner.arguments);
        return Option.isSome(maybeArg) ? yield* evalImportMetaUrl(maybeArg.value, ctx, true) : Option.none();
      }

      if ((callee.text === "join" || callee.text === "resolve" || callee.text === "dirname") && inner.arguments.length > 0) {
        const targets = yield* ctx.resolveTargets(callee);
        const isNodePath =
          targets.some((target) => !target.isDeclaration && NODE_PATH_DECL.test(target.declaredIn.replaceAll("\\", "/").toLowerCase())) &&
          !targets.some((target) => target.isDeclaration);
        if (!isNodePath) return Option.none();
        const values: Array<string> = [];
        for (const arg of inner.arguments) {
          const maybeValue = yield* evalConstString(arg, ctx);
          if (Option.isNone(maybeValue)) return Option.none();
          values.push(maybeValue.value);
        }
        if (callee.text === "join") return Option.some(posix.join(...values));
        if (callee.text === "dirname") {
          const maybeOnly = values.length === 1 ? Arr.head(values) : Option.none<string>();
          return Option.map(maybeOnly, (value) => posix.dirname(value));
        }
        // `path.resolve(...)` without an absolute segment depends on `process.cwd()`, which is not constant.
        if (!values.some((value) => value.startsWith("/"))) return Option.none();
        return Option.some(posix.resolve(...values));
      }
    }

    return Option.none();
  });
}

const splitWords = (text: string): ReadonlyArray<Option.Option<string>> =>
  text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map(Option.some);

/** Looks up an object literal's property value if no spread appears after it. */
function findOwnProperty(
  literal: ObjectLiteralExpression,
  name: string,
): { readonly maybeValue: Option.Option<Expression>; readonly shadowedBySpread: boolean; readonly spreads: ReadonlyArray<Expression> } {
  let maybeValue: Option.Option<Expression> = Option.none();
  let shadowedBySpread = false;
  const spreads: Array<Expression> = [];
  for (const property of literal.properties) {
    if (is.isSpreadAssignment(property)) {
      spreads.push(property.expression);
      maybeValue = Option.none();
      shadowedBySpread = true;
      continue;
    }
    if (is.isPropertyAssignment(property) && is.isIdentifier(property.name) && property.name.text === name) {
      maybeValue = Option.some(property.initializer);
      shadowedBySpread = false;
    } else if (is.isShorthandPropertyAssignment(property) && is.isIdentifier(property.name) && property.name.text === name) {
      maybeValue = Option.some(property.name);
      shadowedBySpread = false;
    }
  }
  return { maybeValue, shadowedBySpread, spreads };
}

/** Whether every spread in an options literal is `SPAWN_PROCESS_DEFAULTS` (whose `maybeCwd` is `Option.none()`). */
function areOnlySpawnDefaults(spreads: ReadonlyArray<Expression>, ctx: EvalContext): Effect.Effect<boolean, string> {
  return Effect.gen(function* () {
    for (const spread of spreads) {
      const inner = unwrap(spread);
      if (!is.isIdentifier(inner) || inner.text !== "SPAWN_PROCESS_DEFAULTS") return false;
      const targets = yield* ctx.resolveTargets(inner);
      const isKnownDefault = targets.length > 0 && targets.every((target) => OS_PLATFORM_INTERFACE.test(target.declaredIn.replaceAll("\\", "/").toLowerCase()));
      if (!isKnownDefault) return false;
    }
    return true;
  });
}

/** Extracts `CwdState` from an options object literal (`cwd` or `maybeCwd`). */
function evalCwdFromObject(literal: ObjectLiteralExpression, ctx: EvalContext): Effect.Effect<CwdState, string> {
  return Effect.gen(function* () {
    const cwdProp = findOwnProperty(literal, "cwd");
    if (Option.isSome(cwdProp.maybeValue)) {
      const maybePath = yield* evalConstString(cwdProp.maybeValue.value, ctx);
      return Option.match(maybePath, { onNone: () => CwdState.NonConstant(), onSome: (path) => CwdState.Constant({ path }) });
    }
    const maybeCwdProp = findOwnProperty(literal, "maybeCwd");
    if (Option.isSome(maybeCwdProp.maybeValue)) {
      const expr = unwrap(maybeCwdProp.maybeValue.value);
      if (
        is.isCallExpression(expr) &&
        is.isPropertyAccessExpression(expr.expression) &&
        is.isIdentifier(expr.expression.expression) &&
        expr.expression.expression.text === "Option" &&
        is.isIdentifier(expr.expression.name)
      ) {
        if (expr.expression.name.text === "none" && expr.arguments.length === 0) return CwdState.Omitted();
        if (expr.expression.name.text === "some" && expr.arguments.length === 1) {
          const maybeArg = Arr.head(expr.arguments);
          if (Option.isSome(maybeArg) && !is.isSpreadElement(maybeArg.value)) {
            const maybePath = yield* evalConstString(maybeArg.value, ctx);
            return Option.match(maybePath, { onNone: () => CwdState.NonConstant(), onSome: (path) => CwdState.Constant({ path }) });
          }
        }
      }
      return CwdState.NonConstant();
    }
    if (cwdProp.shadowedBySpread || maybeCwdProp.shadowedBySpread) {
      return (yield* areOnlySpawnDefaults(cwdProp.spreads, ctx)) ? CwdState.Omitted() : CwdState.NonConstant();
    }
    return CwdState.Omitted();
  });
}

function evalArrayWords(literal: ArrayLiteralExpression, ctx: EvalContext): Effect.Effect<ReadonlyArray<Option.Option<string>>, string> {
  return Effect.gen(function* () {
    const words: Array<Option.Option<string>> = [];
    for (const element of literal.elements) {
      if (is.isSpreadElement(element)) {
        words.push(Option.none());
        continue;
      }
      words.push(yield* evalConstString(element, ctx));
    }
    return words;
  });
}

/** Evaluates the path expression (first argument) of a `Reads` call using Rule 2.1. */
export function evalReadPath(
  callNode: CallExpression | NewExpression | TaggedTemplateExpression,
  ctx: EvalContext,
): Effect.Effect<Option.Option<string>, string> {
  if (is.isTaggedTemplateExpression(callNode)) return evalConstString(callNode.template, ctx);
  const maybeArgs = Option.fromUndefinedOr(callNode.arguments);
  const maybeFirst = Option.flatMap(maybeArgs, Arr.head);
  if (Option.isNone(maybeFirst) || is.isSpreadElement(maybeFirst.value)) return Effect.succeed(Option.none());
  return evalConstString(maybeFirst.value, ctx);
}

/** Evaluates the command words and `cwd` of a `Starts` call using Rule 2.1. */
export function evalStartCommand(
  callNode: CallExpression | NewExpression | TaggedTemplateExpression,
  ctx: EvalContext,
): Effect.Effect<EvaluatedCommand, string> {
  return Effect.gen(function* () {
    if (is.isTaggedTemplateExpression(callNode)) {
      const maybeText = yield* evalConstString(callNode.template, ctx);
      return {
        words: Option.match(maybeText, { onNone: () => [Option.none()], onSome: splitWords }),
        cwdState: CwdState.Omitted(),
      };
    }
    const args = Option.getOrElse(Option.fromUndefinedOr(callNode.arguments), () => []);
    const maybeFirst = Arr.head(args);
    if (Option.isNone(maybeFirst) || is.isSpreadElement(maybeFirst.value)) {
      return { words: [], cwdState: CwdState.Omitted() };
    }
    const first = unwrap(maybeFirst.value);

    if (is.isObjectLiteralExpression(first)) {
      const cwdState = yield* evalCwdFromObject(first, ctx);
      const cmdProp = findOwnProperty(first, "cmd");
      if (Option.isSome(cmdProp.maybeValue)) {
        const cmdExpr = unwrap(cmdProp.maybeValue.value);
        if (is.isArrayLiteralExpression(cmdExpr)) return { words: yield* evalArrayWords(cmdExpr, ctx), cwdState };
        const maybeText = yield* evalConstString(cmdExpr, ctx);
        return { words: Option.match(maybeText, { onNone: () => [Option.none()], onSome: splitWords }), cwdState };
      }
      const commandProp = findOwnProperty(first, "command");
      if (Option.isNone(commandProp.maybeValue)) return { words: [Option.none()], cwdState };
      const maybeProgram = yield* evalConstString(commandProp.maybeValue.value, ctx);
      const programWords: ReadonlyArray<Option.Option<string>> = Option.isSome(maybeProgram) ? [maybeProgram] : [Option.none()];
      const argsProp = findOwnProperty(first, "args");
      if (Option.isNone(argsProp.maybeValue)) {
        return { words: argsProp.shadowedBySpread ? [...programWords, Option.none()] : programWords, cwdState };
      }
      const argsExpr = unwrap(argsProp.maybeValue.value);
      const argWords = is.isArrayLiteralExpression(argsExpr) ? yield* evalArrayWords(argsExpr, ctx) : [Option.none<string>()];
      return { words: [...programWords, ...argWords], cwdState };
    }

    if (is.isArrayLiteralExpression(first)) {
      const words = yield* evalArrayWords(first, ctx);
      const maybeSecond = Arr.get(args, 1);
      if (Option.isNone(maybeSecond)) return { words, cwdState: CwdState.Omitted() };
      if (is.isSpreadElement(maybeSecond.value)) return { words, cwdState: CwdState.NonConstant() };
      const second = unwrap(maybeSecond.value);
      const cwdState = is.isObjectLiteralExpression(second) ? yield* evalCwdFromObject(second, ctx) : CwdState.NonConstant();
      return { words, cwdState };
    }

    const maybeFirstText = yield* evalConstString(first, ctx);
    const firstWords: ReadonlyArray<Option.Option<string>> = Option.match(maybeFirstText, {
      onNone: () => [Option.none()],
      onSome: (text) => (args.length === 1 && /\s/.test(text) ? splitWords(text) : [Option.some(text)]),
    });
    const maybeSecond = Arr.get(args, 1);
    if (Option.isNone(maybeSecond)) return { words: firstWords, cwdState: CwdState.Omitted() };
    if (is.isSpreadElement(maybeSecond.value)) return { words: [...firstWords, Option.none()], cwdState: CwdState.NonConstant() };
    const second = unwrap(maybeSecond.value);
    if (is.isArrayLiteralExpression(second)) {
      const argWords = yield* evalArrayWords(second, ctx);
      const maybeThird = Arr.get(args, 2);
      if (Option.isNone(maybeThird)) return { words: [...firstWords, ...argWords], cwdState: CwdState.Omitted() };
      if (is.isSpreadElement(maybeThird.value)) return { words: [...firstWords, ...argWords], cwdState: CwdState.NonConstant() };
      const third = unwrap(maybeThird.value);
      const cwdState = is.isObjectLiteralExpression(third) ? yield* evalCwdFromObject(third, ctx) : CwdState.NonConstant();
      return { words: [...firstWords, ...argWords], cwdState };
    }
    if (is.isObjectLiteralExpression(second)) {
      return { words: firstWords, cwdState: yield* evalCwdFromObject(second, ctx) };
    }
    return { words: [...firstWords, Option.none()], cwdState: CwdState.NonConstant() };
  });
}

/** Resolves a package-relative module path against `files`, trying exact match, standard extensions, and index files. */
export function resolveTrackedModule(rel: string, files: ReadonlySet<string>): Option.Option<string> {
  const clean = rel.replace(/^\.\//, "");
  for (const ext of INLINE_MODULE_EXTENSIONS) {
    const candidate = `${clean}${ext}`;
    if (files.has(candidate)) return Option.some(candidate);
  }
  const tsMapped = clean.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
  if (tsMapped !== clean && files.has(tsMapped)) return Option.some(tsMapped);
  for (const indexFile of INLINE_INDEX_FILES) {
    const candidate = posix.join(clean, indexFile);
    if (files.has(candidate)) return Option.some(candidate);
  }
  return Option.none();
}

/**
 * Rule 2.3: Parses a constant `bun -e` script string as a TypeScript/JavaScript module and resolves its static imports
 * (and literal `import()`/`require()`) against a constant `cwd`. Any dynamic `import(expr)`, `eval`, `new Function`,
 * or non-constant `cwd` falls back to `computedCode`.
 */
export function analyzeInlineBunCode(input: {
  readonly code: string;
  readonly cwdState: CwdState;
  readonly files: ReadonlySet<string>;
  readonly folders: ReadonlySet<string>;
}): InlineCodeAnalysis {
  const { code, cwdState, files, folders } = input;
  const loads = new Set<string>();
  const wholeFiles = new Set<string>();
  const readsPaths = new Set<string>();
  const packages = new Set<string>();
  const memberNames = new Set<string>();
  const generated = new Set<string>();
  let computedCode = false;
  let computedRead = false;
  let computedCommand = false;

  if (cwdState._tag === "NonConstant") {
    return {
      loads: [],
      wholeFiles: [],
      readsPaths: [],
      packages: [],
      memberNames: [],
      generated: [],
      computedCode: true,
      computedRead: false,
      computedCommand: false,
    };
  }

  const maybeVirtualCwd: Option.Option<string> =
    cwdState._tag === "Constant" && (cwdState.path === VIRTUAL_ROOT || cwdState.path.startsWith(`${VIRTUAL_ROOT}/`))
      ? Option.some(cwdState.path)
      : Option.none();

  const source = ts.createSourceFile("inline.tsx", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let importsFs = false;
  let importsChildProcess = false;

  const resolveSpecifier = (spec: string): void => {
    if (spec.startsWith(`${VIRTUAL_ROOT}/`)) {
      const rel = spec.slice(VIRTUAL_ROOT.length + 1);
      Option.match(resolveTrackedModule(rel, files), {
        onNone: () => {
          generated.add(rel);
        },
        onSome: (tracked) => {
          loads.add(tracked);
          wholeFiles.add(tracked);
          readsPaths.add(tracked);
        },
      });
      return;
    }
    if (spec.startsWith(".")) {
      if (Option.isNone(maybeVirtualCwd)) {
        computedCode = true;
        return;
      }
      const joined = posix.join(maybeVirtualCwd.value, spec);
      if (!joined.startsWith(`${VIRTUAL_ROOT}/`)) {
        computedCode = true;
        return;
      }
      const rel = joined.slice(VIRTUAL_ROOT.length + 1);
      Option.match(resolveTrackedModule(rel, files), {
        onNone: () => {
          generated.add(rel);
        },
        onSome: (tracked) => {
          loads.add(tracked);
          wholeFiles.add(tracked);
          readsPaths.add(tracked);
        },
      });
      return;
    }
    if (spec.startsWith("/")) {
      computedCode = true;
      return;
    }
    for (const pkg of Option.toArray(barePackageName(spec))) packages.add(pkg);
    if (spec === "fs" || spec === "node:fs" || spec === "fs/promises" || spec === "node:fs/promises") importsFs = true;
    if (spec === "child_process" || spec === "node:child_process") importsChildProcess = true;
  };

  const resolveInlineRead = (pathText: string): void => {
    const trimmed = pathText.length > 1 ? pathText.replace(/\/+$/, "") : pathText;
    if (trimmed === VIRTUAL_ROOT) {
      generated.add(".");
      return;
    }
    if (trimmed.startsWith(`${VIRTUAL_ROOT}/`)) {
      const rel = trimmed.slice(VIRTUAL_ROOT.length + 1);
      if (files.has(rel) || folders.has(rel)) readsPaths.add(rel);
      else generated.add(rel);
      return;
    }
    if (!trimmed.startsWith("/")) {
      if (Option.isNone(maybeVirtualCwd)) {
        computedRead = true;
        return;
      }
      const joinedRaw = posix.join(maybeVirtualCwd.value, trimmed);
      const joined = joinedRaw.length > 1 ? joinedRaw.replace(/\/+$/, "") : joinedRaw;
      if (joined === VIRTUAL_ROOT) {
        generated.add(".");
        return;
      }
      if (joined.startsWith(`${VIRTUAL_ROOT}/`)) {
        const rel = joined.slice(VIRTUAL_ROOT.length + 1);
        if (files.has(rel) || folders.has(rel)) readsPaths.add(rel);
        else generated.add(rel);
        return;
      }
      computedRead = true;
    }
  };

  const isInlineTypeOnlyImport = (node: ts.ImportDeclaration): boolean =>
    Option.exists(Option.fromUndefinedOr(node.importClause), (clause) => clause.isTypeOnly);

  const inlineStringLiteral = (node: ts.Expression): Option.Option<string> =>
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? Option.some(node.text) : Option.none();

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (!isInlineTypeOnlyImport(node) && ts.isStringLiteral(node.moduleSpecifier)) resolveSpecifier(node.moduleSpecifier.text);
      return;
    }
    if (ts.isExportDeclaration(node)) {
      if (!node.isTypeOnly) {
        const maybeSpec = Option.fromUndefinedOr(node.moduleSpecifier);
        if (Option.isSome(maybeSpec) && ts.isStringLiteral(maybeSpec.value)) resolveSpecifier(maybeSpec.value.text);
      }
      return;
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
        resolveSpecifier(node.moduleReference.expression.text);
      }
      return;
    }
    if (ts.isPropertyAccessExpression(node)) {
      memberNames.add(node.name.text);
    }
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const maybePropName = Option.fromUndefinedOr(node.propertyName);
      if (Option.isSome(maybePropName)) {
        if (ts.isIdentifier(maybePropName.value) || ts.isStringLiteral(maybePropName.value)) memberNames.add(maybePropName.value.text);
      } else if (ts.isIdentifier(node.name)) {
        memberNames.add(node.name.text);
      }
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require")) {
        const maybeArg = Arr.head(node.arguments);
        const maybeLit = Option.flatMap(maybeArg, inlineStringLiteral);
        if (Option.isSome(maybeLit)) resolveSpecifier(maybeLit.value);
        else computedCode = true;
      } else if (ts.isIdentifier(node.expression) && (node.expression.text === "eval" || node.expression.text === "Function")) {
        computedCode = true;
      } else if (ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Bun") {
        const method = node.expression.name.text;
        if (method === "file") {
          const maybeLit = Option.flatMap(Arr.head(node.arguments), inlineStringLiteral);
          if (Option.isSome(maybeLit)) resolveInlineRead(maybeLit.value);
          else computedRead = true;
        } else if (method === "build") {
          computedRead = true;
        } else if (method === "spawn" || method === "spawnSync") {
          computedCommand = true;
        }
      } else {
        const maybeCalleeName = ts.isIdentifier(node.expression)
          ? Option.some(node.expression.text)
          : ts.isPropertyAccessExpression(node.expression)
            ? Option.some(node.expression.name.text)
            : Option.none<string>();
        if (importsFs && Option.exists(maybeCalleeName, (name) => INLINE_FS_READ.test(name))) {
          const maybeLit = Option.flatMap(Arr.head(node.arguments), inlineStringLiteral);
          if (Option.isSome(maybeLit)) resolveInlineRead(maybeLit.value);
          else computedRead = true;
        }
        if (importsChildProcess) computedCommand = true;
      }
    }
    if (ts.isNewExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === "Function") computedCode = true;
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Bun" &&
        node.expression.name.text === "Glob"
      ) {
        computedRead = true;
      }
    }
    if (ts.isTaggedTemplateExpression(node)) {
      if (ts.isPropertyAccessExpression(node.tag) && ts.isIdentifier(node.tag.expression) && node.tag.expression.text === "Bun" && node.tag.name.text === "$") {
        computedCommand = true;
      }
    }
    ts.forEachChild(node, visit);
  };

  ts.forEachChild(source, visit);

  return {
    loads: [...loads],
    wholeFiles: [...wholeFiles],
    readsPaths: [...readsPaths],
    packages: [...packages],
    memberNames: [...memberNames],
    generated: [...generated],
    computedCode,
    computedRead,
    computedCommand,
  };
}

const isAssignmentOperator = (kind: SyntaxKind): boolean => kind >= SyntaxKind.FirstAssignment && kind <= SyntaxKind.LastAssignment;

/** The leftmost identifier of `a.b.c` or `a[0].b`. */
function rootIdentifierOf(node: Node): Option.Option<string> {
  let current = node;
  for (;;) {
    if (is.isParenthesizedExpression(current)) {
      current = current.expression;
      continue;
    }
    if (is.isPropertyAccessExpression(current) || is.isElementAccessExpression(current)) {
      current = current.expression;
      continue;
    }
    return is.isIdentifier(current) ? Option.some(current.text) : Option.none();
  }
}

/** Whether any parameter in `paramNames` is assigned, updated, or destructured-assigned inside `body`. */
export function isParamAssignedIn(input: { readonly body: Node; readonly paramNames: ReadonlySet<string> }): boolean {
  const { body, paramNames } = input;
  let assigned = false;
  const visit = (node: Node): void => {
    if (assigned) return;
    if (is.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
      if (Option.exists(rootIdentifierOf(node.left), (name) => paramNames.has(name))) {
        assigned = true;
        return;
      }
      if (is.isObjectLiteralExpression(node.left) || is.isArrayLiteralExpression(node.left)) {
        const checkTarget = (target: Node): void => {
          if (is.isIdentifier(target) && paramNames.has(target.text)) assigned = true;
          target.forEachChild(checkTarget);
        };
        checkTarget(node.left);
        if (assigned) return;
      }
    }
    if (
      (is.isPrefixUnaryExpression(node) || is.isPostfixUnaryExpression(node)) &&
      (node.operator === SyntaxKind.PlusPlusToken || node.operator === SyntaxKind.MinusMinusToken)
    ) {
      if (Option.exists(rootIdentifierOf(node.operand), (name) => paramNames.has(name))) {
        assigned = true;
        return;
      }
    }
    node.forEachChild(visit);
  };
  visit(body);
  return assigned;
}

/**
 * Whether any forwarded parameter in `paramNames` is mutated, reassigned, passed to another call, or has a method called
 * on it (e.g. `input.args.push(...)`) inside `body` outside `forwardedCall`.
 */
function isParamMutatedIn(input: { readonly body: Node; readonly paramNames: ReadonlySet<string>; readonly forwardedCall: CallExpression }): boolean {
  const { body, paramNames, forwardedCall } = input;
  if (isParamAssignedIn({ body, paramNames })) return true;
  let mutated = false;
  const visit = (node: Node): void => {
    if (mutated) return;
    if (is.isDeleteExpression(node)) {
      if (Option.exists(rootIdentifierOf(node.expression), (name) => paramNames.has(name))) {
        mutated = true;
        return;
      }
    }
    if (is.isCallExpression(node) && node !== forwardedCall) {
      if (Option.exists(rootIdentifierOf(node.expression), (name) => paramNames.has(name))) {
        mutated = true;
        return;
      }
      for (const arg of node.arguments) {
        const inner = is.isSpreadElement(arg) ? unwrap(arg.expression) : unwrap(arg);
        if (is.isIdentifier(inner) && paramNames.has(inner.text)) {
          mutated = true;
          return;
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(body);
  return mutated;
}

/** Runtime parameters of a callable declaration (excluding TypeScript's erased `this` parameter). */
export const runtimeParametersOf = (fn: CallableDeclaration): ReadonlyArray<ParameterDeclaration> =>
  fn.parameters.filter((param) => !(is.isIdentifier(param.name) && param.name.text === "this"));

/**
 * Rule 2.2 (Part A): Checks whether `callNode` forwards `enclosingFn`'s parameters straight through unchanged in exact
 * positional order, with no mutation, augmentation, or default value substitution.
 */
export function isStraightForwardCall(input: {
  readonly callNode: CallExpression | NewExpression | TaggedTemplateExpression;
  readonly enclosingFn: CallableDeclaration;
}): boolean {
  const { callNode, enclosingFn } = input;
  if (!is.isCallExpression(callNode) || callNode.arguments.length === 0) return false;
  const maybeBody = Option.fromUndefinedOr(enclosingFn.body);
  if (Option.isNone(maybeBody)) return false;
  const params = runtimeParametersOf(enclosingFn);
  if (callNode.arguments.length > params.length) return false;

  const forwardedNames = new Set<string>();
  for (let index = 0; index < callNode.arguments.length; index += 1) {
    const maybeArg = Arr.get(callNode.arguments, index);
    const maybeParam = Arr.get(params, index);
    if (Option.isNone(maybeArg) || Option.isNone(maybeParam)) return false;
    const arg = maybeArg.value;
    const param = maybeParam.value;
    if (!is.isIdentifier(param.name) || Option.isSome(Option.fromUndefinedOr(param.initializer))) return false;
    const isRestParam = Option.isSome(Option.fromUndefinedOr(param.dotDotDotToken));
    if (isRestParam) {
      if (!is.isSpreadElement(arg)) return false;
      const spreadInner = unwrap(arg.expression);
      if (!is.isIdentifier(spreadInner) || spreadInner.text !== param.name.text) return false;
    } else {
      if (is.isSpreadElement(arg)) return false;
      const argInner = unwrap(arg);
      if (!is.isIdentifier(argInner) || argInner.text !== param.name.text) return false;
    }
    forwardedNames.add(param.name.text);
  }

  return !isParamMutatedIn({ body: maybeBody.value, paramNames: forwardedNames, forwardedCall: callNode });
}

/** Finds the innermost enclosing callable declaration of `node`, stopping at the source file. */
export function enclosingFunctionOf(node: Node): Option.Option<CallableDeclaration> {
  let current = node.parent;
  while (!is.isSourceFile(current)) {
    if (is.isMethodDeclaration(current) || is.isFunctionDeclaration(current) || is.isFunctionExpression(current) || is.isArrowFunction(current)) {
      return Option.some(current);
    }
    current = current.parent;
  }
  return Option.none();
}

/**
 * Classifies a constant path string for a `Reads` call as either a tracked file/folder, an untracked generated path
 * inside the package, or a path outside the package.
 */
export function classifyReadPath(input: {
  readonly pathText: string;
  readonly file: string;
  readonly files: ReadonlySet<string>;
  readonly folders: ReadonlySet<string>;
}): ReadPathKind {
  const { pathText, file, files, folders } = input;
  const trimmed = pathText.length > 1 ? pathText.replace(/\/+$/, "") : pathText;
  if (trimmed === VIRTUAL_ROOT) return ReadPathKind.Generated({ file: "." });
  if (trimmed.startsWith(`${VIRTUAL_ROOT}/`)) {
    const rel = trimmed.slice(VIRTUAL_ROOT.length + 1);
    return files.has(rel) || folders.has(rel) ? ReadPathKind.Tracked({ paths: [rel] }) : ReadPathKind.Generated({ file: rel });
  }
  if (trimmed.startsWith("/")) return ReadPathKind.Outside();
  const candidates = Arr.dedupe([posix.join(posix.dirname(file), trimmed), posix.normalize(trimmed)]);
  const matched = candidates.filter((candidate) => files.has(candidate) || folders.has(candidate));
  return matched.length > 0 ? ReadPathKind.Tracked({ paths: matched }) : ReadPathKind.Outside();
}

/**
 * Resolves a constant script path passed to a runtime (`bun`, `node`, etc.) against `files` and `cwdState`.
 * Returns `Some(trackedFile)` only when the script resolves to a tracked file in the package.
 */
export function resolveScriptFile(input: {
  readonly script: string;
  readonly cwdState: CwdState;
  readonly file: string;
  readonly files: ReadonlySet<string>;
}): Option.Option<string> {
  const { script, cwdState, file, files } = input;
  if (script.startsWith(`${VIRTUAL_ROOT}/`)) {
    const rel = script.slice(VIRTUAL_ROOT.length + 1);
    return files.has(rel) ? Option.some(rel) : Option.none();
  }
  if (script.startsWith("/")) return Option.none();
  if (cwdState._tag === "NonConstant") return Option.none();
  if (cwdState._tag === "Constant") {
    if (cwdState.path !== VIRTUAL_ROOT && !cwdState.path.startsWith(`${VIRTUAL_ROOT}/`)) return Option.none();
    const joined = posix.join(cwdState.path, script);
    if (!joined.startsWith(`${VIRTUAL_ROOT}/`)) return Option.none();
    const rel = joined.slice(VIRTUAL_ROOT.length + 1);
    return files.has(rel) ? Option.some(rel) : Option.none();
  }
  return pipe(
    [posix.normalize(script), posix.join(posix.dirname(file), script)],
    Arr.findFirst((candidate) => files.has(candidate)),
  );
}
