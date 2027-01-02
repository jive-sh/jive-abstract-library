import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, pipe } from "effect";
import { OSPlatformImpl } from "../os-platform/impl";
import { NoFetch } from "./no-fetch";
import { withCheckedFiles } from "./type-checker";
import type { Finding } from "./typed-rule";

const root = resolve(import.meta.dir, "../../../..");
const scratch = join(tmpdir(), `no-fetch-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** External client stubs matching `convex/browser`'s `ConvexHttpClient` and a DOM-typed client. */
const CLIENT_STUBS: Readonly<Record<string, string>> = {
  "node_modules/convex/package.json": JSON.stringify({
    name: "convex",
    exports: { "./browser": { types: "./dist/browser.d.ts" } },
  }),
  "node_modules/convex/dist/browser.d.ts": `export interface ConvexHttpClientOptions {
  readonly fetch?: typeof fetch;
}
export declare class ConvexHttpClient {
  constructor(address: string, options?: ConvexHttpClientOptions);
  query(name: string): Promise<string>;
}
`,
  "node_modules/dom-client/package.json": JSON.stringify({
    name: "dom-client",
    types: "index.d.ts",
  }),
  "node_modules/dom-client/index.d.ts": `export interface DomClientOptions {
  readonly fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
}
export declare class DomClient {
  constructor(options?: DomClientOptions);
}
export declare function withCustomFetch(customFetch: typeof fetch): void;
`,
};

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "fetch-consumer", type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        noEmit: true,
        target: "esnext",
        lib: ["esnext", "dom"],
        types: ["bun"],
        module: "preserve",
        moduleResolution: "bundler",
        preserveSymlinks: false,
        strict: true,
        exactOptionalPropertyTypes: true,
        noUncheckedIndexedAccess: true,
        skipLibCheck: true,
      },
      include: ["src", "test", "e2e"],
    }),
    ...CLIENT_STUBS,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  for (const dependency of ["effect", "@types", "bun-types"]) {
    symlinkSync(join(root, "node_modules", dependency), join(dir, "node_modules", dependency));
  }
  return dir;
}

const rule = new NoFetch();

const checkFiles = (dir: string, files: ReadonlyArray<string>): Promise<ReadonlyArray<Finding>> =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => withCheckedFiles({ rootDir: dir, files }, (file) => Effect.gen(() => rule.check(file)))),
      Effect.map((perFile) => perFile.flat()),
      Effect.provide(OSPlatformImpl.Layer),
      Effect.provide(BunFileSystem.layer),
    ),
  );

/** The exact `fetchWithin` + `coreServer` pattern from jive-sh/app. */
const FETCH_WITHIN_HELPER = `import { Data, Option } from "effect";

export class NoAnswerInTime extends Data.TaggedError("NoAnswerInTime") {}

const GAVE_UP = 408;

export async function fetchWithin({ limitMs, request }: { readonly limitMs: number; readonly request: Parameters<typeof fetch> }): Promise<Response> {
  const cancelling = new AbortController();
  const late = new Promise<never>((_, reject) => {
    setTimeout(() => {
      reject(new NoAnswerInTime());
      cancelling.abort();
    }, limitMs);
  });
  const readAnswer = async () => {
    const init = Option.getOrElse(Option.fromUndefinedOr(request[1]), () => ({}));
    const response = await fetch(request[0], { ...init, signal: cancelling.signal });
    if (response.status === GAVE_UP) throw new NoAnswerInTime();
    return new Response(await response.text(), { status: response.status });
  };
  return await Promise.race([readAnswer(), late]);
}
`;

const CORE_SERVER = `import { ConvexHttpClient } from "convex/browser";
import { fetchWithin } from "./fetchWithin";

export interface AnswerLimits {
  readonly runMs: number;
  readonly actionMs: number;
}

const fetchForConvex = ({ runMs, actionMs }: AnswerLimits) =>
  Object.assign(
    (...request: Parameters<typeof fetch>) => fetchWithin({ limitMs: String(request[0]).endsWith("/api/action") ? actionMs : runMs, request }),
    { preconnect: () => {} },
  );

export const createClient = (url: string, limits: AnswerLimits) => new ConvexHttpClient(url, { fetch: fetchForConvex(limits) });
`;

/** Factory-style `fetchWithin` returning a `fetch` wrapper directly, passed to external clients. */
const FETCH_FACTORY = `import { ConvexHttpClient } from "convex/browser";
import { DomClient, withCustomFetch } from "dom-client";
import { Option } from "effect";

export function createTimedFetch(limitMs: number): (...request: Parameters<typeof fetch>) => ReturnType<typeof fetch> {
  return async (...request: Parameters<typeof fetch>): Promise<Response> => {
    const cancelling = new AbortController();
    const timer = setTimeout(() => cancelling.abort(), limitMs);
    const readAnswer = async () => {
      const init = Option.getOrElse(Option.fromUndefinedOr(request[1]), () => ({}));
      const response = await fetch(request[0], { ...init, signal: cancelling.signal });
      return new Response(await response.text(), { status: response.status });
    };
    try {
      return await readAnswer();
    } finally {
      clearTimeout(timer);
    }
  };
}

export const convexClient = new ConvexHttpClient("https://example.convex.cloud", {
  fetch: Object.assign(createTimedFetch(5000), { preconnect: () => {} }),
});
export const domClient = new DomClient({ fetch: createTimedFetch(5000) });
export const domInline = new DomClient({
  fetch: async (...request) => await fetch(request[0], request[1]),
});
withCustomFetch(Object.assign(createTimedFetch(5000), { preconnect: () => {} }));
`;

const NON_FETCH_USES = `export function localShadow(fetch: (value: number) => number): number {
  return fetch(1);
}
export class Store {
  fetch(id: string): string {
    return id;
  }
}
export const store = new Store();
export const item = store.fetch("abc");
export const selfLocal = { fetch: (value: string) => value };
export const localResult = selfLocal.fetch("ok");
`;

test("allows the exact fetchWithin helper, factory wrappers passed to external clients, and non-global fetch names", async () => {
  const dir = makeFixture({
    "src/fetchWithin.ts": FETCH_WITHIN_HELPER,
    "src/coreServer.ts": CORE_SERVER,
    "src/factory.ts": FETCH_FACTORY,
    "src/other.ts": NON_FETCH_USES,
  });
  const findings = await checkFiles(dir, ["src/fetchWithin.ts", "src/coreServer.ts", "src/factory.ts", "src/other.ts"]);
  expect(findings).toEqual([]);
}, 30_000);

test("exempts test files and test/e2e folders while checking non-test folders with similar names", async () => {
  const direct = `export const answer = fetch("https://example.com");\n`;
  const offline = `globalThis.fetch = Object.assign(() => Promise.resolve(new Response("offline")), { preconnect: () => {} });\n`;
  const files = {
    "src/fetchWithin.test.ts": direct,
    "src/fetchWithin.spec.ts": direct,
    "test/offline.ts": offline,
    "src/deep/test/offline.ts": offline,
    "e2e/support/offline.ts": offline,
    "src/testing/fetch.ts": direct,
    "src/test-fetch.ts": direct,
  };
  const dir = makeFixture(files);
  const findings = await checkFiles(dir, Object.keys(files));
  expect(findings.map(({ path, line, rule: name }) => `${path}:${line}:${name}`)).toEqual(["src/testing/fetch.ts:1:no-fetch", "src/test-fetch.ts:1:no-fetch"]);
}, 30_000);

const REJECTED_GLOBAL = `export const a = fetch("https://example.com");
export const b = globalThis.fetch("https://example.com");
export const c = window.fetch("https://example.com");
export const d = self.fetch("https://example.com");
export const e = globalThis["fetch"]("https://example.com");
const { fetch: stolen } = globalThis;
export const f = fetch;
export const g = globalThis.fetch;
export const h = (url: string) => fetch(url);
export const i = async (...request: Parameters<typeof fetch>): Promise<string> => (await fetch(...request)).text();
export const j = async (...request: Parameters<typeof fetch>): Promise<Response> => {
  const ref = fetch;
  return ref(...request);
};
export const keep = [stolen];
`;

test("rejects direct global fetch, global object aliases, destructuring, untyped wrappers, and wrong return types", async () => {
  const dir = makeFixture({ "src/bad-global.ts": REJECTED_GLOBAL });
  const findings = await checkFiles(dir, ["src/bad-global.ts"]);
  const lines = findings.map(({ line }) => line).sort((a, b) => a - b);
  expect(lines).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12]);
  expect(findings.every(({ rule: name }) => name === "no-fetch")).toBe(true);
}, 30_000);

const REJECTED_BYPASSES = `import { Option, pipe } from "effect";
import { fetchWithin } from "./fetchWithin";
import { createTimedFetch } from "./factory";

const inlineWrapper = (...request: Parameters<typeof fetch>): Promise<Response> => fetch(...request);
const assignedWrapper = Object.assign((...request: Parameters<typeof fetch>) => fetch(...request), { preconnect: () => {} });

export const directSameFile = inlineWrapper("https://example.com");
export const directAssigned = assignedWrapper("https://example.com");
export const directFactoryCall = createTimedFetch(1000)("https://example.com");
export const directHelperCall = fetchWithin({ limitMs: 1000, request: ["https://example.com"] });
export const iifeCall = ((...request: Parameters<typeof fetch>) => fetch(...request))("https://example.com");
export const viaCall = inlineWrapper.call(inlineWrapper, "https://example.com");
export const viaApply = inlineWrapper.apply(inlineWrapper, ["https://example.com"]);
export const viaBind = inlineWrapper.bind(inlineWrapper, "https://example.com");
export const viaReflect = Reflect.apply(inlineWrapper, inlineWrapper, ["https://example.com"]);
export const viaThen = Promise.resolve("https://example.com").then(inlineWrapper);
export const viaPipe = pipe("https://example.com", inlineWrapper);
export const viaOptionMap = Option.map(Option.some("https://example.com"), inlineWrapper);
export const narrowedVar: (url: string) => Promise<Response> = inlineWrapper;
export function shadowedParam(fetch: (...request: Parameters<typeof globalThis.fetch>) => Promise<Response>): Promise<Response> {
  return fetch("https://example.com");
}
export function helperRunner(fn: (...request: Parameters<typeof fetch>) => Promise<Response>): Promise<Response> {
  return fn("https://example.com");
}
`;

test("rejects every direct, indirect, cross-file, and narrowed-callback bypass of a fetch wrapper or helper", async () => {
  const dir = makeFixture({
    "src/fetchWithin.ts": FETCH_WITHIN_HELPER,
    "src/factory.ts": FETCH_FACTORY,
    "src/bypasses.ts": REJECTED_BYPASSES,
  });
  const findings = await checkFiles(dir, ["src/fetchWithin.ts", "src/factory.ts", "src/bypasses.ts"]);
  const byFile = new Map<string, Array<number>>();
  for (const { path, line } of findings) {
    const maybeLines = Option.fromUndefinedOr(byFile.get(path));
    if (Option.isSome(maybeLines)) maybeLines.value.push(line);
    else byFile.set(path, [line]);
  }
  expect(Option.isNone(Option.fromUndefinedOr(byFile.get("src/fetchWithin.ts")))).toBe(true);
  expect(Option.isNone(Option.fromUndefinedOr(byFile.get("src/factory.ts")))).toBe(true);
  expect(Option.getOrElse(Option.fromUndefinedOr(byFile.get("src/bypasses.ts")), () => []).toSorted((a, b) => a - b)).toEqual([
    8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 22, 25,
  ]);
  expect(findings.every(({ rule: name }) => name === "no-fetch")).toBe(true);
}, 30_000);
