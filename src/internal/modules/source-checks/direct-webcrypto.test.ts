import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, type FileSystem, Layer, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { isOwningCryptoModulePath, isWebCryptoTestPath } from "./direct-webcrypto";
import { findTypedProblems } from "./typed-rules";

const root = resolve(import.meta.dir, "../../../..");
const scratch = join(tmpdir(), `direct-webcrypto-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "webcrypto-consumer", type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        noEmit: true,
        target: "esnext",
        lib: ["esnext"],
        module: "preserve",
        moduleResolution: "bundler",
        strict: true,
        skipLibCheck: true,
        types: ["bun"],
      },
      include: ["src", "app", "test", "e2e"],
    }),
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  for (const dependency of ["effect", "effective-modules", "@types", "bun-types"]) {
    symlinkSync(join(root, "node_modules", dependency), join(dir, "node_modules", dependency));
  }
  return dir;
}

const layer = Layer.provideMerge(OSPlatformImpl.Layer, BunFileSystem.layer);

const run = <A>(step: EffectGen<A, string, FileSystem.FileSystem | LibraryModules.OSPlatform>): Promise<A> =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => step),
      Effect.provide(layer),
    ),
  );

const BAD_CALLS = `import { webcrypto } from "node:crypto";

declare const key: CryptoKey;
declare const keyBytes: Uint8Array<ArrayBuffer>;
declare const payload: Uint8Array<ArrayBuffer>;
declare const signature: Uint8Array<ArrayBuffer>;
declare const iv: Uint8Array<ArrayBuffer>;

export async function badOperations() {
  const signed = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, payload);
  const digest = await crypto.subtle.digest("SHA-256", payload);
  const imported = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const encrypted = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, payload);
  const bracketed = await crypto["subtle"].digest("SHA-256", payload);
  const bracketMethod = await crypto.subtle["sign"]({ name: "ECDSA", hash: "SHA-256" }, key, payload);
  const parenthesized = await (crypto.subtle).digest("SHA-256", payload);
  const { subtle } = crypto;
  const verified = await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature, payload);
  const { subtle: renamed } = globalThis.crypto;
  const renamedDigest = await renamed.digest("SHA-256", payload);
  const { crypto: { subtle: nested } } = globalThis;
  const nestedDigest = await nested.digest("SHA-256", payload);
  const aliased = crypto.subtle;
  const aliasedDigest = await aliased.digest("SHA-256", payload);
  const { digest: extractedDigest } = crypto.subtle;
  const nodeKey = await webcrypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const { subtle: nodeSubtle } = webcrypto;
  const nodeVerified = await nodeSubtle.verify("HMAC", nodeKey, signature, payload);
  return [
    signed,
    digest,
    imported,
    encrypted,
    bracketed,
    bracketMethod,
    parenthesized,
    verified,
    renamedDigest,
    nestedDigest,
    aliasedDigest,
    extractedDigest,
    nodeVerified,
  ];
}
`;

const BAD_TYPES = `import type { webcrypto } from "node:crypto";

export type DirectType = SubtleCrypto;
export type QueryType = typeof crypto.subtle;
export type NodeSubtleType = webcrypto.SubtleCrypto;
export interface ExtendedSubtle extends SubtleCrypto {
  readonly label: string;
}

export function useTyped(s: SubtleCrypto, data: Uint8Array<ArrayBuffer>) {
  return s.digest("SHA-256", data);
}

export function useGeneric<S extends SubtleCrypto>(s: S, data: Uint8Array<ArrayBuffer>) {
  return s.digest("SHA-256", data);
}

export function useAliased(s: DirectType, data: Uint8Array<ArrayBuffer>) {
  return s.digest("SHA-256", data);
}
`;

const FEATURE_HELPER = `export const hash = (bytes: Uint8Array<ArrayBuffer>) => crypto.subtle.digest("SHA-256", bytes);\n`;

test("flags direct WebCrypto calls, aliases, destructuring, node:crypto webcrypto, and SubtleCrypto type references in feature code", async () => {
  const dir = makeFixture({
    "app/ci-gate/token.ts": BAD_CALLS,
    "src/types-ref.ts": BAD_TYPES,
    "src/crypto-helper.ts": FEATURE_HELPER,
  });
  const { typed } = await run(
    findTypedProblems({
      rootDir: dir,
      files: ["app/ci-gate/token.ts", "src/types-ref.ts", "src/crypto-helper.ts"],
      withConvex: false,
    }),
  );
  const webcryptoFindings = typed.filter(({ rule }) => rule === "no-direct-webcrypto");
  expect(webcryptoFindings.map(({ path, line }) => `${path}:${line}`)).toEqual([
    "app/ci-gate/token.ts:10", // crypto.subtle.sign
    "app/ci-gate/token.ts:11", // crypto.subtle.digest
    "app/ci-gate/token.ts:12", // crypto.subtle.importKey
    "app/ci-gate/token.ts:13", // globalThis.crypto.subtle.encrypt
    "app/ci-gate/token.ts:14", // crypto["subtle"].digest
    "app/ci-gate/token.ts:15", // crypto.subtle["sign"]
    "app/ci-gate/token.ts:16", // (crypto.subtle).digest (deduped to 1 finding)
    "app/ci-gate/token.ts:17", // const { subtle } = crypto
    "app/ci-gate/token.ts:18", // subtle.verify
    "app/ci-gate/token.ts:19", // const { subtle: renamed } = globalThis.crypto
    "app/ci-gate/token.ts:20", // renamed.digest
    "app/ci-gate/token.ts:21", // const { crypto: { subtle: nested } } = globalThis
    "app/ci-gate/token.ts:22", // nested.digest
    "app/ci-gate/token.ts:23", // const aliased = crypto.subtle
    "app/ci-gate/token.ts:24", // aliased.digest
    "app/ci-gate/token.ts:25", // const { digest: extractedDigest } = crypto.subtle
    "app/ci-gate/token.ts:26", // webcrypto.subtle.importKey
    "app/ci-gate/token.ts:27", // const { subtle: nodeSubtle } = webcrypto
    "app/ci-gate/token.ts:28", // nodeSubtle.verify
    "src/crypto-helper.ts:1", // non-owning crypto-helper.ts file
    "src/types-ref.ts:3", // SubtleCrypto type reference
    "src/types-ref.ts:4", // typeof crypto.subtle
    "src/types-ref.ts:5", // webcrypto.SubtleCrypto
    "src/types-ref.ts:6", // extends SubtleCrypto
    "src/types-ref.ts:10", // parameter: SubtleCrypto
    "src/types-ref.ts:11", // s.digest
    "src/types-ref.ts:14", // S extends SubtleCrypto
    "src/types-ref.ts:14", // parameter: S (constrained to SubtleCrypto)
    "src/types-ref.ts:15", // generic s.digest
    "src/types-ref.ts:18", // parameter: DirectType (alias of SubtleCrypto)
    "src/types-ref.ts:19", // aliased s.digest
  ]);
}, 30_000);

const GOOD_FEATURE = `import { webcrypto } from "node:crypto";

