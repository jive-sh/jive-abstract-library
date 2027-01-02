import { BunFileSystem } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array as Arr, Effect, Layer, Option, Result, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Baseline, EntryPoint, type RunnableUnit, type SelectionReason, type UnitTarget } from "../../public/selection";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { TEST_FILE } from "../test-selection/test-files";
import { SelectionPlanImpl } from "./impl";
import { DEFAULT_TARGET_ID, DEFAULT_UNIT_TARGET, type PlanResult, describeDeclaration } from "./plan-types";

/*
 * Each scenario is a small package written to disk in both revisions' terms: the candidate's files on disk, the baseline's
 * text of each path that differs. The plan is computed by TypeScript 7.1 as the audit computes it.
 */

const LIBRARY_ROOT = resolve(import.meta.dir, "../../../..");
const TIMEOUT_MS = 120_000;
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    strict: true,
    target: "ESNext",
    module: "Preserve",
    moduleResolution: "Bundler",
    allowImportingTsExtensions: true,
    noEmit: true,
    types: ["bun"],
    skipLibCheck: true,
  },
});

type Files = Readonly<Record<string, string>>;

interface Scenario {
  readonly baseline: Files;
  readonly candidate: Files;
  /** Written to disk, but not tracked by git. */
  readonly untracked: Files;
  readonly preloads: ReadonlyArray<string>;
  readonly targets: ReadonlyArray<UnitTarget>;
  readonly extraUnits: ReadonlyArray<RunnableUnit>;
  readonly overrideUnits: Option.Option<ReadonlyArray<RunnableUnit>>;
  readonly changedPackages: ReadonlyArray<string>;
  readonly failBaselineReads: boolean;
  readonly reverseFileOrder: boolean;
  readonly reverseUnitOrder: boolean;
}

const scenario = (baseline: Files, candidate: Files): Scenario => ({
  baseline,
  candidate,
  untracked: {},
  preloads: [],
  targets: [DEFAULT_UNIT_TARGET],
  extraUnits: [],
  overrideUnits: Option.none(),
  changedPackages: [],
  failBaselineReads: false,
  reverseFileOrder: false,
  reverseUnitOrder: false,
});

const textIn = (files: Files, file: string): Option.Option<string> => Option.fromUndefinedOr(files[file]);

