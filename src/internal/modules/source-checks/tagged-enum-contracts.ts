import { Array as Arr, Data, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import {
  type EntityName,
  type EnumDeclaration,
  type Identifier,
  type Node,
  type SourceFile,
  SyntaxKind,
  type TypeAliasDeclaration,
  type TypeNode,
  type TypeReferenceNode,
  type UnionTypeNode,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, SymbolFlags, type Type, type Symbol as TypeSymbol, TypeFlags } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, findingAt, isEffects } from "./typed-rule";

/*
 * Checks that exported shared contracts with a known, closed set of cases use Effect's `Data.TaggedEnum` rather than
 * closed literal unions, handwritten discriminated unions, or TypeScript enums. Leaves open sets (arbitrary strings,
 * template literals, `string & {}`), `boolean`, single literals, key-selection type operators (`keyof`, `Pick`, `Omit`,
 * `Record`, mapped types, custom key-filtering generics), Effect service requirements channels, `effective-modules`
 * module registry enums, class unions (such as `Data.TaggedError` hierarchies), test/e2e code, and external types alone.
 */

export const TAGGED_ENUM_RULE_NAME = "tagged-enum-contract";

/** Test files (including type tests) and test/e2e support folders, matching `bunfig.toml`'s test/e2e convention. */
const TEST_FILE = /\.(?:test|spec)(?:-d)?\.[cm]?[jt]sx?$|(?:^|\/)(?:test|e2e)\//;

/** Declarations that belong to installed packages or TypeScript's bundled standard libraries. */
const EXTERNAL_SOURCE = /(?:[\\/]node_modules[\\/]|^bundled:)/;

const EFFECTIVE_MODULES_SOURCE = /[\\/]effective-modules[\\/]/;

/** Built-in utility types whose type arguments select property keys or filter union members rather than defining runtime cases. */
const KEY_POSITION_UTILITIES: ReadonlyMap<string, ReadonlyArray<number>> = new Map([
  ["Pick", [1]],
  ["Omit", [1]],
  ["Exclude", [1]],
  ["Extract", [1]],
  ["Record", [0]],
]);

/** Effect / effective-modules type constructors whose type arguments carry service dependency unions (`R`), not runtime values. */
const SERVICE_REQUIREMENT_POSITIONS: ReadonlyMap<string, ReadonlyArray<number>> = new Map([
  ["Effect", [2]],
  ["EffectGen", [2]],
  ["Return", [2]],
  ["Layer", [0, 2]],
]);

type ClosedCaseKind = Data.TaggedEnum<{
  readonly LiteralUnion: { readonly count: number };
  readonly DiscriminatedUnion: { readonly discriminant: string; readonly count: number };
  readonly TypeScriptEnum: {};
}>;
const ClosedCaseKind = Data.taggedEnum<ClosedCaseKind>();

type TypeOrigin = Data.TaggedEnum<{
  readonly TaggedEnum: {};
  readonly External: {};
  readonly KeyOf: {};
  readonly Local: {};
}>;
const TypeOrigin = Data.taggedEnum<TypeOrigin>();

/** One candidate exported contract declaration or inline union to inspect in a file. */
type ContractCandidate = Data.TaggedEnum<{
  readonly Alias: { readonly declaration: TypeAliasDeclaration };
  readonly Enum: { readonly declaration: EnumDeclaration };
  readonly InlineUnion: { readonly node: UnionTypeNode };
  readonly ReferencedLocalAlias: { readonly declaration: TypeAliasDeclaration };
}>;
const ContractCandidate = Data.taggedEnum<ContractCandidate>();

const isExternalSymbol = (symbol: TypeSymbol): boolean => symbol.declarations.length > 0 && symbol.declarations.every(({ path }) => EXTERNAL_SOURCE.test(path));

const isTaggedEnumSymbol = (symbol: TypeSymbol): boolean => symbol.name === "TaggedEnum" && isEffects(symbol);

const isEffectiveModulesSymbol = (symbol: TypeSymbol): boolean => symbol.declarations.some(({ path }) => EFFECTIVE_MODULES_SOURCE.test(path));

const hasExportModifier = (maybeModifiers: Option.Option<ReadonlyArray<Node>>): boolean =>
  Option.exists(maybeModifiers, (modifiers) => modifiers.some(is.isExportKeyword));

const hasPrivateOrProtectedModifier = (maybeModifiers: Option.Option<ReadonlyArray<Node>>): boolean =>
  Option.exists(maybeModifiers, (modifiers) =>
    modifiers.some((modifier) => modifier.kind === SyntaxKind.PrivateKeyword || modifier.kind === SyntaxKind.ProtectedKeyword),
  );

