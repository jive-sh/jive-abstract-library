import { Array as Arr, Option } from "effect";
import {
  type ArrowFunction,
  type BinaryExpression,
  type CallExpression,
  type ElementAccessExpression,
  type FunctionExpression,
  type Identifier,
  type Node,
  type PropertyAccessExpression,
  type SourceFile,
  SyntaxKind,
} from "typescript7/ast";
import * as is from "typescript7/ast/is";
import { isNode } from "./typed-rule";

/** What a read's value goes into. */
export interface ReadUse {
  /** Whether nothing gets the value: the read is a statement of its own. */
  readonly discarded: boolean;
  /** The function whose first argument is the value, as `fromNullishOr` in `Option.fromNullishOr(read)`, if a name calls it. */
  readonly maybeReceiver: Option.Option<Identifier>;
  /** The function whose result is the value, when the read is what it returns. */
  readonly maybeReturnedFrom: Option.Option<ArrowFunction | FunctionExpression>;
}

/** A place in a file where an expression gets a value it didn't write out: a call, a property, a name and so on. */
export interface ValueRead {
  readonly node: Node;
  /** The node to ask the type of: for `{ guard }` it is the property, whose type is narrowed where the name's isn't. */
  readonly typed: Node;
  readonly use: ReadUse;
}

const isOperator = (node: Node, operators: ReadonlyArray<SyntaxKind>): node is BinaryExpression =>
  is.isBinaryExpression(node) && operators.includes(node.operatorToken.kind);

/** `value === undefined` and the like, `value ?? other`, `value?.name`, `value!` and casts: `bun lint` already refuses each. */
function isRefusedAsWritten(node: Node): boolean {
  const { parent } = node;
  if (isOptionalChain(node)) return true;
  if (is.isNonNullExpression(parent) || is.isAsExpression(parent) || is.isTypeAssertion(parent)) return true;
  if (isLink(parent) && parent.expression === node && isOptionalChain(parent)) return true;
  if (is.isTypeOfExpression(parent)) return isOperator(parent.parent, EQUALITY) && [parent.parent.left, parent.parent.right].some(isUndefinedText);
  if (isOperator(parent, [SyntaxKind.QuestionQuestionToken, SyntaxKind.QuestionQuestionEqualsToken])) return parent.left === node;
  return isOperator(parent, EQUALITY) && [parent.left, parent.right].some(isNullishWord);
}

const isLink = (node: Node): node is PropertyAccessExpression | ElementAccessExpression | CallExpression =>
  is.isPropertyAccessExpression(node) || is.isElementAccessExpression(node) || is.isCallExpression(node);

/** `a?.b`, and `a?.b.c` after it. */
const isOptionalChain = (node: Node): boolean =>
  isLink(node) && (Option.isSome(Option.fromUndefinedOr(node.questionDotToken)) || isOptionalChain(node.expression));

const EQUALITY = [
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
] as const;

const isUndefinedText = (node: Node): boolean => is.isStringLiteral(node) && node.text === "undefined";

const isNullishWord = (node: Node): boolean =>
  node.kind === SyntaxKind.NullKeyword || is.isVoidExpression(node) || (is.isIdentifier(node) && node.text === "undefined");

/** Assigned to or deleted, not read. */
const isWritten = (node: Node): boolean =>
  (isOperator(node.parent, [SyntaxKind.EqualsToken]) && node.parent.left === node) || is.isDeleteExpression(node.parent);

