import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Array as Arr, Effect, Option, Result, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { name as LIBRARY, version as LIBRARY_VERSION } from "../../../../package.json";
import { BIN_DIR, BUNFIG_FILE, CLI_CMD_NAME, COMMANDS_DIR, DELEGATED_AUDIT_ENV, PACKAGE_JSON_FILE, POSTINSTALL_SCRIPT } from "../../common/constants";
import { currentEnvironment, environmentVariable } from "../../common/environment";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../common/pipeline-context";
import { COMMAND_LAUNCHER_SOURCE, POSTINSTALL_SOURCE } from "../../common/postinstall-script";
import { TSCONFIG_FILE } from "../../common/typescript";
import { platformBinaryFile } from "../builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS } from "../builder/interface";
import { OSPlatformImpl } from "../os-platform/impl";
import type { SpawnProcessInput } from "../os-platform/interface";
import { CHANGE_HEADER, printFinding } from "./checks";
import { ensureLintingBun, requireLintingBun, runBunTool } from "./shipped-bun";

/**
 * The audit's lint and format checks as a consumer gets them: the packages this library's build wrote (`bun run
 * jive:cicd:build`, which CI runs before the tests) are laid out in a node_modules, the launcher sets its command up as it
 * does after an install, and `jive-library cicd audit` runs in small packages that use it.
 */

const root = resolve(import.meta.dir, "../../../..");
const maybeBuiltPlatform = pipe(
  Arr.findFirst(PLATFORMS, (platform) => platform.os === process.platform && platform.cpu === process.arch),
  Option.map((platform) => ({ id: platform.id, dir: join(root, "dist", platform.id), binary: join(root, "dist", platform.id, platformBinaryFile(platform)) })),
  Option.filter(({ binary }) => existsSync(binary)),
);
const isBaseBuildTarget = Option.exists(environmentVariable(BUILD_TARGET_ENV_VAR_NAME), (target) => target.trim() === BASE_PACKAGE_DIR);
if (Option.isNone(maybeBuiltPlatform) && "CI" in process.env && !isBaseBuildTarget) {
  throw new Error(`${join(root, "dist")} has no build: CI runs the build before this test`);
}
const testBuilt = test.skipIf(Option.isNone(maybeBuiltPlatform) || process.platform === "win32");
const AUDIT_TIMEOUT_MS = 60_000;

/** Made by beforeAll, so that a run that skips every test here leaves nothing behind. */
const scratch = join(tmpdir(), `source-checks-${Bun.randomUUIDv7()}`);
const installed = join(scratch, "install", "node_modules");
/** This library's own folder in the store of Bun's isolated install, with links beside it to only what it depends on. */
const isolated = join(scratch, "store", "node_modules", ".bun", `${LIBRARY}@1.0.0`, "node_modules");
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Without this process's CI variables, which would send the audit to GitHub for its run history. Sets
 * `DELEGATED_AUDIT_ENV` because these fixtures exercise `SourceChecks` (lint/format) on minimal manifests.
 */
const env = {
  PATH: Option.getOrThrow(environmentVariable("PATH")),
  HOME: join(scratch, "home"),
  TMPDIR: scratch,
  [DELEGATED_AUDIT_ENV]: "1",
};

function run(input: { readonly cmd: ReadonlyArray<string>; readonly cwd: string }) {
  const result = Bun.spawnSync([...input.cmd], { cwd: input.cwd, env });
  return { exitCode: result.exitCode, output: `${result.stdout.toString()}\n${result.stderr.toString()}` };
}

/** Populates an installed copy of the base package in scratch when `dist/base/` was built on another CI matrix leg. */
function layOutBasePackage(targetDir: string, platformId: string): void {
  if (existsSync(join(root, "dist", BASE_PACKAGE_DIR, BUNFIG_FILE))) {
    cpSync(join(root, "dist", BASE_PACKAGE_DIR), targetDir, { recursive: true });
    return;
  }
  mkdirSync(targetDir, { recursive: true });
  for (const folder of [COMMANDS_DIR, BIN_DIR]) {
    const dir = join(targetDir, folder);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, CLI_CMD_NAME), COMMAND_LAUNCHER_SOURCE, { mode: 0o755 });
    writeFileSync(join(dir, PACKAGE_JSON_FILE), `${JSON.stringify({ type: "commonjs" })}\n`);
  }
  writeFileSync(join(targetDir, POSTINSTALL_SCRIPT), POSTINSTALL_SOURCE);
  cpSync(join(root, BUNFIG_FILE), join(targetDir, BUNFIG_FILE));
  cpSync(join(root, TSCONFIG_FILE), join(targetDir, TSCONFIG_FILE));
  writeFileSync(
    join(targetDir, PACKAGE_JSON_FILE),
    JSON.stringify({
      name: LIBRARY,
      version: `${LIBRARY_VERSION}-local`,
      type: "module",
      exports: {
        [`./${BUNFIG_FILE}`]: `./${BUNFIG_FILE}`,
        [`./${TSCONFIG_FILE}`]: `./${TSCONFIG_FILE}`,
      },
      bin: { [CLI_CMD_NAME]: `./${COMMANDS_DIR}/${CLI_CMD_NAME}` },
      optionalDependencies: { [`${LIBRARY}-${platformId}`]: `${LIBRARY_VERSION}-local-${platformId}` },
      jive: { daemons: [], completionCommands: [CLI_CMD_NAME] },
    }),
  );
}

beforeAll(() => {
  if (Option.isNone(maybeBuiltPlatform)) return;
  mkdirSync(env.HOME, { recursive: true });
  for (const nodeModules of [installed, isolated]) {
    mkdirSync(nodeModules, { recursive: true });
    layOutBasePackage(join(nodeModules, LIBRARY), maybeBuiltPlatform.value.id);
    symlinkSync(maybeBuiltPlatform.value.dir, join(nodeModules, `${LIBRARY}-${maybeBuiltPlatform.value.id}`));
    // What an install puts beside it: TypeScript 7.1's API and its compiler for this machine, and its peer, TypeScript.
    for (const dependency of ["typescript7", "@typescript", "typescript"]) symlinkSync(join(root, "node_modules", dependency), join(nodeModules, dependency));
    // The first run replaces the launcher with the compiled command.
    expect(run({ cmd: [join(nodeModules, LIBRARY, "bin", CLI_CMD_NAME), "--version"], cwd: scratch })).toMatchObject({ exitCode: 0 });
  }
});

const MANIFEST = { name: "consumer", type: "module", scripts: { "jive:cicd:audit": `${CLI_CMD_NAME} cicd audit` } };
const CLEAN = `export const greeting = "hello";\n`;

/**
 * A package in a folder of its own, tracked by git, that type-checks and passes its one test whatever `files` holds.
 * `files` are by path from the package root; `../` reaches the folder above it.
 */
function makePackage(files: Readonly<Record<string, string>>): string {
  const dir = join(mkdtempSync(join(scratch, "package-")), "consumer");
  const all = {
    "package.json": JSON.stringify(MANIFEST),
    "renovate.json": JSON.stringify({ extends: ["github>jive-sh/.github"] }),
    ".gitignore": "node_modules\n",
    "tsconfig.json": JSON.stringify({
      compilerOptions: { noEmit: true, types: ["bun"], target: "esnext", lib: ["esnext"], skipLibCheck: true, module: "preserve" },
      files: ["src/greeting.ts"],
    }),
    "src/greeting.ts": CLEAN,
    "src/greeting.test.ts": `import { expect, test } from "bun:test";\n\ntest("runs", () => {\n  expect(1).toBe(1);\n});\n`,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(installed, LIBRARY), join(dir, "node_modules", LIBRARY));
  symlinkSync(join(installed, LIBRARY, "bin", CLI_CMD_NAME), join(dir, "node_modules", ".bin", CLI_CMD_NAME));
  for (const dependency of ["effect", "@types", "bun-types", "typescript"])
    symlinkSync(join(root, "node_modules", dependency), join(dir, "node_modules", dependency));
  // Forced, as a package that tracks a file its .gitignore lists did.
  const tracked = Object.keys(all).filter((path) => !path.startsWith("../") && !path.includes("node_modules/third-party/"));
  expect(run({ cmd: ["git", "init", "--quiet"], cwd: dir })).toMatchObject({ exitCode: 0 });
  expect(run({ cmd: ["git", "add", "--force", "--", ...tracked], cwd: dir })).toMatchObject({ exitCode: 0 });
  return dir;
}

/**
 * The same package as Bun's isolated install lays it out in a workspace, where it gets this library through another
 * abstract: it has no TypeScript of its own, and only the store leads to the library's.
 */
function makeIsolatedPackage(files: Readonly<Record<string, string>>): string {
  const dir = makePackage(files);
  for (const link of [LIBRARY, join(".bin", CLI_CMD_NAME), "typescript"]) unlinkSync(join(dir, "node_modules", link));
  symlinkSync(join(isolated, LIBRARY), join(dir, "node_modules", LIBRARY));
  symlinkSync(join(isolated, LIBRARY, "bin", CLI_CMD_NAME), join(dir, "node_modules", ".bin", CLI_CMD_NAME));
  return dir;
}

const audit = (dir: string) => run({ cmd: ["bun", "run", "jive:cicd:audit"], cwd: dir });

