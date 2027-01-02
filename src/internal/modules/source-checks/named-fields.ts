import { Array as Arr, Effect, Option, String as Str } from "effect";
import type { EffectGen } from "effective-modules";
import {
  type ArrowFunction,
  type CallSignatureDeclaration,
  type ClassLikeDeclaration,
  type ConstructSignatureDeclaration,
  type ConstructorDeclaration,
  type ConstructorTypeNode,
  type FunctionDeclaration,
  type FunctionExpression,
  type FunctionTypeNode,
  type InterfaceDeclaration,
  type MethodDeclaration,
  type MethodSignatureDeclaration,
  type Node,
  type ObjectLiteralExpression,
  type ParameterDeclaration,
  type PropertyName,
  type SetAccessorDeclaration,
  type SourceFile,
  SyntaxKind,
  type TupleTypeNode,
  type TypeNode,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { type Checker, ElementFlags, type Signature, SymbolFlags, type TupleType, type TupleTypeReference, type Type, TypeFlags } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, findingAt, partsOf } from "./typed-rule";

/**
 * Checks that grouped inputs use named fields on an object rather than positional parameter lists or tuples.
 * Single inputs (including arrays, non-empty arrays, and single-element tuples) and externally prescribed callback,
 * interface, base-class, or ambient signatures are accepted.
 */

const RULE_NAME = "named-fields";

const EXTERNAL_SOURCE = /(?:[\\/]node_modules[\\/]|[\\/]lib(?:\.[^\\/]+)?\.d\.ts$)/;

type CallableDeclaration =
  | FunctionDeclaration
  | MethodDeclaration
  | MethodSignatureDeclaration
  | ConstructorDeclaration
  | ArrowFunction
  | FunctionExpression
  | FunctionTypeNode
  | ConstructorTypeNode
  | CallSignatureDeclaration
  | ConstructSignatureDeclaration
  | SetAccessorDeclaration;

interface GroupedTuple {
  readonly reference: TupleTypeReference;
  readonly target: TupleType;
}

const isCallableDeclaration = (node: Node): node is CallableDeclaration =>
  is.isFunctionDeclaration(node) ||
  is.isMethodDeclaration(node) ||
  is.isMethodSignatureDeclaration(node) ||
  is.isConstructorDeclaration(node) ||
  is.isArrowFunction(node) ||
  is.isFunctionExpression(node) ||
  is.isFunctionTypeNode(node) ||
  is.isConstructorTypeNode(node) ||
  is.isCallSignatureDeclaration(node) ||
  is.isConstructSignatureDeclaration(node) ||
  is.isSetAccessorDeclaration(node);

const hasModifier = (input: { readonly node: Node; readonly kind: SyntaxKind }): boolean =>
  Option.exists(Option.fromUndefinedOr(input.node.getModifiers()), (modifiers) => modifiers.some((modifier) => modifier.kind === input.kind));

/** Non-`this` parameters declared on a callable node. */
const realParameters = (declaration: CallableDeclaration): ReadonlyArray<ParameterDeclaration> =>
  declaration.parameters.filter((param) => !(is.isIdentifier(param.name) && param.name.text === "this"));

