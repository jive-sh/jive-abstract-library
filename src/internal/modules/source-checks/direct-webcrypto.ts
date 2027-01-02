import { Array as Arr, Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { Node, SourceFile } from "typescript7/ast";
import * as is from "typescript7/ast/is";
import type { Checker, Symbol as TypeSymbol, Type } from "typescript7/async";
import { type CheckedFile, ask } from "./type-checker";
import { type Finding, type TypedRule, answerPerType, findingAt } from "./typed-rule";

/*
 * Enforces REQ-10 (Cryptography): feature and endpoint code must ask an owning cryptography module for domain operations
 * such as sign, verify, seal, or digest rather than calling WebCrypto (`SubtleCrypto` / `crypto.subtle` / `node:crypto`
 * `webcrypto.subtle`) directly.
 *
 * Uses TypeScript 7.1's type checker to detect ambient `SubtleCrypto` values and type references (including aliases,
 * destructuring, bracket access, unions, intersections, generics, and `node:crypto` `webcrypto.subtle`) without false
 * positives on unrelated `.subtle` properties, shadowed local `SubtleCrypto` interfaces, `crypto.randomUUID()`, or
 * `crypto.getRandomValues()`.
 *
 * Files inside an owning cryptography module boundary (`crypto/` or `cryptography/` folders, `modules/*crypto*` folders,
 * or dedicated `crypto.<ext>` / `cryptography.<ext>` files) and test files / test-only folders (`*.test.*`, `*.spec.*`,
 * `*.test-d.*`, `test/`, `e2e/`) are exempt.
 */

const RULE = "no-direct-webcrypto";
const MESSAGE =
  "Direct WebCrypto (SubtleCrypto) usage is banned outside an owning cryptography module: route cryptographic operations such as sign, verify, seal or digest" +
  " through an owning crypto module (a crypto/ or cryptography/ folder, a modules/*crypto*/ module, or a crypto.ts file), or use effect/crypto for digests.";

const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** Paths that belong to an owning cryptography module. */
const OWNING_CRYPTO_FOLDER = /(?:^|\/)(?:crypto|cryptography)\//;
const OWNING_CRYPTO_MODULE_FOLDER = /(?:^|\/)modules\/[^/]*crypto[^/]*\//;
const OWNING_CRYPTO_FILE = /(?:^|\/)(?:crypto|cryptography)\.[cm]?[jt]sx?$/;

/** Test files and test-only folders, matching the exemptions in bunfig.toml and convex-scans.ts. */
const TEST_FILE = /\.(?:test|spec|test-d)\.[cm]?[jt]sx?$/;
const TEST_FOLDER = /(?:^|\/)(?:test|e2e)\//;

/** Whether `path` (normalized with `/` separators from the package root) is inside an owning cryptography module boundary. */
export const isOwningCryptoModulePath = (path: string): boolean =>
  OWNING_CRYPTO_FOLDER.test(path) || OWNING_CRYPTO_MODULE_FOLDER.test(path) || OWNING_CRYPTO_FILE.test(path);

/** Whether `path` is a test file or inside a test-only folder (`test/` or `e2e/`). */
export const isWebCryptoTestPath = (path: string): boolean => TEST_FILE.test(path) || TEST_FOLDER.test(path);

/** Whether `symbol` is an ambient WebCrypto `SubtleCrypto` declaration (DOM, Bun, Node `webcrypto`, or Workers types). */
const isAmbientSubtleCryptoSymbol = (symbol: TypeSymbol): boolean =>
  symbol.name === "SubtleCrypto" && symbol.declarations.some(({ path }) => DECLARATION_FILE.test(path));

function* baseTypesOf(input: { readonly checker: Checker; readonly type: Type }): EffectGen<ReadonlyArray<Type>, string> {
  const { checker, type } = input;
  if (type.isClassOrInterface()) return yield* ask(() => checker.getBaseTypes(type));
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.isNone(maybeSymbol)) return [];
  const declared = yield* ask(() => checker.getDeclaredTypeOfSymbol(maybeSymbol.value));
  return declared.isClassOrInterface() ? yield* ask(() => checker.getBaseTypes(declared)) : [];
}