interface SubtleCrypto {
  sign(value: string): string;
}

const theme = { subtle: "#ccc" };
const customApi = { subtle: { sign: (value: string) => value, digest: (value: string) => value } };
const shadowed: SubtleCrypto = { sign: (value: string) => value };

export function allowedInFeatureCode() {
  const localCrypto = { subtle: { verify: () => true } };
  const id = crypto.randomUUID();
  const globalId = globalThis.crypto.randomUUID();
  const nodeId = webcrypto.randomUUID();
  const nonce = crypto.getRandomValues(new Uint8Array(16));
  const color = theme.subtle;
  const sig = customApi.subtle.sign("ok");
  const shadowedSig = shadowed.sign("ok");
  const localOk = localCrypto.subtle.verify();
  return [id, globalId, nodeId, nonce, color, sig, shadowedSig, localOk];
}
`;

test("allows crypto.randomUUID, crypto.getRandomValues, unrelated .subtle properties, and locally shadowed SubtleCrypto in feature code", async () => {
  const dir = makeFixture({ "src/feature/allowed.ts": GOOD_FEATURE });
  const { typed } = await run(findTypedProblems({ rootDir: dir, files: ["src/feature/allowed.ts"], withConvex: false }));
  expect(typed.filter(({ rule }) => rule === "no-direct-webcrypto")).toEqual([]);
}, 30_000);

test("allows WebCrypto inside owning cryptography modules and test files/folders", async () => {
  const allowedPaths: ReadonlyArray<string> = [
    "src/internal/modules/crypto/impl.ts",
    "src/internal/modules/cryptography/index.ts",
    "src/internal/modules/web-crypto/impl.ts",
    "src/modules/crypto-keys/sign.ts",
    "src/crypto/sealing.ts",
    "src/cryptography/tokens.ts",
    "src/crypto.ts",
    "src/cryptography.ts",
    "app/keys/crypto.ts",
    "app/session-sync/crypto.ts",
    "src/feature/token.test.ts",
    "src/feature/token.spec.ts",
    "src/feature/token.test-d.ts",
    "test/passkeys.ts",
    "e2e/support/machine.ts",
  ];
  const files: Record<string, string> = {};
  for (const path of allowedPaths) files[path] = BAD_CALLS;
  const dir = makeFixture(files);
  const { typed } = await run(findTypedProblems({ rootDir: dir, files: allowedPaths, withConvex: false }));
  expect(typed.filter(({ rule }) => rule === "no-direct-webcrypto")).toEqual([]);
}, 30_000);

test("classifies owning cryptography module paths and test paths accurately", () => {
  expect(isOwningCryptoModulePath("src/internal/modules/crypto/impl.ts")).toBe(true);
  expect(isOwningCryptoModulePath("src/internal/modules/cryptography/impl.ts")).toBe(true);
  expect(isOwningCryptoModulePath("src/internal/modules/web-crypto/impl.ts")).toBe(true);
  expect(isOwningCryptoModulePath("src/modules/crypto-keys/sign.ts")).toBe(true);
  expect(isOwningCryptoModulePath("src/crypto/sealing.ts")).toBe(true);
  expect(isOwningCryptoModulePath("src/crypto.ts")).toBe(true);
  expect(isOwningCryptoModulePath("app/keys/crypto.ts")).toBe(true);
  expect(isOwningCryptoModulePath("app/session-sync/crypto.ts")).toBe(true);
  expect(isOwningCryptoModulePath("app/ci-gate/token.ts")).toBe(false);
  expect(isOwningCryptoModulePath("src/crypto-helper.ts")).toBe(false);
  expect(isOwningCryptoModulePath("convex/http.ts")).toBe(false);

  expect(isWebCryptoTestPath("src/feature/token.test.ts")).toBe(true);
  expect(isWebCryptoTestPath("src/feature/token.spec.ts")).toBe(true);
  expect(isWebCryptoTestPath("src/feature/token.test-d.ts")).toBe(true);
  expect(isWebCryptoTestPath("test/passkeys.ts")).toBe(true);
  expect(isWebCryptoTestPath("e2e/support/machine.ts")).toBe(true);
  expect(isWebCryptoTestPath("app/ci-gate/token.ts")).toBe(false);
});
