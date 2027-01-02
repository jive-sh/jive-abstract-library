import { Array as Arr, Data, Effect, Match, Option, Order, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { posix } from "node:path";
import { type BindingElement, type CallExpression, type Node, NodeFlags, SyntaxKind } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type NodeHandle, type Program, type Symbol as TypeSymbol, type Type, SymbolFlags } from "typescript7/async";
import { ask } from "../source-checks/type-checker";
import { partsOf } from "../source-checks/typed-rule";
import { barePackageName } from "../test-selection/dependency-diff";
import {
  type CallableDeclaration,
  type EvalContext,
  type EvalTarget,
  type SingleDeclaration,
  analyzeInlineBunCode,
  classifyReadPath,
  enclosingFunctionOf,
  evalConstString,
  evalReadPath,
  evalStartCommand,
  isParamAssignedIn,
  isStraightForwardCall,
  resolveScriptFile,
  runtimeParametersOf,
} from "./const-eval";
import { type CallEffect, classifyCall, classifyCommand } from "./external-calls";
import { type DeclarationId, type DeclarationKey, keyOf, moduleIdOf } from "./plan-types";
import { type CallSite, type DeclarationRole, type HeritageEntry, type SyntaxDeclaration, type SyntaxFile, isTypeOnly, readSyntax } from "./syntax";

/*
 * One revision's declarations, each with what the compiler says it refers to. Both revisions are read the same way, so a
 * declaration's facts in the two can be compared field by field.
 */

/** What a declaration reads or runs that its code doesn't name, so that it depends on every change of that kind. */
export type Widening = Data.TaggedEnum<{
  /** Reads a file or lists a folder through a path the code computes. */
  ComputedRead: {};
  /** Starts a process whose code the source doesn't name. */
  ComputedCommand: {};
  /** `import(expr)`, `require(expr)`, `eval` or `new Function`. */
  ComputedCode: {};
  /** Uses a module in the package that git doesn't track, which a build writes from inputs nobody declared. */
  Generated: { readonly file: string };
}>;
export const Widening = Data.taggedEnum<Widening>();

/** What the compiler says a name refers to. */
type Target = Data.TaggedEnum<{
  Declaration: { readonly key: DeclarationKey };
  /** A module file: its top level when imported, all of it when its namespace object is used as a value. */
  Module: { readonly file: string };
  /** A tracked file the compiler read but this analysis didn't, such as JSON, which reading it as a module reads whole. */
  File: { readonly file: string };
  Package: { readonly name: string; readonly path: string };
  Generated: { readonly file: string };
  /** TypeScript's own libraries and anything else outside the package. */
  Outside: { readonly path: string };
}>;
const Target = Data.taggedEnum<Target>();

export interface DeclarationFacts {
  readonly id: DeclarationId;
  readonly role: DeclarationRole;
  readonly runtimeText: string;
  readonly fullText: string;
  /** The package's declarations it refers to. */
  readonly references: ReadonlyArray<DeclarationKey>;
  /** Each name in what runs and what it resolves to, in order, to see a name that now means something else. */
  readonly bindings: ReadonlyArray<{ readonly name: string; readonly target: string }>;
  /** Files whose top level it runs: imports, `import()` of a literal, a script or worker named by a literal. */
  readonly loads: ReadonlyArray<string>;
  /** Files whose every declaration it may use, through their namespace object. */
  readonly wholeFiles: ReadonlyArray<string>;
  /** Tracked files and folders its literals name. */
  readonly readsPaths: ReadonlyArray<string>;
  readonly packages: ReadonlyArray<string>;
  /** Members it uses by a name the compiler can't tie to one declaration. */
  readonly memberNames: ReadonlyArray<string>;
  /** Classes and interfaces of which it may use any member, through a computed key. */
  readonly allMembersOf: ReadonlyArray<DeclarationKey>;
  readonly widenings: ReadonlyArray<Widening>;
}

/** A member of a class that runs in place of a member of a type the class extends or implements, once the class is made. */
export interface Implementation {
  readonly member: DeclarationKey;
  readonly owner: DeclarationKey;
}

/** A resolved runtime export target of a module, used for `EntryPoint.Export`. */
export type ExportTarget = Data.TaggedEnum<{
  Declaration: { readonly key: DeclarationKey };
  Module: { readonly file: string };
}>;
export const ExportTarget = Data.taggedEnum<ExportTarget>();

export interface RevisionGraph {
  readonly declarations: ReadonlyMap<DeclarationKey, DeclarationFacts>;
  readonly declarationsOfFile: ReadonlyMap<string, ReadonlyArray<DeclarationKey>>;
  /** For a member of a class or interface, the members of the classes that extend or implement it. */
  readonly implementations: ReadonlyMap<DeclarationKey, ReadonlyArray<Implementation>>;
  readonly membersOf: ReadonlyMap<DeclarationKey, ReadonlyArray<DeclarationKey>>;
  readonly membersNamed: ReadonlyMap<string, ReadonlyArray<Implementation>>;
  /**
   * For a class, the members that run without the package's code calling them: accessors, toString, toJSON and the like,
   * symbol-named ones, and those named by an outside type it extends or implements (Effect's, Node's, Bun's).
   */
  readonly calledByLanguage: ReadonlyMap<DeclarationKey, ReadonlyArray<DeclarationKey>>;
  /** Resolved runtime exports of each analyzed file, keyed by export name. */
  readonly exportsOfFile: ReadonlyMap<string, ReadonlyMap<string, ReadonlyArray<ExportTarget>>>;
  /** The code files read, by path from the package root. */
  readonly analyzedFiles: ReadonlySet<string>;
}

/** The files of a revision under one tsconfig.json, in the program TypeScript 7.1 made of them. */
export interface ProgramGroup {
  readonly program: Program;
  readonly checker: Checker;
  readonly files: ReadonlyArray<string>;
}

/** Members JavaScript itself calls: in conversion, serialization and `await`. */
const LANGUAGE_CALLED: ReadonlySet<string> = new Set(["toString", "toJSON", "valueOf", "toLocaleString", "then"]);
/** A string names a path only if it has more than dots and slashes: `"."` and `"/"` name every file. */
const PATH_LIKE = /[^./]/;
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const NODE_MODULES = "/node_modules/";

const normalized = (path: string): string => path.replaceAll("\\", "/");

const addTo = <K, V>(map: Map<K, Array<V>>, key: K, value: V): void => {
  Option.match(Option.fromUndefinedOr(map.get(key)), {
    onNone: () => {
      map.set(key, [value]);
    },
    onSome: (values) => {
      values.push(value);
    },
  });
};

/** The npm name a path inside node_modules belongs to, with Bun's isolated store read through to the last node_modules. */
function packageOfPath(path: string): string {
  const parts = path.slice(path.lastIndexOf(NODE_MODULES) + NODE_MODULES.length).split("/");
  const first = Option.getOrElse(Arr.head(parts), () => "");
  return first.startsWith("@") ? `${first}/${Option.getOrElse(Arr.get(parts, 1), () => "")}` : first;
}

/** What a target says, for comparing a name's meaning in the two revisions. */
const describeTarget = (target: Target): string =>
  pipe(
    target,
    Match.valueTags({
      Declaration: ({ key }) => key,
      Module: ({ file }) => `module:${file}`,
      File: ({ file }) => `file:${file}`,
      Package: ({ path }) => `package:${path}`,
      Generated: ({ file }) => `generated:${file}`,
      Outside: ({ path }) => `outside:${path}`,
    }),
  );