/** Collects non-ambient callable declarations that take at least one real parameter. */
function callableDeclarations(source: SourceFile): ReadonlyArray<CallableDeclaration> {
  const declarations: Array<CallableDeclaration> = [];
  const visit = (node: Node): void => {
    if (hasModifier({ node, kind: SyntaxKind.DeclareKeyword })) return;
    if (isCallableDeclaration(node) && realParameters(node).length > 0) declarations.push(node);
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return declarations;
}

/** The syntax node that identifies the declaration in diagnostics. */
function reportNode(declaration: CallableDeclaration): Node {
  if (is.isFunctionDeclaration(declaration) || is.isFunctionExpression(declaration)) {
    return Option.getOrElse(Option.fromUndefinedOr(declaration.name), () => declaration);
  }
  if (is.isMethodDeclaration(declaration) || is.isMethodSignatureDeclaration(declaration) || is.isSetAccessorDeclaration(declaration)) {
    return declaration.name;
  }
  return declaration;
}

/** The static property name of a member, when written without a computed expression. */
function propertyNameText(name: PropertyName): Option.Option<string> {
  if (is.isIdentifier(name) || is.isStringLiteral(name) || is.isNumericLiteral(name) || is.isNoSubstitutionTemplateLiteral(name)) {
    return Option.some(name.text);
  }
  return Option.none();
}

const compactText = (text: string): string => text.replace(/\s+/g, " ").trim();

/** Whether a signature's own declaration lives in node_modules or a TypeScript lib declaration file. */
const isExternalSignature = (signature: Signature): boolean =>
  Option.exists(Option.fromUndefinedOr(signature.declaration), ({ path }) => EXTERNAL_SOURCE.test(path));

/** Finds a tuple with at least two fixed elements in `type` (unwrapping unions and type-parameter constraints). */
function* findGroupedTuple(input: {
  readonly checker: Checker;
  readonly type: Type;
  readonly seen: ReadonlySet<number>;
}): EffectGen<Option.Option<GroupedTuple>, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return Option.none();
  const nextSeen = new Set([...seen, type.id]);
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* findGroupedTuple({ checker, type: maybeConstraint.value, seen: nextSeen }) : Option.none();
  }
  for (const part of yield* partsOf(type)) {
    if (part.isTupleType()) {
      const target = yield* ask(() => part.getTarget());
      const fixedCount = target.elementFlags.filter((flag) => (flag & ElementFlags.Fixed) !== 0).length;
      if (fixedCount >= 2) return Option.some({ reference: part, target });
    } else if (part.isTypeParameter()) {
      const maybeFound = yield* findGroupedTuple({ checker, type: part, seen: nextSeen });
      if (Option.isSome(maybeFound)) return maybeFound;
    }
  }
  return Option.none();
}

/** Collects all call signatures reachable from a contextual type (across unions and type-parameter constraints). */
function* callSignaturesOf(input: {
  readonly checker: Checker;
  readonly type: Type;
  readonly seen: ReadonlySet<number>;
}): EffectGen<ReadonlyArray<Signature>, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return [];
  const nextSeen = new Set([...seen, type.id]);
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* callSignaturesOf({ checker, type: maybeConstraint.value, seen: nextSeen }) : [];
  }
  if (type.isUnionType()) {
    const parts = yield* ask(() => type.getTypes());
    const nested = yield* Effect.forEach(parts, (part) => Effect.gen(() => callSignaturesOf({ checker, type: part, seen: nextSeen })), {
      concurrency: "unbounded",
    });
    return nested.flat();
  }
  return yield* ask(() => type.getCallSignatures());
}

/** Whether `signature` prescribes a positional parameter list of `paramCount` arguments. */
function* signaturePrescribesPositional(input: {
  readonly checker: Checker;
  readonly signature: Signature;
  readonly paramCount: number;
}): EffectGen<boolean, string> {
  const { checker, signature, paramCount } = input;
  const sigParams = yield* ask(() => signature.getParameters());
  const fixedCount = signature.hasRestParameter ? sigParams.length - 1 : sigParams.length;
  if (fixedCount >= 2 && (signature.hasRestParameter || paramCount <= fixedCount)) return true;
  if (fixedCount === 1 && signature.hasRestParameter && isExternalSignature(signature)) return true;
  if (fixedCount === 0 && signature.hasRestParameter) {
    const restType = yield* ask(() => checker.getRestTypeOfSignature(signature));
    return Option.isSome(yield* findGroupedTuple({ checker, type: restType, seen: new Set() }));
  }
  return false;
}

/** Whether `signature` prescribes a single parameter whose type is a grouped tuple. */
function* signaturePrescribesTuple(input: {
  readonly checker: Checker;
  readonly signature: Signature;
  readonly isRestParam: boolean;
  readonly tupleLength: number;
}): EffectGen<boolean, string> {
  const { checker, signature, isRestParam, tupleLength } = input;
  if (isRestParam) return yield* signaturePrescribesPositional({ checker, signature, paramCount: tupleLength });
  const sigParams = yield* ask(() => signature.getParameters());
  if (sigParams.length === 0) return false;
  if (sigParams.length === 1 && signature.hasRestParameter) {
    const restType = yield* ask(() => checker.getRestTypeOfSignature(signature));
    if (Option.isNone(yield* findGroupedTuple({ checker, type: restType, seen: new Set() }))) return false;
  }
  const paramType = yield* ask(() => checker.getParameterType(signature, 0));
  return Option.isSome(yield* findGroupedTuple({ checker, type: paramType, seen: new Set() }));
}

type GroupingKind =
  { readonly kind: "positional"; readonly paramCount: number } | { readonly kind: "tuple"; readonly isRestParam: boolean; readonly tupleLength: number };