testBuilt(
  "passes a clean package, whatever its lint and fmt scripts, .editorconfig and generated files say",
  () => {
    const dir = makePackage({
      "package.json": JSON.stringify({
        ...MANIFEST,
        scripts: { ...MANIFEST.scripts, lint: "echo own lint script && exit 1", fmt: "echo own fmt script && exit 1" },
      }),
      ".editorconfig": "root = true\n[*]\nindent_style = tab\nmax_line_length = 40\n",
      // Files a tool writes: a build's are in .gitignore, Convex's are in the shipped settings.
      ".gitignore": "node_modules\ntest/fixture/dist\n",
      "convex/_generated/api.d.ts": "export const generated = null as any\n",
      "src/allowed.ts": [
        `import type { Data } from "effect";`,
        ``,
        `export const region = ["us", "eu"] as const;`,
        `export const checked = "a" satisfies string;`,
        `export const named = (label: string = "a") => label;`,
        `export const word = "undefined";`,
        `export type Present = NonNullable<string>;`,
        `export type Plain = { [K in "a" | "b"]: string };`,
        `export type Required = { [K in "a" | "b"]-?: string };`,
        `export type State = Data.TaggedEnum<{ readonly Idle: {}; readonly Busy: { readonly job: string } }>;`,
        `export type Named<T> = T & {};`,
        `export interface Registered extends Named<{ readonly a: string }> {}`,
        `export const spread = (...labels: readonly [string] | readonly [string, number]) => labels;`,
        `export function* nothingToYield() {`,
        `  return 1;`,
        `}`,
        ``,
      ].join("\n"),
    });
    mkdirSync(join(dir, "test", "fixture", "dist"), { recursive: true });
    writeFileSync(join(dir, "test", "fixture", "dist", "site.js"), "export const built = null\n");
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("No problems in 3 files");
    expect(output).not.toContain("own lint script");
    expect(output).not.toContain("own fmt script");
    expect(output).not.toContain(CHANGE_HEADER);
    expect(output).not.toContain("diff --git");
  },
  AUDIT_TIMEOUT_MS,
);

const NULL = "null is banned: use Option.none(), or Option.fromNullishOr(value) on a value a library returns.";
const UNDEFINED = "undefined is banned: use Option.none(), or Option.fromNullishOr(value) on a value a library returns.";
const OPTIONAL_PROPERTY = "Optional properties are banned: make it required, with type Option.Option<T>.";
const OPTIONAL_TUPLE_MEMBER = "Optional tuple members are banned: make it required, with type Option.Option<T>.";
const OPTIONAL_PARAMETER = "Optional parameters are banned: take an Option.Option<T>, or give the parameter a default value.";
const MAYBE_EMPTY_REST = "A rest parameter that may be empty is an optional parameter: take an Option.Option<T>, or give the parameter a default value.";
const EMPTY_OBJECT = "{} accepts every value but null and undefined: name the properties, or use Record<string, never> for none.";
const COMPARISON = "Comparing with undefined is banned: use Option.isNone.";
const CAST = "Casts are banned, except as const: fix the type, or decode the value with Effect's Schema.";
const DEFINITE = "A ! after a name hides that it may be undefined: give it a value where it is declared. For a promise's resolve, use Promise.withResolvers().";
const HIDDEN_TYPE_ERROR = "Comments that hide type errors are banned: fix the type, or decode the value with Effect's Schema.";
const HIDDEN_FINDING = "Comments that hide lint findings are banned: fix the code.";
const HIDDEN_FORMAT = "Comments that hide code from the formatter are banned: let it format the code.";

/** Every banned form, on the last line of `code` unless `line` says otherwise. */
const BANNED: ReadonlyArray<{ readonly form: string; readonly code: string; readonly line: number; readonly refusal: string }> = [
  { form: "null", code: "export const a = null;", line: 1, refusal: NULL },
  { form: "null-in-object", code: "export const a = { value: null };", line: 1, refusal: NULL },
  { form: "null-in-array", code: "export const a = [null];", line: 1, refusal: NULL },
  { form: "null-in-type", code: "export type A = string | null;", line: 1, refusal: "null is banned in types: use Option.Option<T>." },
  { form: "undefined", code: "export const a = undefined;", line: 1, refusal: UNDEFINED },
  { form: "undefined-in-object", code: "export const a = { value: undefined };", line: 1, refusal: UNDEFINED },
  { form: "undefined-in-type", code: "export type A = string | undefined;", line: 1, refusal: "undefined is banned in types: use Option.Option<T>." },
  {
    form: "void-0",
    code: "export const a = void 0;",
    line: 1,
    refusal: "void makes undefined: use Option.none() for no value, or Effect.asVoid to drop a result.",
  },
  { form: "optional-property", code: "export interface A {\n  readonly label?: string;\n}", line: 2, refusal: OPTIONAL_PROPERTY },
  { form: "optional-class-property", code: "export class A {\n  label?: string;\n}", line: 2, refusal: OPTIONAL_PROPERTY },
  {
    form: "optional-method",
    code: "export interface A {\n  run?(): void;\n}",
    line: 2,
    refusal: "Optional methods are banned: make it a required property, with type Option.Option<T>.",
  },
  { form: "optional-tuple-member", code: "export type A = readonly [string, string?];", line: 1, refusal: OPTIONAL_TUPLE_MEMBER },
  { form: "optional-named-tuple-member", code: "export type A = readonly [first: string, second?: string];", line: 1, refusal: OPTIONAL_TUPLE_MEMBER },
  {
    form: "optional-mapped-type",
    code: `export type A = { [K in "a" | "b"]?: string };`,
    line: 1,
    refusal: "Optional mapped types are banned: map each property to Option.Option<T>.",
  },
  {
    form: "optional-mapped-type-with-plus",
    code: `export type A = { [K in "a" | "b"]+?: string };`,
    line: 1,
    refusal: "Optional mapped types are banned: map each property to Option.Option<T>.",
  },
  {
    form: "rest-that-may-be-empty",
    code: "export const a = (...[label]: readonly [] | readonly [{ readonly b: string }]) => [label];",
    line: 1,
    refusal: MAYBE_EMPTY_REST,
  },
  { form: "rest-that-may-be-empty-mutable", code: "export const a = (...labels: [] | [string]) => labels;", line: 1, refusal: MAYBE_EMPTY_REST },
  { form: "empty-object-type", code: "export const a = (value: {}) => [value];", line: 1, refusal: EMPTY_OBJECT },
  {
    form: "empty-object-in-a-variant",
    code: `import type { Data } from "effect";\nexport type A = Data.TaggedEnum<{ readonly B: { readonly c: {} } }>;`,
    line: 2,
    refusal: EMPTY_OBJECT,
  },
  { form: "empty-interface", code: "export interface A {}", line: 1, refusal: "@typescript-eslint/no-empty-object-type" },
  { form: "any-assigned", code: `export const a: string = JSON.parse("1");`, line: 1, refusal: "@typescript-eslint/no-unsafe-assignment" },
  { form: "any-argument", code: `export const a = [encodeURI(JSON.parse("1"))];`, line: 1, refusal: "@typescript-eslint/no-unsafe-argument" },
  { form: "any-property", code: `export const a = [JSON.parse("1").name] as const;`, line: 1, refusal: "@typescript-eslint/no-unsafe-member-access" },
  { form: "any-call", code: `export const a = [JSON.parse("1")()] as const;`, line: 1, refusal: "@typescript-eslint/no-unsafe-call" },
  {
    form: "partial",
    code: "export type A = Partial<{ readonly a: string }>;",
    line: 1,
    refusal: "Partial makes every property optional: declare each property as Option.Option<T>.",
  },
  { form: "optional-parameter", code: "export const a = (label?: string) => label;", line: 1, refusal: OPTIONAL_PARAMETER },
  { form: "optional-function-parameter", code: "export function a(label?: string) {\n  return label;\n}", line: 1, refusal: OPTIONAL_PARAMETER },
  { form: "optional-constructor-property", code: "export class A {\n  constructor(readonly label?: string) {}\n}", line: 2, refusal: OPTIONAL_PARAMETER },
  { form: "optional-chaining", code: "export const a = process?.pid;", line: 1, refusal: "?. is banned: use Option.map or Option.flatMap." },
  { form: "nullish-coalescing", code: `export const a = process.env["A"] ?? "none";`, line: 1, refusal: "?? is banned: use Option.getOrElse." },
  {
    form: "nullish-assignment",
    code: `let a = process.env["A"];\na ??= "none";\nexport const b = a;`,
    line: 2,
    refusal: "??= is banned: use Option.getOrElse.",
  },
  {
    form: "non-null-assertion",
    code: `export const a = process.env["A"]!;`,
    line: 1,
    refusal: "! is banned: use Option.fromNullishOr(value) and say what happens for none with Option.match.",
  },
  { form: "definite-variable", code: 'let a!: string;\nexport const b = () => [a];\na = "set later";', line: 1, refusal: DEFINITE },
  { form: "definite-class-property", code: "export class A {\n  label!: string;\n}", line: 2, refusal: DEFINITE },
  { form: "compare-null", code: `export const a = process.env["A"] === null;`, line: 1, refusal: NULL },
  { form: "compare-undefined", code: `export const a = process.env["A"] !== undefined;`, line: 1, refusal: UNDEFINED },
  { form: "compare-typeof", code: `export const a = typeof process.env["A"] === "undefined";`, line: 1, refusal: COMPARISON },
  { form: "compare-typeof-reversed", code: `export const a = "undefined" === typeof process.env["A"];`, line: 1, refusal: COMPARISON },
  { form: "cast", code: "export const a = process.pid as number;", line: 1, refusal: CAST },
  { form: "cast-through-unknown", code: "export const a = process.pid as unknown as string;", line: 1, refusal: CAST },
  { form: "angle-bracket-cast", code: "export const a = <number>process.pid;", line: 1, refusal: CAST },
  { form: "ts-ignore", code: "// @ts-ignore\nexport const a: string = 1;", line: 1, refusal: HIDDEN_TYPE_ERROR },
  { form: "ts-ignore-in-block-comment", code: "/* why\n   @ts-ignore */\nexport const a: string = 1;", line: 1, refusal: HIDDEN_TYPE_ERROR },
  { form: "ts-expect-error", code: "// @ts-expect-error with a reason\nexport const a: string = 1;", line: 1, refusal: HIDDEN_TYPE_ERROR },
  { form: "ts-nocheck", code: "// @ts-nocheck\nexport const a: string = 1;", line: 1, refusal: HIDDEN_TYPE_ERROR },
  { form: "eslint-disable", code: "/* eslint-disable */\nexport const a = null;", line: 1, refusal: HIDDEN_FINDING },
  { form: "null-under-eslint-disable", code: "/* eslint-disable */\nexport const a = null;", line: 2, refusal: NULL },
  { form: "eslint-disable-next-line", code: "// eslint-disable-next-line\nexport const a = null;", line: 1, refusal: HIDDEN_FINDING },
  { form: "null-under-eslint-disable-next-line", code: "// eslint-disable-next-line\nexport const a = null;", line: 2, refusal: NULL },
  { form: "null-beside-eslint-disable-line", code: "export const a = null; // eslint-disable-line", line: 1, refusal: NULL },
  { form: "oxlint-disable-next-line", code: "// oxlint-disable-next-line\nexport const a = null;", line: 1, refusal: HIDDEN_FINDING },
  { form: "null-under-oxlint-disable-next-line", code: "// oxlint-disable-next-line\nexport const a = null;", line: 2, refusal: NULL },
  { form: "rule-setting-comment", code: `/* eslint no-restricted-syntax: "off" */\nexport const a = null;`, line: 1, refusal: HIDDEN_FINDING },
  { form: "null-under-rule-setting-comment", code: `/* eslint no-restricted-syntax: "off" */\nexport const a = null;`, line: 2, refusal: NULL },
  { form: "prettier-ignore", code: "// prettier-ignore\nexport const a   =   1;", line: 1, refusal: HIDDEN_FORMAT },
  { form: "a-default-rule", code: "debugger;\nexport const a = 1;", line: 1, refusal: "no-debugger" },
  { form: "a-default-rule-that-warns", code: "let a = 1;\nexport const b = a;", line: 1, refusal: "prefer-const" },
];

