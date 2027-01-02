import { BunFileSystem } from "@effect/platform-bun";
import { expect, test } from "bun:test";
import { Array as Arr, Effect, Layer, Option, pipe } from "effect";
import { FetchHttpClient } from "effect/http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import { TEST_FILE } from "../test-selection/test-files";
import { SelectionPlanImpl } from "./impl";
import { type RunnableUnit, type SelectionPlan, type SelectionReason, describeDeclaration } from "./plan-types";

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
  readonly extraUnits: ReadonlyArray<RunnableUnit>;
  readonly changedPackages: ReadonlyArray<string>;
  readonly failBaselineReads: boolean;
  readonly reverseFileOrder: boolean;
}

const scenario = (baseline: Files, candidate: Files): Scenario => ({
  baseline,
  candidate,
  untracked: {},
  preloads: [],
  extraUnits: [],
  changedPackages: [],
  failBaselineReads: false,
  reverseFileOrder: false,
});

const textIn = (files: Files, file: string): Option.Option<string> => Option.fromUndefinedOr(files[file]);

async function planOf(input: Scenario): Promise<SelectionPlan> {
  const dir = mkdtempSync(join(tmpdir(), "selection-plan-"));
  try {
    for (const [file, text] of Object.entries({ "tsconfig.json": TSCONFIG, ...input.candidate, ...input.untracked })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    symlinkSync(join(LIBRARY_ROOT, "node_modules"), join(dir, "node_modules"), "junction");
    const ordered = ["tsconfig.json", ...Object.keys(input.candidate)];
    const candidateFiles = input.reverseFileOrder ? Arr.reverse(ordered) : ordered;
    const changedFiles = Arr.dedupe([...Object.keys(input.baseline), ...Object.keys(input.candidate)]).filter((file) => {
      const maybeBefore = textIn(input.baseline, file);
      const maybeAfter = textIn(input.candidate, file);
      if (Option.isSome(maybeBefore) && Option.isSome(maybeAfter)) return maybeBefore.value !== maybeAfter.value;
      return Option.isSome(maybeBefore) !== Option.isSome(maybeAfter);
    });
    const units = [...candidateFiles.filter((file) => TEST_FILE.test(file)).map((id) => ({ id, entryFiles: [id, ...input.preloads] })), ...input.extraUnits];
    return await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          return yield* (yield* libraryModules.SelectionPlan).plan({
            rootDir: dir,
            candidateFiles,
            changedFiles,
            baselineCommit: "baseline",
            readBaselineFile: (path) => (input.failBaselineReads ? Effect.fail(`git could not read ${path}`) : Effect.succeed(textIn(input.baseline, path))),
            changedPackages: input.changedPackages,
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
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const EVERY_TEST = "every test";

/** The units the plan runs, sorted, or that every test runs. */
const runsOf = (plan: SelectionPlan): ReadonlyArray<string> | typeof EVERY_TEST =>
  plan._tag === "FullRun" ? EVERY_TEST : plan.decisions.flatMap((decision) => (decision._tag === "Run" ? [decision.unit.id] : [])).sort();

const reasonText = (reason: SelectionReason): string => {
  if (reason._tag === "Reaches") return `reaches ${describeDeclaration(reason.change.declaration)} through ${reason.via.map(describeDeclaration).join(" → ")}`;
  if (reason._tag === "Widened") return `${reason.why}, in ${describeDeclaration(reason.through)}`;
  if (reason._tag === "UsesPackage") return `uses ${reason.name}, in ${describeDeclaration(reason.through)}`;
  return `reads ${reason.path}, in ${describeDeclaration(reason.through)}`;
};

/** Checks which units run, and on a mismatch shows why the plan ran each one it ran. */
const expectRuns = (plan: SelectionPlan, expected: ReadonlyArray<string> | typeof EVERY_TEST): void => {
  const why =
    plan._tag === "FullRun"
      ? { [EVERY_TEST]: plan.why }
      : Object.fromEntries(plan.decisions.flatMap((decision) => (decision._tag === "Run" ? [[decision.unit.id, decision.reasons.map(reasonText)]] : [])));
  expect({ runs: runsOf(plan), why }).toEqual({ runs: expected, why: expect.any(Object) });
};

/** Each changed declaration with what changed, as the report names them. */
const changesOf = (plan: SelectionPlan): ReadonlyArray<string> =>
  plan._tag === "FullRun" ? [] : plan.changes.map(({ declaration, kind }) => `${describeDeclaration(declaration)}: ${kind._tag}`);

/** The kinds of reason the plan gives for running a unit. */
const reasonTagsOf = (plan: SelectionPlan, unit: string): ReadonlyArray<string> =>
  plan._tag === "FullRun"
    ? []
    : plan.decisions.flatMap((decision) => (decision._tag === "Run" && decision.unit.id === unit ? decision.reasons.map((reason) => reason._tag) : []));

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
      // Names neither the file nor its folder: only the computed-read rule can run it.
      "src/dynamic.test.ts": testFile(
        'import { readFileSync } from "node:fs";\nimport { join } from "node:path";',
        '  expect(readFileSync(join(import.meta.dir, "..", "fix" + "tures", "acc" + "ount.json"), "utf8").length).toBeGreaterThan(0);',
      ),
    });
    const plan = await planOf(scenario(files, { ...files, "fixtures/account.json": '{ "plan": "team" }\n' }));
    expectRuns(plan, ["src/account.test.ts", "src/dynamic.test.ts"]);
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
    expect(plan._tag === "FullRun" && plan.why).toContain("git could not read src/billing.ts");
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
  "plans a unit that starts at an app module the same way as a test file",
  async () => {
    const files = withFiles({
      "src/app.ts": 'import { report } from "./report";\n// An app entry renders when it loads.\nprocess.stdout.write(report(90));\n',
    });
    const flow = { id: "e2e/billing.flow", entryFiles: ["src/app.ts"] };
    expect(runsOf(await planOf({ ...scenario(files, { ...files, ...WARNING_CHANGED }), extraUnits: [flow] }))).toEqual([
      "e2e/billing.flow",
      "src/billing.test.ts",
      "src/report.test.ts",
    ]);
    expectRuns(await planOf({ ...scenario(files, { ...files, ...SIGN_IN_CHANGED }), extraUnits: [flow] }), ["src/sign-in.test.ts"]);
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
        '  expect(Bun.spawnSync([process.execPath, join(import.meta.dir, "cli.ts")]).exitCode).toBe(0);',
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
        '  expect(readFileSync(join(import.meta.dir, "..", NOTES_DIR, "notes.txt"), "utf8")).toBe("hello\\n");',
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
    expect(plan._tag === "FullRun" && plan.why).toContain("assets/logo.svg");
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
