import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, type FileSystem, Layer, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { findMixedEffectImports } from "./effect-imports";
import { findTypedProblems } from "./typed-rules";

const root = resolve(import.meta.dir, "../../../..");
const scratch = join(tmpdir(), `effect-pipe-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const UNRELATED_LIBRARY: Readonly<Record<string, string>> = {
  "node_modules/unrelated-effect/package.json": JSON.stringify({ name: "unrelated-effect", types: "index.d.ts" }),
  "node_modules/unrelated-effect/index.d.ts": `import type { Pipeable as EffectPipeable } from "effect/Pipeable";
export interface Pipeable {
  pipe<A>(this: A, f: (value: A) => A): A;
}
export interface Effect<A> extends Pipeable {
  readonly value: A;
}
export interface QueryBuilder extends EffectPipeable {
  readonly sql: string;
}
export function succeed<A>(value: A): Effect<A>;
export function query(): QueryBuilder;
`,
};

function makeFixture(files: Readonly<Record<string, string>>): string {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "pkg-"));
  const all: Record<string, string> = {
    "package.json": JSON.stringify({ name: "effect-pipe-consumer", type: "module" }),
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
      include: ["src", "design"],
    }),
    ...UNRELATED_LIBRARY,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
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

const BAD_PIPE = `import { Effect, Layer, Option, Schema, Stream } from "effect";
import { gen, provide } from "./reexport-effect";

const base = Effect.succeed(1);
export const fromVar = base.pipe(Effect.map((n) => n + 1));
export const fromGen = Effect.gen(function* () {
  return yield* Effect.succeed("ok");
}).pipe(Effect.mapError(String));
export const fromReexport = gen(function* () {
  return yield* Effect.succeed(1);
}).pipe(provide(Layer.empty));
export const fromOption = Option.some(1).pipe(Option.map((n) => n + 1));
export const fromSchema = Schema.Record(Schema.String, Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed({})));
export const fromStream = Stream.make(1, 2).pipe(Stream.map((n) => n * 2));
export const chained = Effect.succeed(1).pipe(Effect.map((n) => n + 1)).pipe(Effect.map((n) => n * 2));
export const bracket = Effect.succeed(1)["pipe"](Effect.map((n) => n + 1));
export function genericPipe<E extends Effect.Effect<number>>(eff: E) {
  return eff.pipe(Effect.map((n) => n + 1));
}
`;

const REEXPORT_EFFECT = `import { Effect } from "effect";
export const gen = Effect.gen;
export const provide = Effect.provide;
`;

const BAD_NAMESPACE_PIPE = `import * as e from "effect";
export const chained = e.Effect.gen(function* () {
  return yield* e.Effect.succeed(1);
}).pipe(e.Effect.provide(e.Layer.empty));
`;

test("flags method-style .pipe(...) on Effect values including aliases, re-exports, generics and bracket access", async () => {
  const dir = makeFixture({
    "src/reexport-effect.ts": REEXPORT_EFFECT,
    "src/bad.ts": BAD_PIPE,
    "src/bad-ns.ts": BAD_NAMESPACE_PIPE,
  });
  const { typed } = await run(findTypedProblems({ rootDir: dir, files: ["src/reexport-effect.ts", "src/bad.ts", "src/bad-ns.ts"], withConvex: false }));
  const pipeFindings = typed.filter(({ rule }) => rule === "no-effect-pipe-method").map(({ path, line, column }) => `${path}:${line}:${column}`);
  expect(pipeFindings).toEqual([
    "src/bad-ns.ts:4:4",
    "src/bad.ts:5:29",
    "src/bad.ts:8:4",
    "src/bad.ts:11:4",
    "src/bad.ts:12:42",
    "src/bad.ts:13:71",
    "src/bad.ts:14:45",
    "src/bad.ts:15:42",
    "src/bad.ts:15:73",
    "src/bad.ts:16:42",
    "src/bad.ts:18:14",
  ]);
}, 30_000);

const GOOD_NAMED_PIPE = `import { Effect, Function, Function as Fn, pipe, pipe as runPipe } from "effect";
import * as FunctionModule from "effect/Function";
import type { Readable, Writable } from "node:stream";
import * as Unrelated from "unrelated-effect";
import * as LocalPipe from "./reexport-pipe";

export const withImported = pipe(Effect.succeed(1), Effect.map((n) => n + 1));
export const withAliased = runPipe(Effect.succeed(1), Effect.map((n) => n + 1));
export const withFunctionPipe = Function.pipe(Effect.succeed(1), Effect.map((n) => n + 1));
export const withFunctionAlias = Fn.pipe(Effect.succeed(1), Effect.map((n) => n + 1));
export const withSubpath = FunctionModule.pipe(Effect.succeed(1), Effect.map((n) => n + 1));
export const withLocalNamespace = LocalPipe.pipe(Effect.succeed(1), Effect.map((n) => n + 1));
const helpers = { pipe };
export const withWrapperObject = helpers.pipe(1, (n) => n + 1);

export function pipeStreams(readable: Readable, writable: Writable) {
  return readable.pipe(writable);
}

class CustomPipe {
  pipe(value: number) {
    return value + 1;
  }
}
export const customResult = new CustomPipe().pipe(1);

export function shadowedEffect() {
  const Effect = {
    succeed: (value: number) => ({
      pipe: (fn: (n: number) => number) => fn(value),
    }),
  };
  return Effect.succeed(1).pipe((n) => n + 1);
}