const unwrapParens = (node: TypeNode): TypeNode => (is.isParenthesizedTypeNode(node) ? unwrapParens(node.type) : node);

const typeNameNode = (name: EntityName) => (is.isQualifiedName(name) ? name.right : name);

/** Local names imported from `"effective-modules"` for `interfaces(...)` (including namespace imports). */
function effectiveModulesInterfacesNames(source: SourceFile): { readonly direct: ReadonlySet<string>; readonly namespaces: ReadonlySet<string> } {
  const direct = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!is.isImportDeclaration(statement)) continue;
    if (!is.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== "effective-modules") continue;
    const maybeClause = Option.fromUndefinedOr(statement.importClause);
    if (Option.isNone(maybeClause)) continue;
    const maybeBindings = Option.fromUndefinedOr(maybeClause.value.namedBindings);
    if (Option.isNone(maybeBindings)) continue;
    if (is.isNamespaceImport(maybeBindings.value)) {
      namespaces.add(maybeBindings.value.name.text);
    } else if (is.isNamedImports(maybeBindings.value)) {
      for (const spec of maybeBindings.value.elements) {
        const imported = Option.getOrElse(Option.fromUndefinedOr(spec.propertyName), () => spec.name);
        if (imported.text === "interfaces") direct.add(spec.name.text);
      }
    }
  }
  return { direct, namespaces };
}

