import { afterAll, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planNpmRelease, publishPackage } from "./release";

const scratch = mkdtempSync(join(tmpdir(), "release-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("an abstract's own package is not planned when it says that it is private", async () => {
  const plan = planNpmRelease({ name: "@test/client", version: "1.0.0", registry: Option.none(), isPrivate: true });
  expect(await Effect.runPromise(plan)).toEqual({ deploy: false });
});

test("an abstract's own package whose manifest says it is private is neither stamped nor packed", async () => {
  const packageDir = join(scratch, "client");
  const outDir = join(scratch, "out");
  for (const dir of [packageDir, outDir]) mkdirSync(dir);
  const text = JSON.stringify({ name: "@test/client", version: "0.0.0", private: true });
  writeFileSync(join(packageDir, "package.json"), text);
  const published = await Effect.runPromise(Effect.result(publishPackage({ packageDir, outDir, version: "1.0.0", distTag: "latest" })));
  expect(published).toEqual(Result.fail(`The package in ${packageDir} is marked private in its package.json, so it is never published`));
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toBe(text);
  expect(readdirSync(outDir)).toEqual([]);
});