/** The findings at a line: each ends with "<severity>: <message>  <rule>" and, on the next line, "at <file>:<line>:<column>". */
const findingsAt = (output: string, place: string): ReadonlyArray<string> =>
  output.split(/\n(?=error: |warn: )/).filter((finding) => finding.split("\n").some((line) => line.trim().startsWith(`at ${place}:`)));

let maybeLintOutput = Option.none<string>();
testBuilt(
  "fails a package on every banned form in one run",
  () => {
    const { exitCode, output } = audit(makePackage(Object.fromEntries(BANNED.map(({ form, code }) => [`src/${form}.ts`, `${code}\n`]))));
    maybeLintOutput = Option.some(output);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("✗ bun lint failed: fix each finding above: it names the file, the line, the rule and what is wrong, and for a banned form");
    // Bun's own message for these says only that a value is any.
    expect(output).toContain("For a no-unsafe rule, the value is any: decode it with Effect's Schema, or declare its type where it comes from");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt.each([...BANNED])("names $form's file and line, its rule and what to use instead", ({ form, line, refusal }) => {
  expect(findingsAt(Option.getOrThrow(maybeLintOutput), `src/${form}.ts:${line}`).join("\n")).toContain(refusal);
});

testBuilt(
  "finds an ESLint file in a folder above that can be entered but not listed",
  () => {
    const withFile = makePackage({ "../eslint.config.js": "export default [];\n" });
    const withoutFile = makePackage({});
    const above = [dirname(withFile), dirname(withoutFile)];
    above.forEach((folder) => chmodSync(folder, 0o311));
    try {
      const refused = audit(withFile);
      expect(refused).toMatchObject({ exitCode: 1 });
      expect(refused.output).toContain("eslint.config.js: bun lint reads it from a folder above the package, so delete it");
      expect(audit(withoutFile)).toMatchObject({ exitCode: 0 });
    } finally {
      above.forEach((folder) => chmodSync(folder, 0o755));
    }
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "fails with the reason when it can't tell whether an ESLint file is in a folder above",
  () => {
    const dir = makePackage({});
    // A link to itself: looking it up fails, and not because nothing is there.
    symlinkSync("eslint.config.js", join(dirname(dir), "eslint.config.js"));
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(`✗ Can't tell whether ${join(realpathSync(dirname(dir)), "eslint.config.js")} is there, which bun lint would read: `);
    expect(output).toContain("ELOOP");
  },
  AUDIT_TIMEOUT_MS,
);

const FOLDERS = ["test", "scripts", "tools", ".github/actions/release", "test/fixture/src", "src/template/src", "src/fixtures/site/src"] as const;

testBuilt(
  "reads a package's tests, scripts, templates and fixtures as it reads its source",
  () => {
    const { exitCode, output } = audit(makePackage(Object.fromEntries(FOLDERS.map((folder) => [`${folder}/bad.ts`, "export const a = null\n"]))));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    for (const folder of FOLDERS) {
      expect(output).toContain(`at ${folder}/bad.ts:1:18`);
      expect(output).toContain(`\n${folder}/bad.ts\n`);
    }
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "fails a package whose one finding is a warning",
  () => {
    const { exitCode, output } = audit(makePackage({ "src/warned.ts": "let a = 1;\nexport const b = a;\n" }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("1 problem (0 errors, 1 warning)");
    expect(output).toContain("✗ bun lint failed");
  },
  AUDIT_TIMEOUT_MS,
);

const FROM_UNDEFINED = "This can be undefined: pass it to Option.fromUndefinedOr right here.  no-inferred-nullish";
const FROM_NULL = "This can be null: pass it to Option.fromNullOr right here.  no-inferred-nullish";
const FROM_NULLISH = "This can be null or undefined: pass it to Option.fromNullishOr right here.  no-inferred-nullish";

/** An installed library whose types say null and undefined, which is no code of the package's own. */
const THIRD_PARTY = {
  "node_modules/third-party/package.json": `{ "name": "third-party", "types": "index.d.ts" }`,
  "node_modules/third-party/index.d.ts": `export function findUser(id: string): { readonly name: string } | null;
export function readSetting(key: string): string | undefined;
export function readEither(key: string): string | null | undefined;
export function readLater(key: string): Promise<string | undefined>;
export function visit(each: (name: string) => string | undefined): string | undefined;
export function onEach(each: (name: string) => void): void;
export const settings: { readonly region?: string };
`,
};
const HEAD = `import { Effect, Option, pipe } from "effect";
import * as library from "third-party";
declare const names: ReadonlyArray<string>;
declare const ages: Map<string, number>;
declare const flag: boolean;
export const used = [Effect.void, Option.none(), pipe(1), library, names, ages, flag];
`;

/** Values that can be null or undefined with neither word written, each at the column its refusal points at on the last line. */
const INFERRED: ReadonlyArray<{ readonly form: string; readonly code: string; readonly columns: ReadonlyArray<number>; readonly refusal: string }> = [
  { form: "find", code: "export const a = names.find((name) => name.length > 3);", columns: [18], refusal: FROM_UNDEFINED },
  { form: "map-get", code: `export const a = ages.get("ann");`, columns: [18], refusal: FROM_UNDEFINED },
  { form: "index", code: "export const a = names[0];", columns: [18], refusal: FROM_UNDEFINED },
  { form: "library-null", code: `export const a = library.findUser("1");`, columns: [18], refusal: FROM_NULL },
  { form: "library-undefined", code: `export const a = library.readSetting("region");`, columns: [18], refusal: FROM_UNDEFINED },
  { form: "library-either", code: `export const a = library.readEither("region");`, columns: [18], refusal: FROM_NULLISH },
  { form: "optional-property-read", code: "export const a = library.settings.region;", columns: [18], refusal: FROM_UNDEFINED },
  { form: "awaited", code: `export const a = await library.readLater("region");`, columns: [18], refusal: FROM_UNDEFINED },
  {
    form: "yielded",
    code: 'export const a = Effect.gen(function* () {\n  return [yield* Effect.sync(() => ages.size), ages.get(yield* Effect.succeed("ann"))];\n});',
    columns: [48],
    refusal: FROM_UNDEFINED,
  },
  {
    form: "run-for-its-result",
    code: 'export const a = Effect.gen(function* () {\n  const b = [yield* Effect.sync(() => ages.get("ann"))];\n  return b;\n});',
    columns: [14, 39],
    refusal: FROM_UNDEFINED,
  },
  { form: "option-unwrapped", code: "export const a = Option.getOrUndefined(Option.some(1));", columns: [18], refusal: FROM_UNDEFINED },
  { form: "callback-result", code: "export const a = names.map((name) => ages.get(name));", columns: [38], refusal: FROM_UNDEFINED },
  { form: "returned", code: "export const a = names.map((name) => {\n  return ages.get(name);\n});", columns: [10], refusal: FROM_UNDEFINED },
  { form: "argument", code: `export const a = String(ages.get("ann"));`, columns: [25], refusal: FROM_UNDEFINED },
  { form: "second-argument", code: "export const a = Option.fromUndefinedOr(flag, names[0]);", columns: [47], refusal: FROM_UNDEFINED },
  { form: "template", code: "export const a = `${names[0]}`;", columns: [21], refusal: FROM_UNDEFINED },
  { form: "destructured", code: "const [a] = names;", columns: [8], refusal: FROM_UNDEFINED },
  { form: "destructured-property", code: "const { region } = library.settings;", columns: [9], refusal: FROM_UNDEFINED },
  { form: "piped-elsewhere", code: "export const a = pipe(names[0], (name) => [name]);", columns: [23, 44], refusal: FROM_UNDEFINED },
  { form: "name", code: "const [a] = names;\nexport const b = a;", columns: [18], refusal: FROM_UNDEFINED },
  { form: "shorthand", code: "const [a] = names;\nexport const b = { a };", columns: [20], refusal: FROM_UNDEFINED },
  { form: "typeof", code: `const [a] = names;\nexport const b = typeof a === "string";`, columns: [25], refusal: FROM_UNDEFINED },
  { form: "condition", code: `export const a = library.readSetting("region") ? 1 : 2;`, columns: [18], refusal: FROM_UNDEFINED },
  { form: "conditional-branch", code: "export const a = [flag ? names[0] : names[1]];", columns: [26, 37], refusal: FROM_UNDEFINED },
  {
    form: "another-function-of-that-name",
    code: "const fromUndefinedOr = (value: unknown) => value;\nexport const a = fromUndefinedOr(names[0]);",
    columns: [34],
    refusal: FROM_UNDEFINED,
  },
];

let maybeInferredOutput = Option.none<string>();
testBuilt(
  "fails a package on every value that can be null or undefined with neither word written, in source, tests and scripts alike",
  () => {
    const files = Object.fromEntries(
      INFERRED.map(({ form, code }, index) => [`${index % 3 === 0 ? "src" : index % 3 === 1 ? "test" : "scripts"}/${form}.ts`, `${HEAD}${code}\n`]),
    );
    const { exitCode, output } = audit(makePackage({ ...THIRD_PARTY, ...files }));
    maybeInferredOutput = Option.some(output);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("✗ type-aware rules failed: fix each finding above: it names the file, the line, the rule and what to use instead");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt.each([...INFERRED])("reports $form once at each place, naming the replacement", ({ form, code, columns, refusal }) => {
  const lastLine =
    HEAD.split("\n").length - 1 + code.split("\n").length - (form === "yielded" || form === "returned" ? 1 : form === "run-for-its-result" ? 2 : 0);
  const found = Option.getOrThrow(maybeInferredOutput)
    .split(/\n(?=error: )/)
    .filter((finding) => finding.includes("no-inferred-nullish") && finding.includes(`/${form}.ts:${lastLine}:`));
  expect(found.map((finding) => finding.replace(/^error: ([^\n]*)\n +at [^:]*:\d+:(\d+)[^]*$/, "$2 $1"))).toEqual(
    columns.map((column) => `${column} ${refusal}`),
  );
});

/** The same values made an Option where they are read, results nobody uses, and types that only look nullable. */
const NOT_REPORTED = `${HEAD}
export const converted = [
  Option.fromUndefinedOr(names.find((name) => name.length > 3)),
  Option.fromNullOr(library.findUser("1")),
  Option.fromNullishOr(library.readEither("region")),
  Option.fromUndefinedOr(flag ? names[0] : names[1]),
  pipe(names[0], Option.fromUndefinedOr),
  pipe(ages.get("ann"), Option.fromUndefinedOr, Option.getOrElse(Number)),
  pipe(
    Option.some("ann"),
    Option.flatMapNullishOr((name) => ages.get(name)),
  ),
  Option.flatMapNullishOr(Option.some("ann"), (name) => ages.get(name)),
  Option.liftNullishOr((name: string) => ages.get(name))("ann"),
];
export const later = async () => Option.fromUndefinedOr(await library.readLater("region"));

library.visit(() => "");
library.readSetting("region");
library.onEach((name) => library.readSetting(name));
export const clear = () => {
  ages.get("ann");
};
function* greet() {
  return yield* Effect.succeed("hello");
}
export const greeted = Effect.gen(() => greet());
export const ran = Effect.gen(function* () {
  yield* Effect.sync(() => ages.get("ann"));
  yield* Effect.try({ try: () => library.readSetting("region"), catch: String });
});
const { region: _region, ...others } = library.settings;
export const kept = [others, flag, (): void => {}, Option.some<boolean>(flag)];
`;

testBuilt(
  "reports no value that is made an Option where it is read, and no result nobody uses",
  () => {
    const { exitCode, output } = audit(makePackage({ ...THIRD_PARTY, "src/converted.ts": NOT_REPORTED }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("0 problem(s) in 3 files");
  },
  AUDIT_TIMEOUT_MS,
);

const KEEP_SET = "and it is passed on whole: keep those that are set with Record.getSomes(Record.map(object,";
const WHOLE_CASES = `${HEAD}
declare const rooms: { [name: string]: string | null };
declare const either: Record<string, string | null | undefined>;
declare const names2: { names: Record<string, string | undefined> };
export const copied = { ...process.env, CI: "1" };
export const given = Bun.spawnSync(["true"], { env: { ...process.env } });
export const property = [{ env: process.env }];
export const listed = JSON.stringify({ rooms });
export const both = [{ ...either }];
export const later = { ...names2.names };
export const element = [process.env];
export const arrow = () => process.env;
export function returned() {
  return process.env;
}
export const method = { read: () => (flag ? process.env : process.env) };
`;
/**
 * Objects whose own known properties can be undefined, which libraries take and give whole, a library's own options given
 * back to it, arrays, JSON, where null is data, and an object made of only what is set.
 */
const WHOLE_KEPT = `${HEAD}import { Record, type Schema } from "effect";
import * as ts from "typescript";

declare const key: JsonWebKey;
declare const options: ts.CompilerOptions;
declare const list: ReadonlyArray<string | undefined>;
declare const json: Schema.JsonObject;
export const environment = { ...Record.getSomes(Record.map(process.env, Option.fromUndefinedOr)), CI: "1" };
export const signing = JSON.stringify({ ...key, kid: "1" });
export const host = (): ts.System => ({ ...ts.sys, newLine: "" });
export const compiler = (): ts.CompilerOptions => ({ ...options, strict: true });
export const same = (): ts.CompilerOptions => options;
export const several: ReadonlyArray<ts.CompilerOptions> = [options];
export function given(): ts.CompilerOptions {
  return options;
}
export const keys = [Object.keys(process.env), Record.map(process.env, Option.fromUndefinedOr)];
export const all = [{ list }, { length: list.length, ages }, { ...json }, { json }];
`;

testBuilt(
  "reports an object passed on whole when a property under any name can be null or undefined, and no other object",
  () => {
    const { exitCode, output } = audit(makePackage({ ...THIRD_PARTY, "src/whole.ts": WHOLE_CASES, "src/kept.ts": WHOLE_KEPT }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    const found = [...output.matchAll(/^error: (Any property of this object .*)\n +at (.*)$/gm)].map(([finding]) => finding.replace(/\n +at /, " "));
    const expected = [
      { place: "11:28", can: "undefined", converter: "fromUndefinedOr" },
      { place: "12:58", can: "undefined", converter: "fromUndefinedOr" },
      { place: "13:33", can: "undefined", converter: "fromUndefinedOr" },
      { place: "14:40", can: "null", converter: "fromNullOr" },
      { place: "15:27", can: "null or undefined", converter: "fromNullishOr" },
      { place: "16:27", can: "undefined", converter: "fromUndefinedOr" },
      { place: "17:25", can: "undefined", converter: "fromUndefinedOr" },
      { place: "18:28", can: "undefined", converter: "fromUndefinedOr" },
      { place: "20:10", can: "undefined", converter: "fromUndefinedOr" },
      { place: "22:37", can: "undefined", converter: "fromUndefinedOr" },
    ];
    expect(found).toEqual(
      expected.map(
        ({ place, can, converter }) =>
          `error: Any property of this object can be ${can}, ${KEEP_SET} Option.${converter})).  no-nullable-object src/whole.ts:${place}`,
      ),
    );
  },
  AUDIT_TIMEOUT_MS,
);

const PREFIX_CASES = `import { Option } from "effect";
declare const maybeName: Option.Option<string>;
export const chosen = maybeName;
export const parameter = (label: Option.Option<string>) => [label];
const [first] = [Option.some("a")] as const;
const { region: renamed } = { region: maybeName };
export const last = [first, renamed];
`;
/** Names a schema, a manifest, a flag or an object sets, names that already start with maybe, and values that hold no Option. */
const PREFIX_KEPT = `import { Option } from "effect";
export interface Flags {
  readonly branch: Option.Option<string>;
}
export class Command {
  readonly choices = Option.some("a");
  constructor(readonly description: Option.Option<string>) {}
}
export const run = ({ branch }: Flags, maybeLabel: Option.Option<string>, _dropped: Option.Option<string>) => [branch, maybeLabel];
export const settings = { registry: Option.some("npm") };
export const findLabel = () => Option.some("a");
export const names = [Option.some("a")];
`;

testBuilt(
  "reports a variable or parameter that holds an Option without saying so, and no name something else sets",
  () => {
    const { exitCode, output } = audit(makePackage({ "src/chosen.ts": PREFIX_CASES, "src/kept.ts": PREFIX_KEPT }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("3 | export const chosen = maybeName;\n                 ^\nerror: This holds an Option");
    const found = [...output.matchAll(/^error: (This holds an Option: .*)\n +at (.*)$/gm)].map(([finding]) => finding.replace(/\n +at /, " "));
    const expected = [
      { place: "src/chosen.ts:3:14", name: "maybeChosen" },
      { place: "src/chosen.ts:4:27", name: "maybeLabel" },
      { place: "src/chosen.ts:5:8", name: "maybeFirst" },
      { place: "src/chosen.ts:6:17", name: "maybeRenamed" },
    ];
    expect(found).toEqual(expected.map(({ place, name }) => `error: This holds an Option: start its name with maybe, as in ${name}.  maybe-prefix ${place}`));
  },
  AUDIT_TIMEOUT_MS,
);

/** A fixture that is a package of its own and imports a library through another of its files. */
const NESTED = {
  "test/fixture/package.json": `{ "name": "fixture", "dependencies": { "third-party": "1.0.0" } }`,
  "test/fixture/src/library.ts": `export { readSetting } from "third-party";\n`,
  "test/fixture/src/index.ts": `import { readSetting } from "./library";\n\nexport const region = readSetting("region");\nexport const size = [region.length];\nexport const first = [["a"][0]];\n`,
};
const LEFT_OUT = "The rules that need types leave out";

testBuilt(
  "leaves a fixture whose dependencies aren't installed out of the rules that need types, says so, and still lints and formats it",
  () => {
    const clean = audit(makePackage(NESTED));
    expect(clean).toMatchObject({ exitCode: 0 });
    expect(clean.output).toContain(`${LEFT_OUT} 2 of the 2 files in test/fixture: they import what isn't there (third-party)\n`);
    const refused = audit(makePackage({ ...NESTED, "test/fixture/src/bad.ts": `import "third-party";\nexport const a = null\n` }));
    expect(refused).toMatchObject({ exitCode: 1 });
    expect(refused.output).toContain("at test/fixture/src/bad.ts:2:18");
    expect(refused.output).toContain("\ntest/fixture/src/bad.ts\n");
  },
  AUDIT_TIMEOUT_MS,
);

/** A template: a package of its own whose tsconfig.json extends `extended`, with a finding that needs types and an import of what the package around it has. */
const templateExtending = (extended: string) => ({
  "test/template/package.json": `{ "name": "template", "dependencies": { "effect": "4.0.0", "third-party": "1.0.0" } }`,
  "test/template/tsconfig.json": JSON.stringify({ extends: extended }),
  "test/template/test/first.ts": "export const first = (names: ReadonlyArray<string>) => [names[0]];\n",
  "test/template/test/helper.ts": `import { Option, pipe } from "effect";\n\nexport const length = pipe(\n  Option.some("a"),\n  Option.map((name) => name.length),\n  Option.getOrElse(() => 0),\n);\n`,
});
/** The config a package publishes for others to extend, as an install of it would leave it. */
const INSTALLED_CONFIG = {
  "node_modules/third-party/package.json": `{ "name": "third-party" }`,
  "node_modules/third-party/tsconfig.package.json": JSON.stringify({
    compilerOptions: { noEmit: true, types: [], target: "esnext", lib: ["esnext"], strict: true, skipLibCheck: true, module: "preserve" },
  }),
};
const FROM_PACKAGE = "third-party/tsconfig.package.json";

testBuilt.each([
  { way: "itself", files: templateExtending(FROM_PACKAGE) },
  {
    way: "through one beside it",
    files: {
      ...templateExtending("./base"),
      "test/template/base.json": JSON.stringify({ extends: ["./more.json", FROM_PACKAGE] }),
      "test/template/more.json": "{}",
    },
  },
])(
  "leaves a template out of the rules that need types when its tsconfig.json extends a package that isn't installed, $way, and says so",
  ({ files }) => {
    const { exitCode, output } = audit(makePackage(files));
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain(`${LEFT_OUT} 2 of the 2 files in test/template: their tsconfig.json extends what isn't there (third-party)\n`);
    expect(output).toContain("2 TypeScript file(s) can't be type-checked, as the dependencies of test/template aren't installed");
    const refused = audit(makePackage({ ...files, "test/template/bad.ts": "export const a = null\n" }));
    expect(refused).toMatchObject({ exitCode: 1 });
    expect(refused.output).toContain("at test/template/bad.ts:1:18");
    expect(refused.output).toContain("✗ bun fmt failed");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "says both reasons for a template that imports what isn't there and extends it",
  () => {
    const { exitCode, output } = audit(makePackage({ ...templateExtending(FROM_PACKAGE), "test/template/src/index.ts": `import "third-party";\n` }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain(`${LEFT_OUT} 1 of the 3 files in test/template: they import what isn't there (third-party)\n`);
    expect(output).toContain(`${LEFT_OUT} 2 of the 3 files in test/template: their tsconfig.json extends what isn't there (third-party)\n`);
    expect(output).toContain("3 TypeScript file(s) can't be type-checked, as the dependencies of test/template aren't installed");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "checks the types of a template once the package its tsconfig.json extends is installed",
  () => {
    const { exitCode, output } = audit(makePackage({ ...templateExtending(FROM_PACKAGE), ...INSTALLED_CONFIG }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).not.toContain(LEFT_OUT);
    expect(findingsAt(output, "test/template/test/first.ts:1").join()).toContain(FROM_UNDEFINED);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt.each([
  { mistake: "a path that isn't there", files: templateExtending("./gone.json"), says: "/test/template/gone.json'" },
  {
    mistake: "a package its package.json doesn't declare",
    files: templateExtending("undeclared/tsconfig.json"),
    says: "File 'undeclared/tsconfig.json' not found",
  },
  {
    mistake: "a file that an installed package doesn't have",
    files: { ...templateExtending("third-party/gone.json"), ...INSTALLED_CONFIG },
    says: "File 'third-party/gone.json' not found",
  },
])(
  "fails on a template whose tsconfig.json extends $mistake, and leaves nothing out",
  ({ files, says }) => {
    const { exitCode, output } = audit(makePackage(files));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).not.toContain(LEFT_OUT);
    expect(output).toContain(says);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "leaves out none of a package's own source for what a tsconfig.json extends, its own or one put beside the source",
  () => {
    const first = { "src/first.ts": "export const first = (names: ReadonlyArray<string>) => [names[0]];\n" };
    const reading = (tsconfig: object) => ({ ...first, "tsconfig.json": JSON.stringify({ ...tsconfig, include: ["src"] }) });
    const compilerOptions = { noEmit: true, types: ["bun"], target: "esnext", lib: ["esnext"], skipLibCheck: true, module: "preserve" };
    const beside = audit(
      makePackage({
        ...reading({ compilerOptions }),
        "src/package.json": `{ "name": "hidden", "dependencies": { "third-party": "1.0.0" } }`,
        "src/tsconfig.json": JSON.stringify({ extends: FROM_PACKAGE }),
      }),
    );
    expect(beside).toMatchObject({ exitCode: 1 });
    expect(beside.output).not.toContain(LEFT_OUT);
    expect(findingsAt(beside.output, "src/first.ts:1").join()).toContain(FROM_UNDEFINED);

    const manifest = JSON.stringify({ ...MANIFEST, dependencies: { "third-party": "1.0.0" } });
    // A fixture without a tsconfig.json of its own is checked with the package's.
    const fixture = { "test/fixture/package.json": manifest, "test/fixture/first.ts": first["src/first.ts"] };
    const own = audit(makePackage({ ...reading({ extends: FROM_PACKAGE, compilerOptions }), ...fixture, "package.json": manifest }));
    expect(own).toMatchObject({ exitCode: 1 });
    expect(own.output).not.toContain(LEFT_OUT);
    expect(own.output).toContain(`File '${FROM_PACKAGE}' not found`);
    expect(own.output).toContain("✗ tsc exited");
    expect(findingsAt(own.output, "src/first.ts:1").join()).toContain(FROM_UNDEFINED);
    expect(findingsAt(own.output, "test/fixture/first.ts:1").join()).toContain(FROM_UNDEFINED);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "fails, naming the file and what is wrong in it, when a fixture's file can't be read as code",
  () => {
    const { exitCode, output } = audit(makePackage({ ...NESTED, "test/fixture/src/broken.ts": "const = 1;\n" }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toMatch(/✗ .*test\/fixture\/src\/broken\.ts can't be parsed: Expected identifier but found "="/);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "lints and formats a package whose every file has types that can't be known, without the rules that need them",
  () => {
    const manifest = JSON.stringify({ ...MANIFEST, dependencies: { "third-party": "1.0.0" } });
    const only = `import "third-party";\nexport const parsed: string = JSON.parse("1");\n`;
    const dir = makePackage({ "lib/package.json": manifest, "lib/index.ts": only });
    for (const file of ["src/greeting.ts", "src/greeting.test.ts"]) unlinkSync(join(dir, file));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, types: [] }, files: ["lib/index.ts"] }));
    const { output } = audit(dir);
    expect(output).toContain(`${LEFT_OUT} 1 of the 1 files in lib`);
    expect(output).toContain("No problems in 1 file");
    expect(output).not.toContain("✗ bun lint failed");
    expect(output).toContain("Nothing for these rules to check: no TypeScript file whose types are known");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt.each([{ where: "test/fixture/node_modules" }, { where: "node_modules" }])(
  "checks the types of a fixture whose dependencies are in $where",
  ({ where }) => {
    const library = Object.fromEntries(Object.entries(THIRD_PARTY).map(([path, text]) => [path.replace("node_modules", where), text]));
    const { exitCode, output } = audit(makePackage({ ...NESTED, ...library }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).not.toContain(LEFT_OUT);
    expect(findingsAt(output, "test/fixture/src/index.ts:3").join()).toContain(FROM_UNDEFINED);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "leaves out no source that can run, whatever package.json is put in its folder",
  () => {
    const names = `declare const names: ReadonlyArray<string>;\nexport const first = [names[0]];\n`;
    const { exitCode, output } = audit(
      makePackage({
        "src/package.json": `{ "name": "hidden", "dependencies": { "missing": "1.0.0" } }`,
        "src/broken.ts": `import "missing";\nimport "./runs";\n`,
        "src/runs.ts": names,
        "src/types.ts": `import type { Missing } from "missing";\n${names}export type Used = Missing;\n`,
        "src/erased.ts": `import { Missing } from "missing";\n${names}export type Used = Missing;\n`,
        "src/later.ts": `export const load = () => import("missing");\n${names}`,
      }),
    );
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(`${LEFT_OUT} 1 of the 7 files in src: they import what isn't there (missing)\n`);
    for (const place of ["src/runs.ts:2", "src/types.ts:3", "src/erased.ts:3", "src/later.ts:3"])
      expect(findingsAt(output, place).join()).toContain(FROM_UNDEFINED);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "finds them in a package whose tsconfig.json leaves null out of every type and lists none of the files",
  () => {
    const { exitCode, output } = audit(
      makePackage({
        "tsconfig.json": JSON.stringify({
          compilerOptions: { noEmit: true, types: ["bun"], strict: false, skipLibCheck: true, module: "preserve" },
          files: ["src/greeting.ts"],
        }),
        "scripts/first.ts": "export const first = (names: ReadonlyArray<string>) => [names[0], names.find((name) => name.length > 3)];\n",
      }),
    );
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(findingsAt(output, "scripts/first.ts:1")).toHaveLength(2);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "finds tsc, the settings and TypeScript 7.1 for a package that Bun's isolated install gives this library through another abstract",
  () => {
    expect(audit(makeIsolatedPackage({}))).toMatchObject({ exitCode: 0 });
    const refused = audit(makeIsolatedPackage({ ...THIRD_PARTY, "src/first.ts": `${HEAD}export const a = names[0];\n` }));
    expect(refused).toMatchObject({ exitCode: 1 });
    expect(refused.output).toContain(`Type-checking with ${join(realpathSync(isolated), "typescript", "bin", "tsc")} --noEmit`);
    expect(refused.output).toContain(FROM_UNDEFINED);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "says to follow links when the shared tsconfig.json meets Bun's isolated install, and passes once the package does",
  () => {
    const extending = (compilerOptions: Readonly<Record<string, boolean>>) => ({
      "tsconfig.json": JSON.stringify({ extends: `${LIBRARY}/tsconfig.json`, compilerOptions }),
    });
    const { exitCode, output } = audit(makeIsolatedPackage(extending({})));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(`Turn that on in tsconfig.json: "compilerOptions": { "preserveSymlinks": false }`);
    // Without its types, bun:test alone gave several no-unsafe findings in every test file.
    expect(output).toContain(`${LEFT_OUT} every file: no dependency has types until tsconfig.json says "preserveSymlinks": false`);
    expect(output).toContain("No problems in 2 files");
    expect(output).toContain("Nothing for these rules to check");
    expect(output.split("\n").filter((line) => line.startsWith("✗ "))).toHaveLength(1);
    const banned = audit(makeIsolatedPackage({ ...extending({}), "src/bad.ts": "export const a = null\n" }));
    expect(banned.output).toContain(NULL);
    expect(banned.output).toContain("✗ bun fmt failed");
    expect(audit(makeIsolatedPackage(extending({ preserveSymlinks: false })))).toMatchObject({ exitCode: 0 });
    expect(audit(makePackage(extending({})))).toMatchObject({ exitCode: 0 });
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "checks the types of a package that extends the tsconfig.json its abstract publishes, where this library's own can't be reached",
  () => {
    // The abstract in the store, with this library beside it. The package has a link to the abstract alone.
    const store = join(dirname(isolated), "..", "jive-abstract-sample@1.0.0", "node_modules");
    mkdirSync(join(store, "jive-abstract-sample"), { recursive: true });
    writeFileSync(join(store, "jive-abstract-sample", "package.json"), "{}");
    writeFileSync(join(store, "jive-abstract-sample", "tsconfig.json"), `{ "extends": "${LIBRARY}/tsconfig.json" }`);
    symlinkSync(join(isolated, LIBRARY), join(store, LIBRARY));
    const extending = (extended: string) => {
      const dir = makeIsolatedPackage({
        "tsconfig.json": JSON.stringify({ extends: `${extended}/tsconfig.json`, compilerOptions: { preserveSymlinks: false } }),
        "src/first.ts": "export const first = (names: ReadonlyArray<string>): string => names[0];\n",
      });
      unlinkSync(join(dir, "node_modules", LIBRARY));
      symlinkSync(join(store, "jive-abstract-sample"), join(dir, "node_modules", "jive-abstract-sample"));
      return audit(dir).output;
    };
    expect(extending(LIBRARY)).toContain(`error TS6053: File '${LIBRARY}/tsconfig.json' not found`);
    const reached = extending("jive-abstract-sample");
    expect(reached).not.toContain("TS6053");
    // noUncheckedIndexedAccess is this library's setting, and only the type check reads the package's own.
    expect(reached).toContain("src/first.ts(1,64): error TS2322");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "leaves plain JavaScript without a tsconfig.json out of the rules that need types, says so, and checks TypeScript beside it",
  () => {
    const page = 'document.title = "Home";\nexport const twice = (value) => value.count * 2;\n';
    const without = (files: Readonly<Record<string, string>>) => {
      const dir = makePackage({ "src/page.js": page, ...files });
      for (const file of ["tsconfig.json", "src/greeting.ts", "src/greeting.test.ts"]) unlinkSync(join(dir, file));
      expect(run({ cmd: ["git", "add", "--all"], cwd: dir })).toMatchObject({ exitCode: 0 });
      return audit(dir);
    };
    const plain = without({});
    expect(plain).toMatchObject({ exitCode: 0 });
    expect(plain.output).toContain(`${LEFT_OUT} 1 JavaScript file(s): no tsconfig.json says what types they can use`);
    expect(without({ "src/page.js": `${page}export const a = null;\n` }).output).toContain(NULL);

    const beside = without({ "src/parsed.ts": 'export const parsed: string = JSON.parse("1");\n' });
    expect(beside).toMatchObject({ exitCode: 1 });
    expect(findingsAt(beside.output, "src/parsed.ts:1").join()).toContain("no-unsafe-assignment");
    expect(beside.output).toContain("✗ tsc exited");
    expect(beside.output).toContain("no tsconfig.json is above src/parsed.ts, so its types can't be checked");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "says where to find a type that can't be resolved",
  () => {
    const { exitCode, output } = audit(makePackage({ "src/page.ts": 'document.title = "Home";\n' }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(
      "Where the type can't be resolved, nothing declares it: install the package that does, or add its library, such as DOM, to lib in tsconfig.json",
    );
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "fails, saying what is missing, when TypeScript 7.1 is not installed, and still runs the other checks",
  () => {
    const dir = makePackage({});
    const api = join(installed, "typescript7");
    unlinkSync(api);
    try {
      const { exitCode, output } = audit(dir);
      expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
      expect(output).toContain(
        `✗ type-aware rules failed: TypeScript 7.1's compiler, @typescript/typescript-${process.platform}-${process.arch}, is not installed with ${LIBRARY}, in `,
      );
    } finally {
      symlinkSync(join(root, "node_modules", "typescript7"), api);
    }
  },
  AUDIT_TIMEOUT_MS,
);

test("prints a finding as bun lint does, and annotates it for GitHub Actions", () => {
  const finding = { rule: "no-inferred-nullish", path: "src/a.ts", line: 12, column: 5, lineText: "let b = names[0];", message: "This can be undefined." };
  const printed = "12 | let b = names[0];\n         ^\nerror: This can be undefined.  no-inferred-nullish\n    at src/a.ts:12:5\n";
  expect(printFinding(finding, { annotated: false })).toBe(printed);
  expect(printFinding(finding, { annotated: true })).toBe(`${printed}::error file=src/a.ts,line=12,col=5,title=no-inferred-nullish::This can be undefined.\n`);
});

testBuilt(
  "fails an unformatted package, naming the file and a command that formats it",
  () => {
    const dir = makePackage({ "src/unformatted.ts": "export const a = 'single'\n", "convex/_generated/server.js": "export const a = 'generated'\n" });
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("\nsrc/unformatted.ts\n");
    expect(output).toContain("No problems in 3 files");
    const command = Option.getOrThrow(Arr.findFirst(output.split("\n"), (line) => line.trim().startsWith("bun --config=")));
    expect(run({ cmd: ["sh", "-c", command], cwd: dir })).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(dir, "src", "unformatted.ts"), "utf8")).toBe(`export const a = "single";\n`);
    expect(readFileSync(join(dir, "convex", "_generated", "server.js"), "utf8")).toBe("export const a = 'generated'\n");
    expect(audit(dir)).toMatchObject({ exitCode: 0 });
  },
  AUDIT_TIMEOUT_MS,
);

/** A file of one line, before the format check and as `bun fmt` lays it out. */
interface Reformatted {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** Git's abbreviated id of a file's contents, as the index line of a patch names it. */
const blobId = (text: string): string =>
  new Bun.CryptoHasher("sha1")
    .update(`blob ${new TextEncoder().encode(text).length}\0${text}`)
    .digest("hex")
    .slice(0, 7);

/** The part of a patch for one such file, as git writes it: a name with a space ends its --- and +++ lines with a tab. */
const filePatch = ({ path, before, after }: Reformatted): string => {
  const end = path.includes(" ") ? "\t" : "";
  const removed = before.endsWith("\n") ? [`-${before.slice(0, -1)}`] : [`-${before}`, "\\ No newline at end of file"];
  return [
    `diff --git a/${path} b/${path}`,
    `index ${blobId(before)}..${blobId(after)} 100644`,
    `--- a/${path}${end}`,
    `+++ b/${path}${end}`,
    "@@ -1 +1 @@",
    ...removed,
    `+${after.slice(0, -1)}`,
    "",
  ].join("\n");
};

/** The same package in a folder of a git repository, as a package of a workspace can be, rather than at its top. */
function makeNestedPackage(files: Readonly<Record<string, string>>): string {
  const dir = makePackage(files);
  rmSync(join(dir, ".git"), { recursive: true });
  expect(run({ cmd: ["git", "init", "--quiet"], cwd: dirname(dir) })).toMatchObject({ exitCode: 0 });
  expect(run({ cmd: ["git", "add", basename(dir)], cwd: dirname(dir) })).toMatchObject({ exitCode: 0 });
  return dir;
}

const REFORMATTED: ReadonlyArray<{
  readonly layout: string;
  readonly make: (files: Readonly<Record<string, string>>) => string;
  /** The package's folder from the top of the repository, which starts every path of the patch. */
  readonly prefix: string;
  readonly files: ReadonlyArray<Reformatted>;
}> = [
  {
    layout: "one file",
    make: makePackage,
    prefix: "",
    files: [{ path: "src/single.ts", before: "export const single = 'single'\n", after: `export const single = "single";\n` }],
  },
  {
    layout: "several files",
    make: makePackage,
    prefix: "",
    files: [
      { path: "src/one.ts", before: "export const one = 'one'\n", after: `export const one = "one";\n` },
      { path: "test/two.ts", before: "export const two = [ 1,2 ]\n", after: "export const two = [1, 2];\n" },
    ],
  },
  {
    layout: "a file whose name has a space",
    make: makePackage,
    prefix: "",
    files: [{ path: "src/my file.ts", before: "export const spaced = 'spaced'\n", after: `export const spaced = "spaced";\n` }],
  },
  {
    layout: "a file whose name starts with a dash",
    make: makePackage,
    prefix: "",
    // At the package's root, so that its argument begins with the dash.
    files: [{ path: "-dashed.ts", before: "export const dashed = 'dashed'\n", after: `export const dashed = "dashed";\n` }],
  },
  {
    layout: "a file without a final newline",
    make: makePackage,
    prefix: "",
    files: [{ path: "src/unended.ts", before: `export const unended = "unended";`, after: `export const unended = "unended";\n` }],
  },
  {
    layout: "a package in a folder of its repository",
    make: makeNestedPackage,
    prefix: "consumer/",
    files: [{ path: "src/nested.ts", before: "export const nested = 'nested'\n", after: `export const nested = "nested";\n` }],
  },
];

testBuilt.each([...REFORMATTED])(
  "prints the change bun fmt wants in $layout as a patch that git apply takes in the package's folder, and changes no file itself",
  ({ make, prefix, files }) => {
    const dir = make(Object.fromEntries(files.map(({ path, before }) => [path, before])));
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(`\n${CHANGE_HEADER}\n`);
    expect(output).toContain("✗ bun fmt failed: the files listed above aren't formatted: apply the patch above, or format them with:\n    bun --config=");
    // The patch is the whole of what is printed between the line above it and the failures.
    const printed = Option.getOrThrow(Arr.last(output.split(`\n${CHANGE_HEADER}\n`)))
      .split("\n✗ ", 1)
      .join("");
    const patch = `${printed}\n`;
    expect(patch).toBe(files.map((file) => filePatch({ ...file, path: `${prefix}${file.path}` })).join(""));
    for (const { path, before } of files) expect(readFileSync(join(dir, path), "utf8")).toBe(before);
    expect(readdirSync(scratch).filter((name) => name.startsWith("jive-fmt-"))).toEqual([]);

    const patchFile = join(dirname(dir), "format.patch");
    writeFileSync(patchFile, patch);
    expect(run({ cmd: ["git", "apply", patchFile], cwd: dir })).toMatchObject({ exitCode: 0 });
    for (const { path, after } of files) expect(readFileSync(join(dir, path), "utf8")).toBe(after);
    expect(audit(dir)).toMatchObject({ exitCode: 0 });
  },
  AUDIT_TIMEOUT_MS * 2,
);

testBuilt(
  "says that bun fmt couldn't finish, and shows no change, when a file can't be read as code",
  () => {
    const dir = makePackage({ "src/broken.ts": "export const = 1\n", "src/unformatted.ts": "export const a = 'single'\n" });
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain("\n✗ bun fmt failed: it exited 2 before finishing\n");
    expect(output).not.toContain(CHANGE_HEADER);
    expect(output).not.toContain("diff --git");
    expect(readFileSync(join(dir, "src", "unformatted.ts"), "utf8")).toBe("export const a = 'single'\n");
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt.each([
  { layout: "an install", make: makePackage },
  { layout: "an isolated install that gets this library through another abstract", make: makeIsolatedPackage },
])(
  "names a command that finds alone what a type-aware rule found, in $layout",
  ({ make }) => {
    const dir = make({ "src/ages.ts": 'const ages = new Map([["ann", 41]]);\nexport const listed = [ages.get("ann")];\n' });
    const { exitCode, output } = audit(dir);
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    const command = Option.getOrThrow(Arr.last(output.split("Lint again, without the rest of the audit: ")))
      .split("\n", 1)
      .join("");
    const again = run({ cmd: ["sh", "-c", command], cwd: dir });
    expect(again).toMatchObject({ exitCode: 1 });
    expect(findingsAt(again.output, "src/ages.ts:2").map((finding) => finding.split("\n", 2))).toEqual([
      ["error: This can be undefined: pass it to Option.fromUndefinedOr right here.  no-inferred-nullish", "    at src/ages.ts:2:24"],
    ]);
    writeFileSync(join(dir, "src", "ages.ts"), CLEAN);
    expect(run({ cmd: ["sh", "-c", command], cwd: dir })).toMatchObject({ exitCode: 0 });
  },
  AUDIT_TIMEOUT_MS,
);

/**
 * Code whose strings, keys, imports and comments hold what the formatter can rewrite, laid out as it lays code out. The
 * templates are in each language it knows, by each way it finds one.
 */
const NOT_LAYOUT = `import { b, a } from "./z";
import data from "./data.json" with { "type": "json" };

/**
 * adds two numbers
 * @returns {number} the sum
 * @param {number} a first
 */
export const add = [a, b, data];
export const keys = { "quoted": 1, "with-dash": 2, bare: 3 };
export const graphqlTag = graphql\`query{user{name}}\`;
export const gqlTag = gql\`query{user{name}}\`;
export const graphqlCall = graphql(schema, \`query{user{name}}\`);
export const graphqlComment = /* GraphQL */ \`query{user{name}}\`;
export const cssTag = css\`a{color:red}\`;
export const styledTag = styled.a\`color:red;top:0\`;
export const styledCall = styled(Link)\`color:red;top:0\`;
export const cssProperty = <a css={\`color:red;top:0\`} />;
export const styleElement = <style jsx>{\`a{color:red}\`}</style>;
export const htmlTag = html\`<p><b>x</b></p><p>y</p>\`;
export const htmlComment = /* HTML */ \`<p><b>x</b></p><p>y</p>\`;
export const markdownTag = markdown\`
  *  one
  *  two
\`;
export const mdTag = md\`
  *  one
  *  two
\`;

@Component({ template: \`<p><b>x</b></p><p>y</p>\`, styles: [\`a{color:red}\`] })
export class Page {}
`;

test("the shipped settings change a file's layout and leave its strings, keys, imports and comments as they are", () => {
  const file = join(mkdtempSync(join(tmpdir(), "not-layout-")), "sample.tsx");
  writeFileSync(file, `${NOT_LAYOUT}export const last   = [ 1,2 ]\n`);
  try {
    const formatted = run({
      cmd: [process.execPath, `--config=${join(root, "bunfig.toml")}`, "fmt", "--no-script", "--no-config", "--no-editorconfig"],
      cwd: dirname(file),
    });
    expect(formatted).toMatchObject({ exitCode: 0 });
    expect(readFileSync(file, "utf8")).toBe(`${NOT_LAYOUT}export const last = [1, 2];\n`);
  } finally {
    rmSync(dirname(file), { recursive: true });
  }
});

/** Text whose spaces the formatter would merge is on lines 1 to 4, and what only lays text out, or keeps every space, after it. */
const SPACED_TEXT = `export const between = <Text>a  b</Text>;
export const before = <Text>  a</Text>;
export const after = <Text>a  </Text>;
export const beside = <Text>a  <Bold>b</Bold></Text>;
export const kept = <Text>{"a  b"}</Text>;
export const single = <Text>a b</Text>;
export const laidOut = (
  <Text>
    a longer text
      <Bold>b</Bold>
  </Text>
);
`;

test("refuses repeated spaces in JSX text, which the formatter would merge, and no other text", () => {
  const file = join(mkdtempSync(join(tmpdir(), "spaced-text-")), "sample.tsx");
  writeFileSync(file, SPACED_TEXT);
  try {
    const { exitCode, output } = run({
      cmd: [process.execPath, `--config=${join(root, "bunfig.toml")}`, "lint", "--no-script", "--no-type-aware", "--all"],
      cwd: dirname(file),
    });
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    const lines = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((line) => output.includes(`sample.tsx:${line}:`));
    expect({ lines, output }).toMatchObject({ lines: [1, 2, 3, 4] });
    expect(output).toContain("The formatter merges repeated spaces in JSX text");
  } finally {
    rmSync(dirname(file), { recursive: true });
  }
});

const RULE_OFF = JSON.stringify({ rules: { "no-restricted-syntax": "off" } });
const DELETE_IT = "delete it";
const FROM_ABOVE = "bun lint reads it from a folder above the package, so delete it";
const SKIPPED = "git tracks it but bun lint skips it, so move or rename it, or take it out of .gitignore";

/** Each way a package could make the checks see less, as the files that do it and what the audit says about them. */
const WEAKENED: ReadonlyArray<{ readonly way: string; readonly files: Readonly<Record<string, string>>; readonly refusal: string }> = [
  { way: ".oxlintrc.json", files: { ".oxlintrc.json": `{ "ignorePatterns": ["src/**"] }` }, refusal: `.oxlintrc.json: ${DELETE_IT}` },
  { way: "oxlint.config.ts", files: { "oxlint.config.ts": `export default { ignorePatterns: ["src/**"] };\n` }, refusal: `oxlint.config.ts: ${DELETE_IT}` },
  { way: "eslint.config.js", files: { "eslint.config.js": `export default [${RULE_OFF}];\n` }, refusal: `eslint.config.js: ${DELETE_IT}` },
  {
    way: "eslint.config.mjs in a subfolder",
    files: { "src/eslint.config.mjs": `export default [${RULE_OFF}];\n` },
    refusal: `src/eslint.config.mjs: ${DELETE_IT}`,
  },
  { way: ".eslintrc.json", files: { ".eslintrc.json": RULE_OFF }, refusal: `.eslintrc.json: ${DELETE_IT}` },
  { way: ".eslintignore", files: { ".eslintignore": "src\n" }, refusal: `.eslintignore: ${DELETE_IT}` },
  {
    way: "an ESLint file in the folder above",
    files: { "../eslint.config.js": `export default [${RULE_OFF}];\n` },
    refusal: `eslint.config.js: ${FROM_ABOVE}`,
  },
  {
    way: "eslint-suppressions.json",
    files: { "eslint-suppressions.json": `{ "src/bad.ts": { "no-restricted-syntax": { "count": 1 } } }` },
    refusal: `eslint-suppressions.json: ${DELETE_IT}`,
  },
  { way: ".prettierrc", files: { ".prettierrc": `{ "requirePragma": true }` }, refusal: `.prettierrc: ${DELETE_IT}` },
  { way: "prettier.config.ts", files: { "prettier.config.ts": "export default { requirePragma: true };\n" }, refusal: `prettier.config.ts: ${DELETE_IT}` },
  { way: ".prettierignore", files: { ".prettierignore": "src\n" }, refusal: `.prettierignore: ${DELETE_IT}` },
  { way: ".oxfmtrc.json", files: { ".oxfmtrc.json": `{ "singleQuote": true }` }, refusal: `.oxfmtrc.json: ${DELETE_IT}` },
  {
    way: "its own bunfig.toml",
    files: { "bunfig.toml": `[lint]\nignorePatterns = ["src/"]\n\n[fmt]\nsingleQuote = true\n` },
    refusal: "bunfig.toml's [lint]: delete the section\n  bunfig.toml's [fmt]: delete the section",
  },
  {
    way: "package.json's eslintConfig",
    files: { "package.json": JSON.stringify({ ...MANIFEST, eslintConfig: { rules: {} } }) },
    refusal: `package.json's "eslintConfig": ${DELETE_IT}`,
  },
  {
    way: "package.json's prettier",
    files: { "package.json": JSON.stringify({ ...MANIFEST, prettier: { requirePragma: true } }) },
    refusal: `package.json's "prettier": ${DELETE_IT}`,
  },
  {
    way: "a patch of this library",
    files: { "package.json": JSON.stringify({ ...MANIFEST, patchedDependencies: { [`${LIBRARY}@1.0.0`]: "patches/library.patch" } }) },
    refusal: `package.json's patch of ${LIBRARY}@1.0.0: remove it from "patchedDependencies"`,
  },
  { way: "a tracked file .gitignore lists", files: { ".gitignore": "node_modules\nsrc/bad.ts\n" }, refusal: `src/bad.ts: ${SKIPPED}` },
  {
    way: "a tracked file in a node_modules folder",
    files: { "src/node_modules/hidden.ts": "export const a = null;\n" },
    refusal: `src/node_modules/hidden.ts: ${SKIPPED}`,
  },
  { way: "a file named as minified", files: { "src/hidden.min.js": "export const a = null;\n" }, refusal: `src/hidden.min.js: ${SKIPPED}` },
  {
    way: "a lint script of its own",
    files: { "package.json": JSON.stringify({ ...MANIFEST, scripts: { ...MANIFEST.scripts, lint: "true" } }) },
    refusal: NULL,
  },
  { way: "BUN_OPTIONS in .env", files: { ".env": "BUN_OPTIONS=--ignore-pattern=src/bad.ts\n" }, refusal: NULL },
];

testBuilt.each([...WEAKENED])(
  "fails a package that hides a null with $way",
  ({ files, refusal }) => {
    const { exitCode, output } = audit(makePackage({ "src/bad.ts": "export const a = null;\n", ...files }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(refusal);
  },
  AUDIT_TIMEOUT_MS,
);

testBuilt(
  "refuses a package's own settings and still reports what the checks find",
  () => {
    const { exitCode, output } = audit(makePackage({ ".prettierrc": "{}", "src/bad.ts": "export const a = null\n" }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
    expect(output).toContain(`.prettierrc: ${DELETE_IT}`);
    expect(output).toContain(NULL);
    expect(output).toContain("✗ bun fmt failed");
  },
  AUDIT_TIMEOUT_MS,
);

test("runs Bun's tools via bun on PATH, without BUN_BE_BUN, the pipeline's token, or BUN_OPTIONS", async () => {
  const spawned: Array<SpawnProcessInput> = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *getExecutablePath() {
      return process.execPath;
    },
    *findExecutable(command) {
      return command === "bun" ? Option.some("/usr/local/bin/bun") : Option.none();
    },
    *spawnProcess(input) {
      spawned.push(input);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const before = currentEnvironment();
  Object.assign(process.env, { GITHUB_TOKEN: "run-token", BUN_OPTIONS: "--quiet", KEPT: "kept" });
  try {
    await Effect.runPromise(
      pipe(effunct(runBunTool)({ tool: "lint", args: ["--all"], stdout: "inherit", stderr: "inherit", maybeCwd: Option.none() }), Effect.provide(osPlatform)),
    );
  } finally {
    for (const name of ["GITHUB_TOKEN", "BUN_OPTIONS", "KEPT"]) delete process.env[name];
    Object.assign(process.env, before);
  }
  expect(spawned.map(({ command, args }) => [command, ...args])).toEqual([["bun", `--config=${join(root, "bunfig.toml")}`, "lint", "--no-script", "--all"]]);
  const given = Option.getOrThrow(Option.flatMap(Arr.head(spawned), ({ maybeEnv }) => maybeEnv));
  expect(given).toMatchObject({ KEPT: "kept" });
  expect(Object.keys(given)).not.toContain("BUN_BE_BUN");
  expect(Object.keys(given)).not.toContain("GITHUB_TOKEN");
  expect(Object.keys(given)).not.toContain("BUN_OPTIONS");
});

test("fails with a clear error when bun is missing from PATH", async () => {
  const missingBun = OSPlatformImpl.mockLayer({
    *findExecutable() {
      return Option.none();
    },
  });
  const runResult = await Effect.runPromise(
    pipe(
      effunct(runBunTool)({ tool: "lint", args: [], stdout: "pipe", stderr: "inherit", maybeCwd: Option.none() }),
      Effect.result,
      Effect.provide(missingBun),
    ),
  );
  expect(runResult).toMatchObject({
    failure: 'Cannot run "bun lint": "bun" was not found on PATH. Install Bun 1.5.0 or later and ensure it is on PATH',
  });
  const ensureResult = await Effect.runPromise(pipe(effunct(ensureLintingBun)(), Effect.result, Effect.provide(missingBun)));
  expect(ensureResult).toMatchObject({
    failure: 'The audit lints and formats with Bun 1.5.0 or later, and "bun" was not found on PATH. Install Bun 1.5.0 or later and ensure it is on PATH',
  });
});

testBuilt(
  "accepts the shipped settings as a package's own, which this library's are, and refuses them with one word changed",
  () => {
    const shipped = readFileSync(join(root, "bunfig.toml"), "utf8");
    expect(audit(makePackage({ "bunfig.toml": shipped }))).toMatchObject({ exitCode: 0 });
    const changed = audit(makePackage({ "bunfig.toml": shipped.replace("maxWarnings = 0", "maxWarnings = 1") }));
    expect(changed).toMatchObject({ exitCode: 1 });
    expect(changed.output).toContain("bunfig.toml's [lint]: delete the section");
  },
  AUDIT_TIMEOUT_MS,
);

test("refuses to lint on a Bun without the linter's rules, naming the version it needs", () => {
  const checkVersion = (version: string) => Effect.runSync(Effect.result(effunct(requireLintingBun)(version)));
  expect(checkVersion("1.4.4")).toMatchObject({
    failure: 'The audit lints and formats with Bun 1.5.0 or later, and "bun" on PATH is 1.4.4. Upgrade Bun to 1.5.0 or later',
  });
  expect(["1.5.0", "1.5.1", "1.10.0", "2.0.0"].map((version) => Result.isSuccess(checkVersion(version)))).toEqual([true, true, true, true]);
});

test("the linter and the formatter leave out the same generated files", () => {
  const Ignored = Schema.Struct({ ignorePatterns: Schema.Array(Schema.String) });
  const { lint, fmt } = Schema.decodeUnknownSync(Schema.Struct({ lint: Ignored, fmt: Ignored }))(
    Bun.TOML.parse(readFileSync(join(root, "bunfig.toml"), "utf8")),
  );
  // The formatter's other patterns limit it to JavaScript and TypeScript.
  expect(fmt.ignorePatterns.filter((pattern) => pattern.startsWith("**/"))).toEqual([...lint.ignorePatterns]);
});