/** Enum names in `source` passed to `effective-modules`'s `interfaces(MyModules)` service registry builder. */
function collectModuleRegistryEnumNames(source: SourceFile): ReadonlySet<string> {
  const { direct, namespaces } = effectiveModulesInterfacesNames(source);
  const names = new Set<string>();
  if (direct.size === 0 && namespaces.size === 0) return names;
  const isInterfacesCall = (callee: Node): boolean => {
    if (is.isIdentifier(callee)) return direct.has(callee.text);
    if (is.isPropertyAccessExpression(callee) && is.isIdentifier(callee.expression)) {
      return namespaces.has(callee.expression.text) && callee.name.text === "interfaces";
    }
    return false;
  };
  const visit = (node: Node): void => {
    if (is.isCallExpression(node) && isInterfacesCall(node.expression)) {
      for (const arg of node.arguments) {
        if (is.isIdentifier(arg)) names.add(arg.text);
      }
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return names;
}

/** Names declared at top level in `source` and exported via `export { Name }` or `export default Name`. */
function collectLocallyExportedNames(source: SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (is.isExportDeclaration(statement) && Option.isNone(Option.fromUndefinedOr(statement.moduleSpecifier))) {
      const maybeClause = Option.fromUndefinedOr(statement.exportClause);
      if (Option.isSome(maybeClause) && is.isNamedExports(maybeClause.value)) {
        for (const element of maybeClause.value.elements) {
          const localName = Option.getOrElse(Option.fromUndefinedOr(element.propertyName), () => element.name);
          if (is.isIdentifier(localName)) names.add(localName.text);
        }
      }
    }
    if (is.isExportAssignment(statement) && is.isIdentifier(statement.expression)) {
      names.add(statement.expression.text);
    }
  }
  return names;
}

/** Top-level non-exported `type` aliases in `source`, indexed by name so exposure through an exported contract can be reported once. */
function collectLocalTypeAliases(source: SourceFile, exportedNames: ReadonlySet<string>): ReadonlyMap<string, TypeAliasDeclaration> {
  const aliases = new Map<string, TypeAliasDeclaration>();
  for (const statement of source.statements) {
    if (is.isTypeAliasDeclaration(statement) && !hasExportModifier(Option.fromUndefinedOr(statement.modifiers)) && !exportedNames.has(statement.name.text)) {
      aliases.set(statement.name.text, statement);
    }
  }
  return aliases;
}

/** Whether `typeNode` sits inside a skipped type-level key/filter or Effect service-requirements position. */
function isSkippedTypeArgIndex(name: string, index: number): boolean {
  return (
    Option.exists(Option.fromUndefinedOr(KEY_POSITION_UTILITIES.get(name)), (indices) => indices.includes(index)) ||
    Option.exists(Option.fromUndefinedOr(SERVICE_REQUIREMENT_POSITIONS.get(name)), (indices) => indices.includes(index))
  );
}

/**
 * Walks type annotations inside an exported contract (never entering function/method bodies or type-level key/filter
 * or Effect service-requirement positions) and collects inline unions and references to non-exported local type aliases.
 */
function collectInlineContractTypes(input: {
  readonly root: Node;
  readonly localAliases: ReadonlyMap<string, TypeAliasDeclaration>;
  readonly inlineUnions: Array<UnionTypeNode>;
  readonly referencedAliases: Set<TypeAliasDeclaration>;
  readonly visitedLocalAliases: Set<TypeAliasDeclaration>;
}): void {
  const { root, localAliases, inlineUnions, referencedAliases, visitedLocalAliases } = input;
  const visitType = (node: Node): void => {
    if (is.isTypeParameterDeclaration(node)) return;
    if (is.isTypeOperatorNode(node) && node.operator === SyntaxKind.KeyOfKeyword) return;
    if (is.isIndexedAccessTypeNode(node)) {
      visitType(node.objectType);
      return;
    }
    if (is.isConditionalTypeNode(node)) {
      visitType(node.trueType);
      visitType(node.falseType);
      return;
    }
    if (is.isMappedTypeNode(node)) {
      for (const valueType of Option.toArray(Option.fromUndefinedOr(node.type))) visitType(valueType);
      return;
    }
    if (is.isTypeReferenceNode(node)) {
      const name = typeNameNode(node.typeName).text;
      if (is.isIdentifier(node.typeName)) {
        const maybeLocal = Option.fromUndefinedOr(localAliases.get(name));
        if (Option.isSome(maybeLocal)) {
          referencedAliases.add(maybeLocal.value);
          if (!visitedLocalAliases.has(maybeLocal.value)) {
            visitedLocalAliases.add(maybeLocal.value);
            visitAliasBody(maybeLocal.value.type);
          }
        }
      }
      const maybeArgs = Option.fromUndefinedOr(node.typeArguments);
      if (Option.isSome(maybeArgs)) {
        maybeArgs.value.forEach((arg, index) => {
          if (!isSkippedTypeArgIndex(name, index)) visitType(arg);
        });
      }
      return;
    }
    if (is.isUnionTypeNode(node)) {
      inlineUnions.push(node);
      visitUnionBranches(node);
      return;
    }
    node.forEachChild(visitType);
  };

  /** Visits branches of a union without re-reporting nested parenthesized unions as separate inline unions. */
  const visitUnionBranches = (unionNode: UnionTypeNode): void => {
    for (const part of unionNode.types) {
      const unwrapped = unwrapParens(part);
      if (is.isUnionTypeNode(unwrapped)) visitUnionBranches(unwrapped);
      else visitType(unwrapped);
    }
  };

  /**
   * Visits the body of a type alias without re-reporting its top-level union, direct intersection-distributed union,
   * or direct local-alias reference (which the alias candidate itself already reports).
   */
  const visitAliasBody = (typeNode: TypeNode): void => {
    const unwrapped = unwrapParens(typeNode);
    if (is.isUnionTypeNode(unwrapped)) {
      visitUnionBranches(unwrapped);
      return;
    }
    if (is.isIntersectionTypeNode(unwrapped)) {
      for (const part of unwrapped.types) {
        const inner = unwrapParens(part);
        if (is.isUnionTypeNode(inner)) visitUnionBranches(inner);
        else visitType(inner);
      }
      return;
    }
    if (is.isTypeReferenceNode(unwrapped) && is.isIdentifier(unwrapped.typeName) && localAliases.has(unwrapped.typeName.text)) {
      return;
    }
    visitType(unwrapped);
  };

  if (is.isInterfaceDeclaration(root)) {
    for (const member of root.members) visitType(member);
    return;
  }
  if (is.isFunctionDeclaration(root)) {
    for (const param of root.parameters) {
      for (const paramType of Option.toArray(Option.fromUndefinedOr(param.type))) visitType(paramType);
    }
    for (const returnType of Option.toArray(Option.fromUndefinedOr(root.type))) visitType(returnType);
    return;
  }
  if (is.isClassDeclaration(root)) {
    for (const member of root.members) {
      if (is.isPropertyDeclaration(member)) {
        if (!hasPrivateOrProtectedModifier(Option.fromUndefinedOr(member.modifiers)) && !is.isPrivateIdentifier(member.name)) {
          for (const propType of Option.toArray(Option.fromUndefinedOr(member.type))) visitType(propType);
        }
      } else if (is.isMethodDeclaration(member)) {
        if (!hasPrivateOrProtectedModifier(Option.fromUndefinedOr(member.modifiers)) && !is.isPrivateIdentifier(member.name)) {
          for (const param of member.parameters) {
            for (const paramType of Option.toArray(Option.fromUndefinedOr(param.type))) visitType(paramType);
          }
          for (const returnType of Option.toArray(Option.fromUndefinedOr(member.type))) visitType(returnType);
        }
      } else if (is.isConstructorDeclaration(member)) {
        for (const param of member.parameters) {
          for (const paramType of Option.toArray(Option.fromUndefinedOr(param.type))) visitType(paramType);
        }
      }
    }
    return;
  }
  if (is.isVariableStatement(root)) {
    for (const decl of root.declarationList.declarations) {
      const maybeType = Option.fromUndefinedOr(decl.type);
      if (Option.isSome(maybeType)) {
        visitType(maybeType.value);
        continue;
      }
      const maybeInit = Option.fromUndefinedOr(decl.initializer);
      if (Option.isSome(maybeInit) && (is.isArrowFunction(maybeInit.value) || is.isFunctionExpression(maybeInit.value))) {
        for (const param of maybeInit.value.parameters) {
          for (const paramType of Option.toArray(Option.fromUndefinedOr(param.type))) visitType(paramType);
        }
        for (const returnType of Option.toArray(Option.fromUndefinedOr(maybeInit.value.type))) visitType(returnType);
      }
    }
    return;
  }
  if (is.isTypeAliasDeclaration(root)) {
    visitAliasBody(root.type);
  }
}

const isExportedStatement = (input: {
  readonly maybeModifiers: Option.Option<ReadonlyArray<Node>>;
  readonly maybeName: Option.Option<Identifier>;
  readonly insideExportedNamespace: boolean;
  readonly exportedNames: ReadonlySet<string>;
}): boolean =>
  hasExportModifier(input.maybeModifiers) || (!input.insideExportedNamespace && Option.exists(input.maybeName, (name) => input.exportedNames.has(name.text)));

/** Collects all exported contract candidates in `source`. */
function collectCandidates(source: SourceFile): ReadonlyArray<ContractCandidate> {
  const exportedNames = collectLocallyExportedNames(source);
  const localAliases = collectLocalTypeAliases(source, exportedNames);
  const moduleRegistryEnums = collectModuleRegistryEnumNames(source);
  const candidates: Array<ContractCandidate> = [];
  const inlineUnions: Array<UnionTypeNode> = [];
  const referencedAliases = new Set<TypeAliasDeclaration>();
  const visitedLocalAliases = new Set<TypeAliasDeclaration>();

  const inspectStatements = (statements: ReadonlyArray<Node>, insideExportedNamespace: boolean): void => {
    for (const statement of statements) {
      if (is.isTypeAliasDeclaration(statement)) {
        const isExported = isExportedStatement({
          maybeModifiers: Option.fromUndefinedOr(statement.modifiers),
          maybeName: Option.some(statement.name),
          insideExportedNamespace,
          exportedNames,
        });
        if (isExported) {
          candidates.push(ContractCandidate.Alias({ declaration: statement }));
          collectInlineContractTypes({ root: statement, localAliases, inlineUnions, referencedAliases, visitedLocalAliases });
        }
        continue;
      }
      if (is.isEnumDeclaration(statement)) {
        const isExported = isExportedStatement({
          maybeModifiers: Option.fromUndefinedOr(statement.modifiers),
          maybeName: Option.some(statement.name),
          insideExportedNamespace,
          exportedNames,
        });
        if (isExported && statement.members.length >= 2 && !moduleRegistryEnums.has(statement.name.text)) {
          candidates.push(ContractCandidate.Enum({ declaration: statement }));
        }
        continue;
      }
      if (is.isInterfaceDeclaration(statement) || is.isFunctionDeclaration(statement) || is.isClassDeclaration(statement)) {
        const isExported = isExportedStatement({
          maybeModifiers: Option.fromUndefinedOr(statement.modifiers),
          maybeName: Option.fromUndefinedOr(statement.name),
          insideExportedNamespace,
          exportedNames,
        });
        if (isExported) {
          collectInlineContractTypes({ root: statement, localAliases, inlineUnions, referencedAliases, visitedLocalAliases });
        }
        continue;
      }
      if (is.isVariableStatement(statement)) {
        const isExported =
          hasExportModifier(Option.fromUndefinedOr(statement.modifiers)) ||
          (!insideExportedNamespace && statement.declarationList.declarations.some((decl) => is.isIdentifier(decl.name) && exportedNames.has(decl.name.text)));
        if (isExported) {
          collectInlineContractTypes({ root: statement, localAliases, inlineUnions, referencedAliases, visitedLocalAliases });
        }
        continue;
      }
      if (is.isModuleDeclaration(statement) && (hasExportModifier(Option.fromUndefinedOr(statement.modifiers)) || insideExportedNamespace)) {
        const maybeBody = Option.fromUndefinedOr(statement.body);
        if (Option.isSome(maybeBody) && is.isModuleBlock(maybeBody.value)) {
          inspectStatements(maybeBody.value.statements, true);
        }
      }
    }
  };

  inspectStatements(source.statements, false);

  for (const unionNode of inlineUnions) {
    candidates.push(ContractCandidate.InlineUnion({ node: unionNode }));
  }
  for (const aliasDecl of referencedAliases) {
    candidates.push(ContractCandidate.ReferencedLocalAlias({ declaration: aliasDecl }));
  }
  return candidates;
}

/** Resolves a symbol past any import/export alias. */
function* resolveAliasSymbol(input: { readonly checker: Checker; readonly symbol: TypeSymbol }): EffectGen<TypeSymbol, string> {
  const { checker, symbol } = input;
  return (symbol.flags & SymbolFlags.Alias) === 0 ? symbol : yield* ask(() => checker.getAliasedSymbol(symbol));
}

/** Finds the enclosing `SourceFile` of an AST node. */
function sourceFileOf(node: Node): SourceFile {
  let current: Node = node;
  while (!is.isSourceFile(current)) current = current.parent;
  return current;
}

/** Whether a type parameter `paramName` is referenced in `root` exclusively in type-level key/filter positions. */
function isTypeParamUsedOnlyInKeyPositions(input: { readonly root: TypeNode; readonly paramName: string }): boolean {
  const { root, paramName } = input;
  let foundReference = false;
  let usedInValuePosition = false;
  const visit = (node: Node, insideKeyPosition: boolean): void => {
    if (usedInValuePosition) return;
    if (is.isTypeOperatorNode(node) && node.operator === SyntaxKind.KeyOfKeyword) {
      visit(node.type, true);
      return;
    }
    if (is.isIndexedAccessTypeNode(node)) {
      visit(node.objectType, insideKeyPosition);
      visit(node.indexType, true);
      return;
    }
    if (is.isConditionalTypeNode(node)) {
      visit(node.checkType, true);
      visit(node.extendsType, true);
      visit(node.trueType, insideKeyPosition);
      visit(node.falseType, insideKeyPosition);
      return;
    }
    if (is.isMappedTypeNode(node)) {
      visit(node.typeParameter, true);
      for (const valueType of Option.toArray(Option.fromUndefinedOr(node.type))) visit(valueType, insideKeyPosition);
      return;
    }
    if (is.isTypeReferenceNode(node)) {
      const name = typeNameNode(node.typeName).text;
      if (is.isIdentifier(node.typeName) && name === paramName) {
        foundReference = true;
        if (!insideKeyPosition) usedInValuePosition = true;
        return;
      }
      const maybeArgs = Option.fromUndefinedOr(node.typeArguments);
      if (Option.isSome(maybeArgs)) {
        maybeArgs.value.forEach((arg, index) => {
          visit(arg, insideKeyPosition || isSkippedTypeArgIndex(name, index));
        });
      }
      return;
    }
    node.forEachChild((child) => visit(child, insideKeyPosition));
  };
  visit(root, false);
  return foundReference && !usedInValuePosition;
}

/**
 * Whether `unionNode` sits directly as a type argument to a custom generic type whose corresponding type parameter
 * only selects property keys (for example `WithoutFields<Type, "cli" | "cliName">`).
 */
function* isCustomKeyPositionTypeArg(input: { readonly checker: Checker; readonly node: UnionTypeNode }): EffectGen<boolean, string> {
  const { checker, node } = input;
  let current: Node = node;
  while (is.isParenthesizedTypeNode(current.parent)) current = current.parent;
  const parent = current.parent;
  if (!is.isTypeReferenceNode(parent)) return false;
  const maybeArgs = Option.fromUndefinedOr(parent.typeArguments);
  if (Option.isNone(maybeArgs)) return false;
  const argIndex = maybeArgs.value.findIndex((arg) => arg === current);
  if (argIndex < 0) return false;
  return yield* isKeyTypeParamAt({ checker, refNode: parent, argIndex, depth: 3 });
}

function* isKeyTypeParamAt(input: {
  readonly checker: Checker;
  readonly refNode: TypeReferenceNode;
  readonly argIndex: number;
  readonly depth: number;
}): EffectGen<boolean, string> {
  const { checker, refNode, argIndex, depth } = input;
  if (depth <= 0) return false;
  const name = typeNameNode(refNode.typeName).text;
  if (isSkippedTypeArgIndex(name, argIndex)) return true;

  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(typeNameNode(refNode.typeName))));
  if (Option.isNone(maybeSymbol)) return false;
  const symbol = yield* resolveAliasSymbol({ checker, symbol: maybeSymbol.value });
  const localHandles = symbol.declarations.filter(({ path }) => !EXTERNAL_SOURCE.test(path));
  const resolvedNodes = Arr.getSomes(
    (yield* Effect.forEach(localHandles, (handle) => ask(() => handle.resolve()), { concurrency: "unbounded" })).map(Option.fromUndefinedOr),
  );
  const maybeAliasDecl = Arr.findFirst(resolvedNodes, is.isTypeAliasDeclaration);
  if (Option.isNone(maybeAliasDecl)) return false;
  const maybeParams = Option.fromUndefinedOr(maybeAliasDecl.value.typeParameters);
  if (Option.isNone(maybeParams)) return false;
  const maybeParam = Arr.get(maybeParams.value, argIndex);
  if (Option.isNone(maybeParam)) return false;

  const maybeConstraint = Option.fromUndefinedOr(maybeParam.value.constraint);
  if (
    Option.exists(maybeConstraint, (constraint) => {
      const unwrapped = unwrapParens(constraint);
      return (
        (is.isTypeOperatorNode(unwrapped) && unwrapped.operator === SyntaxKind.KeyOfKeyword) ||
        (is.isTypeReferenceNode(unwrapped) && typeNameNode(unwrapped.typeName).text === "PropertyKey")
      );
    })
  ) {
    return true;
  }

  const paramName = maybeParam.value.name.text;
  if (isTypeParamUsedOnlyInKeyPositions({ root: maybeAliasDecl.value.type, paramName })) return true;

  // Follow direct forwarding aliases such as `type RepositoryOf<IdParts> = ResourceTypeDefinition<..., IdParts, ...>`.
  const body = unwrapParens(maybeAliasDecl.value.type);
  if (is.isTypeReferenceNode(body)) {
    const maybeBodyArgs = Option.fromUndefinedOr(body.typeArguments);
    if (Option.isSome(maybeBodyArgs)) {
      const forwardedIndices = maybeBodyArgs.value
        .map((arg, index) => ({ arg: unwrapParens(arg), index }))
        .filter(({ arg }) => is.isTypeReferenceNode(arg) && is.isIdentifier(arg.typeName) && arg.typeName.text === paramName)
        .map(({ index }) => index);
      if (forwardedIndices.length > 0) {
        const forwarded = yield* Effect.forEach(
          forwardedIndices,
          (forwardedIndex) => Effect.gen(() => isKeyTypeParamAt({ checker, refNode: body, argIndex: forwardedIndex, depth: depth - 1 })),
          { concurrency: "unbounded" },
        );
        if (forwarded.every((isKey) => isKey)) return true;
      }
    }
  }
  return false;
}

