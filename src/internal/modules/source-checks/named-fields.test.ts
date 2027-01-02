import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, type FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { findNamedFieldsProblems } from "./typed-rules";

const root = resolve(import.meta.dir, "../../../..");
const scratch = join(tmpdir(), `named-fields-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** External library stubs modeling Node, React, Convex, and third-party interfaces. */
const EXTERNAL_STUBS: Readonly<Record<string, string>> = {
  "node_modules/external-contracts/package.json": JSON.stringify({
    name: "external-contracts",
    types: "index.d.ts",
  }),
  "node_modules/external-contracts/index.d.ts": `export interface IncomingMessage { readonly url: string; }
export interface ServerResponse { end(body: string): void; }
export function createServer(listener: (req: IncomingMessage, res: ServerResponse) => void): void;
export function watch(path: string, listener: (eventType: string, filename: string) => void): void;
export function forwardRef<P, R>(render: (props: P, ref: R) => string): (props: P) => string;
export function useReducer<S, A>(reducer: (state: S, action: A) => S, initial: S): S;
export function memo<P>(component: (props: P) => string, areEqual: (prev: P, next: P) => boolean): (props: P) => string;
export function defineQuery<Ctx, Args, Out>(config: { readonly handler: (ctx: Ctx, args: Args) => Out }): Out;
export interface ExternalHost {
  writeFile(fileName: string, text: string, writeByteOrderMark: boolean): void;
}
export declare class ExternalBase {
  transform(chunk: string, encoding: string): string;
}
export interface DurableState { readonly id: string; }
export declare class ExternalDurableObject<Env = unknown> {
  constructor(ctx: DurableState, env: Env);
}
export declare function externalFetch(input: string, init: { readonly method: string }): Promise<string>;
`,
};

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "named-fields-consumer", type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { noEmit: true, target: "esnext", lib: ["esnext"], module: "preserve", moduleResolution: "bundler", strict: true, skipLibCheck: true },
      include: ["src"],
    }),
    ...EXTERNAL_STUBS,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(join(root, "node_modules", "effect"), join(dir, "node_modules", "effect"));
  return dir;
}

const run = <A>(step: EffectGen<A, string, FileSystem.FileSystem | LibraryModules.OSPlatform>): Promise<A> =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => step),
      Effect.provide(BunFileSystem.layer),
      Effect.provide(OSPlatformImpl.Layer),
    ),
  );

test("catches the effective-modules positional factory shape and tuple equivalents, showing the named-field object", async () => {
  const code = `export interface Key<I, S> {
  readonly key: string;
  readonly id: I;
  readonly service: S;
}

export function createModule(module: Key<unknown, unknown>, dependencies: ReadonlyArray<Key<unknown, unknown>>, throwsSet: boolean) {
  return { module, dependencies, throwsSet };
}

export function createModuleTuple(args: readonly [Key<unknown, unknown>, ReadonlyArray<Key<unknown, unknown>>, boolean]) {
  return args;
}

export function createModuleLabeledTuple(args: readonly [module: Key<unknown, unknown>, dependencies: ReadonlyArray<Key<unknown, unknown>>, throwsSet: boolean]) {
  return args;
}

export function createModuleDestructuredTuple([module, dependencies, throwsSet]: readonly [Key<unknown, unknown>, ReadonlyArray<Key<unknown, unknown>>, boolean]) {
  return { module, dependencies, throwsSet };
}

type ModuleFactoryArgs = readonly [module: Key<unknown, unknown>, dependencies: ReadonlyArray<Key<unknown, unknown>>, throwsSet: boolean];
export function createModuleAliasedTuple(args: ModuleFactoryArgs) {
  return args;
}
`;
  const dir = makeFixture({ "src/factory.ts": code });
  const findings = await run(findNamedFieldsProblems({ rootDir: dir, files: ["src/factory.ts"] }));
  expect(findings.map(({ line, column, rule, message }) => ({ line, column, rule, message }))).toEqual([
    {
      line: 7,
      column: 17,
      rule: "named-fields",
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly module: Key<unknown, unknown>; readonly dependencies: ReadonlyArray<Key<unknown, unknown>>; readonly throwsSet: boolean }).",
    },
    {
      line: 11,
      column: 17,
      rule: "named-fields",
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (args: { readonly field1: Key<unknown, unknown>; readonly field2: ReadonlyArray<Key<unknown, unknown>>; readonly field3: boolean }).",
    },
    {
      line: 15,
      column: 17,
      rule: "named-fields",
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (args: { readonly module: Key<unknown, unknown>; readonly dependencies: ReadonlyArray<Key<unknown, unknown>>; readonly throwsSet: boolean }).",
    },
    {
      line: 19,
      column: 17,
      rule: "named-fields",
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (input: { readonly module: Key<unknown, unknown>; readonly dependencies: ReadonlyArray<Key<unknown, unknown>>; readonly throwsSet: boolean }).",
    },
    {
      line: 24,
      column: 17,
      rule: "named-fields",
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (args: { readonly module: Key<unknown, unknown>; readonly dependencies: readonly Key<unknown, unknown>[]; readonly throwsSet: boolean }).",
    },
  ]);
}, 30_000);

test("catches two-argument declarations, Effect.fn positional inputs, classes, interfaces, function types, and overloads without duplicates", async () => {
  const code = `import { Effect } from "effect";

export const pair = (left: string, right: number) => [left, right];
export const pairTuple = (value: readonly [string, number]) => value;
export const restTuple = (...args: readonly [string, number]) => args;
export const effectFn = Effect.fn(function* (name: string, count: number) {
  return yield* Effect.succeed([name, count]);
});
export const namedEffectFn = Effect.fn("named")(function* (name: string, count: number) {
  return yield* Effect.succeed([name, count]);
});
export type Handler = (event: string, payload: number) => void;
export interface LocalService {
  compute(host: string, port: number): string;
}
export class LocalServiceImpl implements LocalService {
  constructor(readonly host: string, readonly port: number) {}
  compute(host: string, port: number): string {
    return \`\${host}:\${port}\`;
  }
}
export function combine(first: string, second: string): string;
export function combine(first: number, second: number): number;
export function combine(first: string | number, second: string | number) {
  return typeof first === "string" && typeof second === "string" ? first + second : Number(first) + Number(second);
}
export class CustomReasonError extends Error {
  constructor(readonly reason: string, message: string) {
    super(message);
  }
}
`;
  const dir = makeFixture({ "src/shapes.ts": code });
  const findings = await run(findNamedFieldsProblems({ rootDir: dir, files: ["src/shapes.ts"] }));
  expect(findings.map(({ line, message }) => ({ line, message }))).toEqual([
    {
      line: 3,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly left: string; readonly right: number }).",
    },
    {
      line: 4,
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (value: { readonly field1: string; readonly field2: number }).",
    },
    {
      line: 5,
      message:
        "Grouped inputs are passed as a tuple: take an object with named fields instead, as in (args: { readonly field1: string; readonly field2: number }).",
    },
    {
      line: 6,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly name: string; readonly count: number }).",
    },
    {
      line: 9,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly name: string; readonly count: number }).",
    },
    {
      line: 12,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly event: string; readonly payload: number }).",
    },
    {
      line: 14,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly host: string; readonly port: number }).",
    },
    {
      line: 17,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly host: string; readonly port: number }).",
    },
    {
      line: 22,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly first: string; readonly second: string }).",
    },
    {
      line: 23,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly first: number; readonly second: number }).",
    },
    {
      line: 28,
      message:
        "Grouped inputs are passed positionally: take an object with named fields instead, as in (input: { readonly reason: string; readonly message: string }).",
    },
  ]);
}, 30_000);