const textOf = (node: Node): string =>
  is.isIdentifier(node) || is.isPrivateIdentifier(node) || is.isStringLiteral(node) || is.isNoSubstitutionTemplateLiteral(node) || is.isNumericLiteral(node)
    ? node.text
    : "";

/** `a` of `a.b`: it only says where `b` is found. */
const isQualifier = (node: Node): boolean => is.isPropertyAccessExpression(node.parent) && node.parent.expression === node;

/** `b` of `a.b` or `a["b"]`: a member found on whatever `a` is. */
const isMemberName = (node: Node): boolean =>
  (is.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
  (is.isElementAccessExpression(node.parent) && node.parent.argumentExpression === node);

const hasExportModifier = (node: Node): boolean =>
  Option.exists(Option.fromUndefinedOr(node.getModifiers()), (modifiers) => modifiers.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword));

/** Side effects produced by evaluating a classified `Reads` or `Starts` call. */
interface CallEffects {
  readonly loads: Array<string>;
  readonly wholeFiles: Array<string>;
  readonly readsPaths: Array<string>;
  readonly packages: Array<string>;
  readonly memberNames: Array<string>;
  readonly widenings: Array<Widening>;
}

const emptyCallEffects = (): CallEffects => ({
  loads: [],
  wholeFiles: [],
  readsPaths: [],
  packages: [],
  memberNames: [],
  widenings: [],
});

/** What one declaration's facts are built from while its names are resolved. */
interface FactsBuilder {
  readonly references: Set<DeclarationKey>;
  readonly bindings: Array<{ readonly name: string; readonly target: string }>;
  readonly loads: Set<string>;
  readonly wholeFiles: Set<string>;
  readonly readsPaths: Set<string>;
  readonly packages: Set<string>;
  readonly memberNames: Set<string>;
  readonly allMembersOf: Set<DeclarationKey>;
  readonly widenings: Array<Widening>;
}

/** A class's or interface's supertypes: those in the package, and the member names of those outside it. */
interface Supertypes {
  readonly key: DeclarationKey;
  readonly inPackage: ReadonlyArray<DeclarationKey>;
  readonly outsideMemberNames: ReadonlyArray<string>;
}

/** A resolved file entry with its batched symbol-target map. */
interface ResolvedFileEntry {
  readonly group: ProgramGroup;
  readonly groupIndex: number;
  readonly syntax: SyntaxFile;
  readonly targetsByNode: ReadonlyMap<Node, ReadonlyArray<Target>>;
}

/** One call site of a 1-level local helper function. */
interface HelperCallSite {
  readonly callExpr: CallExpression;
  readonly callerFile: string;
  readonly callerDeclKey: DeclarationKey;
  readonly callerEntry: ResolvedFileEntry;
}

/** Identifying information for a named local helper function. */
interface LocalHelperInfo {
  readonly nameNode: Node;
  readonly nameText: string;
  readonly declNode: Node;
  readonly fn: CallableDeclaration;
  readonly isExported: boolean;
}

function mergeCallEffects(target: FactsBuilder, added: CallEffects): void {
  for (const file of added.loads) target.loads.add(file);
  for (const file of added.wholeFiles) target.wholeFiles.add(file);
  for (const path of added.readsPaths) target.readsPaths.add(path);
  for (const pkg of added.packages) target.packages.add(pkg);
  for (const name of added.memberNames) target.memberNames.add(name);
  for (const widening of added.widenings) target.widenings.push(widening);
}

