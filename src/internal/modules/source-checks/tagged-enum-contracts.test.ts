import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, type FileSystem, Layer, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { TAGGED_ENUM_RULE_NAME } from "./tagged-enum-contracts";
import { findTaggedEnumProblems } from "./typed-rules";

const root = resolve(import.meta.dir, "../../../..");
const scratch = join(tmpdir(), `tagged-enum-contracts-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const THIRD_PARTY_STUB: Readonly<Record<string, string>> = {
  "node_modules/third-party/package.json": JSON.stringify({
    name: "third-party",
    types: "index.d.ts",
  }),
  "node_modules/third-party/index.d.ts": [
    `export type ExternalMode = "fast" | "slow";`,
    `export type ExternalResult = { readonly status: "ok"; readonly data: string } | { readonly status: "err"; readonly code: number };`,
    `export enum ExternalKind { One = "one", Two = "two" }`,
    ``,
  ].join("\n"),
};

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "contract-consumer", type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        noEmit: true,
        target: "esnext",
        lib: ["esnext"],
        module: "preserve",
        moduleResolution: "bundler",
        strict: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }),
    ...THIRD_PARTY_STUB,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(join(root, "node_modules", "effect"), join(dir, "node_modules", "effect"));
  symlinkSync(join(root, "node_modules", "effective-modules"), join(dir, "node_modules", "effective-modules"));
  return dir;
}

const TestLayer = Layer.merge(BunFileSystem.layer, OSPlatformImpl.Layer);

const run = <A>(step: EffectGen<A, string, FileSystem.FileSystem | LibraryModules.OSPlatform>): Promise<A> =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => step),
      Effect.provide(TestLayer),
    ),
  );

const REJECTED_CI_STEP_TIMING = [
  `export type CiStepOutcome = "success" | "failure" | "cancelled";`,
  ``,
  `export interface CiStepTiming {`,
  `  readonly step: string;`,
  `  readonly startedAtMs: number;`,
  `  readonly durationMs: number;`,
  `  readonly outcome: CiStepOutcome;`,
  `}`,
  ``,
].join("\n");

const REJECTED_CASES = [
  `import type { Data } from "effect";`,
  `import type { ExternalMode } from "third-party";`,
  `import type { CiStepOutcome } from "./ci-step-timing";`,
  ``,
  `export type GoodBase = Data.TaggedEnum<{ readonly Idle: {}; readonly Busy: { readonly job: string } }>;`,
  `export type HttpStatus = 200 | 404 | 500;`,
  `const SHELLS = ["bash", "zsh", "fish"] as const;`,
  `export type Shell = (typeof SHELLS)[number];`,
  `export type EmitResult = { readonly status: "emitted"; readonly count: number } | { readonly status: "skipped"; readonly message: string };`,
  `export type HandwrittenTagged = { readonly _tag: "Idle" } | { readonly _tag: "Busy"; readonly job: string };`,
  `export type CallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string };`,
  `interface Created { readonly kind: "created"; readonly id: string }`,
  `interface Deleted { readonly kind: "deleted"; readonly id: string }`,
  `export type Change = Created | Deleted;`,
  `type RawMode = "fast" | "slow";`,
  `export type PublicMode = RawMode;`,
  `type HiddenOutcome = "ok" | "fail";`,
  `export type { HiddenOutcome };`,
  `type ExposedScope = "global" | "local";`,
  `export interface Install {`,
  `  readonly scope: ExposedScope;`,
  `  readonly inlineScope: "user" | "system";`,
  `}`,
  `export function runTask(mode: "fast" | "slow"): "done" | "retry" {`,
  `  return mode === "fast" ? "done" : "retry";`,
  `}`,
  `export enum Direction {`,
  `  Up = "up",`,
  `  Down = "down",`,
  `}`,
  `export type ExtendedTagged = GoodBase | { readonly _tag: "Extra" };`,
  `export type ExtendedExternal = ExternalMode | "custom";`,
  `export type RealiasedOutcome = CiStepOutcome;`,
  `export type IntersectedOutcome = { readonly name: string } & ({ readonly status: "bound" } | { readonly status: "unbound" });`,
  ``,
].join("\n");

const REEXPORT_BARREL = [`export type { CiStepOutcome, CiStepTiming } from "./ci-step-timing";`, `export type { GoodBase } from "./rejected";`, ``].join("\n");

test("reports exported closed-case contracts across unions, aliases, enums, and inline annotations without duplicating barrel re-exports", async () => {
  const dir = makeFixture({
    "src/ci-step-timing.ts": REJECTED_CI_STEP_TIMING,
    "src/rejected.ts": REJECTED_CASES,
    "src/index.ts": REEXPORT_BARREL,
  });
  const findings = await run(findTaggedEnumProblems({ rootDir: dir, files: ["src/ci-step-timing.ts", "src/rejected.ts", "src/index.ts"] }));
  expect(findings.every(({ rule }) => rule === TAGGED_ENUM_RULE_NAME)).toBe(true);
  expect(findings.map(({ path, line, column }) => `${path}:${line}:${column}`)).toEqual([
    "src/ci-step-timing.ts:1:13", // CiStepOutcome (not duplicated on CiStepTiming.outcome or src/index.ts)
    "src/rejected.ts:6:13", // HttpStatus
    "src/rejected.ts:8:13", // Shell
    "src/rejected.ts:9:13", // EmitResult
    "src/rejected.ts:10:13", // HandwrittenTagged
    "src/rejected.ts:11:13", // CallResult
    "src/rejected.ts:14:13", // Change
    "src/rejected.ts:16:13", // PublicMode (alias of RawMode)
    "src/rejected.ts:17:6", // HiddenOutcome (exported via export type { HiddenOutcome })
    "src/rejected.ts:19:6", // ExposedScope (non-exported alias exposed via Install)
    "src/rejected.ts:22:25", // Install.inlineScope
    "src/rejected.ts:24:31", // runTask mode param
    "src/rejected.ts:24:49", // runTask return type
    "src/rejected.ts:27:13", // Direction enum
    "src/rejected.ts:31:13", // ExtendedTagged
    "src/rejected.ts:32:13", // ExtendedExternal
    "src/rejected.ts:33:13", // RealiasedOutcome
    "src/rejected.ts:34:13", // IntersectedOutcome (reported once on alias, not duplicated on inner union)
  ]);
}, 30_000);

const ACCEPTED_BASE = [
  `import { Data } from "effect";`,
  `import type { TaggedEnum } from "effect/Data";`,
  ``,
  `export type Outcome = Data.TaggedEnum<{`,
  `  readonly Success: {};`,
  `  readonly Failure: { readonly message: string };`,
  `  readonly Cancelled: {};`,
  `}>;`,
  `export const Outcome = Data.taggedEnum<Outcome>();`,
  ``,
  `export type State<T> = Data.TaggedEnum<{`,
  `  readonly Idle: {};`,
  `  readonly Ready: { readonly value: T };`,
  `}>;`,
  ``,
  `export type DirectEnum = TaggedEnum<{ readonly A: {}; readonly B: {} }>;`,
  ``,
].join("\n");

const ACCEPTED_CASES = [
  `import { Data, type Option, type Result } from "effect";`,
  `import type { ExternalKind, ExternalMode, ExternalResult } from "third-party";`,
  `import type { Outcome, State } from "./accepted-base";`,
  ``,
  `export type { Outcome, State } from "./accepted-base";`,
  `export type { ExternalKind, ExternalMode, ExternalResult } from "third-party";`,
  ``,
  `type InternalTagged = Data.TaggedEnum<{ readonly On: {}; readonly Off: {} }>;`,
  `export type AliasedTagged = InternalTagged;`,
  `export type CrossFileTagged = Outcome;`,
  `export type CrossFileGenericTagged = State<string>;`,
  `type SameFileReexportedTagged = Data.TaggedEnum<{ readonly First: {}; readonly Second: {} }>;`,
  `export type { SameFileReexportedTagged };`,
  ``,
  `// Arbitrary strings, open sets, primitives, single literals, and unrelated shapes.`,
  `export type ArbitraryName = string;`,
  `export type OpenMode = "fast" | "slow" | (string & {});`,
  `export type VersionTag = \`v\${number}\` | "latest";`,
  `export type PrimitiveUnion = string | number;`,
  `export type PlainBoolean = boolean;`,
  `export type SingleLiteral = "only";`,
  `export type UnrelatedObjects = { readonly a: string } | { readonly b: number };`,
  ``,
  `// External types and Effect's own union types.`,
  `export type AliasedExternalMode = ExternalMode;`,
  `export type AliasedExternalResult = ExternalResult;`,
  `export type AliasedExternalKind = ExternalKind;`,
  `export type MaybeName = Option.Option<string>;`,
  `export type MaybeResult = Result.Result<string, number>;`,
  `export interface UsesExternal {`,
  `  readonly mode: ExternalMode;`,
  `  readonly result: ExternalResult;`,
  `  readonly kind: ExternalKind;`,
  `}`,
  ``,
  `// Class hierarchies (such as Data.TaggedError).`,
  `export class NotFoundError extends Data.TaggedError("NotFoundError")<{ readonly id: string }> {}`,
  `export class DeniedError extends Data.TaggedError("DeniedError")<{ readonly reason: string }> {}`,
  `export type DomainError = NotFoundError | DeniedError;`,
  ``,
  `// Key-selection type operators, utility types, and custom key-filtering generics.`,
  `const HOOKS = { build: 1, audit: 2 } as const;`,
  `export type HookName = keyof typeof HOOKS;`,
  `export type Mapped = { [K in "a" | "b"]: string };`,
  `export type Picked = Pick<{ readonly a: string; readonly b: number; readonly c: boolean }, "a" | "b">;`,
  `export type Omitted = Omit<{ readonly a: string; readonly b: number; readonly c: boolean }, "a" | "b">;`,
  `export type Lookup = Record<"a" | "b", number>;`,
  `type WithoutFields<Input, Keys extends string> = Record<Extract<keyof Input, Keys>, never>;`,
  `export type CheckedShape<Input> = Input & WithoutFields<Input, "cli" | "cliName">;`,
  ``,
  `// Non-exported internal unions and private class members stay internal.`,
  `type InternalOnly = "a" | "b";`,
  `export class Worker {`,
  `  #mode: "a" | "b" = "a";`,
  `  private readonly state: InternalOnly = "a";`,
  `  describe(): string {`,
  `    return this.#mode === this.state ? "same" : "different";`,
  `  }`,
  `}`,
  ``,
].join("\n");