/**
 * Traces a type syntax node through local type aliases to tell whether it originates from Effect's `Data.TaggedEnum`,
 * an external library type, a `keyof` operator, or a local definition.
 */
function* resolveTypeOrigin(input: {
  readonly checker: Checker;
  readonly typeNode: TypeNode;
  readonly seen: ReadonlySet<number>;
}): EffectGen<TypeOrigin, string> {
  const { checker, seen } = input;
  const unwrapped = unwrapParens(input.typeNode);
  if (is.isTypeOperatorNode(unwrapped) && unwrapped.operator === SyntaxKind.KeyOfKeyword) {
    return TypeOrigin.KeyOf();
  }
  if (!is.isTypeReferenceNode(unwrapped)) {
    return TypeOrigin.Local();
  }
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(typeNameNode(unwrapped.typeName))));
  if (Option.isNone(maybeSymbol)) return TypeOrigin.Local();
  const symbol = yield* resolveAliasSymbol({ checker, symbol: maybeSymbol.value });
  if (isTaggedEnumSymbol(symbol)) return TypeOrigin.TaggedEnum();
  if (isExternalSymbol(symbol)) return TypeOrigin.External();
  if (seen.has(symbol.id)) return TypeOrigin.Local();

  const localHandles = symbol.declarations.filter(({ path }) => !EXTERNAL_SOURCE.test(path));
  const resolvedNodes = Arr.getSomes(
    (yield* Effect.forEach(localHandles, (handle) => ask(() => handle.resolve()), { concurrency: "unbounded" })).map(Option.fromUndefinedOr),
  );
  const maybeAliasDecl = Arr.findFirst(resolvedNodes, is.isTypeAliasDeclaration);
  if (Option.isNone(maybeAliasDecl)) return TypeOrigin.Local();

  const nextSeen = new Set([...seen, symbol.id]);
  return yield* resolveTypeOrigin({ checker, typeNode: maybeAliasDecl.value.type, seen: nextSeen });
}