export const unrelatedLibrary = Unrelated.succeed(1).pipe((value) => value);
export const thirdPartyPipeable = Unrelated.query().pipe((q) => q);
`;

const REEXPORT_PIPE = `export { pipe } from "effect";\n`;

const GOOD_NAMESPACE_PIPE = `import * as e from "effect";

export const withNamespace = e.pipe(e.Effect.succeed(1), e.Effect.map((n) => n + 1));
export const withNestedNamespace = e.Function.pipe(e.Effect.succeed(1), e.Effect.map((n) => n + 1));
`;

test("accepts imported/namespace pipe functions, Node streams, custom classes, shadowed Effect and unrelated libraries", async () => {
  const dir = makeFixture({
    "src/reexport-pipe.ts": REEXPORT_PIPE,
    "src/good-named.ts": GOOD_NAMED_PIPE,
    "src/good-ns.ts": GOOD_NAMESPACE_PIPE,
  });
  const { typed } = await run(findTypedProblems({ rootDir: dir, files: ["src/reexport-pipe.ts", "src/good-named.ts", "src/good-ns.ts"], withConvex: false }));
  expect(typed.filter(({ rule }) => rule === "no-effect-pipe-method")).toEqual([]);
}, 30_000);

test("accepts consistent named or consistent namespace Effect imports, and ignores unrelated libraries and local ./effect", async () => {
  const namedDir = makeFixture({
    "src/a.ts": `import { Effect, Option } from "effect";\nimport * as path from "node:path";\nexport const a = [Effect.void, Option.none(), path.sep];\n`,
    "src/b.ts": `import type { Effect } from "effect";\nimport { join } from "node:path";\nimport * as local from "./effect";\nexport type B = Effect.Effect<string>;\nexport const b = [join, local];\n`,
    "src/effect.ts": `export const helper = 1;\n`,
  });
  expect(
    await run(
      findMixedEffectImports({
        rootDir: namedDir,
        files: ["src/a.ts", "src/b.ts", "src/effect.ts"],
        reportedFiles: ["src/a.ts", "src/b.ts", "src/effect.ts"],
      }),
    ),
  ).toEqual([]);

  const nsDir = makeFixture({
    "src/program.ts": `import * as e from "effect";\nimport { HttpClient } from "effect/http";\nexport const a = [e.Effect.void, HttpClient];\n`,
    "src/other.ts": `import * as Eff from "effect";\nimport { FetchHttpClient } from "effect/http";\nexport const b = [Eff.Option.none(), FetchHttpClient];\n`,
    "src/types.ts": `import type * as e from "effect";\nexport type T = e.Option.Option<string>;\n`,
  });
  expect(
    await run(
      findMixedEffectImports({
        rootDir: nsDir,
        files: ["src/program.ts", "src/other.ts", "src/types.ts"],
        reportedFiles: ["src/program.ts", "src/other.ts", "src/types.ts"],
      }),
    ),
  ).toEqual([]);
});

test("reports mixed namespace and named imports of Effect within one package, targeting the minority style or both on a tie", async () => {
  const majorityNsDir = makeFixture({
    "src/program.ts": `import * as e from "effect";\nexport const a = e.Effect.void;\n`,
    "src/other.ts": `import * as e from "effect";\nexport const b = e.Option.none();\n`,
    "design/src/index.ts": `import { Effect, Option } from "effect";\nexport const c = [Effect.void, Option.none()];\n`,
  });
  const majorityNs = await run(
    findMixedEffectImports({
      rootDir: majorityNsDir,
      files: ["src/program.ts", "src/other.ts", "design/src/index.ts"],
      reportedFiles: ["src/program.ts", "src/other.ts", "design/src/index.ts"],
    }),
  );
  expect(majorityNs.map(({ path, line, rule, message }) => ({ path, line, rule, message }))).toEqual([
    {
      path: "design/src/index.ts",
      line: 1,
      rule: "consistent-effect-imports",
      message:
        'This package mixes namespace and named imports of "effect" (2 files use namespace, 1 file uses named): use a namespace import to match the package, or switch every file to one style.',
    },
  ]);

  const tieDir = makeFixture({
    "src/program.ts": `import * as e from "effect";\nexport const a = e.Effect.void;\n`,
    "design/src/index.ts": `import { Effect } from "effect";\nexport const b = Effect.void;\n`,
  });
  const tie = await run(
    findMixedEffectImports({
      rootDir: tieDir,
      files: ["src/program.ts", "design/src/index.ts"],
      reportedFiles: ["src/program.ts", "design/src/index.ts"],
    }),
  );
  expect(tie.map(({ path, line }) => `${path}:${line}`)).toEqual(["design/src/index.ts:1", "src/program.ts:1"]);
  expect(tie.every(({ message }) => message.includes("pick one import style across the package."))).toBe(true);
});

test("checks nested packages with their own package.json independently for Effect import consistency", async () => {
  const dir = makeFixture({
    "src/index.ts": `import * as e from "effect";\nexport const a = e.Effect.void;\n`,
    "src/template/package.json": JSON.stringify({ name: "template", type: "module" }),
    "src/template/src/index.ts": `import { Effect } from "effect";\nexport const b = Effect.void;\n`,
  });
  expect(
    await run(
      findMixedEffectImports({
        rootDir: dir,
        files: ["src/index.ts", "src/template/src/index.ts"],
        reportedFiles: ["src/index.ts", "src/template/src/index.ts"],
      }),
    ),
  ).toEqual([]);
});