/** Whether a contextual type prescribes the grouped inputs of a callback or object-literal method. */
function* isPrescribedByType(input: { readonly checker: Checker; readonly expected: Type; readonly grouping: GroupingKind }): EffectGen<boolean, string> {
  const { checker, expected, grouping } = input;
  const signatures = yield* callSignaturesOf({ checker, type: expected, seen: new Set() });
  for (const signature of signatures) {
    const prescribed =
      grouping.kind === "positional"
        ? yield* signaturePrescribesPositional({ checker, signature, paramCount: grouping.paramCount })
        : yield* signaturePrescribesTuple({ checker, signature, isRestParam: grouping.isRestParam, tupleLength: grouping.tupleLength });
    if (prescribed) return true;
  }
  return false;
}

/** Whether any type in `bases` declares a property named `memberName`. */
function* hasInheritedProperty(input: {
  readonly checker: Checker;
  readonly bases: ReadonlyArray<Type>;
  readonly memberName: string;
}): EffectGen<boolean, string> {
  const { checker, bases, memberName } = input;
  for (const base of bases) {
    if (Option.isSome(Option.fromUndefinedOr(yield* ask(() => checker.getPropertyOfType(base, memberName))))) return true;
    for (const part of yield* partsOf(base)) {
      if (Option.isSome(Option.fromUndefinedOr(yield* ask(() => checker.getPropertyOfType(part, memberName))))) return true;
    }
  }
  return false;
}

/** Whether a class method or setter overrides a base-class member or implements an interface member. */
function* isClassMemberPrescribed(input: {
  readonly checker: Checker;
  readonly classDecl: ClassLikeDeclaration;
  readonly member: MethodDeclaration | SetAccessorDeclaration;
}): EffectGen<boolean, string> {
  const { checker, classDecl, member } = input;
  const maybeName = propertyNameText(member.name);
  if (Option.isNone(maybeName)) return false;
  const clauses = Option.getOrElse(Option.fromUndefinedOr(classDecl.heritageClauses), () => []);
  if (clauses.length === 0) return false;
  const isStatic = hasModifier({ node: member, kind: SyntaxKind.StaticKeyword });
  const bases: Array<Type> = [];
  if (isStatic) {
    for (const clause of clauses) {
      if (clause.token !== SyntaxKind.ExtendsKeyword) continue;
      for (const heritageType of clause.types) {
        const target = is.isExpressionWithTypeArguments(heritageType) ? heritageType.expression : heritageType;
        bases.push(yield* ask(() => checker.getTypeAtLocation(target)));
      }
    }
  } else {
    const symbol = yield* ask(() => checker.getSymbolOfDeclaration(classDecl));
    const declared = yield* ask(() => checker.getDeclaredTypeOfSymbol(symbol));
    if (declared.isClassOrInterface()) bases.push(...(yield* ask(() => checker.getBaseTypes(declared))));
    for (const clause of clauses) {
      if (clause.token !== SyntaxKind.ImplementsKeyword) continue;
      for (const heritageType of clause.types) {
        bases.push(yield* ask(() => (is.isTypeNode(heritageType) ? checker.getTypeFromTypeNode(heritageType) : checker.getTypeAtLocation(heritageType))));
      }
    }
  }
  return yield* hasInheritedProperty({ checker, bases, memberName: maybeName.value });
}

/** Whether an interface method signature narrows or redeclares a member inherited from a base interface. */
function* isInterfaceMemberPrescribed(input: {
  readonly checker: Checker;
  readonly interfaceDecl: InterfaceDeclaration;
  readonly member: MethodSignatureDeclaration;
}): EffectGen<boolean, string> {
  const { checker, interfaceDecl, member } = input;
  const maybeName = propertyNameText(member.name);
  if (Option.isNone(maybeName)) return false;
  const clauses = Option.getOrElse(Option.fromUndefinedOr(interfaceDecl.heritageClauses), () => []);
  if (clauses.length === 0) return false;
  const symbol = yield* ask(() => checker.getSymbolOfDeclaration(interfaceDecl));
  const declared = yield* ask(() => checker.getDeclaredTypeOfSymbol(symbol));
  if (!declared.isClassOrInterface()) return false;
  const bases = yield* ask(() => checker.getBaseTypes(declared));
  return yield* hasInheritedProperty({ checker, bases, memberName: maybeName.value });
}