/** Whether `part` is an enum literal belonging to an `effective-modules` module registry enum. */
function* isEffectiveModulesEnumMember(part: Type): EffectGen<boolean, string> {
  if ((part.flags & TypeFlags.EnumLiteral) === 0) return false;
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => part.getSymbol()));
  if (Option.isNone(maybeSymbol)) return false;
  if (isEffectiveModulesSymbol(maybeSymbol.value)) return true;
  const localHandles = maybeSymbol.value.declarations.filter(({ path }) => !EXTERNAL_SOURCE.test(path));
  const resolvedNodes = Arr.getSomes(
    (yield* Effect.forEach(localHandles, (handle) => ask(() => handle.resolve()), { concurrency: "unbounded" })).map(Option.fromUndefinedOr),
  );
  return resolvedNodes.some((node) => {
    const maybeEnum = is.isEnumDeclaration(node)
      ? Option.some(node)
      : is.isEnumMember(node) && is.isEnumDeclaration(node.parent)
        ? Option.some(node.parent)
        : Option.none();
    return Option.exists(maybeEnum, (enumDecl) => collectModuleRegistryEnumNames(sourceFileOf(enumDecl)).has(enumDecl.name.text));
  });
}

const isCaseLiteral = (type: Type): boolean =>
  type.isStringLiteralType() || type.isNumberLiteralType() || type.isBigIntLiteralType() || type.isBooleanLiteralType();