export function* buildRevisionGraph(input: {
  readonly rootDir: string;
  readonly realRootDir: string;
  /** Every file of this revision, by path from the package root. */
  readonly files: ReadonlySet<string>;
  readonly groups: ReadonlyArray<ProgramGroup>;
}): EffectGen<RevisionGraph, string> {
  const { files, groups } = input;
  const roots = Arr.dedupe([input.rootDir, input.realRootDir].map((dir) => `${normalized(dir).replace(/\/$/, "")}/`));
  const lowerRoots = roots.map((root) => root.toLowerCase());
  const folders = new Set(
    [...files].flatMap((file) => {
      const found: Array<string> = [];
      for (let folder = posix.dirname(file); folder !== "." && folder !== "/"; folder = posix.dirname(folder)) found.push(folder);
      return found;
    }),
  );
  const relativeOf = (fileName: string): Option.Option<string> => {
    const path = normalized(fileName);
    return pipe(
      Arr.findFirst(roots, (root) => path.startsWith(root)),
      Option.map((root) => path.slice(root.length)),
    );
  };

  const entries = (yield* Effect.forEach(
    groups,
    (group, groupIndex) =>
      Effect.forEach(
        group.files,
        (file) =>
          Effect.gen(function* () {
            const maybeSource = Option.fromUndefinedOr(yield* ask(() => group.program.getSourceFile(posix.join(normalized(input.rootDir), file))));
            if (Option.isNone(maybeSource)) return yield* Effect.fail(`TypeScript 7.1 did not load ${file}`);
            return { group, groupIndex, syntax: readSyntax({ source: maybeSource.value, file }) };
          }),
        { concurrency: "unbounded" },
      ),
    { concurrency: "unbounded" },
  )).flat();

  const analyzedFiles = new Set(entries.map(({ syntax }) => syntax.file));
  const spansOfFile = new Map(
    entries.map(({ syntax }) => [
      syntax.file,
      syntax.declarations.flatMap((declaration) => declaration.spans.map((span) => ({ ...span, key: keyOf({ file: syntax.file, path: declaration.path }) }))),
    ]),
  );
  const idOfKey = new Map<DeclarationKey, DeclarationId>();
  for (const { syntax } of entries) {
    for (const declaration of syntax.declarations) {
      const id = { file: syntax.file, path: declaration.path };
      idOfKey.set(keyOf(id), id);
    }
  }

  /** The innermost declaration of `file` around `pos`; the file's top level when there is none. */
  const declarationAt = (file: string, pos: number): DeclarationKey => {
    let best = keyOf(moduleIdOf(file));
    let bestSize = Number.POSITIVE_INFINITY;
    for (const span of Option.getOrElse(Option.fromUndefinedOr(spansOfFile.get(file)), () => [])) {
      if (span.pos <= pos && pos < span.end && span.end - span.pos < bestSize) {
        best = span.key;
        bestSize = span.end - span.pos;
      }
    }
    return best;
  };

  /** The file a target is declared in, which says what a called name is. */
  const declaredInOf = (target: Target): string =>
    pipe(
      target,
      Match.valueTags({
        Declaration: ({ key }) => Option.match(Option.fromUndefinedOr(idOfKey.get(key)), { onNone: () => "", onSome: ({ file }) => file }),
        Module: ({ file }) => file,
        File: ({ file }) => file,
        Package: ({ path }) => path,
        Generated: ({ file }) => file,
        Outside: ({ path }) => path,
      }),
    );

  const targetOfHandle = (handle: NodeHandle) =>
    Effect.gen(function* () {
      const path = normalized(handle.path);
      const lower = path.toLowerCase();
      if (lower.includes(NODE_MODULES)) return Target.Package({ name: packageOfPath(path), path: lower });
      if (!lowerRoots.some((root) => lower.startsWith(root))) return Target.Outside({ path: lower });
      const maybeNode = Option.fromUndefinedOr(yield* ask(() => handle.resolve()));
      if (Option.isNone(maybeNode)) return Target.Outside({ path: lower });
      const node = maybeNode.value;
      const maybeFile = relativeOf(node.getSourceFile().fileName);
      if (Option.isNone(maybeFile)) return Target.Outside({ path: lower });
      const file = maybeFile.value;
      if (!analyzedFiles.has(file)) return files.has(file) ? Target.File({ file }) : Target.Generated({ file });
      if (handle.kind === SyntaxKind.SourceFile || is.isSourceFile(node)) return Target.Module({ file });
      return Target.Declaration({ key: declarationAt(file, node.pos) });
    });

  const targetCache = new Map<string, ReadonlyArray<Target>>();
  const targetsOf = (input: { readonly checker: Checker; readonly groupIndex: number; readonly symbol: TypeSymbol }) =>
    Effect.gen(function* () {
      const { checker, groupIndex, symbol } = input;
      const cacheKey = `${groupIndex}:${symbol.id}`;
      const maybeCached = Option.fromUndefinedOr(targetCache.get(cacheKey));
      if (Option.isSome(maybeCached)) return maybeCached.value;
      const resolved = (symbol.flags & SymbolFlags.Alias) !== 0 ? yield* ask(() => checker.getAliasedSymbol(symbol)) : symbol;
      const handles =
        resolved.declarations.length > 0 ? resolved.declarations : (yield* ask(() => checker.getRootSymbols(resolved))).flatMap((root) => root.declarations);
      const targets = yield* Effect.forEach(handles, targetOfHandle, { concurrency: "unbounded" });
      targetCache.set(cacheKey, targets);
      return targets;
    });

  // Pass 1: resolve every name and module specifier in every file in one batched request per file.
  const resolvedFiles: ReadonlyArray<ResolvedFileEntry> = yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const { group, groupIndex, syntax } = entry;
        const { checker } = group;
        const exportNodes = syntax.exports.flatMap((exp) =>
          exp._tag === "Specifier" ? [exp.node] : exp._tag === "NamespaceReExport" || exp._tag === "StarReExport" ? [exp.specifier] : [],
        );
        const looked = [...syntax.declarations.flatMap((declaration) => [...declaration.names, ...declaration.moduleSpecifiers]), ...exportNodes];
        const symbols = looked.length === 0 ? [] : (yield* ask(() => checker.getSymbolAtLocation(looked))).map(Option.fromUndefinedOr);
        const resolvedNodes = yield* Effect.forEach(
          Arr.zip(looked, symbols),
          ([node, maybeSymbol]) =>
            Option.match(maybeSymbol, {
              onNone: () => Effect.succeed(Option.none<readonly [Node, ReadonlyArray<Target>]>()),
              onSome: (symbol) => Effect.map(targetsOf({ checker, groupIndex, symbol }), (targets) => Option.some([node, targets] as const)),
            }),
          { concurrency: "unbounded" },
        );
        return { group, groupIndex, syntax, targetsByNode: new Map(Arr.getSomes(resolvedNodes)) };
      }),
    { concurrency: "unbounded" },
  );

  // Build re-export graph and files whose module namespace is used as a value (or re-exported), across the package.
  const reExportsOfFile = new Map<string, Array<string>>();
  const opaqueExportedFiles = new Set<string>();
  for (const { syntax, targetsByNode } of resolvedFiles) {
    for (const specifier of syntax.reExportSpecifiers) {
      for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(specifier)), () => [])) {
        if (target._tag === "Module" || target._tag === "File") {
          addTo(reExportsOfFile, syntax.file, target.file);
          opaqueExportedFiles.add(target.file);
        }
      }
    }
    for (const declaration of syntax.declarations) {
      for (const node of declaration.names) {
        if (isQualifier(node)) continue;
        for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(node)), () => [])) {
          if (target._tag === "Module") opaqueExportedFiles.add(target.file);
        }
      }
    }
  }

  /** Creates a Rule 2.1 evaluation context for one file entry and optional 1-level helper parameter bindings. */
  const makeEvalContext = (entry: ResolvedFileEntry, paramBindings: ReadonlyMap<string, string>): EvalContext => {
    const { checker } = entry.group;
    const { groupIndex, syntax, targetsByNode } = entry;
    return {
      file: syntax.file,
      paramBindings,
      visiting: new Set(),
      resolveTargets: (node: Node) =>
        Effect.gen(function* () {
          const maybeCached = Option.fromUndefinedOr(targetsByNode.get(node));
          const targets: ReadonlyArray<Target> = Option.isSome(maybeCached)
            ? maybeCached.value
            : yield* Effect.gen(function* () {
                const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(node)));
                if (Option.isNone(maybeSymbol)) return [];
                return yield* targetsOf({ checker, groupIndex, symbol: maybeSymbol.value });
              });
          return targets.map((target): EvalTarget => ({
            isDeclaration: target._tag === "Declaration",
            declaredIn: declaredInOf(target),
          }));
        }),
      resolveSingleDeclaration: (node: Node) =>
        Effect.gen(function* () {
          const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(node)));
          if (Option.isNone(maybeSymbol)) return Option.none<SingleDeclaration>();
          const symbol = maybeSymbol.value;
          const resolved = (symbol.flags & SymbolFlags.Alias) !== 0 ? yield* ask(() => checker.getAliasedSymbol(symbol)) : symbol;
          if (resolved.declarations.length !== 1) return Option.none<SingleDeclaration>();
          const maybeHandle = Arr.head(resolved.declarations);
          if (Option.isNone(maybeHandle)) return Option.none<SingleDeclaration>();
          const handle = maybeHandle.value;
          const lower = normalized(handle.path).toLowerCase();
          if (lower.includes(NODE_MODULES) || !lowerRoots.some((root) => lower.startsWith(root))) return Option.none<SingleDeclaration>();
          const maybeDeclNode = Option.fromUndefinedOr(yield* ask(() => handle.resolve()));
          if (Option.isNone(maybeDeclNode)) return Option.none<SingleDeclaration>();
          const maybeFile = relativeOf(maybeDeclNode.value.getSourceFile().fileName);
          return Option.map(maybeFile, (file): SingleDeclaration => ({ node: maybeDeclNode.value, file }));
        }),
    };
  };

  /** Evaluates a classified `Reads` or `Starts` call using Rules 2.1 and 2.3. Returns `Some(effects)` when resolved. */
  const tryEvaluateCall = (input: {
    readonly call: CallSite;
    readonly effect: CallEffect;
    readonly evalCtx: EvalContext;
    readonly file: string;
  }): Effect.Effect<Option.Option<CallEffects>, string> =>
    Effect.gen(function* () {
      const { call, effect, evalCtx, file } = input;
      if (effect._tag === "Reads") {
        const maybePath = yield* evalReadPath(call.node, evalCtx);
        if (Option.isNone(maybePath)) return Option.none<CallEffects>();
        const found = emptyCallEffects();
        const kind = classifyReadPath({ pathText: maybePath.value, file, files, folders });
        if (kind._tag === "Tracked") found.readsPaths.push(...kind.paths);
        else if (kind._tag === "Generated") found.widenings.push(Widening.Generated({ file: kind.file }));
        return Option.some(found);
      }
      if (effect._tag === "Starts") {
        const evaluated = yield* evalStartCommand(call.node, evalCtx);
        const cmdKind = classifyCommand(evaluated.words);
        if (cmdKind._tag === "OutsideTool") return Option.some(emptyCallEffects());
        if (cmdKind._tag === "Script") {
          const maybeTracked = resolveScriptFile({ script: cmdKind.script, cwdState: evaluated.cwdState, file, files });
          if (Option.isNone(maybeTracked)) return Option.none<CallEffects>();
          const found = emptyCallEffects();
          found.loads.push(maybeTracked.value);
          found.readsPaths.push(maybeTracked.value);
          return Option.some(found);
        }
        if (cmdKind._tag === "BunEval") {
          const analysis = analyzeInlineBunCode({ code: cmdKind.code, cwdState: evaluated.cwdState, files, folders });
          const found = emptyCallEffects();
          found.loads.push(...analysis.loads);
          found.wholeFiles.push(...analysis.wholeFiles);
          found.readsPaths.push(...analysis.readsPaths);
          found.packages.push(...analysis.packages);
          found.memberNames.push(...analysis.memberNames);
          for (const generatedFile of analysis.generated) found.widenings.push(Widening.Generated({ file: generatedFile }));
          if (analysis.computedCode) found.widenings.push(Widening.ComputedCode());
          if (analysis.computedRead) found.widenings.push(Widening.ComputedRead());
          if (analysis.computedCommand) found.widenings.push(Widening.ComputedCommand());
          return Option.some(found);
        }
        return Option.none<CallEffects>();
      }
      return Option.some(emptyCallEffects());
    });

  /**
   * Rule 2.2 (Part A): Whether `enclosingFn` is an implementation member for a classified interface member with the same
   * `effectTag` and `calleeName` (either in an object literal with a contextual service type, or on a class implementing
   * or extending that interface/class).
   */
  const implementsClassifiedMember = (input: {
    readonly enclosingFn: CallableDeclaration;
    readonly checker: Checker;
    readonly groupIndex: number;
    readonly effectTag: "Reads" | "Starts";
    readonly calleeName: string;
  }): Effect.Effect<boolean, string> =>
    Effect.gen(function* () {
      const { enclosingFn, checker, groupIndex, effectTag, calleeName } = input;
      const matchesPropertyOnType = (type: Type, memberName: string) =>
        Effect.gen(function* () {
          for (const part of yield* partsOf(type)) {
            const maybeProperty = Option.fromUndefinedOr(yield* ask(() => checker.getPropertyOfType(part, memberName)));
            if (Option.isNone(maybeProperty)) continue;
            const targets = yield* targetsOf({ checker, groupIndex, symbol: maybeProperty.value });
            if (targets.some((target) => classifyCall({ declaredIn: declaredInOf(target), name: memberName })._tag === effectTag)) {
              return true;
            }
          }
          return false;
        });

      // Case 1: method or arrow property on an object literal (e.g. `OSPlatformImpl.mockLayer({ *spawnProcess(input) { ... } })`).
      const maybeObjectMember = (() => {
        if (is.isMethodDeclaration(enclosingFn) && is.isObjectLiteralExpression(enclosingFn.parent) && !is.isComputedPropertyName(enclosingFn.name)) {
          return Option.some({ literal: enclosingFn.parent, name: textOf(enclosingFn.name) });
        }
        if (
          (is.isArrowFunction(enclosingFn) || is.isFunctionExpression(enclosingFn)) &&
          is.isPropertyAssignment(enclosingFn.parent) &&
          is.isObjectLiteralExpression(enclosingFn.parent.parent) &&
          !is.isComputedPropertyName(enclosingFn.parent.name)
        ) {
          return Option.some({ literal: enclosingFn.parent.parent, name: textOf(enclosingFn.parent.name) });
        }
        return Option.none<{ readonly literal: Node; readonly name: string }>();
      })();
      if (Option.isSome(maybeObjectMember)) {
        const { literal, name } = maybeObjectMember.value;
        if (name !== calleeName || !is.isObjectLiteralExpression(literal)) return false;
        const { parent } = literal;
        const argIndex = is.isCallExpression(parent) ? parent.arguments.findIndex((argument) => argument === literal) : -1;
        const maybeArgType =
          is.isCallExpression(parent) && argIndex >= 0
            ? Option.fromUndefinedOr(yield* ask(() => checker.getContextualTypeForArgumentAtIndex(parent, argIndex)))
            : Option.none<Type>();
        if (Option.isSome(maybeArgType) && (yield* matchesPropertyOnType(maybeArgType.value, name))) return true;
        const maybeCtxType = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(literal)));
        if (Option.isSome(maybeCtxType) && (yield* matchesPropertyOnType(maybeCtxType.value, name))) return true;
        return false;
      }

      // Case 2: method on a class implementing or extending a classified interface or base class.
      if (
        is.isMethodDeclaration(enclosingFn) &&
        (is.isClassDeclaration(enclosingFn.parent) || is.isClassExpression(enclosingFn.parent)) &&
        !is.isComputedPropertyName(enclosingFn.name)
      ) {
        const name = textOf(enclosingFn.name);
        if (name !== calleeName) return false;
        const cls = enclosingFn.parent;
        for (const clause of Option.getOrElse(Option.fromUndefinedOr(cls.heritageClauses), () => [])) {
          for (const entry of clause.types) {
            const entryType = yield* ask(() => checker.getTypeAtLocation(entry));
            if (yield* matchesPropertyOnType(entryType, name)) return true;
          }
        }
      }
      return false;
    });

  /** Identifies whether `enclosingFn` is a named function or `const` arrow/function expression eligible as a 1-level helper. */
  const localHelperInfoOf = (enclosingFn: CallableDeclaration, source: Node): Option.Option<LocalHelperInfo> => {
    const isReferencedInExport = (nameText: string): boolean => {
      let exported = false;
      const check = (node: Node): void => {
        if (exported) return;
        if (is.isExportSpecifier(node)) {
          const maybeLocal = Option.fromUndefinedOr(node.propertyName);
          const localName = Option.isSome(maybeLocal) ? maybeLocal.value.text : node.name.text;
          if (localName === nameText) exported = true;
        } else if (is.isExportAssignment(node)) {
          const scan = (child: Node): void => {
            if (is.isIdentifier(child) && child.text === nameText) exported = true;
            child.forEachChild(scan);
          };
          scan(node.expression);
        }
        node.forEachChild(check);
      };
      source.forEachChild(check);
      return exported;
    };

    if (is.isFunctionDeclaration(enclosingFn)) {
      const maybeName = Option.fromUndefinedOr(enclosingFn.name);
      if (Option.isNone(maybeName)) return Option.none();
      const nameNode = maybeName.value;
      return Option.some({
        nameNode,
        nameText: nameNode.text,
        declNode: enclosingFn,
        fn: enclosingFn,
        isExported: hasExportModifier(enclosingFn) || isReferencedInExport(nameNode.text),
      });
    }
    if (
      (is.isArrowFunction(enclosingFn) || is.isFunctionExpression(enclosingFn)) &&
      is.isVariableDeclaration(enclosingFn.parent) &&
      is.isIdentifier(enclosingFn.parent.name) &&
      is.isVariableDeclarationList(enclosingFn.parent.parent) &&
      (enclosingFn.parent.parent.flags & NodeFlags.Const) !== 0
    ) {
      const nameNode = enclosingFn.parent.name;
      const statement = enclosingFn.parent.parent.parent;
      const exportedByModifier = is.isVariableStatement(statement) && hasExportModifier(statement);
      return Option.some({
        nameNode,
        nameText: nameNode.text,
        declNode: enclosingFn.parent,
        fn: enclosingFn,
        isExported: exportedByModifier || isReferencedInExport(nameNode.text),
      });
    }
    return Option.none();
  };

  /**
   * Rule 2.2 (Part B): Finds every call site of a local helper in the package, returning `None` if it is ever passed
   * as a value, aliased, called with spread arguments, or has zero call sites.
   */
  const findAllHelperCallSites = (input: {
    readonly helper: LocalHelperInfo;
    readonly ownerEntry: ResolvedFileEntry;
  }): Effect.Effect<Option.Option<ReadonlyArray<HelperCallSite>>, string> =>
    Effect.gen(function* () {
      const { helper, ownerEntry } = input;
      const sites: Array<HelperCallSite> = [];

      if (!helper.isExported) {
        const { checker } = ownerEntry.group;
        const maybeHelperSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(helper.nameNode)));
        if (Option.isNone(maybeHelperSymbol)) return Option.none<ReadonlyArray<HelperCallSite>>();
        const helperSymbolId = maybeHelperSymbol.value.id;
        const candidates: Array<Node> = [];
        const shorthandCandidates: Array<Node> = [];
        const walk = (node: Node): void => {
          if (isTypeOnly(node)) return;
          if (is.isIdentifier(node) && node.text === helper.nameText && node !== helper.nameNode) {
            const { parent } = node;
            if (is.isShorthandPropertyAssignment(parent) && parent.name === node) {
              shorthandCandidates.push(node);
            } else {
              const isNonReferenceName =
                (is.isPropertyAccessExpression(parent) && parent.name === node) ||
                (is.isPropertyAssignment(parent) && parent.name === node) ||
                (is.isBindingElement(parent) && Option.contains(Option.fromUndefinedOr(parent.propertyName), node)) ||
                (is.isVariableDeclaration(parent) && parent.name === node) ||
                (is.isParameterDeclaration(parent) && parent.name === node) ||
                (is.isFunctionDeclaration(parent) && Option.contains(Option.fromUndefinedOr(parent.name), node)) ||
                (is.isMethodDeclaration(parent) && parent.name === node);
              if (!isNonReferenceName) candidates.push(node);
            }
          }
          node.forEachChild(walk);
        };
        walk(ownerEntry.syntax.source);
        for (const shorthand of shorthandCandidates) {
          const maybeShorthand = Option.fromUndefinedOr(yield* ask(() => checker.getShorthandAssignmentValueSymbol(shorthand.parent)));
          if (Option.exists(maybeShorthand, (symbol) => symbol.id === helperSymbolId)) return Option.none<ReadonlyArray<HelperCallSite>>();
        }
        if (candidates.length === 0) return Option.none<ReadonlyArray<HelperCallSite>>();
        const symbols = (yield* ask(() => checker.getSymbolAtLocation(candidates))).map(Option.fromUndefinedOr);
        for (const [node, maybeSymbol] of Arr.zip(candidates, symbols)) {
          if (!Option.exists(maybeSymbol, (symbol) => symbol.id === helperSymbolId)) continue;
          if (!is.isCallExpression(node.parent) || node.parent.expression !== node) return Option.none<ReadonlyArray<HelperCallSite>>();
          if (node.parent.arguments.some(is.isSpreadElement)) return Option.none<ReadonlyArray<HelperCallSite>>();
          sites.push({
            callExpr: node.parent,
            callerFile: ownerEntry.syntax.file,
            callerDeclKey: declarationAt(ownerEntry.syntax.file, node.parent.pos),
            callerEntry: ownerEntry,
          });
        }
        return sites.length > 0 ? Option.some(sites) : Option.none<ReadonlyArray<HelperCallSite>>();
      }

      // Exported helper: safe only if no file takes its module namespace as a value or re-exports its file.
      if (opaqueExportedFiles.has(ownerEntry.syntax.file)) return Option.none<ReadonlyArray<HelperCallSite>>();
      const helperKey = declarationAt(ownerEntry.syntax.file, helper.declNode.pos);
      for (const otherEntry of resolvedFiles) {
        for (const declaration of otherEntry.syntax.declarations) {
          const otherDeclKey = keyOf({ file: otherEntry.syntax.file, path: declaration.path });
          // Any shorthand property (`{ helper }`) passes it as a value.
          for (const shorthand of declaration.shorthandNames) {
            const maybeShorthand = Option.fromUndefinedOr(yield* ask(() => otherEntry.group.checker.getShorthandAssignmentValueSymbol(shorthand.parent)));
            if (Option.isSome(maybeShorthand)) {
              const targets = yield* targetsOf({ checker: otherEntry.group.checker, groupIndex: otherEntry.groupIndex, symbol: maybeShorthand.value });
              if (targets.some((target) => target._tag === "Declaration" && target.key === helperKey)) {
                return Option.none<ReadonlyArray<HelperCallSite>>();
              }
            }
          }
          for (const node of declaration.names) {
            if (node === helper.nameNode) continue;
            if (is.isExportSpecifier(node.parent)) continue;
            const targets = Option.getOrElse(Option.fromUndefinedOr(otherEntry.targetsByNode.get(node)), () => []);
            if (!targets.some((target) => target._tag === "Declaration" && target.key === helperKey)) continue;
            const maybeCallExpr: Option.Option<CallExpression> =
              is.isCallExpression(node.parent) && node.parent.expression === node
                ? Option.some(node.parent)
                : is.isPropertyAccessExpression(node.parent) &&
                    node.parent.name === node &&
                    is.isCallExpression(node.parent.parent) &&
                    node.parent.parent.expression === node.parent
                  ? Option.some(node.parent.parent)
                  : Option.none();
            if (Option.isNone(maybeCallExpr)) return Option.none<ReadonlyArray<HelperCallSite>>();
            if (maybeCallExpr.value.arguments.some(is.isSpreadElement)) return Option.none<ReadonlyArray<HelperCallSite>>();
            sites.push({
              callExpr: maybeCallExpr.value,
              callerFile: otherEntry.syntax.file,
              callerDeclKey: otherDeclKey,
              callerEntry: otherEntry,
            });
          }
        }
      }
      return sites.length > 0 ? Option.some(sites) : Option.none<ReadonlyArray<HelperCallSite>>();
    });

  /**
   * Rule 2.2 (Part B): Resolves a classified call inside a 1-level local helper by substituting every call site's
   * constant arguments and checking that every single call site resolves cleanly.
   */
  const tryResolveLocalHelperCall = (input: {
    readonly call: CallSite;
    readonly effect: CallEffect;
    readonly enclosingFn: CallableDeclaration;
    readonly ownerEntry: ResolvedFileEntry;
  }): Effect.Effect<Option.Option<ReadonlyArray<{ readonly callerDeclKey: DeclarationKey; readonly effects: CallEffects }>>, string> =>
    Effect.gen(function* () {
      const { call, effect, enclosingFn, ownerEntry } = input;
      const maybeBody = Option.fromUndefinedOr(enclosingFn.body);
      if (Option.isNone(maybeBody)) return Option.none();
      const maybeHelper = localHelperInfoOf(enclosingFn, ownerEntry.syntax.source);
      if (Option.isNone(maybeHelper)) return Option.none();
      const params = runtimeParametersOf(enclosingFn);
      if (params.length === 0) return Option.none();

      const maybeSites = yield* findAllHelperCallSites({ helper: maybeHelper.value, ownerEntry });
      if (Option.isNone(maybeSites)) return Option.none();

      // Determine which parameters are un-reassigned simple identifiers eligible for constant substitution.
      const bindableParams = params.map((param) => {
        if (!is.isIdentifier(param.name)) return Option.none<string>();
        if (Option.isSome(Option.fromUndefinedOr(param.dotDotDotToken))) return Option.none<string>();
        if (Option.isSome(Option.fromUndefinedOr(param.initializer))) return Option.none<string>();
        if (isParamAssignedIn({ body: maybeBody.value, paramNames: new Set([param.name.text]) })) return Option.none<string>();
        return Option.some(`${ownerEntry.syntax.file}:${param.pos}`);
      });

      const resolvedPerSite: Array<{ readonly callerDeclKey: DeclarationKey; readonly effects: CallEffects }> = [];
      for (const site of maybeSites.value) {
        const callerEvalCtx = makeEvalContext(site.callerEntry, new Map());
        const paramBindings = new Map<string, string>();
        for (let index = 0; index < bindableParams.length; index += 1) {
          const maybeParamKey = Option.flatten(Arr.get(bindableParams, index));
          if (Option.isNone(maybeParamKey)) continue;
          const maybeArg = Arr.get(site.callExpr.arguments, index);
          if (Option.isNone(maybeArg) || is.isSpreadElement(maybeArg.value)) continue;
          const maybeVal = yield* evalConstString(maybeArg.value, callerEvalCtx);
          if (Option.isSome(maybeVal)) paramBindings.set(maybeParamKey.value, maybeVal.value);
        }
        const helperEvalCtx = makeEvalContext(ownerEntry, paramBindings);
        const maybeResolved = yield* tryEvaluateCall({ call, effect, evalCtx: helperEvalCtx, file: ownerEntry.syntax.file });
        if (Option.isNone(maybeResolved)) return Option.none();
        resolvedPerSite.push({ callerDeclKey: site.callerDeclKey, effects: maybeResolved.value });
      }
      return Option.some(resolvedPerSite);
    });

  /** A class's base types declared outside the package, whose members outside code may call on it. */
  const outsideBaseTypes = (input: { readonly checker: Checker; readonly groupIndex: number; readonly heritage: HeritageEntry }) =>
    Effect.gen(function* () {
      const { checker, groupIndex, heritage } = input;
      const classNode = heritage.entry.parent.parent;
      if (!is.isClassDeclaration(classNode)) return [];
      const classSymbol = yield* ask(() => checker.getSymbolOfDeclaration(classNode));
      const instance = yield* ask(() => checker.getDeclaredTypeOfSymbol(classSymbol));
      const bases = Option.getOrElse(Option.fromUndefinedOr(yield* ask(() => instance.getBaseTypes())), () => []);
      return yield* Effect.filter(bases, (base) =>
        Effect.gen(function* () {
          const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => base.getSymbol()));
          if (Option.isNone(maybeSymbol)) return true;
          const targets = yield* targetsOf({ checker, groupIndex, symbol: maybeSymbol.value });
          return !targets.some((target) => target._tag === "Declaration");
        }),
      );
    });

  const supertypesOf = (input: {
    readonly checker: Checker;
    readonly groupIndex: number;
    readonly key: DeclarationKey;
    readonly declaration: SyntaxDeclaration;
  }) =>
    Effect.gen(function* () {
      const { checker, groupIndex, key, declaration } = input;
      const inPackage: Array<DeclarationKey> = [];
      const outsideMemberNames: Array<string> = [];
      for (const heritage of declaration.heritage) {
        const inPackageOf = (maybeSymbol: Option.Option<TypeSymbol>) =>
          Effect.map(Option.isSome(maybeSymbol) ? targetsOf({ checker, groupIndex, symbol: maybeSymbol.value }) : Effect.succeed([]), (targets) =>
            targets.flatMap((target) => (target._tag === "Declaration" ? [target.key] : [])),
          );
        const byName = yield* inPackageOf(Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(heritage.expression))));
        // A name in an implements clause is a type: when its name gives no declaration, the type at that place does.
        const entryType = yield* ask(() => checker.getTypeAtLocation(heritage.entry));
        const found = byName.length > 0 ? byName : yield* inPackageOf(Option.fromUndefinedOr(yield* ask(() => entryType.getSymbol())));
        inPackage.push(...found);
        if (found.length > 0) continue;
        const types: ReadonlyArray<Type> =
          heritage.isImplements || declaration.role._tag === "Type" ? [entryType] : yield* outsideBaseTypes({ checker, groupIndex, heritage });
        for (const type of types) {
          for (const property of yield* ask(() => checker.getPropertiesOfType(type))) outsideMemberNames.push(property.name);
        }
      }
      return { key, inPackage, outsideMemberNames } satisfies Supertypes;
    });

  // Additional call effects attributed to caller declarations by 1-level local helper resolution (Rule 2.2 Part B).
  const callerEffectsByKey = new Map<DeclarationKey, Array<CallEffects>>();

  // Pass 2: build each declaration's facts, applying Rules 2.1, 2.2, and 2.3 to classified calls.
  const factsOfFile = (entry: ResolvedFileEntry) =>
    Effect.gen(function* () {
      const { group, groupIndex, syntax, targetsByNode } = entry;
      const { checker } = group;
      const baseEvalCtx = makeEvalContext(entry, new Map());

      const factsOf = (declaration: SyntaxDeclaration) =>
        Effect.gen(function* () {
          const id = { file: syntax.file, path: declaration.path };
          const key = keyOf(id);
          const facts: FactsBuilder = {
            references: new Set(),
            bindings: [],
            loads: new Set(),
            wholeFiles: new Set(),
            readsPaths: new Set(),
            packages: new Set(),
            memberNames: new Set(),
            allMembersOf: new Set(),
            widenings: [],
          };
          const record = (resolved: { readonly node: Node; readonly name: string; readonly targets: ReadonlyArray<Target>; readonly isLoadOnly: boolean }) => {
            facts.bindings.push({ name: resolved.name, target: resolved.targets.map(describeTarget).join("|") });
            for (const target of resolved.targets) {
              pipe(
                target,
                Match.valueTags({
                  Declaration: (found) => {
                    if (found.key !== key) facts.references.add(found.key);
                  },
                  Module: ({ file }) => {
                    facts.loads.add(file);
                    if (!resolved.isLoadOnly) facts.wholeFiles.add(file);
                  },
                  File: ({ file }) => {
                    facts.loads.add(file);
                  },
                  Package: ({ name }) => {
                    facts.packages.add(name);
                  },
                  Generated: ({ file }) => {
                    facts.widenings.push(Widening.Generated({ file }));
                  },
                  Outside: () => {},
                }),
              );
            }
          };

          for (const node of declaration.names) {
            Option.match(Option.fromUndefinedOr(targetsByNode.get(node)), {
              onNone: () => {
                facts.bindings.push({ name: textOf(node), target: "unresolved" });
                if (isMemberName(node)) facts.memberNames.add(textOf(node));
              },
              onSome: (targets) => {
                record({ node, name: textOf(node), targets, isLoadOnly: isQualifier(node) });
              },
            });
          }
          for (const specifier of declaration.moduleSpecifiers) {
            const text = textOf(specifier);
            Option.match(Option.fromUndefinedOr(targetsByNode.get(specifier)), {
              onNone: () => {
                if (text.startsWith(".")) {
                  const candidates = [posix.join(posix.dirname(syntax.file), text), posix.normalize(text)];
                  if (!candidates.some((candidate) => files.has(candidate))) facts.widenings.push(Widening.Generated({ file: text }));
                }
                for (const name of Option.toArray(barePackageName(text))) facts.packages.add(name);
              },
              onSome: (targets) => {
                record({ node: specifier, name: text, targets, isLoadOnly: true });
              },
            });
          }
          for (const name of declaration.shorthandNames) {
            // The checker answers for the whole `{ name }` property, not for its name; a value in scope by that name is the same one.
            const maybeShorthand = Option.fromUndefinedOr(yield* ask(() => checker.getShorthandAssignmentValueSymbol(name.parent)));
            const maybeSymbol = Option.isSome(maybeShorthand)
              ? maybeShorthand
              : Option.fromUndefinedOr(yield* ask(() => checker.resolveName(name.text, SymbolFlags.Value, name)));
            const targets = Option.isSome(maybeSymbol) ? yield* targetsOf({ checker, groupIndex, symbol: maybeSymbol.value }) : [];
            record({ node: name, name: name.text, targets, isLoadOnly: false });
          }
          for (const pattern of declaration.bindingPatterns) {
            const type = yield* ask(() => checker.getTypeAtLocation(pattern));
            for (const element of pattern.elements) {
              if (Option.isSome(Option.fromUndefinedOr(element.dotDotDotToken))) continue;
              for (const name of Option.toArray(propertyNameOf(element))) {
                const maybeProperty = Option.fromUndefinedOr(yield* ask(() => checker.getPropertyOfType(type, name)));
                if (Option.isNone(maybeProperty)) facts.memberNames.add(name);
                else record({ node: element, name, targets: yield* targetsOf({ checker, groupIndex, symbol: maybeProperty.value }), isLoadOnly: false });
              }
            }
          }
          if (declaration.computedReceivers.length > 0) {
            const types = yield* ask(() => checker.getTypeAtLocation(declaration.computedReceivers));
            for (const type of types) {
              const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
              if (Option.isNone(maybeSymbol)) continue;
              for (const target of yield* targetsOf({ checker, groupIndex, symbol: maybeSymbol.value })) {
                if (target._tag === "Declaration") facts.allMembersOf.add(target.key);
              }
            }
          }
          for (const call of declaration.calls) {
            for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(call.callee)), () => [])) {
              const effect = classifyCall({ declaredIn: declaredInOf(target), name: call.calleeName });
              if (effect._tag === "Neither") continue;

              // Rules 2.1 & 2.3: constant paths and constant `bun -e` code.
              const maybeDirect = yield* tryEvaluateCall({ call, effect, evalCtx: baseEvalCtx, file: syntax.file });
              if (Option.isSome(maybeDirect)) {
                mergeCallEffects(facts, maybeDirect.value);
                continue;
              }

              // Rule 2.2 (Part A): straight forwarding from an implementation member for a classified interface member.
              const maybeEnclosingFn = enclosingFunctionOf(call.node);
              if (
                Option.isSome(maybeEnclosingFn) &&
                isStraightForwardCall({ callNode: call.node, enclosingFn: maybeEnclosingFn.value }) &&
                (yield* implementsClassifiedMember({
                  enclosingFn: maybeEnclosingFn.value,
                  checker,
                  groupIndex,
                  effectTag: effect._tag,
                  calleeName: call.calleeName,
                }))
              ) {
                continue;
              }

              // Rule 2.2 (Part B): 1-level local helper whose every call site in the package is known and passes constants.
              if (Option.isSome(maybeEnclosingFn)) {
                const maybeHelperSites = yield* tryResolveLocalHelperCall({
                  call,
                  effect,
                  enclosingFn: maybeEnclosingFn.value,
                  ownerEntry: entry,
                });
                if (Option.isSome(maybeHelperSites)) {
                  for (const site of maybeHelperSites.value) addTo(callerEffectsByKey, site.callerDeclKey, site.effects);
                  continue;
                }
              }

              if (effect._tag === "Reads") facts.widenings.push(Widening.ComputedRead());
              else facts.widenings.push(Widening.ComputedCommand());
            }
          }
          if (declaration.runsComputedCode) facts.widenings.push(Widening.ComputedCode());
          for (const literal of declaration.literals) {
            if (!PATH_LIKE.test(literal)) continue;
            for (const candidate of [posix.join(posix.dirname(syntax.file), literal), posix.normalize(literal)]) {
              if (files.has(candidate)) {
                facts.readsPaths.add(candidate);
                // A literal path to a module is a script, a worker or a command's entry: its top level runs.
                if (MODULE_FILE.test(candidate)) facts.loads.add(candidate);
              } else if (folders.has(candidate)) {
                facts.readsPaths.add(candidate);
              }
            }
          }
          const maybeSupertypes =
            declaration.heritage.length > 0 ? Option.some(yield* supertypesOf({ checker, groupIndex, key, declaration })) : Option.none<Supertypes>();
          // A method of an object literal runs in place of the member of the same name of the type the object is written for.
          const writtenFor: Array<DeclarationKey> = [];
          for (const literal of Option.toArray(declaration.maybeObjectLiteral)) {
            // Passed straight to a call, the object is written for that parameter's type; anywhere else, for its contextual type.
            const { parent } = literal;
            const argumentIndex = is.isCallExpression(parent) ? parent.arguments.findIndex((argument) => argument === literal) : -1;
            const maybeType = Option.fromUndefinedOr(
              is.isCallExpression(parent) && argumentIndex >= 0
                ? yield* ask(() => checker.getContextualTypeForArgumentAtIndex(parent, argumentIndex))
                : yield* ask(() => checker.getContextualType(literal)),
            );
            const name = declaration.role._tag === "Member" ? declaration.role.name : "";
            if (Option.isNone(maybeType) || name === "") continue;
            const maybeProperty = Option.fromUndefinedOr(yield* ask(() => checker.getPropertyOfType(maybeType.value, name)));
            if (Option.isNone(maybeProperty)) continue;
            for (const target of yield* targetsOf({ checker, groupIndex, symbol: maybeProperty.value })) {
              if (target._tag === "Declaration" && target.key !== key) writtenFor.push(target.key);
            }
          }
          return { key, id, declaration, facts, maybeSupertypes, isLiteralMember: Option.isSome(declaration.maybeObjectLiteral), writtenFor };
        });
      return yield* Effect.forEach(syntax.declarations, factsOf, { concurrency: "unbounded" });
    });

  const built = (yield* Effect.forEach(resolvedFiles, factsOfFile, { concurrency: "unbounded" })).flat();

  // Merge 1-level local helper call-site effects into their callers and expand whole-file dependencies through re-exports.
  const all = built.map((item) => {
    for (const added of Option.getOrElse(Option.fromUndefinedOr(callerEffectsByKey.get(item.key)), () => [])) {
      mergeCallEffects(item.facts, added);
    }
    const wholeQueue = [...item.facts.wholeFiles];
    for (const file of wholeQueue) {
      for (const reExported of Option.getOrElse(Option.fromUndefinedOr(reExportsOfFile.get(file)), () => [])) {
        if (!item.facts.wholeFiles.has(reExported)) {
          item.facts.wholeFiles.add(reExported);
          item.facts.loads.add(reExported);
          wholeQueue.push(reExported);
        }
      }
    }
    const found: DeclarationFacts = {
      id: item.id,
      role: item.declaration.role,
      runtimeText: item.declaration.runtimeText,
      fullText: item.declaration.fullText,
      references: Arr.sort([...item.facts.references], Order.String),
      bindings: item.facts.bindings,
      loads: Arr.sort([...item.facts.loads], Order.String),
      wholeFiles: Arr.sort([...item.facts.wholeFiles], Order.String),
      readsPaths: Arr.sort([...item.facts.readsPaths], Order.String),
      packages: Arr.sort([...item.facts.packages], Order.String),
      memberNames: Arr.sort([...item.facts.memberNames], Order.String),
      allMembersOf: Arr.sort([...item.facts.allMembersOf], Order.String),
      widenings: item.facts.widenings,
    };
    return { key: item.key, facts: found, maybeSupertypes: item.maybeSupertypes, isLiteralMember: item.isLiteralMember, writtenFor: item.writtenFor };
  });

  const declarations = new Map(all.map(({ key, facts }) => [key, facts] as const));
  const declarationsOfFile = new Map<string, Array<DeclarationKey>>();
  for (const { key, facts } of all) addTo(declarationsOfFile, facts.id.file, key);
  const supertypesByKey = new Map(Arr.getSomes(all.map(({ maybeSupertypes }) => maybeSupertypes)).map((found) => [found.key, found] as const));

  const ancestry = new Map<DeclarationKey, { readonly supers: ReadonlyArray<DeclarationKey>; readonly outsideNames: ReadonlySet<string> }>();
  /** Every supertype in the package a class or interface extends or implements, at any depth, and the member names of those outside it. */
  const ancestryOf = (start: DeclarationKey) => {
    const maybeKnown = Option.fromUndefinedOr(ancestry.get(start));
    if (Option.isSome(maybeKnown)) return maybeKnown.value;
    const seen = new Set<DeclarationKey>();
    const outsideNames = new Set<string>();
    const queue = [start];
    // An array visits what is pushed while it is walked.
    for (const current of queue) {
      for (const found of Option.toArray(Option.fromUndefinedOr(supertypesByKey.get(current)))) {
        for (const name of found.outsideMemberNames) outsideNames.add(name);
        for (const superKey of found.inPackage) {
          if (superKey === start || seen.has(superKey)) continue;
          seen.add(superKey);
          queue.push(superKey);
        }
      }
    }
    const result = { supers: [...seen], outsideNames };
    ancestry.set(start, result);
    return result;
  };

  const implementations = new Map<DeclarationKey, Array<Implementation>>();
  const membersOf = new Map<DeclarationKey, Array<DeclarationKey>>();
  const membersNamed = new Map<string, Array<Implementation>>();
  const calledByLanguage = new Map<DeclarationKey, Array<DeclarationKey>>();
  for (const { key, facts, isLiteralMember, writtenFor } of all) {
    const { role } = facts;
    if (role._tag !== "Member" && role._tag !== "TypeMember") continue;
    if (isLiteralMember) {
      // Made as its file loads; it runs once a member it is written for is used, and when none was found, as soon as it is made.
      const owner = keyOf({ file: facts.id.file, path: role.ownerPath });
      for (const superMember of writtenFor) addTo(implementations, superMember, { member: key, owner });
      if (writtenFor.length === 0) addTo(calledByLanguage, owner, key);
    }
    const owner = keyOf({ file: facts.id.file, path: role.ownerPath });
    addTo(membersOf, owner, key);
    if (role._tag === "TypeMember") continue;
    const implementation: Implementation = { member: key, owner };
    addTo(membersNamed, role.name, implementation);
    const { supers, outsideNames } = ancestryOf(owner);
    for (const superKey of supers) {
      for (const superId of Option.toArray(Option.fromUndefinedOr(idOfKey.get(superKey)))) {
        for (const name of [role.name, `get ${role.name}`, `set ${role.name}`]) {
          const superMember = keyOf({ file: superId.file, path: [...superId.path, name] });
          if (declarations.has(superMember)) addTo(implementations, superMember, implementation);
        }
      }
    }
    if (role.isAccessor || LANGUAGE_CALLED.has(role.name) || role.name.startsWith("[") || outsideNames.has(role.name)) addTo(calledByLanguage, owner, key);
  }

  // Resolve runtime exports per file (direct exports + transitive `export * from "..."`).
  const directExportsOfFile = new Map<string, Map<string, Array<ExportTarget>>>();
  const starReExportsOfFile = new Map<string, Array<string>>();
  for (const { syntax, targetsByNode } of resolvedFiles) {
    const map = new Map<string, Array<ExportTarget>>();
    directExportsOfFile.set(syntax.file, map);
    for (const exp of syntax.exports) {
      if (exp._tag === "Local") {
        addTo(map, exp.name, ExportTarget.Declaration({ key: keyOf({ file: syntax.file, path: exp.path }) }));
      } else if (exp._tag === "Specifier") {
        for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(exp.node)), () => [])) {
          if (target._tag === "Declaration") addTo(map, exp.name, ExportTarget.Declaration({ key: target.key }));
          else if (target._tag === "Module" || target._tag === "File") addTo(map, exp.name, ExportTarget.Module({ file: target.file }));
        }
      } else if (exp._tag === "NamespaceReExport") {
        for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(exp.specifier)), () => [])) {
          if (target._tag === "Module" || target._tag === "File") addTo(map, exp.name, ExportTarget.Module({ file: target.file }));
        }
      } else {
        for (const target of Option.getOrElse(Option.fromUndefinedOr(targetsByNode.get(exp.specifier)), () => [])) {
          if (target._tag === "Module" || target._tag === "File") addTo(starReExportsOfFile, syntax.file, target.file);
        }
      }
    }
  }
  const exportsOfFile = new Map<string, ReadonlyMap<string, ReadonlyArray<ExportTarget>>>();
  const collectExports = (file: string, visiting: Set<string>): ReadonlyMap<string, ReadonlyArray<ExportTarget>> => {
    const maybeCached = Option.fromUndefinedOr(exportsOfFile.get(file));
    if (Option.isSome(maybeCached)) return maybeCached.value;
    const merged = new Map<string, ReadonlyArray<ExportTarget>>();
    const directExports = Option.getOrElse(Option.fromUndefinedOr(directExportsOfFile.get(file)), () => new Map<string, ReadonlyArray<ExportTarget>>());
    for (const [name, targets] of directExports) {
      merged.set(name, targets);
    }
    if (!visiting.has(file)) {
      visiting.add(file);
      for (const reExported of Option.getOrElse(Option.fromUndefinedOr(starReExportsOfFile.get(file)), () => [])) {
        for (const [name, targets] of collectExports(reExported, visiting)) {
          if (name !== "default" && !merged.has(name)) merged.set(name, targets);
        }
      }
      visiting.delete(file);
    }
    return merged;
  };
  for (const { syntax } of resolvedFiles) {
    exportsOfFile.set(syntax.file, collectExports(syntax.file, new Set()));
  }

  return { declarations, declarationsOfFile, implementations, membersOf, membersNamed, calledByLanguage, exportsOfFile, analyzedFiles };
}

/** The member a destructured element takes: `a` of `{ a }` and of `{ a: b }`. */
const propertyNameOf = (element: BindingElement): Option.Option<string> =>
  Option.match(Option.fromUndefinedOr(element.propertyName), {
    onNone: () =>
      pipe(
        Option.fromUndefinedOr(element.name),
        Option.filter(is.isIdentifier),
        Option.map((name) => name.text),
      ),
    onSome: (name) => (is.isIdentifier(name) || is.isStringLiteral(name) ? Option.some(name.text) : Option.none()),
  });