/** Whether a method or setter on an object literal is prescribed by the object literal's contextual type. */
function* isObjectLiteralMemberPrescribed(input: {
  readonly checker: Checker;
  readonly objectLiteral: ObjectLiteralExpression;
  readonly member: MethodDeclaration | SetAccessorDeclaration;
  readonly grouping: GroupingKind;
}): EffectGen<boolean, string> {
  const { checker, objectLiteral, member, grouping } = input;
  const maybeName = propertyNameText(member.name);
  if (Option.isNone(maybeName)) return false;
  const maybeObjectType = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(objectLiteral)));
  if (Option.isNone(maybeObjectType)) return false;
  const expectedTypes: Array<Type> = [];
  for (const part of yield* partsOf(maybeObjectType.value)) {
    const maybePropType = Option.fromUndefinedOr(yield* ask(() => checker.getTypeOfPropertyOfType(part, maybeName.value)));
    if (Option.isSome(maybePropType)) expectedTypes.push(maybePropType.value);
    else {
      const maybeIndexType = Option.fromUndefinedOr(yield* ask(() => part.getStringIndexType()));
      if (Option.isSome(maybeIndexType)) expectedTypes.push(maybeIndexType.value);
    }
  }
  for (const expected of expectedTypes) {
    if (yield* isPrescribedByType({ checker, expected, grouping })) return true;
  }
  return false;
}

/** Whether a class constructor matches an external base class's construct signature (e.g. Cloudflare DurableObject or Error). */
function* isConstructorPrescribed(input: {
  readonly checker: Checker;
  readonly classDecl: ClassLikeDeclaration;
  readonly params: ReadonlyArray<ParameterDeclaration>;
}): EffectGen<boolean, string> {
  const { checker, classDecl, params } = input;
  const clauses = Option.getOrElse(Option.fromUndefinedOr(classDecl.heritageClauses), () => []);
  const extendsTargets = clauses.flatMap((clause) =>
    clause.token === SyntaxKind.ExtendsKeyword
      ? clause.types.map((heritageType) => (is.isExpressionWithTypeArguments(heritageType) ? heritageType.expression : heritageType))
      : [],
  );
  if (extendsTargets.length === 0) return false;
  const paramTypes = yield* ask(() => checker.getTypeAtLocation(params));
  for (const target of extendsTargets) {
    const baseCtorType = yield* ask(() => checker.getTypeAtLocation(target));
    const signatures = yield* ask(() => baseCtorType.getConstructSignatures());
    for (const signature of signatures) {
      if (!isExternalSignature(signature)) continue;
      if (!(yield* signaturePrescribesPositional({ checker, signature, paramCount: params.length }))) continue;
      const matches = yield* Effect.forEach(
        paramTypes.entries(),
        ([index, paramType]) =>
          Effect.gen(function* () {
            const expectedType = yield* ask(() => checker.getParameterType(signature, index));
            if (expectedType.isTypeParameter()) {
              const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(expectedType)));
              return Option.isNone(maybeConstraint) ? true : yield* ask(() => checker.isTypeAssignableTo(paramType, maybeConstraint.value));
            }
            return yield* ask(() => checker.isTypeAssignableTo(paramType, expectedType));
          }),
        { concurrency: "unbounded" },
      );
      if (matches.every((ok) => ok)) return true;
    }
  }
  return false;
}

/** Whether a rest parameter forwards an existing callable's parameters via TypeScript's built-in `Parameters<T>` or `ConstructorParameters<T>`. */
function* isForwardedParametersRest(input: { readonly checker: Checker; readonly param: ParameterDeclaration }): EffectGen<boolean, string> {
  const { checker, param } = input;
  if (Option.isNone(Option.fromUndefinedOr(param.dotDotDotToken))) return false;
  const maybeType = Option.fromUndefinedOr(param.type);
  if (Option.isNone(maybeType) || !is.isTypeReferenceNode(maybeType.value)) return false;
  const typeName = maybeType.value.typeName;
  const nameNode = is.isQualifiedName(typeName) ? typeName.right : typeName;
  if (nameNode.text !== "Parameters" && nameNode.text !== "ConstructorParameters") return false;
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => checker.getSymbolAtLocation(nameNode)));
  if (Option.isNone(maybeSymbol)) return false;
  const symbol = (maybeSymbol.value.flags & SymbolFlags.Alias) === 0 ? maybeSymbol.value : yield* ask(() => checker.getAliasedSymbol(maybeSymbol.value));
  return symbol.declarations.some(({ path }) => EXTERNAL_SOURCE.test(path));
}