const literalKey = (type: Type): Option.Option<string> => {
  if (type.isStringLiteralType()) return Option.some(`s:${type.value}`);
  if (type.isNumberLiteralType()) return Option.some(`n:${type.value}`);
  if (type.isBigIntLiteralType()) return Option.some(`i:${String(type.value)}`);
  if (type.isBooleanLiteralType()) return Option.some(`b:${String(type.value)}`);
  return Option.none();
};

const OPEN_OR_NON_CASE_FLAGS =
  TypeFlags.Any |
  TypeFlags.Unknown |
  TypeFlags.Never |
  TypeFlags.Void |
  TypeFlags.Null |
  TypeFlags.Undefined |
  TypeFlags.TypeParameter |
  TypeFlags.TemplateLiteral |
  TypeFlags.StringMapping |
  TypeFlags.Conditional |
  TypeFlags.Index |
  TypeFlags.IndexedAccess;

/** Whether `type` is an object-like variant candidate (not a primitive, tuple, array, callable, or class instance). */
function* isPlainVariantPart(input: { readonly checker: Checker; readonly part: Type }): EffectGen<boolean, string> {
  const { checker, part } = input;
  if ((part.flags & (TypeFlags.Object | TypeFlags.Intersection)) === 0) return false;
  if (part.isTupleType()) return false;
  if (yield* ask(() => checker.isArrayLikeType(part))) return false;
  const callSignatures = yield* ask(() => part.getCallSignatures());
  if (callSignatures.length > 0) return false;
  const constructSignatures = yield* ask(() => part.getConstructSignatures());
  if (constructSignatures.length > 0) return false;
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => part.getSymbol()));
  if (Option.exists(maybeSymbol, (symbol) => (symbol.flags & SymbolFlags.Class) !== 0)) return false;
  return true;
}