function* isSubtleCryptoType(input: { readonly checker: Checker; readonly type: Type; readonly seen: ReadonlySet<number> }): EffectGen<boolean, string> {
  const { checker, type, seen } = input;
  if (seen.has(type.id)) return false;
  const nextSeen = new Set([...seen, type.id]);
  const anyOf = (types: ReadonlyArray<Type>) =>
    Effect.map(
      Effect.forEach(types, (part) => Effect.gen(() => isSubtleCryptoType({ checker, type: part, seen: nextSeen })), { concurrency: "unbounded" }),
      (answers) => answers.some((matched) => matched),
    );
  if (type.isUnionType() || type.isIntersectionType()) return yield* anyOf(yield* ask(() => type.getTypes()));
  if (type.isTypeParameter()) {
    const maybeConstraint = Option.fromUndefinedOr(yield* ask(() => checker.getBaseConstraintOfType(type)));
    return Option.isSome(maybeConstraint) ? yield* isSubtleCryptoType({ checker, type: maybeConstraint.value, seen: nextSeen }) : false;
  }
  const maybeSymbol = Option.fromUndefinedOr(yield* ask(() => type.getSymbol()));
  if (Option.exists(maybeSymbol, isAmbientSubtleCryptoSymbol)) return true;
  const maybeAlias = Option.fromUndefinedOr(yield* ask(() => type.getAliasSymbol()));
  if (Option.exists(maybeAlias, isAmbientSubtleCryptoSymbol)) return true;
  const bases = yield* baseTypesOf({ checker, type });
  return bases.length > 0 ? yield* anyOf(bases) : false;
}

interface Candidate {
  /** The node whose type is checked for `SubtleCrypto`. */
  readonly typed: Node;
  /** The node where the finding is reported. */
  readonly report: Node;
}

/** Whether `node` is immediately the receiver of a `.prop` or `[key]` access (through parentheses). */
function isMemberAccessReceiver(node: Node): boolean {
  let current: Node = node;
  while (is.isParenthesizedExpression(current.parent)) current = current.parent;
  const { parent } = current;
  return (is.isPropertyAccessExpression(parent) || is.isElementAccessExpression(parent)) && parent.expression === current;
}

function candidatesIn(source: SourceFile): ReadonlyArray<Candidate> {
  const candidates: Array<Candidate> = [];
  const visit = (node: Node): void => {
    if (is.isPropertyAccessExpression(node) || is.isElementAccessExpression(node)) {
      candidates.push({ typed: node.expression, report: node });
      if (!isMemberAccessReceiver(node)) candidates.push({ typed: node, report: node });
    } else if (is.isBindingElement(node)) {
      candidates.push({ typed: node, report: node });
    } else if (is.isTypeReferenceNode(node) || is.isTypeQueryNode(node) || is.isExpressionWithTypeArguments(node)) {
      candidates.push({ typed: node, report: node });
    }
    node.forEachChild(visit);
  };
  source.forEachChild(visit);
  return candidates;
}

function* checkFile(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
  if (isOwningCryptoModulePath(file.path) || isWebCryptoTestPath(file.path)) return [];
  const candidates = candidatesIn(file.source);
  if (candidates.length === 0) return [];
  const { checker } = file;
  const types = yield* ask(() => checker.getTypeAtLocation(candidates.map(({ typed }) => typed)));
  const matched = yield* answerPerType(types, (type) => Effect.gen(() => isSubtleCryptoType({ checker, type, seen: new Set() })));
  const reported = new Set<Node>();
  const findings: Array<Finding> = [];
  for (const [candidate, isSubtle] of Arr.zip(candidates, matched)) {
    if (!isSubtle || reported.has(candidate.report)) continue;
    reported.add(candidate.report);
    findings.push(findingAt({ rule: RULE, file, node: candidate.report, message: MESSAGE }));
  }
  return findings;
}

/** Direct WebCrypto (`SubtleCrypto` / `crypto.subtle`) usage outside an owning cryptography module. */
export class NoDirectWebCrypto implements TypedRule {
  readonly name = RULE;

  *check(file: CheckedFile): EffectGen<ReadonlyArray<Finding>, string> {
    return yield* checkFile(file);
  }
}