const isInCallbackPosition = (node: ArrowFunction | FunctionExpression): boolean => {
  const { parent } = node;
  if (is.isCallExpression(parent)) return parent.arguments.some((arg) => arg === node);
  if (is.isNewExpression(parent)) return Option.exists(Option.fromUndefinedOr(parent.arguments), (args) => args.some((arg) => arg === node));
  if (is.isPropertyAssignment(parent)) return parent.initializer === node;
  return false;
};

/** Whether a callback has no written annotations or defaults and its contextual type eroded to `any` or an error type. */
const isUnannotatedErodedCallback = (input: {
  readonly declaration: CallableDeclaration;
  readonly params: ReadonlyArray<ParameterDeclaration>;
  readonly paramTypes: ReadonlyArray<Type>;
}): boolean => {
  const { declaration, params, paramTypes } = input;
  if (!is.isArrowFunction(declaration) && !is.isFunctionExpression(declaration)) return false;
  if (!isInCallbackPosition(declaration)) return false;
  const allUnannotated = params.every((param) => Option.isNone(Option.fromUndefinedOr(param.type)) && Option.isNone(Option.fromUndefinedOr(param.initializer)));
  if (!allUnannotated) return false;
  return paramTypes.every((paramType) => (paramType.flags & TypeFlags.Any) !== 0 || paramType.isErrorType());
};

/** Whether `declaration` has its signature prescribed by a contextual type, base class, or interface. */
function* isPrescribed(input: {
  readonly checker: Checker;
  readonly declaration: CallableDeclaration;
  readonly grouping: GroupingKind;
}): EffectGen<boolean, string> {
  const { checker, declaration, grouping } = input;
  if (is.isArrowFunction(declaration) || is.isFunctionExpression(declaration)) {
    const maybeExpected = Option.fromUndefinedOr(yield* ask(() => checker.getContextualType(declaration)));
    return Option.isSome(maybeExpected) ? yield* isPrescribedByType({ checker, expected: maybeExpected.value, grouping }) : false;
  }
  if (is.isConstructorDeclaration(declaration) && is.isClassLikeDeclaration(declaration.parent) && grouping.kind === "positional") {
    return yield* isConstructorPrescribed({ checker, classDecl: declaration.parent, params: realParameters(declaration) });
  }
  if (is.isMethodDeclaration(declaration) || is.isSetAccessorDeclaration(declaration)) {
    if (is.isClassLikeDeclaration(declaration.parent)) {
      return yield* isClassMemberPrescribed({ checker, classDecl: declaration.parent, member: declaration });
    }
    if (is.isObjectLiteralExpression(declaration.parent)) {
      return yield* isObjectLiteralMemberPrescribed({ checker, objectLiteral: declaration.parent, member: declaration, grouping });
    }
  }
  if (is.isMethodSignatureDeclaration(declaration) && is.isInterfaceDeclaration(declaration.parent)) {
    return yield* isInterfaceMemberPrescribed({ checker, interfaceDecl: declaration.parent, member: declaration });
  }
  return false;
}

/** Deduplicates a candidate field name against names already emitted for the same object suggestion. */
function uniqueFieldName(input: { readonly preferred: string; readonly used: Set<string>; readonly index: number }): string {
  const { preferred, used, index } = input;
  const candidate = used.has(preferred) ? `${preferred}${index + 1}` : preferred;
  used.add(candidate);
  return candidate;
}

/** Derives a field name for a parameter in a positional parameter list. */
function positionalFieldName(input: { readonly param: ParameterDeclaration; readonly index: number }): string {
  const { param, index } = input;
  if (is.isIdentifier(param.name)) return param.name.text;
  const maybeType = Option.fromUndefinedOr(param.type);
  if (Option.isSome(maybeType) && is.isTypeReferenceNode(maybeType.value)) {
    const rawName = is.isQualifiedName(maybeType.value.typeName) ? maybeType.value.typeName.right.text : maybeType.value.typeName.text;
    const lowered = Str.uncapitalize(rawName);
    if (lowered.length > 0) return lowered;
  }
  return `arg${index + 1}`;
}