/** Whether an identifier is read for its value here, rather than naming something. */
function isReadName(node: Identifier): boolean {
  const { parent } = node;
  if (node.text === "undefined") return false;
  if (is.isPropertyAccessExpression(parent)) return parent.expression === node;
  if (is.isShorthandPropertyAssignment(parent)) return true;
  if (
    is.isPropertyAssignment(parent) ||
    is.isVariableDeclaration(parent) ||
    is.isParameterDeclaration(parent) ||
    is.isPropertyDeclaration(parent) ||
    is.isEnumMember(parent)
  ) {
    return isNode(Option.fromUndefinedOr(parent.initializer), node);
  }
  // A destructured name gets a value of its own, unless it is `_name`, which takes a key out and drops it. What it renames,
  // `a` in `{ a: b }`, gets none.
  if (is.isBindingElement(parent))
    return isNode(Option.fromUndefinedOr(parent.initializer), node) || (isNode(Option.fromUndefinedOr(parent.name), node) && !node.text.startsWith("_"));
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

const isRead = (node: Node): boolean =>
  is.isCallExpression(node) ||
  is.isPropertyAccessExpression(node) ||
  is.isElementAccessExpression(node) ||
  is.isAwaitExpression(node) ||
  is.isYieldExpression(node) ||
  is.isTaggedTemplateExpression(node) ||
  (is.isIdentifier(node) && isReadName(node));

/** The widest expression whose value is this one's: `(a)`, `cond ? a : b`, `cond && a` and `a satisfies T` pass it on. */
function passedOn(node: Node): Node {
  const { parent } = node;
  const passes =
    is.isParenthesizedExpression(parent) ||
    is.isSatisfiesExpression(parent) ||
    (is.isConditionalExpression(parent) && parent.condition !== node) ||
    (isOperator(parent, [SyntaxKind.AmpersandAmpersandToken, SyntaxKind.BarBarToken, SyntaxKind.CommaToken]) && parent.right === node);
  return passes ? passedOn(parent) : node;
}

/** `f` of `f` and of `module.f`; none for a function that is called without a name. */
const nameOf = (callee: Node): Option.Option<Identifier> => {
  const name = is.isPropertyAccessExpression(callee) ? callee.name : callee;
  return is.isIdentifier(name) ? Option.some(name) : Option.none();
};

/** `f` in `f(value)`, and `g` in `pipe(value, g)`. */
function receiverOf(value: Node): Option.Option<Identifier> {
  const call = value.parent;
  if (!is.isCallExpression(call) || !isNode(Arr.head(call.arguments), value)) return Option.none();
  const maybeCalled = nameOf(call.expression);
  return Option.exists(maybeCalled, (name) => name.text === "pipe") ? Option.flatMap(Arr.get(call.arguments, 1), nameOf) : maybeCalled;
}

/** The function a `return` or an arrow's own expression gives its value to. */
function returnedFrom(value: Node): Option.Option<ArrowFunction | FunctionExpression> {
  const { parent } = value;
  if (is.isArrowFunction(parent)) return Option.some(parent);
  if (!is.isReturnStatement(parent)) return Option.none();
  for (let ancestor: Node = parent; !is.isSourceFile(ancestor); ancestor = ancestor.parent) {
    if (is.isArrowFunction(ancestor) || is.isFunctionExpression(ancestor)) return Option.some(ancestor);
    if (is.isFunctionLikeDeclaration(ancestor)) return Option.none();
  }
  return Option.none();
}

/** Whether nothing gets a value: its expression is a statement of its own. */
function isDiscarded(node: Node): boolean {
  const value = passedOn(node);
  const { parent } = value;
  return (
    is.isExpressionStatement(parent) ||
    is.isVoidExpression(parent) ||
    (isOperator(parent, [SyntaxKind.CommaToken]) && parent.left === value) ||
    (is.isForStatement(parent) && !isNode(Option.fromUndefinedOr(parent.condition), value))
  );
}

/** The call a callback is given to, as `f(callback)`, `f(value, callback)` or `f({ try: callback })`. */
export interface CallbackUse {
  readonly maybeCallee: Option.Option<Identifier>;
  /** Whether the call's own result is dropped too: `yield* f(callback)` as a statement. */
  readonly ranForNothing: boolean;
}

export function callbackUse(callback: Node): Option.Option<CallbackUse> {
  const { parent } = callback;
  const argument = is.isPropertyAssignment(parent) ? parent.parent : callback;
  const call = argument.parent;
  if (!is.isCallExpression(call) || !call.arguments.some((each) => each === argument)) return Option.none();
  return Option.some({ maybeCallee: nameOf(call.expression), ranForNothing: is.isYieldExpression(call.parent) && isDiscarded(call.parent) });
}

function useOf(node: Node): ReadUse {
  const value = passedOn(node);
  return { discarded: isDiscarded(node), maybeReceiver: receiverOf(value), maybeReturnedFrom: returnedFrom(value) };
}

/** Every place in a file that reads a value, but those whose nullish value `bun lint` already refuses as it is written. */
export function valueReads(source: SourceFile): ReadonlyArray<ValueRead> {
  const reads: Array<ValueRead> = [];
  const visit = (node: Node): void => {
    if (is.isTypeNode(node) && !is.isExpressionWithTypeArguments(node)) return;
    if (isRead(node) && !isWritten(node) && !isRefusedAsWritten(node)) {
      reads.push({ node, typed: is.isShorthandPropertyAssignment(node.parent) ? node.parent : node, use: useOf(node) });
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return reads;
}
