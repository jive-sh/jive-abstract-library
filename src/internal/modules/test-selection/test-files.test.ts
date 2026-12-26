import { afterAll, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, pipe } from "effect";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { hasTestFile } from "./test-files";

const scratch = mkdtempSync(join(tmpdir(), "test-files-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const TEST = `import { test } from "bun:test";\n\ntest("runs", () => {});\n`;
const folderHolding = (path: string): string => {
  const dir = mkdtempSync(join(scratch, "package-"));
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), TEST);
  writeFileSync(join(dir, ".gitignore"), "dist\n");
  return dir;
};
const findsOne = (dir: string) => Effect.runPromise(pipe(hasTestFile(dir), Effect.provide(BunFileSystem.layer)));
const bunRunsOne = (dir: string) => Bun.spawnSync([process.execPath, "test"], { cwd: dir }).exitCode === 0;

const RUN = [
  "a.test.ts",
  "a.spec.tsx",
  "a_test.js",
  "a_spec.jsx",
  "a.test.mjs",
  "a.test.cjs",
  "a.test.mts",
  "a.test.cts",
  "a.Test.ts",
  "src/deep/a.test.ts",
  "dist/a.test.ts",
];
const NOT_RUN = ["a.ts", "test.ts", "a.test.d.ts", "a.tests.ts", ".hidden/a.test.ts", "node_modules/a/a.test.ts", "a.test/index.ts"];

test.each([...RUN.map((path) => ({ path, runs: true })), ...NOT_RUN.map((path) => ({ path, runs: false }))])(
  "agrees with bun test on $path",
  async ({ path, runs }) => {
    const dir = folderHolding(path);
    expect({ found: await findsOne(dir), run: bunRunsOne(dir) }).toEqual({ found: runs, run: runs });
  },
);

test("follows links to folders, as bun test does, and ends when one leads back", async () => {
  const dir = folderHolding("src/index.ts");
  symlinkSync("..", join(dir, "src", "back"));
  symlinkSync("nowhere", join(dir, "src", "dangling"));
  expect({ found: await findsOne(dir), run: bunRunsOne(dir) }).toEqual({ found: false, run: false });
  symlinkSync(folderHolding("a.test.ts"), join(dir, "linked"));
  expect({ found: await findsOne(dir), run: bunRunsOne(dir) }).toEqual({ found: true, run: true });
});