/** Renders the type text for one parameter, preferring the written annotation and falling back to the checker. */
function* parameterTypeText(input: { readonly file: CheckedFile; readonly param: ParameterDeclaration; readonly paramType: Type }): EffectGen<string, string> {
  const { file, param, paramType } = input;
  const maybeWritten = Option.fromUndefinedOr(param.type);
  if (Option.isSome(maybeWritten)) return compactText(maybeWritten.value.getText(file.source));
  return compactText(yield* ask(() => file.checker.typeToString(paramType, param)));
}

/** Unwraps `readonly (...)` and parentheses around a written tuple type node, if present. */
function writtenTupleNode(maybeType: Option.Option<TypeNode>): Option.Option<TupleTypeNode> {
  if (Option.isNone(maybeType)) return Option.none();
  const current = maybeType.value;
  if (is.isTupleTypeNode(current)) return Option.some(current);
  if (is.isParenthesizedTypeNode(current)) return writtenTupleNode(Option.some(current.type));
  if (is.isTypeOperatorNode(current) && current.operator === SyntaxKind.ReadonlyKeyword) return writtenTupleNode(Option.some(current.type));
  return Option.none();
}

/** Derives the field name for one element of a tuple parameter from destructuring, tuple labels, or position. */
function* tupleElementFieldName(input: {
  readonly param: ParameterDeclaration;
  readonly maybeTupleNode: Option.Option<TupleTypeNode>;
  readonly tuple: GroupedTuple;
  readonly index: number;
}): EffectGen<string, string> {
  const { param, maybeTupleNode, tuple, index } = input;
  if (is.isArrayBindingPattern(param.name)) {
    const maybeElement = Arr.get(param.name.elements, index);
    if (Option.isSome(maybeElement) && is.isBindingElement(maybeElement.value)) {
      const maybeName = Option.fromUndefinedOr(maybeElement.value.name);
      if (Option.isSome(maybeName) && is.isIdentifier(maybeName.value)) return maybeName.value.text;
    }
  }
  if (Option.isSome(maybeTupleNode)) {
    const maybeWrittenElement = Arr.get(maybeTupleNode.value.elements, index);
    if (Option.isSome(maybeWrittenElement) && is.isNamedTupleMember(maybeWrittenElement.value)) {
      return maybeWrittenElement.value.name.text;
    }
  }
  const maybeLabels = Option.fromUndefinedOr(tuple.target.labeledElementDeclarations);
  const maybeHandle = Option.flatMap(maybeLabels, (labels) => Option.flatMap(Arr.get(labels, index), Option.fromUndefinedOr));
  if (Option.isSome(maybeHandle)) {
    const maybeResolved = Option.fromUndefinedOr(yield* ask(() => maybeHandle.value.resolve()));
    if (Option.isSome(maybeResolved)) {
      if (is.isNamedTupleMember(maybeResolved.value)) return maybeResolved.value.name.text;
      if (is.isParameterDeclaration(maybeResolved.value) && is.isIdentifier(maybeResolved.value.name)) return maybeResolved.value.name.text;
    }
  }
  return `field${index + 1}`;
}

/** Renders the type text for one element of a tuple parameter. */
function* tupleElementTypeText(input: {
  readonly file: CheckedFile;
  readonly param: ParameterDeclaration;
  readonly maybeTupleNode: Option.Option<TupleTypeNode>;
  readonly elementFlag: ElementFlags;
  readonly maybeElementType: Option.Option<Type>;
  readonly index: number;
}): EffectGen<string, string> {
  const { file, param, maybeTupleNode, elementFlag, maybeElementType, index } = input;
  const isRest = (elementFlag & ElementFlags.Rest) !== 0;
  if (Option.isSome(maybeTupleNode)) {
    const maybeWrittenElement = Arr.get(maybeTupleNode.value.elements, index);
    if (Option.isSome(maybeWrittenElement)) {
      const element = maybeWrittenElement.value;
      if (is.isNamedTupleMember(element)) return compactText(element.type.getText(file.source));
      if (is.isRestTypeNode(element) || is.isOptionalTypeNode(element)) return compactText(element.type.getText(file.source));
      return compactText(element.getText(file.source));
    }
  }
  if (Option.isNone(maybeElementType)) return "unknown";
  const rendered = compactText(yield* ask(() => file.checker.typeToString(maybeElementType.value, param)));
  return isRest ? `ReadonlyArray<${rendered}>` : rendered;
}