test("accepts named-field objects, single inputs, non-empty arrays, ambient contracts, and externally prescribed callbacks", async () => {
  const code = `import { Array as Arr, Effect, HashMap, Record } from "effect";
import { createServer, defineQuery, type DurableState, ExternalBase, ExternalDurableObject, externalFetch, type ExternalHost, forwardRef, memo, useReducer, watch } from "external-contracts";

export interface Key<I, S> {
  readonly key: string;
  readonly id: I;
  readonly service: S;
}

export interface CreateModuleInput {
  readonly module: Key<unknown, unknown>;
  readonly dependencies: ReadonlyArray<Key<unknown, unknown>>;
  readonly throwsSet: boolean;
}

export function createModule(input: CreateModuleInput) {
  return input;
}

export function createModuleDestructured({ module, dependencies, throwsSet }: CreateModuleInput) {
  return { module, dependencies, throwsSet };
}

export function single(name: string) {
  return name;
}

export function none() {
  return 1;
}

export function variadic(...items: ReadonlyArray<string>) {
  return items;
}

export function nonEmpty(items: Arr.NonEmptyReadonlyArray<string>) {
  return items;
}

export function singleTuple(item: readonly [string]) {
  return item;
}

export function withThis(this: { readonly id: string }, label: string) {
  return \`\${this.id}:\${label}\`;
}

export function Button(props: { readonly label: string; readonly disabled: boolean }) {
  return props.label;
}

declare function externalPositional(a: string, b: number): void;
export type KeepExternal = typeof externalPositional;

const items = ["a", "b", "c"];
const entries = Object.entries({ a: 1, b: 2 });
const byId = HashMap.fromIterable([[1, "a"]] as const);

export const arrayCallbacks = [
  items.map((item, index) => \`\${index}:\${item}\`),
  items.filter((item, index) => item.length > index),
  items.reduce((acc, item, index) => acc + item.length + index, 0),
  items.toSorted((left, right) => left.localeCompare(right)),
  entries.map(([key, value]) => \`\${key}=\${value}\`),
  "a=1".replace(/(\\w+)=(\\d+)/g, (match, key, value) => \`\${match}:\${key}:\${value}\`),
];

export const promiseCallback = new Promise<string>((resolve, _reject) => {
  resolve("ok");
});

export const effectCallbacks = [
  Arr.zipWith(["a"], [1], (left, right) => \`\${left}:\${right}\`),
  Record.map({ a: 1 }, (value, key) => \`\${key}:\${value}\`),
  Effect.forEach(items, (item, index) => Effect.succeed(\`\${index}:\${item}\`)),
  Effect.forEach(entries, ([key, value]) => Effect.succeed(\`\${key}:\${value}\`)),
  Effect.forEach(byId, ([id, value]) => Effect.succeed(\`\${id}:\${value}\`)),
];

createServer((req, res) => {
  res.end(req.url);
});
watch("/tmp", (eventType, filename) => [eventType, filename]);

export const reactCallbacks = [
  forwardRef<{ readonly id: string }, { readonly focus: () => void }>((props, ref) => {
    ref.focus();
    return props.id;
  }),
  useReducer((state: number, action: number) => state + action, 0),
  memo(Button, (prev, next) => prev.label === next.label),
];

export const convexHandler = defineQuery<{ readonly db: string }, { readonly id: string }, string>({
  handler: (ctx, args) => \`\${ctx.db}:\${args.id}\`,
});

export const proxyHandler = new Proxy({ a: 1 }, {
  get(target, prop, receiver) {
    return Reflect.get(target, prop, receiver);
  },
});

export class CustomHost implements ExternalHost {
  writeFile(fileName: string, text: string, writeByteOrderMark: boolean): void {
    void [fileName, text, writeByteOrderMark];
  }
}

export const literalHost: ExternalHost = {
  writeFile(fileName, text, writeByteOrderMark) {
    void [fileName, text, writeByteOrderMark];
  },
};

export class CustomTransform extends ExternalBase {
  override transform(chunk: string, encoding: string): string {
    return \`\${chunk}:\${encoding}\`;
  }
}

export class CustomDurableObject extends ExternalDurableObject<{ readonly token: string }> {
  constructor(ctx: DurableState, env: { readonly token: string }) {
    super(ctx, env);
  }
}

export class StandardError extends Error {
  constructor(message: string, options: ErrorOptions) {
    super(message, options);
  }
}

export const wrappedFetch = Object.assign(
  async (...[input, ...init]: Parameters<typeof externalFetch>) => externalFetch(input, ...init),
  { tag: "wrapped" },
);

export class ForwardedSocket extends ExternalDurableObject<{ readonly token: string }> {
  constructor(...args: ConstructorParameters<typeof ExternalDurableObject<{ readonly token: string }>>) {
    super(...args);
  }
}

// Unannotated callback whose receiver eroded to any is not falsely flagged as author-defined positional inputs.
declare const untypedList: any;
export const reducedUntyped = untypedList.reduce((sum, step) => sum + step, 0);
`;
  const dir = makeFixture({ "src/accepted.ts": code });
  const findings = await run(findNamedFieldsProblems({ rootDir: dir, files: ["src/accepted.ts"] }));
  expect(findings).toEqual([]);
}, 30_000);