/** Finds a property name that discriminates every member of `parts` with distinct literal values. */
function* findDiscriminant(input: { readonly checker: Checker; readonly parts: ReadonlyArray<Type> }): EffectGen<Option.Option<string>, string> {
  const { checker, parts } = input;
  const maybeFirst = Arr.head(parts);
  if (Option.isNone(maybeFirst)) return Option.none();
  const firstProperties = yield* ask(() => maybeFirst.value.getProperties());
  for (const property of firstProperties) {
    const propertySymbols = yield* Effect.forEach(
      parts,
      (part) =>
        Effect.map(
          ask(() => part.getProperty(property.name)),
          Option.fromUndefinedOr,
        ),
      { concurrency: "unbounded" },
    );
    if (propertySymbols.some(Option.isNone)) continue;
    const presentSymbols = Arr.getSomes(propertySymbols);
    const propertyTypes = yield* ask(() => checker.getTypeOfSymbol(presentSymbols));
    const keys = Arr.getSomes(propertyTypes.map(literalKey));
    if (keys.length === parts.length && new Set(keys).size === parts.length) {
      return Option.some(property.name);
    }
  }
  return Option.none();
}

/** Classifies a resolved TypeScript type as a closed set of cases that should use `Data.TaggedEnum`, or none. */
function* classifyClosedCases(input: { readonly checker: Checker; readonly type: Type }): EffectGen<Option.Option<ClosedCaseKind>, string> {
  const { checker, type } = input;
  if (type.isErrorType() || !type.isUnionType()) return Option.none();

  const maybeAlias = Option.fromUndefinedOr(yield* ask(() => type.getAliasSymbol()));
  if (Option.exists(maybeAlias, (alias) => isTaggedEnumSymbol(alias) || isExternalSymbol(alias))) {
    return Option.none();
  }

  const parts = yield* ask(() => type.getTypes());
  if (parts.length < 2) return Option.none();
  if (parts.some((part) => part.isErrorType() || (part.flags & OPEN_OR_NON_CASE_FLAGS) !== 0)) {
    return Option.none();
  }

  // If every constituent comes from an installed package (for example Effect's Option/Result/Exit or a third-party enum), leave it alone.
  const partSymbols = yield* Effect.forEach(
    parts,
    (part) =>
      Effect.map(
        ask(() => part.getSymbol()),
        Option.fromUndefinedOr,
      ),
    { concurrency: "unbounded" },
  );
  if (partSymbols.every(Option.exists(isExternalSymbol))) return Option.none();

  if (parts.every(isCaseLiteral)) {
    // `boolean` is represented as `true | false`.
    if (parts.every((part) => part.isBooleanLiteralType())) return Option.none();
    // Unions of `effective-modules` module enum members carry Effect service requirements (`R`).
    const moduleMemberFlags = yield* Effect.forEach(parts, (part) => Effect.gen(() => isEffectiveModulesEnumMember(part)), { concurrency: "unbounded" });
    if (moduleMemberFlags.every((isModuleMember) => isModuleMember)) return Option.none();
    return Option.some(ClosedCaseKind.LiteralUnion({ count: parts.length }));
  }

  const plainFlags = yield* Effect.forEach(parts, (part) => Effect.gen(() => isPlainVariantPart({ checker, part })), { concurrency: "unbounded" });
  if (!plainFlags.every((isPlain) => isPlain)) return Option.none();

  const maybeDiscriminant = yield* findDiscriminant({ checker, parts });
  return Option.map(maybeDiscriminant, (discriminant) => ClosedCaseKind.DiscriminatedUnion({ discriminant, count: parts.length }));
}