const EFFECTIVE_MODULES_FILE = [
  `import { interfaces, type EffectGen } from "effective-modules";`,
  ``,
  `export enum AppModules {`,
  `  Alpha = "Alpha",`,
  `  Beta = "Beta",`,
  `}`,
  ``,
  `export const appModules = interfaces<AppModules, { Alpha: { run(): EffectGen<void> }; Beta: { run(): EffectGen<void> } }>(AppModules);`,
  ``,
  `type Deps = AppModules.Alpha | AppModules.Beta;`,
  `export type ExportedDeps = AppModules.Alpha | AppModules.Beta;`,
  `export function* runApp(): EffectGen<void, never, Deps> {}`,
  `export function* runDirect(): EffectGen<void, never, AppModules.Alpha | AppModules.Beta> {}`,
  ``,
].join("\n");

test("accepts Data.TaggedEnum, aliases, re-exports, open sets, external types, class unions, key operators, module enums, and internal types", async () => {
  const dir = makeFixture({
    "src/accepted-base.ts": ACCEPTED_BASE,
    "src/accepted.ts": ACCEPTED_CASES,
    "src/modules.ts": EFFECTIVE_MODULES_FILE,
  });
  const findings = await run(findTaggedEnumProblems({ rootDir: dir, files: ["src/accepted-base.ts", "src/accepted.ts", "src/modules.ts"] }));
  expect(findings).toEqual([]);
}, 30_000);

test.each(["src/bad.test.ts", "test/bad.spec.ts", "src/types.test-d.ts", "test/fake-api.ts", "e2e/support/helper.ts"])(
  "leaves out %s, a test or e2e file",
  async (file) => {
    const dir = makeFixture({
      [file]: REJECTED_CI_STEP_TIMING,
      "src/ci-step-timing.ts": REJECTED_CI_STEP_TIMING,
    });
    const findings = await run(findTaggedEnumProblems({ rootDir: dir, files: [file, "src/ci-step-timing.ts"] }));
    expect(findings.map(({ path }) => path)).toEqual(["src/ci-step-timing.ts"]);
  },
  30_000,
);