/** Formats the diagnostic message showing the corresponding object with named fields for a positional list. */
function* positionalMessage(input: {
  readonly file: CheckedFile;
  readonly params: ReadonlyArray<ParameterDeclaration>;
  readonly paramTypes: ReadonlyArray<Type>;
}): EffectGen<string, string> {
  const { file, params, paramTypes } = input;
  const used = new Set<string>();
  const fields: Array<string> = [];
  for (const [index, [param, paramType]] of Arr.zip(params, paramTypes).entries()) {
    const fieldName = uniqueFieldName({ preferred: positionalFieldName({ param, index }), used, index });
    const fieldType = yield* parameterTypeText({ file, param, paramType });
    fields.push(`readonly ${fieldName}: ${fieldType}`);
  }
  return `Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { ${fields.join("; ")} }).`;
}

/** Formats the diagnostic message showing the corresponding object with named fields for a tuple parameter. */
function* tupleMessage(input: { readonly file: CheckedFile; readonly param: ParameterDeclaration; readonly tuple: GroupedTuple }): EffectGen<string, string> {
  const { file, param, tuple } = input;
  const paramName = is.isIdentifier(param.name) ? param.name.text : "input";
  const maybeTupleNode = writtenTupleNode(Option.fromUndefinedOr(param.type));
  const elementTypes = yield* ask(() => file.checker.getTypeArguments(tuple.reference));
  const used = new Set<string>();
  const fields: Array<string> = [];
  for (const [index, elementFlag] of tuple.target.elementFlags.entries()) {
    const preferred = yield* tupleElementFieldName({ param, maybeTupleNode, tuple, index });
    const fieldName = uniqueFieldName({ preferred, used, index });
    const fieldType = yield* tupleElementTypeText({ file, param, maybeTupleNode, elementFlag, maybeElementType: Arr.get(elementTypes, index), index });
    fields.push(`readonly ${fieldName}: ${fieldType}`);
  }
  return `Grouped inputs are passed as a tuple: take an object with named fields instead, as in (${paramName}: { ${fields.join("; ")} }).`;
}

function* checkDeclaration(input: { readonly file: CheckedFile; readonly declaration: CallableDeclaration }): EffectGen<Option.Option<Finding>, string> {
  const { file, declaration } = input;
  const { checker } = file;
  if (
    (is.isFunctionDeclaration(declaration) || is.isMethodDeclaration(declaration) || is.isConstructorDeclaration(declaration)) &&
    Option.isSome(Option.fromUndefinedOr(declaration.body)) &&
    (yield* ask(() => checker.isImplementationOfOverload(declaration)))
  ) {
    return Option.none();
  }

  const params = realParameters(declaration);
  if (params.length >= 2) {
    if (yield* isPrescribed({ checker, declaration, grouping: { kind: "positional", paramCount: params.length } })) return Option.none();
    const paramTypes = yield* ask(() => checker.getTypeAtLocation(params));
    if (isUnannotatedErodedCallback({ declaration, params, paramTypes })) return Option.none();
    const message = yield* positionalMessage({ file, params, paramTypes });
    return Option.some(findingAt({ rule: RULE_NAME, file, node: reportNode(declaration), message }));
  }

  const maybeSingle = Arr.head(params);
  if (Option.isNone(maybeSingle)) return Option.none();
  const single = maybeSingle.value;
  if (yield* isForwardedParametersRest({ checker, param: single })) return Option.none();
  const singleType = yield* ask(() => checker.getTypeAtLocation(single));
  const maybeTuple = yield* findGroupedTuple({ checker, type: singleType, seen: new Set() });
  if (Option.isNone(maybeTuple)) return Option.none();
  const grouping: GroupingKind = {
    kind: "tuple",
    isRestParam: Option.isSome(Option.fromUndefinedOr(single.dotDotDotToken)),
    tupleLength: maybeTuple.value.target.elementFlags.length,
  };
  if (yield* isPrescribed({ checker, declaration, grouping })) return Option.none();
  const message = yield* tupleMessage({ file, param: single, tuple: maybeTuple.value });
  return Option.some(findingAt({ rule: RULE_NAME, file, node: reportNode(declaration), message }));
}

export class NamedFields implements TypedRule {
  readonly name = RULE_NAME;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    const declarations = callableDeclarations(file.source);
    if (declarations.length === 0) return [];
    const checked = yield* Effect.forEach(declarations, (declaration) => Effect.gen(() => checkDeclaration({ file, declaration })), {
      concurrency: "unbounded",
    });
    return Arr.getSomes(checked);
  }
}
