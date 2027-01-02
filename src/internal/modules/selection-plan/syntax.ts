import { Array as Arr, Data, Option, pipe } from "effect";
import {
  type BindingName,
  type CallExpression,
  type ClassDeclaration,
  type Expression,
  type HeritageClause,
  type Identifier,
  type MethodDeclaration,
  type NewExpression,
  type Node,
  type NodeArray,
  type ObjectBindingPattern,
  type ObjectLiteralExpression,
  type PropertyName,
  type SourceFile,
  type Statement,
  type TaggedTemplateExpression,
  type VariableDeclaration,
  NodeFlags,
  SyntaxKind,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";

/*
 * Reads one file's syntax into declarations, each named by the declarations it sits in so that a declaration has the same
 * name in both revisions whatever line it moves to. Nothing here asks the compiler: revision-graph.ts resolves the names each
 * declaration holds.
 */

/** What part a declaration plays, which decides how a change to it spreads. */
export type DeclarationRole = Data.TaggedEnum<{
  /** The file's top level: imports, statements, initializers that may do more than make a value, and what a class runs when defined. */
  Module: {};
  /** A function, a variable, an enum or `export default`. */
  Value: {};
  /** A class's constructor and instance fields, which run when it is made. */
  Class: {};
  /** A method or accessor of a class, which runs only when something calls it. */
  Member: { readonly ownerPath: ReadonlyArray<string>; readonly name: string; readonly isAccessor: boolean };
  /** An interface, a type alias or a declared value: nothing of it runs. */
  Type: {};
  /** A property or method of an interface. */
  TypeMember: { readonly ownerPath: ReadonlyArray<string>; readonly name: string };
}>;
export const DeclarationRole = Data.taggedEnum<DeclarationRole>();

/** A call the compiler may say reads a file or starts a process, with its syntax node and literal words. */
export interface CallSite {
  readonly node: CallExpression | NewExpression | TaggedTemplateExpression;
  /** The name whose declaration says what is called: `readFileSync`, `spawn` of `Bun.spawn`. */
  readonly callee: Node;
  readonly calleeName: string;
  /** Each word a literal spells, or none where the code computes it. Empty when the call has no argument. */
  readonly words: ReadonlyArray<Option.Option<string>>;
}

/** A class's or interface's `extends` or `implements` entry. */
export interface HeritageEntry {
  readonly isImplements: boolean;
  /** The entry itself, whose type the compiler gives for an interface. */
  readonly entry: Node;
  /** The name it refers to, whose symbol says which declaration it is. */
  readonly expression: Node;
}

/** One declaration's syntax, before the compiler resolves anything in it. */
export interface SyntaxDeclaration {
  readonly path: ReadonlyArray<string>;
  readonly role: DeclarationRole;
  /** What runs, as kinds and texts, with types, comments and layout left out. */
  readonly runtimeText: string;
  /** Everything, types included, with comments and layout left out. */
  readonly fullText: string;
  /** Where it is, to find which declaration a compiler answer points into. Empty for the file's top level. */
  readonly spans: ReadonlyArray<{ readonly pos: number; readonly end: number }>;
  /** The names and literal element keys in what runs, in order, whose symbols say what it refers to. */
  readonly names: ReadonlyArray<Node>;
  /** `{ handler }` in an object literal, whose value, not its property, is what it refers to. */
  readonly shorthandNames: ReadonlyArray<Identifier>;
  /** `const { m } = service`: each property taken out refers to the member of that name. */
  readonly bindingPatterns: ReadonlyArray<ObjectBindingPattern>;
  /** Names assigned by destructuring, `({ m } = value)`, which count as every member of that name. */
  readonly assignedNames: ReadonlyArray<string>;
  /** The objects of `value[key]` with a computed key, whose type says which members it may use. */
  readonly computedReceivers: ReadonlyArray<Expression>;
  /** Every string literal and template part, each possibly a path it reads or runs. */
  readonly literals: ReadonlyArray<string>;
  /** Module names of what it loads: static imports and re-exports, and `import()` or `require()` of a literal. */
  readonly moduleSpecifiers: ReadonlyArray<Node>;
  readonly calls: ReadonlyArray<CallSite>;
  /** `import(expr)`, `require(expr)`, `eval` or `new Function`: code that can't be known from the source. */
  readonly runsComputedCode: boolean;
  readonly heritage: ReadonlyArray<HeritageEntry>;
  /** The object literal a member is a method of, whose contextual type says which members it is written for. */
  readonly maybeObjectLiteral: Option.Option<ObjectLiteralExpression>;
}

/** One runtime export declared in a file, before symbol resolution. */
export type SyntaxExport = Data.TaggedEnum<{
  /** Direct local declaration export: `export function X`, `export const X`, `export default ...`. */
  Local: { readonly name: string; readonly path: ReadonlyArray<string> };
  /** Named export specifier: `export { a as X }` or `export { a as X } from "./other"`. */
  Specifier: { readonly name: string; readonly node: Node };
  /** Namespace re-export: `export * as ns from "./other"`. */
  NamespaceReExport: { readonly name: string; readonly specifier: Node };
  /** Star re-export: `export * from "./other"`. */
  StarReExport: { readonly specifier: Node };
}>;
export const SyntaxExport = Data.taggedEnum<SyntaxExport>();

/** Every declaration of a file. The first is its top level. */
export interface SyntaxFile {
  readonly file: string;
  readonly source: SourceFile;
  readonly declarations: ReadonlyArray<SyntaxDeclaration>;
  /** Module specifiers of runtime `export ... from "..."` statements, for following barrel re-exports. */
  readonly reExportSpecifiers: ReadonlyArray<Node>;
  /** Top-level runtime exports of this file, for resolving `EntryPoint.Export`. */
  readonly exports: ReadonlyArray<SyntaxExport>;
}

interface Builder {
  readonly path: ReadonlyArray<string>;
  role: DeclarationRole;
  readonly runtime: Array<string>;
  readonly full: Array<string>;
  readonly spans: Array<{ readonly pos: number; readonly end: number }>;
  readonly names: Array<Node>;
  readonly shorthandNames: Array<Identifier>;
  readonly bindingPatterns: Array<ObjectBindingPattern>;
  readonly assignedNames: Array<string>;
  readonly computedReceivers: Array<Expression>;
  readonly literals: Array<string>;
  readonly moduleSpecifiers: Array<Node>;
  readonly calls: Array<CallSite>;
  runsComputedCode: boolean;
  readonly heritage: Array<HeritageEntry>;
  maybeObjectLiteral: Option.Option<ObjectLiteralExpression>;
}

/** Modifiers and markers that only types read. */
const TYPE_ONLY_TOKENS: ReadonlyArray<SyntaxKind> = [
  SyntaxKind.QuestionToken,
  SyntaxKind.ExclamationToken,
  SyntaxKind.PublicKeyword,
  SyntaxKind.PrivateKeyword,
  SyntaxKind.ProtectedKeyword,
  SyntaxKind.ReadonlyKeyword,
  SyntaxKind.OverrideKeyword,
  SyntaxKind.AbstractKeyword,
  SyntaxKind.DeclareKeyword,
];

/** The modifiers that make a constructor parameter a field too. */
const PARAMETER_PROPERTY_MODIFIERS: ReadonlyArray<SyntaxKind> = [
  SyntaxKind.PublicKeyword,
  SyntaxKind.PrivateKeyword,
  SyntaxKind.ProtectedKeyword,
  SyntaxKind.ReadonlyKeyword,
  SyntaxKind.OverrideKeyword,
];

const hasModifier = (node: Node, kinds: ReadonlyArray<SyntaxKind>): boolean =>
  Option.exists(Option.fromUndefinedOr(node.getModifiers()), (modifiers) => modifiers.some((modifier) => kinds.includes(modifier.kind)));

const isDeclared = (node: Node): boolean => hasModifier(node, [SyntaxKind.DeclareKeyword]);

const isTypeOnlyImport = (node: Node): boolean =>
  is.isImportDeclaration(node) &&
  Option.exists(Option.fromUndefinedOr(node.importClause), (clause) => Option.contains(Option.fromUndefinedOr(clause.phaseModifier), SyntaxKind.TypeKeyword));

/** Whether a node is erased before anything runs: a type, a type-only import or export, a declared value, an overload. */
export function isTypeOnly(node: Node): boolean {
  if (is.isTypeNode(node)) return !is.isExpressionWithTypeArguments(node);
  if (TYPE_ONLY_TOKENS.includes(node.kind)) return true;
  if (is.isTypeParameterDeclaration(node) || is.isInterfaceDeclaration(node) || is.isTypeAliasDeclaration(node) || is.isIndexSignatureDeclaration(node)) {
    return true;
  }
  if (is.isHeritageClause(node)) return node.token === SyntaxKind.ImplementsKeyword;
  if (is.isParameterDeclaration(node)) return is.isIdentifier(node.name) && node.name.text === "this";
  if (is.isFunctionDeclaration(node) || is.isMethodDeclaration(node) || is.isConstructorDeclaration(node)) {
    return Option.isNone(Option.fromUndefinedOr(node.body)) || isDeclared(node);
  }
  if (is.isImportDeclaration(node)) return isTypeOnlyImport(node);
  if (is.isImportSpecifier(node) || is.isExportSpecifier(node) || is.isExportDeclaration(node) || is.isImportEqualsDeclaration(node)) return node.isTypeOnly;
  if (is.isModuleDeclaration(node)) return is.isStringLiteral(node.name) || isDeclared(node);
  return isDeclared(node);
}

/** Casts, `!`, `satisfies`, instantiation expressions and parentheses: what runs is the expression inside. */
export function innerExpression(node: Node): Option.Option<Expression> {
  if (
    is.isAsExpression(node) ||
    is.isSatisfiesExpression(node) ||
    is.isNonNullExpression(node) ||
    is.isTypeAssertion(node) ||
    is.isExpressionWithTypeArguments(node) ||
    is.isParenthesizedExpression(node)
  ) {
    return Option.some(node.expression);
  }
  return Option.none();
}

const isTransparent = (node: Node): boolean => Option.isSome(innerExpression(node));

/** What a node adds beyond its kind: a name's or literal's text, an operator, `let` or `const`. */
function detailOf(node: Node, source: SourceFile): string {
  if (is.isIdentifier(node) || is.isPrivateIdentifier(node)) return node.text;
  if (is.isLiteralExpression(node) || is.isTemplateLiteralToken(node)) return JSON.stringify(node.text);
  if (node.kind === SyntaxKind.JsxText) return JSON.stringify(node.getText(source).replace(/\s+/g, " ").trim());
  if (is.isPrefixUnaryExpression(node) || is.isPostfixUnaryExpression(node)) return String(node.operator);
  if (is.isVariableDeclarationList(node)) return String(node.flags & NodeFlags.BlockScoped);
  if (is.isHeritageClause(node)) return String(node.token);
  if (is.isMetaProperty(node)) return String(node.keywordToken);
  if (is.isImportClause(node)) return Option.match(Option.fromUndefinedOr(node.phaseModifier), { onNone: () => "", onSome: String });
  if (is.isParameterDeclaration(node) && hasModifier(node, PARAMETER_PROPERTY_MODIFIERS)) return "field";
  return "";
}

/**
 * A node's syntax as text. `runtime` leaves out what only types read, so two texts are equal exactly when the same code runs;
 * `omit` leaves out the parts that are declarations of their own.
 */
export function fingerprintOf(input: {
  readonly node: Node;
  readonly source: SourceFile;
  readonly runtime: boolean;
  readonly omit: (node: Node) => boolean;
}): string {
  const { source, runtime, omit } = input;
  const parts: Array<string> = [];
  const visit = (node: Node): void => {
    if (omit(node) || (runtime && isTypeOnly(node))) return;
    // Parentheses only group, which the tree's shape already says, and the formatter adds and drops them.
    const isSkipped = runtime ? isTransparent(node) : is.isParenthesizedExpression(node);
    if (!isSkipped) parts.push(`${node.kind}:${detailOf(node, source)}`);
    node.forEachChild(visit);
  };
  visit(input.node);
  return parts.join(" ");
}

/** A property's name as written, with a computed one as `[its expression]`. */
export function propertyNameText(name: PropertyName, source: SourceFile): string {
  if (is.isComputedPropertyName(name)) return `[${name.expression.getText(source)}]`;
  return name.text;
}

/** The names a variable declaration binds, in its destructuring patterns too. */
function boundNames(name: BindingName): ReadonlyArray<Identifier> {
  if (is.isIdentifier(name)) return [name];
  return name.elements.flatMap((element) => Option.match(Option.fromUndefinedOr(element.name), { onNone: () => [], onSome: boundNames }));
}

/**
 * Whether evaluating an initializer can do anything but make its value. Only what plainly can't counts: literals, names,
 * functions, and objects and arrays of those. A call, a property read (a getter may run) or a spread (which iterates) can.
 */
export function isPure(node: Expression): boolean {
  const maybeInner = innerExpression(node);
  if (Option.isSome(maybeInner)) return isPure(maybeInner.value);
  if (is.isLiteralExpression(node) || is.isIdentifier(node) || is.isArrowFunction(node) || is.isFunctionExpression(node)) return true;
  if ([SyntaxKind.TrueKeyword, SyntaxKind.FalseKeyword, SyntaxKind.NullKeyword].includes(node.kind)) return true;
  if (is.isPrefixUnaryExpression(node)) return is.isLiteralExpression(node.operand);
  if (is.isArrayLiteralExpression(node)) return node.elements.every((element) => !is.isSpreadElement(element) && isPure(element));
  if (is.isObjectLiteralExpression(node)) {
    return node.properties.every((property) => {
      if (is.isShorthandPropertyAssignment(property) || is.isMethodDeclaration(property)) return true;
      if (is.isPropertyAssignment(property)) return !is.isComputedPropertyName(property.name) && isPure(property.initializer);
      return false;
    });
  }
  return false;
}

/** `({ a, b: c } = value)`: an object literal written to, not read. */
function isDestructuringTarget(literal: ObjectLiteralExpression): boolean {
  let node: Node = literal;
  while (is.isParenthesizedExpression(node.parent)) node = node.parent;
  const { parent } = node;
  return is.isBinaryExpression(parent) && parent.operatorToken.kind === SyntaxKind.EqualsToken && parent.left === node;
}

/** `Impl.mockLayer(...)`: effective-modules makes a stand-in and never constructs `Impl`, so the class doesn't count as made. */
function isMockLayerReceiver(node: Identifier): boolean {
  const { parent } = node;
  return is.isPropertyAccessExpression(parent) && parent.expression === node && is.isIdentifier(parent.name) && parent.name.text === "mockLayer";
}

const splitWords = (text: string): ReadonlyArray<Option.Option<string>> =>
  text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map(Option.some);

/** The words an argument spells: a literal's words, an array's, `{ command, args }` or `{ cmd }`, or none where computed. */
function wordsOf(node: Expression): ReadonlyArray<Option.Option<string>> {
  if (is.isParenthesizedExpression(node) || is.isAsExpression(node) || is.isSatisfiesExpression(node)) return wordsOf(node.expression);
  if (is.isStringLiteral(node) || is.isNoSubstitutionTemplateLiteral(node)) return splitWords(node.text);
  if (is.isTemplateExpression(node)) return [...splitWords(node.head.text), Option.none()];
  if (is.isArrayLiteralExpression(node)) return node.elements.flatMap((element) => (is.isSpreadElement(element) ? [Option.none<string>()] : wordsOf(element)));
  if (is.isObjectLiteralExpression(node)) {
    const valueOf = (name: string): Option.Option<Expression> =>
      pipe(
        node.properties,
        Arr.findFirst((property) => is.isPropertyAssignment(property) && is.isIdentifier(property.name) && property.name.text === name),
        Option.flatMap((property) => (is.isPropertyAssignment(property) ? Option.some(property.initializer) : Option.none())),
      );
    const maybeCmd = valueOf("cmd");
    if (Option.isSome(maybeCmd)) return wordsOf(maybeCmd.value);
    const maybeCommand = valueOf("command");
    if (Option.isNone(maybeCommand)) return [Option.none()];
    return [...wordsOf(maybeCommand.value), ...Option.match(valueOf("args"), { onNone: () => [], onSome: wordsOf })];
  }
  return [Option.none()];
}

function wordsOfArguments(args: NodeArray<Expression>): ReadonlyArray<Option.Option<string>> {
  return Option.match(Arr.head(args), {
    onNone: () => [],
    onSome: (first) => [
      ...wordsOf(first),
      ...Option.match(
        Option.filter(Arr.get(args, 1), (second) => is.isArrayLiteralExpression(second)),
        { onNone: () => [], onSome: wordsOf },
      ),
    ],
  });
}

/** The name a call is made through: `f` of `f()`, `m` of `a.b.m()`. */
export function calleeNameOf(node: Expression): Option.Option<Identifier> {
  if (is.isIdentifier(node)) return Option.some(node);
  if (is.isPropertyAccessExpression(node) && is.isIdentifier(node.name)) return Option.some(node.name);
  if (is.isParenthesizedExpression(node)) return calleeNameOf(node.expression);
  return Option.none();
}

const isLiteralKey = (node: Expression): boolean => is.isStringLiteral(node) || is.isNumericLiteral(node) || is.isNoSubstitutionTemplateLiteral(node);

const isImportCall = (node: Expression): boolean => node.kind === SyntaxKind.ImportKeyword || (is.isIdentifier(node) && node.text === "require");

const isCodeFromText = (node: Expression): boolean => is.isIdentifier(node) && (node.text === "eval" || node.text === "Function");

/** Records what one node in what runs says about its declaration. */
function collectAt(node: Node, builder: Builder): void {
  if (is.isIdentifier(node)) {
    if (isMockLayerReceiver(node)) return;
    const { parent } = node;
    if (is.isShorthandPropertyAssignment(parent) && parent.name === node) {
      if (is.isObjectLiteralExpression(parent.parent) && isDestructuringTarget(parent.parent)) builder.assignedNames.push(node.text);
      else builder.shorthandNames.push(node);
      return;
    }
    if (is.isPropertyAssignment(parent) && parent.name === node && is.isObjectLiteralExpression(parent.parent) && isDestructuringTarget(parent.parent)) {
      builder.assignedNames.push(node.text);
    }
    builder.names.push(node);
    return;
  }
  if (is.isPrivateIdentifier(node)) {
    builder.names.push(node);
    return;
  }
  if (is.isStringLiteral(node) || is.isNoSubstitutionTemplateLiteral(node) || is.isTemplateHead(node) || is.isTemplateMiddle(node) || is.isTemplateTail(node)) {
    builder.literals.push(node.text);
    return;
  }
  if (is.isElementAccessExpression(node)) {
    if (isLiteralKey(node.argumentExpression)) builder.names.push(node.argumentExpression);
    else builder.computedReceivers.push(node.expression);
    return;
  }
  if (is.isObjectBindingPattern(node)) {
    builder.bindingPatterns.push(node);
    return;
  }
  if (is.isCallExpression(node)) {
    if (isImportCall(node.expression)) {
      Option.match(Option.filter(Arr.head(node.arguments), is.isStringLiteralLikeNode), {
        onNone: () => {
          builder.runsComputedCode = true;
        },
        onSome: (specifier) => {
          builder.moduleSpecifiers.push(specifier);
        },
      });
    }
    if (isCodeFromText(node.expression)) builder.runsComputedCode = true;
    for (const callee of Option.toArray(calleeNameOf(node.expression))) {
      builder.calls.push({ node, callee, calleeName: callee.text, words: wordsOfArguments(node.arguments) });
    }
    return;
  }
  if (is.isNewExpression(node)) {
    if (isCodeFromText(node.expression)) builder.runsComputedCode = true;
    const maybeArgs = Option.fromUndefinedOr(node.arguments);
    for (const callee of Option.toArray(calleeNameOf(node.expression))) {
      builder.calls.push({ node, callee, calleeName: callee.text, words: Option.match(maybeArgs, { onNone: () => [], onSome: wordsOfArguments }) });
    }
    return;
  }
  if (is.isTaggedTemplateExpression(node)) {
    for (const callee of Option.toArray(calleeNameOf(node.tag))) {
      builder.calls.push({ node, callee, calleeName: callee.text, words: wordsOf(node.template) });
    }
  }
}

/** Records everything that runs in `node` for `builder`, leaving out what `omit` says is a declaration of its own. */
function gather(input: { readonly node: Node; readonly builder: Builder; readonly omit: (node: Node) => boolean }): void {
  const { builder, omit } = input;
  const visit = (node: Node): void => {
    if (omit(node) || isTypeOnly(node)) return;
    collectAt(node, builder);
    node.forEachChild(visit);
  };
  visit(input.node);
}

const nothingOmitted = (_node: Node): boolean => false;

/**
 * A method of an object literal whose body can't run while the object is made: a plain name, no decorator, no default value,
 * and a body. A getter, a computed key, a decorator or a default value may run then, so those stay with the expression.
 */
function isDeferrable(method: MethodDeclaration): boolean {
  const hasBody = Option.isSome(Option.fromUndefinedOr(method.body));
  if (!is.isObjectLiteralExpression(method.parent) || is.isComputedPropertyName(method.name) || !hasBody) return false;
  let hasDecoratorOrDefault = false;
  method.forEachChild((child) => {
    if (is.isDecorator(child)) hasDecoratorOrDefault = true;
    if (is.isParameterDeclaration(child) && Option.isSome(Option.fromUndefinedOr(child.initializer))) hasDecoratorOrDefault = true;
  });
  return !hasDecoratorOrDefault;
}

/**
 * The methods written directly in an expression that runs when the file loads. Nothing inside a function is looked at: a
 * function there may be called right away, as `(() => ({ run() {} }))()`, and then what it holds runs too.
 */
function deferredMethods(node: Node): ReadonlyArray<MethodDeclaration> {
  const found: Array<MethodDeclaration> = [];
  const visit = (current: Node): void => {
    if (is.isMethodDeclaration(current)) {
      if (isDeferrable(current)) found.push(current);
      return;
    }
    if (is.isFunctionLike(current) || is.isClassExpression(current)) return;
    current.forEachChild(visit);
  };
  node.forEachChild(visit);
  return found;
}

/** Reads a file's declarations. */
export function readSyntax(input: { readonly source: SourceFile; readonly file: string }): SyntaxFile {
  const { source, file } = input;
  const builders = new Map<string, Builder>();
  const reExportSpecifiers: Array<Node> = [];
  const fileExports: Array<SyntaxExport> = [];
  const builderFor = (path: ReadonlyArray<string>, role: DeclarationRole): Builder => {
    const key = JSON.stringify(path);
    const maybeExisting = Option.fromUndefinedOr(builders.get(key));
    if (Option.isSome(maybeExisting)) {
      // Overloads and merged declarations share one name: what runs wins over what only types.
      if (maybeExisting.value.role._tag === "Type" && role._tag !== "Type") maybeExisting.value.role = role;
      return maybeExisting.value;
    }
    const builder: Builder = {
      path,
      role,
      runtime: [],
      full: [],
      spans: [],
      names: [],
      shorthandNames: [],
      bindingPatterns: [],
      assignedNames: [],
      computedReceivers: [],
      literals: [],
      moduleSpecifiers: [],
      calls: [],
      runsComputedCode: false,
      heritage: [],
      maybeObjectLiteral: Option.none(),
    };
    builders.set(key, builder);
    return builder;
  };
  const moduleBuilder = builderFor([], DeclarationRole.Module());
  const fingerprints = (node: Node, omit: (node: Node) => boolean) => ({
    runtime: fingerprintOf({ node, source, runtime: true, omit }),
    full: fingerprintOf({ node, source, runtime: false, omit }),
  });
  /** `node` belongs to `builder` whole: its text, its span and what it refers to. */
  const own = (builder: Builder, node: Node, omit: (node: Node) => boolean) => {
    const { runtime, full } = fingerprints(node, omit);
    builder.runtime.push(runtime);
    builder.full.push(full);
    builder.spans.push({ pos: node.pos, end: node.end });
    gather({ node, builder, omit });
  };
  /**
   * `node` runs when the file loads: the top level gets what runs of it, and the declaration keeps only its types. The bodies of
   * methods written in it, as in `command({ *run() {} })`, don't run then: each becomes a member of the file's top level, which
   * makes the object as the file loads, and runs only once something uses a member of the type the object is written for.
   */
  const ownAtLoad = (builder: Builder, node: Node) => {
    const deferred = deferredMethods(node);
    const bodies = new Set<Node>(deferred.flatMap((method) => Option.toArray(Option.fromUndefinedOr(method.body))));
    const isDeferredBody = (child: Node) => bodies.has(child);
    // A renamed method still changes the object the file makes, so the name stays in the fingerprint; but the top level refers
    // to nothing through it, and gathering it would make the top level refer to the method and run it whenever the file loads.
    const methods = new Set<Node>(deferred);
    const isDeferredMethod = (child: Node) => methods.has(child);
    const { runtime, full } = fingerprints(node, isDeferredBody);
    moduleBuilder.runtime.push(runtime);
    moduleBuilder.full.push(full);
    gather({ node, builder: moduleBuilder, omit: isDeferredMethod });
    builder.full.push(full);
    builder.spans.push({ pos: node.pos, end: node.end });
    for (const method of deferred) {
      const name = propertyNameText(method.name, source);
      const memberBuilder = builderFor([...builder.path, name], DeclarationRole.Member({ ownerPath: [], name, isAccessor: false }));
      memberBuilder.maybeObjectLiteral = Option.filter(Option.some(method.parent), is.isObjectLiteralExpression);
      for (const body of Option.toArray(Option.fromUndefinedOr(method.body))) own(memberBuilder, body, nothingOmitted);
      // `greet.run` resolves to the method itself, which starts before its body.
      memberBuilder.spans.push({ pos: method.pos, end: method.end });
    }
  };
  const recordHeritage = (builder: Builder, maybeClauses: Option.Option<NodeArray<HeritageClause>>) => {
    for (const clause of Option.getOrElse(maybeClauses, () => [])) {
      for (const entry of clause.types) {
        builder.heritage.push({
          isImplements: clause.token === SyntaxKind.ImplementsKeyword,
          entry,
          expression: is.isExpressionWithTypeArguments(entry) ? entry.expression : entry,
        });
      }
    }
  };

  const visitClass = (node: ClassDeclaration, container: ReadonlyArray<string>) => {
    const classPath = [...container, Option.match(Option.fromUndefinedOr(node.name), { onNone: () => "default", onSome: (name) => name.text })];
    if (isDeclared(node)) {
      own(builderFor(classPath, DeclarationRole.Type()), node, nothingOmitted);
      return;
    }
    const classBuilder = builderFor(classPath, DeclarationRole.Class());
    recordHeritage(classBuilder, Option.fromUndefinedOr(node.heritageClauses));
    const isMethodLike = (member: Node) => is.isMethodDeclaration(member) || is.isGetAccessorDeclaration(member) || is.isSetAccessorDeclaration(member);
    const isStatic = (member: Node) => hasModifier(member, [SyntaxKind.StaticKeyword]);
    const runsAtDefinition = (member: Node) => is.isClassStaticBlockDeclaration(member) || (is.isPropertyDeclaration(member) && isStatic(member));
    // The class's own declaration is its constructor, its instance fields and what it extends.
    const isOtherDeclaration = (child: Node) => child.parent === node && (isMethodLike(child) || runsAtDefinition(child) || is.isDecorator(child));
    own(classBuilder, node, isOtherDeclaration);
    // What runs when the class is defined: decorators, static fields and blocks, computed member names, what it extends.
    const definitionParts: Array<Node> = [];
    node.forEachChild((child) => {
      if (is.isDecorator(child) || runsAtDefinition(child) || is.isHeritageClause(child)) definitionParts.push(child);
      if (isMethodLike(child) || is.isPropertyDeclaration(child)) {
        child.forEachChild((part) => {
          if (is.isDecorator(part) || is.isComputedPropertyName(part)) definitionParts.push(part);
        });
      }
    });
    for (const part of definitionParts) {
      const { runtime, full } = fingerprints(part, nothingOmitted);
      moduleBuilder.runtime.push(runtime);
      moduleBuilder.full.push(full);
      gather({ node: part, builder: moduleBuilder, omit: nothingOmitted });
    }
    for (const member of node.members) {
      if (!(is.isMethodDeclaration(member) || is.isGetAccessorDeclaration(member) || is.isSetAccessorDeclaration(member))) continue;
      const name = propertyNameText(member.name, source);
      const isAccessor = !is.isMethodDeclaration(member);
      const keyName = is.isGetAccessorDeclaration(member) ? `get ${name}` : is.isSetAccessorDeclaration(member) ? `set ${name}` : name;
      const memberBuilder = builderFor([...classPath, keyName], DeclarationRole.Member({ ownerPath: classPath, name, isAccessor }));
      own(memberBuilder, member, (child) => child.parent === member && (is.isDecorator(child) || is.isComputedPropertyName(child)));
    }
  };

  const visitVariable = (node: VariableDeclaration, container: ReadonlyArray<string>, declared: boolean) => {
    const names = boundNames(node.name);
    if (declared) {
      for (const name of names) own(builderFor([...container, name.text], DeclarationRole.Type()), node, nothingOmitted);
      return;
    }
    const maybeInitializer = Option.fromUndefinedOr(node.initializer);
    const flags = `${node.parent.flags & NodeFlags.BlockScoped}`;
    if (Option.match(maybeInitializer, { onNone: () => true, onSome: isPure })) {
      for (const name of names) {
        const builder = builderFor([...container, name.text], DeclarationRole.Value());
        builder.runtime.push(flags);
        own(builder, node, nothingOmitted);
      }
      return;
    }
    moduleBuilder.runtime.push(flags);
    for (const name of names) ownAtLoad(builderFor([...container, name.text], DeclarationRole.Value()), node);
  };

  const visitStatements = (statements: NodeArray<Statement>, container: ReadonlyArray<string>) => {
    for (const statement of statements) {
      if (is.isImportDeclaration(statement) || is.isExportDeclaration(statement) || is.isImportEqualsDeclaration(statement)) {
        if (isTypeOnly(statement)) continue;
        // What loading the file runs is which modules it loads; the names it takes from them are each user's bindings.
        const maybeSpecifier = is.isImportDeclaration(statement)
          ? Option.some(statement.moduleSpecifier)
          : is.isExportDeclaration(statement)
            ? Option.fromUndefinedOr(statement.moduleSpecifier)
            : is.isExternalModuleReference(statement.moduleReference)
              ? Option.some(statement.moduleReference.expression)
              : Option.none();
        const maybeLiteralSpecifier = Option.filter(maybeSpecifier, is.isStringLiteralLikeNode);
        for (const specifier of Option.toArray(maybeLiteralSpecifier)) {
          const phase = is.isImportDeclaration(statement)
            ? Option.match(Option.fromUndefinedOr(statement.importClause), { onNone: () => "", onSome: (clause) => detailOf(clause, source) })
            : "";
          const text = `${statement.kind}${phase}${JSON.stringify(specifier.text)}`;
          moduleBuilder.runtime.push(text);
          moduleBuilder.full.push(text);
          moduleBuilder.moduleSpecifiers.push(specifier);
          moduleBuilder.literals.push(specifier.text);
          if (is.isExportDeclaration(statement)) reExportSpecifiers.push(specifier);
        }
        if (container.length === 0 && is.isExportDeclaration(statement)) {
          const maybeExportClause = Option.fromUndefinedOr(statement.exportClause);
          if (Option.isNone(maybeExportClause)) {
            for (const specifier of Option.toArray(maybeLiteralSpecifier)) {
              fileExports.push(SyntaxExport.StarReExport({ specifier }));
            }
          } else {
            let hasSpecifier = false;
            let maybeNamespaceName = Option.none<Identifier>();
            maybeExportClause.value.forEachChild((child) => {
              if (is.isExportSpecifier(child)) {
                hasSpecifier = true;
                if (!child.isTypeOnly) {
                  fileExports.push(SyntaxExport.Specifier({ name: child.name.text, node: child.name }));
                }
              } else if (is.isIdentifier(child)) {
                maybeNamespaceName = Option.some(child);
              }
            });
            if (!hasSpecifier && Option.isSome(maybeNamespaceName) && Option.isSome(maybeLiteralSpecifier)) {
              fileExports.push(SyntaxExport.NamespaceReExport({ name: maybeNamespaceName.value.text, specifier: maybeLiteralSpecifier.value }));
            }
          }
        }
        if (is.isImportEqualsDeclaration(statement) && !is.isExternalModuleReference(statement.moduleReference)) {
          ownAtLoad(builderFor([...container, statement.name.text], DeclarationRole.Value()), statement);
        }
        continue;
      }
      if (is.isFunctionDeclaration(statement)) {
        const name = Option.match(Option.fromUndefinedOr(statement.name), { onNone: () => "default", onSome: (identifier) => identifier.text });
        const typeOnly = isTypeOnly(statement);
        own(builderFor([...container, name], typeOnly ? DeclarationRole.Type() : DeclarationRole.Value()), statement, nothingOmitted);
        if (container.length === 0 && !typeOnly && hasModifier(statement, [SyntaxKind.ExportKeyword])) {
          const exportName = hasModifier(statement, [SyntaxKind.DefaultKeyword]) ? "default" : name;
          fileExports.push(SyntaxExport.Local({ name: exportName, path: [name] }));
        }
        continue;
      }
      if (is.isClassDeclaration(statement)) {
        visitClass(statement, container);
        if (container.length === 0 && !isDeclared(statement) && hasModifier(statement, [SyntaxKind.ExportKeyword])) {
          const declName = Option.match(Option.fromUndefinedOr(statement.name), { onNone: () => "default", onSome: (identifier) => identifier.text });
          const exportName = hasModifier(statement, [SyntaxKind.DefaultKeyword]) ? "default" : declName;
          fileExports.push(SyntaxExport.Local({ name: exportName, path: [declName] }));
        }
        continue;
      }
      if (is.isInterfaceDeclaration(statement)) {
        const interfacePath = [...container, statement.name.text];
        const builder = builderFor(interfacePath, DeclarationRole.Type());
        own(builder, statement, nothingOmitted);
        recordHeritage(builder, Option.fromUndefinedOr(statement.heritageClauses));
        for (const member of statement.members) {
          if (!(is.isPropertySignatureDeclaration(member) || is.isMethodSignatureDeclaration(member))) continue;
          const name = propertyNameText(member.name, source);
          own(builderFor([...interfacePath, name], DeclarationRole.TypeMember({ ownerPath: interfacePath, name })), member, nothingOmitted);
        }
        continue;
      }
      if (is.isTypeAliasDeclaration(statement)) {
        own(builderFor([...container, statement.name.text], DeclarationRole.Type()), statement, nothingOmitted);
        continue;
      }
      if (is.isEnumDeclaration(statement)) {
        const builder = builderFor([...container, statement.name.text], isDeclared(statement) ? DeclarationRole.Type() : DeclarationRole.Value());
        const literalOnly = statement.members.every((member) =>
          Option.match(Option.fromUndefinedOr(member.initializer), { onNone: () => true, onSome: isPure }),
        );
        if (literalOnly || isDeclared(statement)) own(builder, statement, nothingOmitted);
        else ownAtLoad(builder, statement);
        if (container.length === 0 && !isDeclared(statement) && hasModifier(statement, [SyntaxKind.ExportKeyword])) {
          fileExports.push(SyntaxExport.Local({ name: statement.name.text, path: [statement.name.text] }));
        }
        continue;
      }
      if (is.isModuleDeclaration(statement)) {
        if (isTypeOnly(statement) || !is.isIdentifier(statement.name)) {
          own(builderFor([...container, statement.name.text], DeclarationRole.Type()), statement, nothingOmitted);
          continue;
        }
        let maybeBody = Option.fromUndefinedOr(statement.body);
        const namespacePath = [...container, statement.name.text];
        while (Option.isSome(maybeBody) && is.isModuleDeclaration(maybeBody.value)) {
          namespacePath.push(maybeBody.value.name.text);
          maybeBody = Option.fromUndefinedOr(maybeBody.value.body);
        }
        for (const block of Option.toArray(Option.filter(maybeBody, is.isModuleBlock))) visitStatements(block.statements, namespacePath);
        if (container.length === 0 && hasModifier(statement, [SyntaxKind.ExportKeyword])) {
          fileExports.push(SyntaxExport.Local({ name: statement.name.text, path: [statement.name.text] }));
        }
        continue;
      }
      if (is.isVariableStatement(statement)) {
        const declared = isDeclared(statement);
        const exported = container.length === 0 && !declared && hasModifier(statement, [SyntaxKind.ExportKeyword]);
        for (const declaration of statement.declarationList.declarations) {
          visitVariable(declaration, container, declared);
          if (exported) {
            for (const id of boundNames(declaration.name)) fileExports.push(SyntaxExport.Local({ name: id.text, path: [id.text] }));
          }
        }
        continue;
      }
      if (is.isExportAssignment(statement)) {
        const builder = builderFor([...container, "default"], DeclarationRole.Value());
        if (isPure(statement.expression)) own(builder, statement, nothingOmitted);
        else ownAtLoad(builder, statement);
        if (container.length === 0) fileExports.push(SyntaxExport.Local({ name: "default", path: ["default"] }));
        continue;
      }
      // Every other statement runs when the file loads, functions written inside it included.
      const { runtime, full } = fingerprints(statement, nothingOmitted);
      moduleBuilder.runtime.push(runtime);
      moduleBuilder.full.push(full);
      gather({ node: statement, builder: moduleBuilder, omit: nothingOmitted });
    }
  };
  visitStatements(source.statements, []);

  return {
    file,
    source,
    reExportSpecifiers,
    exports: fileExports,
    declarations: [...builders.values()].map((builder) => ({
      path: builder.path,
      role: builder.role,
      runtimeText: builder.runtime.join("\n"),
      fullText: builder.full.join("\n"),
      spans: builder.spans,
      names: builder.names,
      shorthandNames: builder.shorthandNames,
      bindingPatterns: builder.bindingPatterns,
      assignedNames: builder.assignedNames,
      computedReceivers: builder.computedReceivers,
      literals: builder.literals,
      moduleSpecifiers: builder.moduleSpecifiers,
      calls: builder.calls,
      runsComputedCode: builder.runsComputedCode,
      heritage: builder.heritage,
      maybeObjectLiteral: builder.maybeObjectLiteral,
    })),
  };
}