async function planResultOf(input: Scenario): Promise<Result.Result<PlanResult, string>> {
  const dir = mkdtempSync(join(tmpdir(), "selection-plan-"));
  try {
    for (const [file, text] of Object.entries({ "tsconfig.json": TSCONFIG, ...input.candidate, ...input.untracked })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    symlinkSync(join(LIBRARY_ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    const ordered = ["tsconfig.json", ...Object.keys(input.candidate)];
    const candidateFiles = input.reverseFileOrder ? Arr.reverse(ordered) : ordered;
    const rawChanged = Arr.dedupe([...Object.keys(input.baseline), ...Object.keys(input.candidate)]).filter((file) => {
      const maybeBefore = textIn(input.baseline, file);
      const maybeAfter = textIn(input.candidate, file);
      if (Option.isSome(maybeBefore) && Option.isSome(maybeAfter)) return maybeBefore.value !== maybeAfter.value;
      return Option.isSome(maybeBefore) !== Option.isSome(maybeAfter);
    });
    const changedFiles = input.reverseFileOrder ? Arr.reverse(rawChanged) : rawChanged;
    const preloadEntries = input.preloads.map((file) => EntryPoint.Module({ file }));
    const defaultUnits: ReadonlyArray<RunnableUnit> = [
      ...candidateFiles
        .filter((file) => TEST_FILE.test(file))
        .map((id) => ({
          id,
          target: DEFAULT_TARGET_ID,
          entryPoints: [EntryPoint.Module({ file: id }), ...preloadEntries],
          extraDependencies: [],
        })),
      ...input.extraUnits,
    ];
    const baseUnits = Option.getOrElse(input.overrideUnits, () => defaultUnits);
    const units = input.reverseUnitOrder ? Arr.reverse(baseUnits) : baseUnits;
    const targets = input.reverseUnitOrder ? Arr.reverse(input.targets) : input.targets;
    return await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          return yield* (yield* libraryModules.SelectionPlan).plan({
            rootDir: dir,
            candidateFiles,
            changedFiles,
            baseline: Baseline.LocalBase({ commitSha: "baseline", refName: "origin/main" }),
            candidate: { commitSha: "candidate", workingTreeFiles: [] },
            readBaselineFile: (path) => (input.failBaselineReads ? Effect.fail(`git could not read ${path}`) : Effect.succeed(textIn(input.baseline, path))),
            changedPackages: input.changedPackages,
            targets,
            units,
          });
        }),
        Effect.provide(
          pipe(
            SelectionPlanImpl.Layer,
            Layer.provideMerge(OSPlatformImpl.Layer),
            Layer.provideMerge(BunFileSystem.layer),
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
        Effect.result,
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function planOf(input: Scenario): Promise<PlanResult> {
  const result = await planResultOf(input);
  if (Result.isFailure(result)) throw new Error(`unexpected plan failure: ${result.failure}`);
  return result.success;
}

const EVERY_TEST = "every test";

/** All decisions across all targets in a plan result. */
const allDecisionsOf = (result: PlanResult) => result.plan.targets.flatMap((targetPlan) => targetPlan.decisions);

/** The units the plan runs, sorted, or that every test runs. */
const runsOf = (result: PlanResult): ReadonlyArray<string> | typeof EVERY_TEST =>
  Option.isSome(result.maybeFullRunReason)
    ? EVERY_TEST
    : allDecisionsOf(result)
        .flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : []))
        .sort();

/** The units the plan runs for a specific target id, sorted. */
const runsForTarget = (result: PlanResult, targetId: string): ReadonlyArray<string> =>
  result.plan.targets
    .filter(({ target }) => target.id === targetId)
    .flatMap(({ decisions }) => decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : [])))
    .sort();

const reasonText = (reason: SelectionReason): string => {
  if (reason._tag === "Reaches") return `reaches ${describeDeclaration(reason.change)} through ${reason.via.map(describeDeclaration).join(" → ")}`;
  if (reason._tag === "UnitChanged") return "unit changed";
  if (reason._tag === "Widened") return `${reason.why}, in ${describeDeclaration(reason.construct)}`;
  if (reason._tag === "FullRun") return reason.why;
  return reason.input._tag === "File" ? `reads ${reason.input.path}` : `uses ${reason.input.names.join(", ")}`;
};

/** Checks which units run, and on a mismatch shows why the plan ran each one it ran. */
const expectRuns = (result: PlanResult, expected: ReadonlyArray<string> | typeof EVERY_TEST): void => {
  const why = Option.isSome(result.maybeFullRunReason)
    ? { [EVERY_TEST]: result.maybeFullRunReason.value }
    : Object.fromEntries(allDecisionsOf(result).flatMap((decision) => (decision._tag === "Run" ? [[decision.unit.id, decision.reasons.map(reasonText)]] : [])));
  expect({ runs: runsOf(result), why }).toEqual({ runs: expected, why: expect.any(Object) });
};

/** Each changed declaration with what changed, as the report names them. */
const changesOf = (result: PlanResult): ReadonlyArray<string> =>
  Option.isSome(result.maybeFullRunReason) ? [] : result.plan.changes.map(({ declaration, kind }) => `${describeDeclaration(declaration)}: ${kind._tag}`);

/** The kinds of reason the plan gives for running a unit. */
const reasonTagsOf = (result: PlanResult, unit: string): ReadonlyArray<string> =>
  Option.isSome(result.maybeFullRunReason)
    ? []
    : allDecisionsOf(result).flatMap((decision) => (decision._tag === "Run" && decision.unit.id === unit ? decision.reasons.map((reason) => reason._tag) : []));

const testFile = (imports: string, body: string): string => `import { expect, test } from "bun:test";\n${imports}\ntest("case", () => {\n${body}\n});\n`;

const BILLING = [
  "export const WARNING_LEVEL = 80;",
  "export function billingWarning(used: number): string {",
  '  return used > WARNING_LEVEL ? "warn" : "ok";',
  "}",
  "export function signInLabel(name: string): string {",
  "  return `Hello ${name}`;",
  "}",
  "",
].join("\n");

const BASE: Files = {
  "src/billing.ts": BILLING,
  "src/index.ts": 'export { billingWarning } from "./billing";\n',
  "src/report.ts": 'import { billingWarning } from "./index";\nexport const report = (used: number): string => billingWarning(used).toUpperCase();\n',
  "src/billing.test.ts": testFile('import { billingWarning } from "./billing";', '  expect(billingWarning(90)).toBe("warn");'),
  "src/sign-in.test.ts": testFile('import { signInLabel } from "./billing";', '  expect(signInLabel("Ann")).toBe("Hello Ann");'),
  "src/report.test.ts": testFile('import { report } from "./report";', '  expect(report(90)).toBe("WARN");'),
};

const withFiles = (files: Files): Files => ({ ...BASE, ...files });
const WARNING_CHANGED = { "src/billing.ts": BILLING.replace('? "warn" : "ok"', '? "warning" : "ok"') };
const SIGN_IN_CHANGED = { "src/billing.ts": BILLING.replace("`Hello ${name}`", "`Hi ${name}`") };

// The ticket's acceptance cases.

test(
  "runs only the tests of the changed function when two independent functions share a file",
  async () => {
    expectRuns(await planOf(scenario(BASE, withFiles(WARNING_CHANGED))), ["src/billing.test.ts", "src/report.test.ts"]);
    expectRuns(await planOf(scenario(BASE, withFiles(SIGN_IN_CHANGED))), ["src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that reaches the changed function through a re-export",
  async () => {
    const plan = await planOf(scenario(BASE, withFiles(WARNING_CHANGED)));
    expect(runsOf(plan)).toContain("src/report.test.ts");
    expect(reasonTagsOf(plan, "src/report.test.ts")).toEqual(["Reaches"]);
  },
  TIMEOUT_MS,
);

test(
  "runs the old callers' tests when a function is deleted",
  async () => {
    const legacyTest = testFile('import { legacy } from "./billing";', "  expect(legacy()).toBe(1);");
    const baseline = withFiles({ "src/billing.ts": `${BILLING}export function legacy(): number {\n  return 1;\n}\n`, "src/legacy.test.ts": legacyTest });
    const plan = await planOf(scenario(baseline, withFiles({ "src/legacy.test.ts": legacyTest })));
    expectRuns(plan, ["src/legacy.test.ts"]);
    expect(changesOf(plan)).toContain("src/billing.ts › legacy: Removed");
  },
  TIMEOUT_MS,
);

test(
  "runs every test that reads a changed shared fixture",
  async () => {
    const files = withFiles({
      "fixtures/account.json": '{ "plan": "pro" }\n',
      "src/account.test.ts": testFile('import account from "../fixtures/account.json";', '  expect(account.plan).toBe("pro");'),
      "src/raw.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";',
        '  expect(readFileSync(join(import.meta.dir, "../fixtures/account.json"), "utf8").length).toBeGreaterThan(0);',
      ),
    });
    const plan = await planOf(scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' }));
    expectRuns(plan, ["src/account.test.ts", "src/raw.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that reads through a computed path when another test names the changed file by a literal path",
  async () => {
    const files = withFiles({
      "fixtures/account.json": '{ "plan": "pro" }\n',
      "src/account.test.ts": testFile('import account from "../fixtures/account.json";', '  expect(account.plan).toBe("pro");'),
      // Names neither the file nor its folder and uses process.cwd(): only the computed-read rule can run it.
      "src/dynamic.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";',
        '  let folder = "fix" + "tures";\n  expect(readFileSync(join(process.cwd(), folder, "acc" + "ount.json"), "utf8").length).toBeGreaterThan(0);',
      ),
    });
    const plan = await planOf(scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' }));
    expectRuns(plan, ["src/account.test.ts", "src/dynamic.test.ts"]);
    expect(reasonTagsOf(plan, "src/dynamic.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test when the only declaration that names a changed file is one no test reaches",
  async () => {
    const files = withFiles({
      "fixtures/seed.json": '{ "rows": 1 }\n',
      "scripts/seed.ts": 'import { readFileSync } from "node:fs";\nexport const seed = (): string => readFileSync("fixtures/seed.json", "utf8");\n',
    });
    expectRuns(await planOf(scenario(files, { ...files, "fixtures/seed.json": '{ "rows": 2 }\n' })), EVERY_TEST);
  },
  TIMEOUT_MS,
);

test(
  "widens to units that reach a computed import, and says why",
  async () => {
    const files = withFiles({
      "src/plugins.ts": "export const load = (name: string): Promise<unknown> => import(`./plugins/${name}`);\n",
      "src/plugins.test.ts": testFile('import { load } from "./plugins";', '  expect(typeof load).toBe("function");'),
    });
    const plan = await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED }));
    expectRuns(plan, ["src/plugins.test.ts", "src/sign-in.test.ts"]);
    expect(reasonTagsOf(plan, "src/plugins.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test when the analysis fails, here because the baseline can't be read",
  async () => {
    const plan = await planOf({ ...scenario(BASE, withFiles(WARNING_CHANGED)), failBaselineReads: true });
    expect(runsOf(plan)).toBe(EVERY_TEST);
    expect(Option.getOrElse(plan.maybeFullRunReason, () => "")).toContain("git could not read src/billing.ts");
  },
  TIMEOUT_MS,
);

test(
  "runs no test on a version-only bump, whose package.json change the structural comparison already settled",
  async () => {
    expectRuns(await planOf(scenario(BASE, BASE)), []);
  },
  TIMEOUT_MS,
);

test(
  "plans an ordinary test and a registered flow through the same walk",
  async () => {
    const files = withFiles({
      "src/app.ts": 'import { report } from "./report";\n// An app entry renders when it loads.\nprocess.stdout.write(report(90));\n',
      "src/pages.ts": [
        'import { billingWarning, signInLabel } from "./billing";',
        "export function BillingScreen(): string { return billingWarning(90); }",
        'export function SignInScreen(): string { return signInLabel("Ann"); }',
        "",
      ].join("\n"),
    });
    const moduleFlow: RunnableUnit = {
      id: "e2e/billing.flow",
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Module({ file: "src/app.ts" })],
      extraDependencies: [],
    };
    const exportFlow: RunnableUnit = {
      id: "e2e/billing-screen.flow",
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Export({ file: "src/pages.ts", name: "BillingScreen" })],
      extraDependencies: [],
    };
    expectRuns(await planOf({ ...scenario(files, { ...files, ...WARNING_CHANGED }), extraUnits: [moduleFlow, exportFlow] }), [
      "e2e/billing-screen.flow",
      "e2e/billing.flow",
      "src/billing.test.ts",
      "src/report.test.ts",
    ]);
    expectRuns(await planOf({ ...scenario(files, { ...files, ...SIGN_IN_CHANGED }), extraUnits: [moduleFlow, exportFlow] }), ["src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

// What counts as a change.

test(
  "runs nothing for a change of layout, quotes, parentheses and comments alone",
  async () => {
    const reformatted = [
      "// The level above which a warning shows.",
      "export const WARNING_LEVEL = (80);",
      "export function billingWarning(",
      "  used: number,",
      "): string {",
      "  return (used > WARNING_LEVEL) ? 'warn' : 'ok';",
      "}",
      "export function signInLabel(name: string): string { return `Hello ${name}`; }",
      "",
    ].join("\n");
    const plan = await planOf(scenario(BASE, withFiles({ "src/billing.ts": reformatted })));
    expect({ runs: runsOf(plan), changes: changesOf(plan) }).toEqual({ runs: [], changes: [] });
  },
  TIMEOUT_MS,
);

test(
  "runs nothing for a change of types alone, and lists it",
  async () => {
    const plan = await planOf(scenario(BASE, withFiles({ "src/billing.ts": BILLING.replace("(used: number): string", '(used: number): "warn" | "ok"') })));
    expect({ runs: runsOf(plan), changes: changesOf(plan) }).toEqual({ runs: [], changes: ["src/billing.ts › billingWarning: TypesOnly"] });
  },
  TIMEOUT_MS,
);

test(
  "reports a name that resolves to another declaration with the same text as a binding change",
  async () => {
    const files = (from: string) =>
      withFiles({
        "src/labels/a.ts": 'export const label = "a";\n',
        "src/labels/b.ts": 'export const label = "b";\n',
        "src/use.ts": `import { label } from "./labels/${from}";\nexport function useLabel(): string {\n  return label;\n}\n`,
        "src/use.test.ts": testFile('import { useLabel } from "./use";', '  expect(useLabel()).toBe("b");'),
      });
    const plan = await planOf(scenario(files("a"), files("b")));
    expect(changesOf(plan)).toContain("src/use.ts › useLabel: Binding");
    expectRuns(plan, ["src/use.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test that loads a file whose top level changed",
  async () => {
    const plan = await planOf(scenario(BASE, withFiles({ "src/billing.ts": `${BILLING}Reflect.set(globalThis, "billingLoaded", true);\n` })));
    expectRuns(plan, ["src/billing.test.ts", "src/report.test.ts", "src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs only the readers of a changed constant, not every test of its file",
  async () => {
    const plan = await planOf(scenario(BASE, withFiles({ "src/billing.ts": BILLING.replace("= 80", "= 90") })));
    expectRuns(plan, ["src/billing.test.ts", "src/report.test.ts"]);
  },
  TIMEOUT_MS,
);

// Calls the code never writes to one declaration: services, dispatch and the language.

const GIT = (readFile: string): Files => ({
  "src/git.ts": [
    "export interface IGit {",
    "  readFile(path: string): string;",
    "}",
    "export class GitImpl implements IGit {",
    "  static mockLayer(stub: IGit): IGit {",
    "    return stub;",
    "  }",
    "  readFile(path: string): string {",
    `    return ${readFile};`,
    "  }",
    "  listFiles(): ReadonlyArray<string> {",
    "    return [];",
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/selector.ts": [
    'import type { IGit } from "./git";',
    "export class Selector {",
    "  constructor(private readonly git: IGit) {}",
    "  pick(): string {",
    '    return this.git.readFile("a");',
    "  }",
    "}",
    "",
  ].join("\n"),
  "src/real.test.ts": testFile(
    'import { GitImpl } from "./git";\nimport { Selector } from "./selector";',
    '  expect(new Selector(new GitImpl()).pick()).toBe("real:a");',
  ),
  "src/stub.test.ts": testFile(
    'import { GitImpl } from "./git";\nimport { Selector } from "./selector";',
    '  expect(new Selector(GitImpl.mockLayer({ readFile: () => "stub" })).pick()).toBe("stub");',
  ),
  "src/made-only.test.ts": testFile('import { GitImpl } from "./git";', "  expect(new GitImpl().listFiles()).toEqual([]);"),
  "src/destructure.test.ts": testFile(
    'import { GitImpl, type IGit } from "./git";',
    '  const git: IGit = new GitImpl();\n  const { readFile } = git;\n  expect(readFile("x")).toBe("real:x");',
  ),
});

test(
  "runs the tests that make a service's implementation and call it through its interface, and skips the one with a stand-in",
  async () => {
    const plan = await planOf(scenario(GIT("`real:${path}`"), GIT("`real:${path.trim()}`")));
    expectRuns(plan, ["src/destructure.test.ts", "src/real.test.ts"]);
  },
  TIMEOUT_MS,
);

const CACHES = (watched: string): Files => ({
  "src/cache.ts": "export interface ICache {\n  get(name: string): string;\n}\n",
  "src/watched.ts": `import type { ICache } from "./cache";\nexport class WatchedCache implements ICache {\n  get(name: string): string {\n    return ${watched};\n  }\n}\n`,
  "src/through.ts":
    'import type { ICache } from "./cache";\nexport class ThroughCache implements ICache {\n  get(name: string): string {\n    return `through:${name}`;\n  }\n}\n',
  "src/runtime.ts": [
    'import type { ICache } from "./cache";',
    'import { ThroughCache } from "./through";',
    'import { WatchedCache } from "./watched";',
    "export const modulesCache = (): ICache => new ThroughCache();",
    "export const daemonCache = (): ICache => new WatchedCache();",
    "// Made when the file loads, as jive's DaemonLayer is, though nothing here calls it.",
    "export const daemonLayer = [new WatchedCache()];",
    "",
  ].join("\n"),
  "src/daemon.ts": 'import { daemonCache } from "./runtime";\nexport const serve = (name: string): string => daemonCache().get(name);\n',
  "src/program.test.ts": testFile('import { modulesCache } from "./runtime";', '  expect(typeof modulesCache).toBe("function");'),
  "src/through.test.ts": testFile('import { modulesCache } from "./runtime";', '  expect(modulesCache().get("x")).toBe("through:x");'),
  "src/daemon.test.ts": testFile('import { serve } from "./daemon";', '  expect(serve("x")).toBe("watched:x");'),
});

test(
  "of two implementations of one interface, skips a test that calls neither, and runs one that calls the interface while a class made at load is the changed one",
  async () => {
    // through.test.ts only ever gets a ThroughCache, but runtime.ts makes a WatchedCache when it loads, which no declaration can rule out.
    const plan = await planOf(scenario(CACHES("`watched:${name}`"), CACHES("`watched:${name.trim()}`")));
    expectRuns(plan, ["src/daemon.test.ts", "src/through.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "counts toJSON of a class that was made as run, though no code calls it by name",
  async () => {
    const files = (cents: string) => ({
      "src/money.ts": `export class Money {\n  constructor(readonly cents: number) {}\n  toJSON(): string {\n    return ${cents};\n  }\n}\n`,
      "src/money.test.ts": testFile('import { Money } from "./money";', '  expect(JSON.stringify(new Money(5))).toBe("\\"5c\\"");'),
    });
    expectRuns(await planOf(scenario(files("`${this.cents}c`"), files("`${this.cents}¢`"))), ["src/money.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "counts the members an outside interface names as run: next of an IterableIterator",
  async () => {
    const files = (limit: number) => ({
      "src/counter.ts": [
        "export class Counter implements IterableIterator<number> {",
        "  private n = 0;",
        "  next(): IteratorResult<number> {",
        "    this.n += 1;",
        `    return this.n > ${limit} ? { done: true, value: undefined } : { done: false, value: this.n };`,
        "  }",
        "  [Symbol.iterator](): IterableIterator<number> {",
        "    return this;",
        "  }",
        "}",
        "",
      ].join("\n"),
      "src/counter.test.ts": testFile('import { Counter } from "./counter";', "  expect(Array.from(new Counter()).length).toBeGreaterThan(0);"),
    });
    expectRuns(await planOf(scenario(files(3), files(4))), ["src/counter.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a subclass's override when its base class calls the method",
  async () => {
    const files = (step: string) => ({
      "src/steps.ts": `export class Base {\n  run(): string {\n    return this.step();\n  }\n  step(): string {\n    return "base";\n  }\n}\nexport class Sub extends Base {\n  override step(): string {\n    return ${step};\n  }\n}\n`,
      "src/steps.test.ts": testFile('import { Sub } from "./steps";', "  expect(new Sub().run().length).toBeGreaterThan(0);"),
    });
    expectRuns(await planOf(scenario(files('"sub"'), files('"sub!"'))), ["src/steps.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "follows a function handed on through a shorthand property",
  async () => {
    const files = withFiles({
      "src/handlers.ts": 'import { billingWarning } from "./billing";\nexport const handlers = { billingWarning };\n',
      "src/handlers.test.ts": testFile('import { handlers } from "./handlers";', '  expect(handlers.billingWarning(90)).toBe("warn");'),
    });
    expectRuns(await planOf(scenario(files, { ...files, ...WARNING_CHANGED })), ["src/billing.test.ts", "src/handlers.test.ts", "src/report.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "treats a namespace import used as a value as using all of its module, and one used for a member as using that member",
  async () => {
    const files = withFiles({
      "src/ns-value.test.ts": testFile('import * as billing from "./billing";', "  expect(Object.keys(billing).length).toBeGreaterThan(0);"),
      "src/ns-member.test.ts": testFile('import * as billing from "./billing";', '  expect(billing.billingWarning(90)).toBe("warn");'),
    });
    expectRuns(await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED })), ["src/ns-value.test.ts", "src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

const COMMANDS = (input: { readonly greetRun: string; readonly greetName: string; readonly greetTitle: string }): Files => ({
  "src/tree.ts": [
    "export interface Command {",
    "  readonly name: string;",
    "  readonly title: string;",
    "  run(): string;",
    "}",
    "export const label = (text: string): string => text;",
    "export const command = (definition: Command): Command => definition;",
    "",
  ].join("\n"),
  "src/commands.ts": [
    'import { command, label } from "./tree";',
    "export const greet = command({",
    `  name: label(${input.greetName}),`,
    "  get title(): string {",
    `    return ${input.greetTitle};`,
    "  },",
    "  run() {",
    `    return ${input.greetRun};`,
    "  },",
    "});",
    'export const bye = command({ name: label("bye"), title: "Bye", run: () => "bye" });',
    "",
  ].join("\n"),
  "src/cli.ts": 'import type { Command } from "./tree";\nexport const runCommand = (chosen: Command): string => chosen.run();\n',
  "src/greet.test.ts": testFile('import { greet } from "./commands";\nimport { runCommand } from "./cli";', '  expect(runCommand(greet)).toBe("hi");'),
  "src/list.test.ts": testFile('import { bye, greet } from "./commands";', "  expect([greet, bye].length).toBe(2);"),
});
const COMMANDS_BEFORE = { greetRun: '"hi"', greetName: '"greet"', greetTitle: '"Greet"' };

test(
  "runs a method written in a command's object only for tests that use the type it is written for, not for every test that loads its file",
  async () => {
    const plan = await planOf(scenario(COMMANDS(COMMANDS_BEFORE), COMMANDS({ ...COMMANDS_BEFORE, greetRun: '"hi!"' })));
    expectRuns(plan, ["src/greet.test.ts"]);
    expect(changesOf(plan)).toEqual(["src/commands.ts › greet › run: Body"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test that loads the file when a value or a getter beside that method in the same object changes",
  async () => {
    const loaders = ["src/greet.test.ts", "src/list.test.ts"];
    expectRuns(await planOf(scenario(COMMANDS(COMMANDS_BEFORE), COMMANDS({ ...COMMANDS_BEFORE, greetName: '"hello"' }))), loaders);
    expectRuns(await planOf(scenario(COMMANDS(COMMANDS_BEFORE), COMMANDS({ ...COMMANDS_BEFORE, greetTitle: '"Hello"' }))), loaders);
  },
  TIMEOUT_MS,
);

// Test setup, other processes, files that aren't code.

test(
  "runs every test when a module a bunfig.toml preload imports changes",
  async () => {
    const files = (body: string) =>
      withFiles({
        "test/setup.ts": 'import { configure } from "../src/env";\nconfigure();\n',
        "src/env.ts": `export function configure(): number {\n  return ${body};\n}\n`,
      });
    const plan = await planOf({ ...scenario(files("1"), files("2")), preloads: ["test/setup.ts"] });
    expectRuns(plan, ["src/billing.test.ts", "src/report.test.ts", "src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that starts a module by its path in another process when that module's code changes, and only then",
  async () => {
    const files = withFiles({
      "src/cli.ts": 'import { billingWarning } from "./billing";\nprocess.stdout.write(billingWarning(Number(process.argv[2])));\n',
      "src/cli.test.ts": testFile("", '  expect(Bun.spawnSync(["bun", "src/cli.ts", "90"]).exitCode).toBe(0);'),
    });
    expect(runsOf(await planOf(scenario(files, { ...files, ...WARNING_CHANGED })))).toContain("src/cli.test.ts");
    expectRuns(await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED })), ["src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that starts a process through a computed path on every change",
  async () => {
    const files = withFiles({
      "src/spawn.test.ts": testFile(
        'import { join } from "node:path";',
        '  expect(Bun.spawnSync([process.execPath, join(process.cwd(), "cli.ts")]).exitCode).toBe(0);',
      ),
    });
    const plan = await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED }));
    expectRuns(plan, ["src/sign-in.test.ts", "src/spawn.test.ts"]);
    expect(reasonTagsOf(plan, "src/spawn.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that reads through a computed path on every change to a file that isn't code, and not for a code change alone",
  async () => {
    const files = withFiles({
      "data/notes.txt": "hello\n",
      "src/notes.ts": 'export const NOTES_DIR = "data";\n',
      "src/notes.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";\nimport { NOTES_DIR } from "./notes";',
        '  expect(readFileSync(join(process.cwd(), NOTES_DIR, "notes.txt"), "utf8")).toBe("hello\\n");',
      ),
    });
    expectRuns(await planOf(scenario(files, { ...files, "data/notes.txt": "hi\n" })), ["src/notes.test.ts"]);
    expectRuns(await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED })), ["src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test when a changed file that isn't code is named nowhere",
  async () => {
    const plan = await planOf(scenario(withFiles({ "assets/logo.svg": "<svg/>\n" }), withFiles({ "assets/logo.svg": "<svg></svg>\n" })));
    expect(runsOf(plan)).toBe(EVERY_TEST);
    expect(Option.getOrElse(plan.maybeFullRunReason, () => "")).toContain("assets/logo.svg");
  },
  TIMEOUT_MS,
);

test(
  "runs no test for a change to LICENSE alone",
  async () => {
    expectRuns(await planOf(scenario(withFiles({ LICENSE: "MIT\n" }), withFiles({ LICENSE: "MIT License\n" }))), []);
  },
  TIMEOUT_MS,
);

test(
  "counts a file added to a folder the code lists as a change for what lists it",
  async () => {
    const files = withFiles({
      "src/daemons/a.ts": 'export const name = "a";\n',
      "src/discover.ts": 'import { readdirSync } from "node:fs";\nexport const daemons = (): ReadonlyArray<string> => readdirSync("src/daemons");\n',
      "src/discover.test.ts": testFile('import { daemons } from "./discover";', "  expect(daemons().length).toBeGreaterThan(0);"),
    });
    expectRuns(await planOf(scenario(files, { ...files, "src/daemons/b.ts": 'export const name = "b";\n' })), ["src/discover.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test when its snapshot changes",
  async () => {
    const files = withFiles({ "src/__snapshots__/billing.test.ts.snap": 'exports[`warns 1`] = `"warn"`;\n' });
    expect(runsOf(await planOf(scenario(files, { ...files, "src/__snapshots__/billing.test.ts.snap": 'exports[`warns 1`] = `"warning"`;\n' })))).toEqual([
      "src/billing.test.ts",
    ]);
  },
  TIMEOUT_MS,
);

test(
  "runs a test that uses a module git doesn't track on every change",
  async () => {
    const files = withFiles({ "src/gen.test.ts": testFile('import { built } from "./generated";', "  expect(built).toBe(1);") });
    const plan = await planOf({ ...scenario(files, { ...files, ...SIGN_IN_CHANGED }), untracked: { "src/generated.ts": "export const built = 1;\n" } });
    expectRuns(plan, ["src/gen.test.ts", "src/sign-in.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "follows a change to a JavaScript file",
  async () => {
    const files = (body: string) =>
      withFiles({
        "src/legacy.js": `export function legacyTotal(a, b) {\n  return ${body};\n}\n`,
        "src/legacy.test.ts": testFile('import { legacyTotal } from "./legacy";', "  expect(legacyTotal(1, 2)).toBe(3);"),
      });
    expectRuns(await planOf(scenario(files("a + b"), files("b + a"))), ["src/legacy.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "gives the same plan for the same inputs whatever order the files come in",
  async () => {
    const forward = await planOf(scenario(BASE, withFiles(WARNING_CHANGED)));
    const backward = await planOf({ ...scenario(BASE, withFiles(WARNING_CHANGED)), reverseFileOrder: true });
    expect({ runs: runsOf(backward), changes: changesOf(backward) }).toEqual({ runs: runsOf(forward), changes: changesOf(forward) });
  },
  TIMEOUT_MS,
);

// Phase 5: git outside-tool soundness, conventional repo docs fallback exemption, and Cause 2 safe narrowings.

test(
  "runs a test that spawns git diff or git status in the package checkout when any tracked file changes",
  async () => {
    const files = withFiles({
      "src/git-diff.test.ts": testFile("", '  expect(Bun.spawnSync(["git", "diff"]).exitCode).toBe(0);'),
      "src/git-status.test.ts": testFile("", '  expect(Bun.spawnSync(["/usr/bin/git", "status", "--porcelain"]).exitCode).toBe(0);'),
    });
    const plan = await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED }));
    expectRuns(plan, ["src/git-diff.test.ts", "src/git-status.test.ts", "src/sign-in.test.ts"]);
    expect(reasonTagsOf(plan, "src/git-diff.test.ts")).toEqual(["Widened"]);
    expect(reasonTagsOf(plan, "src/git-status.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "runs no test when a conventional repo doc like README.md or nested DESIGN.md changes with no naming test and no computed widening",
  async () => {
    const docs = [
      "README.md",
      "dashboard/readme.md",
      "DESIGN.md",
      "CHANGELOG.md",
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      "SECURITY.md",
      "AGENTS.md",
      "CLAUDE.md",
    ];
    for (const doc of docs) {
      expectRuns(await planOf(scenario(withFiles({ [doc]: "# Before\n" }), withFiles({ [doc]: "# After\n" }))), []);
    }
  },
  TIMEOUT_MS,
);

test(
  "runs a test that names README.md or performs a computed read when README.md changes, and skips unrelated tests",
  async () => {
    const files = withFiles({
      "README.md": "# Title\n",
      "src/readme.test.ts": testFile('import { readFileSync } from "node:fs";', '  expect(readFileSync("README.md", "utf8").length).toBeGreaterThan(0);'),
      "src/computed-read.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";',
        '  let name = "READ" + "ME.md";\n  expect(readFileSync(join(process.cwd(), name), "utf8").length).toBeGreaterThan(0);',
      ),
    });
    const plan = await planOf(scenario(files, { ...files, "README.md": "# Updated\n" }));
    expectRuns(plan, ["src/computed-read.test.ts", "src/readme.test.ts"]);
    expect(reasonTagsOf(plan, "src/readme.test.ts")).toEqual(["ReadsInput"]);
    expect(reasonTagsOf(plan, "src/computed-read.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "runs every test when an arbitrary Markdown file like docs/guide.md changes and no test reads it",
  async () => {
    const guidePlan = await planOf(scenario(withFiles({ "docs/guide.md": "# Guide\n" }), withFiles({ "docs/guide.md": "# Guide v2\n" })));
    expectRuns(guidePlan, EVERY_TEST);
    expect(Option.getOrElse(guidePlan.maybeFullRunReason, () => "")).toContain("docs/guide.md");

    const designPagePlan = await planOf(scenario(withFiles({ "design/page.md": "# Page\n" }), withFiles({ "design/page.md": "# Page v2\n" })));
    expectRuns(designPagePlan, EVERY_TEST);
    expect(Option.getOrElse(designPagePlan.maybeFullRunReason, () => "")).toContain("design/page.md");
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.1 evaluates constant paths from const bindings, import.meta.dir, fileURLToPath, process.execPath, templates, + and node:path helpers",
  async () => {
    const files = withFiles({
      "fixtures/account.json": '{ "plan": "pro" }\n',
      "fixtures/other.json": '{ "plan": "free" }\n',
      "src/cli.ts": 'import { billingWarning } from "./billing";\nprocess.stdout.write(billingWarning(90));\n',
      "src/const-spawn.test.ts": testFile(
        'import { join } from "node:path";\nconst CLI = join(import.meta.dir, "cli.ts");',
        '  expect(Bun.spawnSync({ cmd: [process.execPath, CLI, "90"] }).exitCode).toBe(0);',
      ),
      "src/const-read.test.ts": testFile(
        [
          'import { readFileSync } from "node:fs";',
          'import { fileURLToPath } from "node:url";',
          'const FILE = fileURLToPath(new URL("../fixtures/" + "account.json", import.meta.url));',
        ].join("\n"),
        '  expect(readFileSync(FILE, "utf8").length).toBeGreaterThan(0);',
      ),
    });
    // Changing billingWarning reaches cli.ts -> const-spawn.test.ts runs, const-read.test.ts does not.
    expectRuns(await planOf(scenario(files, { ...files, ...WARNING_CHANGED })), ["src/billing.test.ts", "src/const-spawn.test.ts", "src/report.test.ts"]);
    // Changing signInLabel does not reach cli.ts -> const-spawn.test.ts is skipped.
    expectRuns(await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED })), ["src/sign-in.test.ts"]);
    // Changing account.json runs const-read.test.ts; changing other.json is NOT covered by const-read.test.ts (so FullRun if no test reads other.json).
    expectRuns(await planOf(scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' })), ["src/const-read.test.ts"]);
    // Adding a reader for other.json proves const-read.test.ts is skipped when other.json changes.
    const withOtherReader = {
      ...files,
      "src/other.test.ts": testFile(
        'import { readFileSync } from "node:fs";',
        '  expect(readFileSync("fixtures/other.json", "utf8").length).toBeGreaterThan(0);',
      ),
    };
    expectRuns(await planOf(scenario(withOtherReader, { ...withOtherReader, "fixtures/other.json": '{ "plan": "team" }\n' })), ["src/other.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.1 counterexample: stops at mutated object properties, let bindings, parameters and process.cwd()",
  async () => {
    const files = withFiles({
      "fixtures/a.json": '{ "n": 1 }\n',
      "fixtures/b.json": '{ "n": 2 }\n',
      "src/other-reader.test.ts": testFile(
        'import { readFileSync } from "node:fs";',
        '  expect(readFileSync("fixtures/b.json", "utf8").length).toBeGreaterThan(0);',
      ),
      "src/obj-prop.test.ts": testFile(
        'import { readFileSync } from "node:fs";',
        [
          '  const holder = { target: "fixtures/a.json" };',
          '  holder.target = "fixtures/" + "b.json";',
          '  expect(readFileSync(holder.target, "utf8").length).toBeGreaterThan(0);',
        ].join("\n"),
      ),
    });
    // Because Rule 2.1 stops at `holder.target`, obj-prop.test.ts stays ComputedRead and runs when fixtures/b.json changes.
    const plan = await planOf(scenario(files, { ...files, "fixtures/b.json": '{ "n": 3 }\n' }));
    expectRuns(plan, ["src/obj-prop.test.ts", "src/other-reader.test.ts"]);
    expect(reasonTagsOf(plan, "src/obj-prop.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.2 Part A: forwards a classified interface member without widening when an implementation passes its parameter straight through",
  async () => {
    const files = withFiles({
      "src/os-platform/interface.ts": [
        "export interface SpawnInput { readonly command: string; readonly args: ReadonlyArray<string>; }",
        "export interface IOSPlatform { spawnProcess(input: SpawnInput): number; }",
        "",
      ].join("\n"),
      "src/cli.ts": 'import { billingWarning } from "./billing";\nprocess.stdout.write(billingWarning(90));\n',
      "src/platform-wrapper.ts": [
        'import type { IOSPlatform, SpawnInput } from "./os-platform/interface";',
        "export const wrapPlatform = (real: IOSPlatform): IOSPlatform => ({",
        "  spawnProcess(input: SpawnInput) {",
        "    return real.spawnProcess(input);",
        "  },",
        "});",
        "",
      ].join("\n"),
      "src/forwarded.test.ts": testFile(
        'import { wrapPlatform } from "./platform-wrapper";\nimport type { IOSPlatform } from "./os-platform/interface";',
        [
          "  const real: IOSPlatform = { spawnProcess: () => 0 };",
          "  const wrapped = wrapPlatform(real);",
          '  expect(wrapped.spawnProcess({ command: "bun", args: ["src/cli.ts"] })).toBe(0);',
        ].join("\n"),
      ),
    });
    // Unrelated signInLabel change skips forwarded.test.ts because wrapPlatform.spawnProcess forwards straight through.
    expectRuns(await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED })), ["src/sign-in.test.ts"]);
    // Changing billingWarning reaches src/cli.ts loaded at the caller's spawnProcess site -> forwarded.test.ts runs.
    expectRuns(await planOf(scenario(files, { ...files, ...WARNING_CHANGED })), ["src/billing.test.ts", "src/forwarded.test.ts", "src/report.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.2 counterexample: keeps a forwarding wrapper that modifies or augments arguments as computed",
  async () => {
    const files = withFiles({
      "src/os-platform/interface.ts": [
        "export interface SpawnInput { readonly command: string; readonly args: ReadonlyArray<string>; }",
        "export interface IOSPlatform { spawnProcess(input: SpawnInput): number; }",
        "",
      ].join("\n"),
      "src/cli.ts": 'import { billingWarning } from "./billing";\nprocess.stdout.write(billingWarning(90));\n',
      "src/augment-wrapper.ts": [
        'import type { IOSPlatform, SpawnInput } from "./os-platform/interface";',
        "export const wrapWithConfig = (real: IOSPlatform, file: string): IOSPlatform => ({",
        "  spawnProcess(input: SpawnInput) {",
        '    return real.spawnProcess({ ...input, args: [...input.args, "--config", file] });',
        "  },",
        "});",
        "",
      ].join("\n"),
      "src/augmented.test.ts": testFile(
        'import { wrapWithConfig } from "./augment-wrapper";\nimport type { IOSPlatform } from "./os-platform/interface";',
        [
          "  const real: IOSPlatform = { spawnProcess: () => 0 };",
          '  const wrapped = wrapWithConfig(real, "cfg.json");',
          '  expect(wrapped.spawnProcess({ command: "bun", args: ["src/cli.ts"] })).toBe(0);',
        ].join("\n"),
      ),
    });
    const plan = await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED }));
    expectRuns(plan, ["src/augmented.test.ts", "src/sign-in.test.ts"]);
    expect(reasonTagsOf(plan, "src/augmented.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.2 Part B: narrows a 1-level local helper when every call site passes a constant, and stays computed when passed as a value",
  async () => {
    const files = withFiles({
      "fixtures/a.json": '{ "a": 1 }\n',
      "fixtures/b.json": '{ "b": 2 }\n',
      "src/b-reader.test.ts": testFile(
        'import { readFileSync } from "node:fs";',
        '  expect(readFileSync("fixtures/b.json", "utf8").length).toBeGreaterThan(0);',
      ),
      "src/helper-narrow.test.ts": [
        'import { expect, test } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'function readFixture(file: string): string { return readFileSync(file, "utf8"); }',
        'test("reads a", () => { expect(readFixture(join(import.meta.dir, "../fixtures/a.json")).length).toBeGreaterThan(0); });',
        "",
      ].join("\n"),
      "src/helper-escaped.test.ts": [
        'import { expect, test } from "bun:test";',
        'import { readFileSync } from "node:fs";',
        'function readFixture(path: string): string { return readFileSync(path, "utf8"); }',
        'test("passes helper as value", () => { const fn = readFixture; expect(fn("fixtures/a.json").length).toBeGreaterThan(0); });',
        "",
      ].join("\n"),
    });
    // Changing fixtures/b.json skips helper-narrow.test.ts (only reads fixtures/a.json) but runs helper-escaped.test.ts (passed as a value -> ComputedRead).
    const planB = await planOf(scenario(files, { ...files, "fixtures/b.json": '{ "b": 3 }\n' }));
    expectRuns(planB, ["src/b-reader.test.ts", "src/helper-escaped.test.ts"]);
    expect(reasonTagsOf(planB, "src/helper-escaped.test.ts")).toEqual(["Widened"]);
    // Changing fixtures/a.json runs helper-narrow.test.ts via ReadsInput.
    const planA = await planOf(scenario(files, { ...files, "fixtures/a.json": '{ "a": 2 }\n' }));
    expectRuns(planA, ["src/helper-escaped.test.ts", "src/helper-narrow.test.ts"]);
    expect(reasonTagsOf(planA, "src/helper-narrow.test.ts")).toEqual(["ReadsInput"]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.3 parses constant bun -e code as a module and resolves its static imports against a constant cwd",
  async () => {
    const files = withFiles({
      "src/other.ts": 'export const other = (): string => "v1";\n',
      "src/other.test.ts": testFile('import { other } from "./other";', '  expect(other()).toBe("v1");'),
      "src/eval-url.test.ts": testFile(
        "",
        [
          '  const target = new URL("./billing.ts", import.meta.url).pathname;',
          "  const code = `import { billingWarning } from ${JSON.stringify(target)}; console.log(billingWarning(90));`;",
          '  expect(Bun.spawnSync(["bun", "-e", code], { cwd: import.meta.dir }).exitCode).toBe(0);',
        ].join("\n"),
      ),
      "src/eval-relative.test.ts": testFile(
        "",
        [
          '  const code = `import { billingWarning } from "./index"; console.log(billingWarning(90));`;',
          '  expect(Bun.spawnSync([process.execPath, "-e", code], { cwd: import.meta.dir }).exitCode).toBe(0);',
        ].join("\n"),
      ),
    });
    // Changing other.ts skips both bun -e tests.
    expectRuns(await planOf(scenario(files, { ...files, "src/other.ts": 'export const other = (): string => "v2";\n' })), ["src/other.test.ts"]);
    // Changing billingWarning runs both bun -e tests (including through src/index.ts re-export!).
    expectRuns(await planOf(scenario(files, { ...files, ...WARNING_CHANGED })), [
      "src/billing.test.ts",
      "src/eval-relative.test.ts",
      "src/eval-url.test.ts",
      "src/report.test.ts",
    ]);
  },
  TIMEOUT_MS,
);

test(
  "Rule 2.3 counterexample: falls back to computed code when bun -e uses dynamic import or non-constant cwd",
  async () => {
    const files = withFiles({
      "src/eval-dynamic-import.test.ts": testFile(
        "",
        [
          '  const code = `const mod = "./billing.ts"; await import(mod);`;',
          '  expect(Bun.spawnSync(["bun", "-e", code], { cwd: import.meta.dir }).exitCode).toBe(0);',
        ].join("\n"),
      ),
      "src/eval-dynamic-cwd.test.ts": testFile(
        "",
        ['  const code = `import "./billing.ts";`;', '  expect(Bun.spawnSync(["bun", "-e", code], { cwd: process.cwd() }).exitCode).toBe(0);'].join("\n"),
      ),
    });
    const plan = await planOf(scenario(files, { ...files, ...SIGN_IN_CHANGED }));
    expectRuns(plan, ["src/eval-dynamic-cwd.test.ts", "src/eval-dynamic-import.test.ts", "src/sign-in.test.ts"]);
    expect(reasonTagsOf(plan, "src/eval-dynamic-import.test.ts")).toEqual(["Widened"]);
    expect(reasonTagsOf(plan, "src/eval-dynamic-cwd.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

// Step 3: registered units, multi-target moduleSuffixes, extraDependencies, canonical digest, and missing entry points.

test(
  "selects the web test that imports a JSON file and the whole ordered Android flow that declares it, once each, and no other flow",
  async () => {
    const files: Files = {
      ...BASE,
      "fixtures/account.json": '{ "plan": "pro" }\n',
      "src/app.ts": 'import { billingWarning } from "./billing";\nexport const main = (): string => billingWarning(90);\n',
      "e2e/billing.e2e.ts": 'import account from "../fixtures/account.json";\nexport const run = (): string => account.plan;\n',
      "e2e/sign-in.e2e.ts": 'import { signInLabel } from "../src/billing";\nexport const run = (): string => signInLabel("Ann");\n',
      "e2e/native/billing.yaml": "appId: com.example.app\n---\n- launchApp\n",
      "e2e/native/sign-in.yaml": "appId: com.example.app\n---\n- launchApp\n",
    };
    const webTarget: UnitTarget = { id: "web", moduleSuffixes: [".web", ""] };
    const androidTarget: UnitTarget = { id: "android", moduleSuffixes: [".android", ".native", ""] };
    const appEntry = EntryPoint.Module({ file: "src/app.ts" });
    const units: ReadonlyArray<RunnableUnit> = [
      { id: "e2e/billing.e2e.ts", target: "web", entryPoints: [EntryPoint.Module({ file: "e2e/billing.e2e.ts" }), appEntry], extraDependencies: [] },
      { id: "e2e/sign-in.e2e.ts", target: "web", entryPoints: [EntryPoint.Module({ file: "e2e/sign-in.e2e.ts" }), appEntry], extraDependencies: [] },
      { id: "e2e/native/billing.yaml", target: "android", entryPoints: [appEntry], extraDependencies: ["fixtures/account.json"] },
      { id: "e2e/native/sign-in.yaml", target: "android", entryPoints: [appEntry], extraDependencies: [] },
    ];
    const result = await planOf({
      ...scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' }),
      targets: [webTarget, androidTarget],
      overrideUnits: Option.some(units),
    });
    expect(runsForTarget(result, "web")).toEqual(["e2e/billing.e2e.ts"]);
    expect(runsForTarget(result, "android")).toEqual(["e2e/native/billing.yaml"]);
    expectRuns(result, ["e2e/billing.e2e.ts", "e2e/native/billing.yaml"]);
    expect(reasonTagsOf(result, "e2e/billing.e2e.ts")).toEqual(["ReadsInput"]);
    expect(reasonTagsOf(result, "e2e/native/billing.yaml")).toEqual(["ReadsInput"]);
  },
  TIMEOUT_MS,
);

test(
  "a file one unit declares covers no other unit",
  async () => {
    const files: Files = {
      ...BASE,
      "fixtures/account.json": '{ "plan": "pro" }\n',
      "src/app.ts": 'import { billingWarning } from "./billing";\nexport const main = (): string => billingWarning(90);\n',
      "e2e/native/billing.yaml": "appId: com.example.app\n---\n- launchApp\n",
      "e2e/native/sign-in.yaml": "appId: com.example.app\n---\n- launchApp\n",
      // Reads through a computed path without naming or declaring fixtures/account.json: must still run.
      "src/computed-reader.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";',
        '  let folder = "fix" + "tures";\n  expect(readFileSync(join(process.cwd(), folder, "acc" + "ount.json"), "utf8").length).toBeGreaterThan(0);',
      ),
    };
    const androidTarget: UnitTarget = { id: "android", moduleSuffixes: [".android", ".native", ""] };
    const appEntry = EntryPoint.Module({ file: "src/app.ts" });
    const extraUnits: ReadonlyArray<RunnableUnit> = [
      { id: "e2e/native/billing.yaml", target: "android", entryPoints: [appEntry], extraDependencies: ["fixtures/account.json"] },
      { id: "e2e/native/sign-in.yaml", target: "android", entryPoints: [appEntry], extraDependencies: [] },
    ];
    const result = await planOf({
      ...scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' }),
      targets: [DEFAULT_UNIT_TARGET, androidTarget],
      extraUnits,
    });
    // billing.yaml declared fixtures/account.json so it runs; sign-in.yaml did not declare it so it is skipped;
    // computed-reader.test.ts is NOT excused by billing.yaml's declaration and still runs via Widened.
    expect(runsForTarget(result, "android")).toEqual(["e2e/native/billing.yaml"]);
    expect(runsForTarget(result, DEFAULT_TARGET_ID)).toEqual(["src/computed-reader.test.ts"]);
    expect(reasonTagsOf(result, "e2e/native/billing.yaml")).toEqual(["ReadsInput"]);
    expect(reasonTagsOf(result, "src/computed-reader.test.ts")).toEqual(["Widened"]);
  },
  TIMEOUT_MS,
);

test(
  "x.web.ts runs web target units and not android target units",
  async () => {
    const files = (webText: string, androidText: string): Files => ({
      "src/x.ts": 'export const label = (): string => "base";\n',
      "src/x.web.ts": `export const label = (): string => ${webText};\n`,
      "src/x.android.ts": `export const label = (): string => ${androidText};\n`,
      "src/app.ts": 'import { label } from "./x";\nexport function Screen(): string {\n  return label();\n}\n',
    });
    const webTarget: UnitTarget = { id: "web", moduleSuffixes: [".web", ""] };
    const androidTarget: UnitTarget = { id: "android", moduleSuffixes: [".android", ".native", ""] };
    const units: ReadonlyArray<RunnableUnit> = [
      { id: "e2e/web.e2e.ts", target: "web", entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "Screen" })], extraDependencies: [] },
      { id: "e2e/android.yaml", target: "android", entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "Screen" })], extraDependencies: [] },
    ];

    const webEdit = await planOf({
      ...scenario(files('"web-v1"', '"android-v1"'), files('"web-v2"', '"android-v1"')),
      targets: [webTarget, androidTarget],
      overrideUnits: Option.some(units),
    });
    expect(runsForTarget(webEdit, "web")).toEqual(["e2e/web.e2e.ts"]);
    expect(runsForTarget(webEdit, "android")).toEqual([]);

    const androidEdit = await planOf({
      ...scenario(files('"web-v1"', '"android-v1"'), files('"web-v1"', '"android-v2"')),
      targets: [webTarget, androidTarget],
      overrideUnits: Option.some(units),
    });
    expect(runsForTarget(androidEdit, "web")).toEqual([]);
    expect(runsForTarget(androidEdit, "android")).toEqual(["e2e/android.yaml"]);
  },
  TIMEOUT_MS,
);

test(
  "a Maestro subflow reaches its flow",
  async () => {
    const files: Files = {
      ...BASE,
      "src/app.ts": 'import { billingWarning } from "./billing";\nexport const main = (): string => billingWarning(90);\n',
      "e2e/native/billing.yaml": "appId: com.example.app\n---\n- runFlow: subflows/login.yaml\n",
      "e2e/native/sign-in.yaml": "appId: com.example.app\n---\n- launchApp\n",
      "e2e/native/subflows/login.yaml": "appId: com.example.app\n---\n- tapOn: Sign in\n",
    };
    const androidTarget: UnitTarget = { id: "android", moduleSuffixes: [".android", ".native", ""] };
    const appEntry = EntryPoint.Module({ file: "src/app.ts" });
    const units: ReadonlyArray<RunnableUnit> = [
      { id: "e2e/native/billing.yaml", target: "android", entryPoints: [appEntry], extraDependencies: ["e2e/native/subflows/login.yaml"] },
      { id: "e2e/native/sign-in.yaml", target: "android", entryPoints: [appEntry], extraDependencies: [] },
    ];
    const result = await planOf({
      ...scenario(files, { ...files, "e2e/native/subflows/login.yaml": "appId: com.example.app\n---\n- tapOn: Log in\n" }),
      targets: [DEFAULT_UNIT_TARGET, androidTarget],
      extraUnits: units,
    });
    expect(runsForTarget(result, "android")).toEqual(["e2e/native/billing.yaml"]);
    expect(runsForTarget(result, DEFAULT_TARGET_ID)).toEqual([]);
  },
  TIMEOUT_MS,
);

test(
  "shuffled file and unit order gives an equal digest",
  async () => {
    const files: Files = {
      ...BASE,
      "fixtures/a.json": '{ "v": 1 }\n',
      "src/app.ts": 'import { report } from "./report";\nexport const run = (): string => report(90);\n',
    };
    const webTarget: UnitTarget = { id: "web", moduleSuffixes: [".web", ""] };
    const androidTarget: UnitTarget = { id: "android", moduleSuffixes: [".android", ".native", ""] };
    const extraUnits: ReadonlyArray<RunnableUnit> = [
      {
        id: "e2e/z-flow.yaml",
        target: "android",
        entryPoints: [EntryPoint.Module({ file: "src/app.ts" }), EntryPoint.Export({ file: "src/app.ts", name: "run" })],
        extraDependencies: ["fixtures/a.json", "fixtures"],
      },
      {
        id: "e2e/a-flow.e2e.ts",
        target: "web",
        entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "run" }), EntryPoint.Module({ file: "src/app.ts" })],
        extraDependencies: ["fixtures", "fixtures/a.json"],
      },
    ];
    const forward = await planOf({
      ...scenario(files, { ...files, ...WARNING_CHANGED }),
      targets: [DEFAULT_UNIT_TARGET, webTarget, androidTarget],
      extraUnits,
    });
    const shuffled = await planOf({
      ...scenario(files, { ...files, ...WARNING_CHANGED }),
      targets: [DEFAULT_UNIT_TARGET, webTarget, androidTarget],
      extraUnits: Arr.reverse(extraUnits),
      reverseFileOrder: true,
      reverseUnitOrder: true,
    });
    expect(forward.plan.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(shuffled.plan.digest).toBe(forward.plan.digest);
    expect(shuffled.plan).toEqual(forward.plan);
  },
  TIMEOUT_MS,
);

test(
  "extraDependencies never removes a unit",
  async () => {
    const files: Files = {
      ...BASE,
      "fixtures/unchanged.json": '{ "ok": true }\n',
      "src/app.ts": 'import { report } from "./report";\nexport const run = (): string => report(90);\n',
    };
    const withoutExtras: RunnableUnit = {
      id: "e2e/billing.flow",
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Export({ file: "src/app.ts", name: "run" })],
      extraDependencies: [],
    };
    const withExtras: RunnableUnit = {
      ...withoutExtras,
      extraDependencies: ["fixtures/unchanged.json"],
    };
    const planWithout = await planOf({ ...scenario(files, { ...files, ...WARNING_CHANGED }), extraUnits: [withoutExtras] });
    const planWith = await planOf({ ...scenario(files, { ...files, ...WARNING_CHANGED }), extraUnits: [withExtras] });
    expectRuns(planWithout, ["e2e/billing.flow", "src/billing.test.ts", "src/report.test.ts"]);
    expectRuns(planWith, ["e2e/billing.flow", "src/billing.test.ts", "src/report.test.ts"]);
  },
  TIMEOUT_MS,
);

test(
  "missing registered entry point fails with a clear message",
  async () => {
    const files: Files = {
      ...BASE,
      "src/pages/X.tsx": "export function Present(): number {\n  return 1;\n}\n",
    };
    const missingExport: RunnableUnit = {
      id: "e2e/a.e2e.ts",
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Export({ file: "src/pages/X.tsx", name: "X" })],
      extraDependencies: [],
    };
    const failedExport = await planResultOf({
      ...scenario(files, { ...files, ...WARNING_CHANGED }),
      extraUnits: [missingExport],
    });
    expect(failedExport).toEqual(Result.fail("unit e2e/a.e2e.ts: src/pages/X.tsx has no export X"));

    const missingFile: RunnableUnit = {
      id: "e2e/b.e2e.ts",
      target: DEFAULT_TARGET_ID,
      entryPoints: [EntryPoint.Module({ file: "src/pages/Missing.tsx" })],
      extraDependencies: [],
    };
    const failedFile = await planResultOf({
      ...scenario(files, { ...files, ...WARNING_CHANGED }),
      extraUnits: [missingFile],
    });
    expect(failedFile).toEqual(Result.fail("unit e2e/b.e2e.ts: entry point file src/pages/Missing.tsx does not exist"));

    const unknownTarget: RunnableUnit = {
      id: "e2e/c.e2e.ts",
      target: "ios",
      entryPoints: [EntryPoint.Module({ file: "src/billing.ts" })],
      extraDependencies: [],
    };
    const failedTarget = await planResultOf({
      ...scenario(files, { ...files, ...WARNING_CHANGED }),
      extraUnits: [unknownTarget],
    });
    expect(failedTarget).toEqual(Result.fail('unit e2e/c.e2e.ts: unknown target "ios"'));
  },
  TIMEOUT_MS,
);
