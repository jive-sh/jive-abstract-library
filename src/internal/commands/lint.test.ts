import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { currentEnvironment } from "../modules/os-platform/environment";

const PACKAGE_ROOT = resolve(import.meta.dir, "../../..");
const TIMEOUT_MS = 60_000;

const packageDirs: string[] = [];
afterAll(() => packageDirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const TSCONFIG = {
  compilerOptions: { module: "preserve", moduleResolution: "bundler", noEmit: true, strict: true, skipLibCheck: true, types: ["bun"] },
};
/** A package that git tracks, with this package's own dependencies installed. */
function makePackage(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "lint-test-"));
  packageDirs.push(dir);
  symlinkSync(join(PACKAGE_ROOT, "node_modules"), join(dir, "node_modules"));
  for (const [path, text] of Object.entries({ ".gitignore": "node_modules\n", "tsconfig.json": JSON.stringify(TSCONFIG), ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  for (const args of [
    ["init", "--quiet"],
    ["add", "."],
  ])
    expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
  return dir;
}

function run(dir: string, command: ReadonlyArray<string>): { readonly exitCode: number; readonly output: string } {
  const { exitCode, stdout, stderr } = Bun.spawnSync([...command], { cwd: dir, env: currentEnvironment(), stdout: "pipe", stderr: "pipe" });
  return { exitCode, output: Bun.stripANSI(`${stdout.toString()}\n${stderr.toString()}`) };
}
const lint = (dir: string, ...words: ReadonlyArray<string>) => run(dir, ["bun", join(PACKAGE_ROOT, "src/entrypoints/jive-library.ts"), "lint", ...words]);
/** Bun's own linter with the settings this package ships, as its README once said to run it. */
const bunLint = (dir: string) => run(dir, ["bun", `--config=${join(PACKAGE_ROOT, "bunfig.toml")}`, "lint", "--no-script"]);

const CLEAN = "export const answer = 42;\n";
const UNLISTED = 'const ages = new Map([["ann", 41]]);\nexport const listed = [ages.get("ann")];\n';
const TYPED_ONLY = [
  { rule: "no-inferred-nullish", text: UNLISTED },
  { rule: "no-nullable-object", text: "export const environment = { ...process.env };\n" },
  { rule: "maybe-prefix", text: 'import { Option } from "effect";\n\nexport const age = Option.some(1);\n' },
  {
    rule: "no-effect-pipe-method",
    text: 'import { Effect } from "effect";\n\nexport const program = Effect.succeed(1).pipe(Effect.map((n) => n + 1));\n',
  },
];

describe("a package with only a finding of a type-aware rule", () => {
  test.each(TYPED_ONLY)(
    "fails, naming $rule, where bun lint alone is clean",
    ({ rule, text }) => {
      const dir = makePackage({ "src/index.ts": text });
      expect(bunLint(dir)).toMatchObject({ exitCode: 0 });
      const { exitCode, output } = lint(dir);
      expect({ exitCode, output }).toMatchObject({ exitCode: 1 });
      expect(output).toContain(`  ${rule}\n    at src/index.ts:`);
      expect(output).toContain("1 problem(s) in 1 files");
      expect(output).toContain("✗ type-aware rules failed");
      expect(output).not.toContain("Lint complete");
    },
    TIMEOUT_MS,
  );
});

test(
  "passes a clean package, saying what it ran and what only the audit does",
  () => {
    const { exitCode, output } = lint(makePackage({ "src/index.ts": CLEAN }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    for (const said of [
      "Running bun lint",
      "Running type-aware rules",
      "0 problem(s) in 1 files",
      "Nothing for the Convex query rules to check: package.json declares no convex",
      "Lint complete. The audit also checks the types, the tests and the format",
    ]) {
      expect(output).toContain(said);
    }
    expect(output).not.toContain("Running bun fmt");
  },
  TIMEOUT_MS,
);

test(
  "lints only the files and folders given, with every rule",
  () => {
    const dir = makePackage({ "src/clean.ts": CLEAN, "src/typed.ts": UNLISTED, "test/banned.ts": "export const nothing = null;\n" });
    const clean = lint(dir, "src/clean.ts");
    expect(clean).toMatchObject({ exitCode: 0 });
    expect(clean.output).toContain("Checking 1 files");
    const folder = lint(dir, "src");
    expect(folder).toMatchObject({ exitCode: 1 });
    expect(folder.output).toContain("no-inferred-nullish\n    at src/typed.ts:2:");
    expect(folder.output).not.toContain("banned.ts");
    const two = lint(dir, "src/clean.ts", "test");
    expect(two).toMatchObject({ exitCode: 1 });
    expect(two.output).toContain("null is banned");
    expect(two.output).not.toContain("typed.ts");
  },
  TIMEOUT_MS,
);

test(
  "leaves out what the audit does, and says so: a template whose dependencies aren't installed",
  () => {
    const template = {
      // A package names its own folders. What its tsconfig.json reads is its source, and is never left out for its settings.
      "tsconfig.json": JSON.stringify({ ...TSCONFIG, include: ["src"] }),
      "template/package.json": `{ "name": "template", "dependencies": { "some-abstract": "1.0.0" } }`,
      "template/tsconfig.json": `{ "extends": "some-abstract/tsconfig.json" }`,
      "template/typed.ts": UNLISTED,
    };
    const { exitCode, output } = lint(makePackage({ "src/index.ts": CLEAN, ...template }));
    expect({ exitCode, output }).toMatchObject({ exitCode: 0 });
    expect(output).toContain("The rules that need types leave out 1 of the 1 files in template: their tsconfig.json extends what isn't there (some-abstract)");
    expect(output).toContain("0 problem(s) in 1 files");
    const banned = lint(makePackage({ "src/index.ts": CLEAN, ...template, "template/banned.ts": "export const nothing = null;\n" }), "template");
    expect(banned).toMatchObject({ exitCode: 1 });
    expect(banned.output).toContain("null is banned");
  },
  TIMEOUT_MS,
);

test(
  "refuses what would lint nothing or leave out a rule",
  () => {
    const dir = makePackage({ "src/index.ts": CLEAN, "README.md": "# Text\n" });
    expect(lint(dir, "src/index.ts", "src/gone.ts")).toMatchObject({ exitCode: 1, output: expect.stringContaining("src/gone.ts") });
    expect(lint(dir, "README.md")).toMatchObject({ exitCode: 1, output: expect.stringContaining("✗ README.md holds no file to lint") });
    for (const flag of ["--quiet", "--no-type-aware", "--rule=maybe-prefix:off"]) {
      const { exitCode, output } = lint(dir, flag);
      expect({ exitCode, output }).toMatchObject({ exitCode: 2 });
      expect(output).toContain("Unknown flag");
    }
  },
  TIMEOUT_MS,
);

test(
  "writes the fixes bun lint knows with --fix, and still fails on what is left",
  () => {
    const fixable = "let first = 1;\nexport const second = first + 1;\n";
    const dir = makePackage({ "src/fixable.ts": fixable, "src/other.ts": fixable });
    expect(lint(dir)).toMatchObject({ exitCode: 1, output: expect.stringContaining("prefer-const") });
    expect(readFileSync(join(dir, "src/fixable.ts"), "utf8")).toBe(fixable);
    expect(lint(dir, "--fix", "src/fixable.ts")).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(dir, "src/fixable.ts"), "utf8")).toBe(fixable.replace("let", "const"));
    expect(readFileSync(join(dir, "src/other.ts"), "utf8")).toBe(fixable);
    writeFileSync(join(dir, "src/typed.ts"), `${fixable}const ages = new Map([["ann", second]]);\nexport const listed = [ages.get("ann")];\n`);
    const left = lint(dir, "--fix");
    expect(left).toMatchObject({ exitCode: 1 });
    expect(left.output).toContain("no-inferred-nullish\n    at src/typed.ts:4:");
    expect(readFileSync(join(dir, "src/typed.ts"), "utf8")).toStartWith("const first");
  },
  TIMEOUT_MS,
);
