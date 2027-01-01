import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Effect, Option } from "effect";
import { JsxEmit, type CompilerOptions } from "typescript";
import { TSCONFIG_FILE, readTsconfigChain } from "../../common/typescript";
import { findRelaxedOptions } from "./strict-options";

const { options: shared } = Effect.runSync(Effect.gen(() => readTsconfigChain(resolve(import.meta.dir, "../../../..", TSCONFIG_FILE))));

const RELAXED: ReadonlyArray<{ readonly change: string; readonly options: CompilerOptions; readonly relaxed: ReadonlyArray<string> }> = [
  { change: "nothing", options: {}, relaxed: [] },
  {
    change: "its own libraries, types, JSX and paths",
    options: { lib: ["lib.dom.d.ts"], types: [], jsx: JsxEmit.ReactJSX, paths: { "@/*": ["./src/*"] } },
    relaxed: [],
  },
  { change: "a check turned off", options: { noImplicitReturns: false }, relaxed: ["noImplicitReturns false"] },
  { change: "the checks of unused names, which the lint makes", options: { noUnusedLocals: false, noUnusedParameters: false }, relaxed: [] },
  { change: "unreachable code allowed", options: { allowUnreachableCode: true }, relaxed: ["allowUnreachableCode true"] },
  { change: "strict off, with one it turns on set itself", options: { strict: false, noImplicitAny: true }, relaxed: ["strict false"] },
  { change: "one that strict turns on turned off", options: { strictNullChecks: false }, relaxed: ["strictNullChecks false"] },
];

test.each([...RELAXED])("finds what checks less than the shared tsconfig in $change", ({ options, relaxed }) => {
  const found = findRelaxedOptions({ options: { ...shared, ...options }, shared });
  expect(found.map(({ name, maybeValue }) => `${name} ${Option.getOrElse(maybeValue, () => "unset")}`)).toEqual([...relaxed]);
});

test("finds every option the shared tsconfig sets in a config that extends nothing, and none that strict turns on", () => {
  const found = findRelaxedOptions({ options: { strict: true }, shared });
  expect(found.map(({ name }) => name)).toEqual([
    "allowUnreachableCode",
    "allowUnusedLabels",
    "exactOptionalPropertyTypes",
    "noFallthroughCasesInSwitch",
    "noImplicitOverride",
    "noImplicitReturns",
    "noPropertyAccessFromIndexSignature",
    "noUncheckedIndexedAccess",
    "noUncheckedSideEffectImports",
  ]);
  expect(found.every(({ maybeValue }) => Option.isNone(maybeValue))).toBe(true);
});