function messageFor(kind: ClosedCaseKind): string {
  switch (kind._tag) {
    case "LiteralUnion":
      return `This exported contract has a closed set of ${kind.count} literal cases: represent it with Data.TaggedEnum instead of a literal union.`;
    case "DiscriminatedUnion":
      return (
        `This exported contract has a closed set of ${kind.count} cases (discriminated by "${kind.discriminant}"):` +
        " represent it with Data.TaggedEnum instead of a handwritten union."
      );
    case "TypeScriptEnum":
      return "This exported enum has a closed set of cases: represent it with Data.TaggedEnum instead of a TypeScript enum.";
  }
}

function* checkTypeNode(input: {
  readonly file: CheckedFile;
  readonly typeNode: TypeNode;
  readonly reportNode: Node;
}): EffectGen<Option.Option<Finding>, string> {
  const { file, typeNode, reportNode } = input;
  const origin = yield* resolveTypeOrigin({ checker: file.checker, typeNode, seen: new Set() });
  if (origin._tag !== "Local") return Option.none();

  const type = yield* ask(() => file.checker.getTypeFromTypeNode(typeNode));
  const maybeKind = yield* classifyClosedCases({ checker: file.checker, type });
  return Option.map(maybeKind, (kind) => findingAt({ rule: TAGGED_ENUM_RULE_NAME, file, node: reportNode, message: messageFor(kind) }));
}

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  if (TEST_FILE.test(file.path)) return [];
  const candidates = collectCandidates(file.source);
  if (candidates.length === 0) return [];

  const findings = yield* Effect.forEach(
    candidates,
    (candidate) =>
      Effect.gen(function* () {
        switch (candidate._tag) {
          case "Alias":
            return yield* checkTypeNode({ file, typeNode: candidate.declaration.type, reportNode: candidate.declaration.name });
          case "ReferencedLocalAlias":
            return yield* checkTypeNode({ file, typeNode: candidate.declaration.type, reportNode: candidate.declaration.name });
          case "InlineUnion":
            if (yield* isCustomKeyPositionTypeArg({ checker: file.checker, node: candidate.node })) return Option.none();
            return yield* checkTypeNode({ file, typeNode: candidate.node, reportNode: candidate.node });
          case "Enum":
            return Option.some(
              findingAt({ rule: TAGGED_ENUM_RULE_NAME, file, node: candidate.declaration.name, message: messageFor(ClosedCaseKind.TypeScriptEnum()) }),
            );
        }
      }),
    { concurrency: "unbounded" },
  );
  return Arr.getSomes(findings);
}

/** Checks that exported shared contracts with a known, closed set of cases use `Data.TaggedEnum`. */
export class TaggedEnumContracts implements TypedRule {
  readonly name = TAGGED_ENUM_RULE_NAME;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}
