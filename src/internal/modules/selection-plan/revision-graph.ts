import { Array as Arr, Data, Effect, Match, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { posix } from "node:path";
import { type BindingElement, type Node, SyntaxKind } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, type NodeHandle, type Program, type Symbol as TypeSymbol, type Type, SymbolFlags } from "typescript7/async";
import { ask } from "../source-checks/type-checker";
import { barePackageName } from "../test-selection/dependency-diff";
import { classifyCall, isResolvedCommand, isResolvedRead } from "./external-calls";
import { type DeclarationId, type DeclarationKey, keyOf, moduleIdOf } from "./plan-types";
import { type DeclarationRole, type HeritageEntry, type SyntaxDeclaration, type SyntaxFile, readSyntax } from "./syntax";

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

  const factsOfFile = (entry: { readonly group: ProgramGroup; readonly groupIndex: number; readonly syntax: SyntaxFile }) =>
    Effect.gen(function* () {
      const { group, groupIndex, syntax } = entry;
      const { checker } = group;
      const looked = syntax.declarations.flatMap((declaration) => [...declaration.names, ...declaration.moduleSpecifiers]);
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
      const targetsByNode = new Map(Arr.getSomes(resolvedNodes));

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
              if (effect._tag === "Reads" && !isResolvedRead(call.words)) facts.widenings.push(Widening.ComputedRead());
              if (effect._tag === "Starts" && !isResolvedCommand(call.words)) facts.widenings.push(Widening.ComputedCommand());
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
          const found: DeclarationFacts = {
            id,
            role: declaration.role,
            runtimeText: declaration.runtimeText,
            fullText: declaration.fullText,
            references: [...facts.references],
            bindings: facts.bindings,
            loads: [...facts.loads],
            wholeFiles: [...facts.wholeFiles],
            readsPaths: [...facts.readsPaths],
            packages: [...facts.packages],
            memberNames: [...facts.memberNames],
            allMembersOf: [...facts.allMembersOf],
            widenings: facts.widenings,
          };
          return { key, facts: found, maybeSupertypes, isLiteralMember: Option.isSome(declaration.maybeObjectLiteral), writtenFor };
        });
      return yield* Effect.forEach(syntax.declarations, factsOf, { concurrency: "unbounded" });
    });

  const all = (yield* Effect.forEach(entries, factsOfFile, { concurrency: "unbounded" })).flat();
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

  return { declarations, declarationsOfFile, implementations, membersOf, membersNamed, calledByLanguage, analyzedFiles };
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
