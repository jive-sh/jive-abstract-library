import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, expect, test } from "bun:test";
import { Array as Arr, Effect, Option, Result, pipe } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BunLock, parseBunLock } from "../../modules/test-selection/bun-lock";
import { BUN_LOCK_FILE } from "../../common/constants";
import { jsonFileText } from "../../modules/package/json";
import { type AllowedCopy, checkSingleCopiesIn, findExtraCopies, formatExtraCopies } from "./single-copy-packages";

/** A `packages` entry as bun.lock writes one: resolution, registry, metadata with dependencies, integrity. */
const entry = (resolution: string, dependencies: Readonly<Record<string, string>> = {}) => [resolution, "", { dependencies }, "sha512-x"];

const ROOT_WORKSPACE = { "": { name: "my-package", dependencies: { effect: "^4.2.2", "jive-abstract-library": "0.40.0", "some-tool": "1.0.0" } } };

const lock = (packages: Readonly<Record<string, unknown>>): BunLock => ({ workspaces: ROOT_WORKSPACE, packages });

const MIGRATION_ALIAS: AllowedCopy = { installName: "effect-v3", packageName: "effect", reason: "a migration test runs against Effect 3" };

/** Lock files the check passes or refuses, and the copies of each package it names, as `version at path`. */
const CASES: ReadonlyArray<{
  readonly name: string;
  readonly packages: Readonly<Record<string, unknown>>;
  readonly allowed: ReadonlyArray<AllowedCopy>;
  readonly found: ReadonlyArray<{ readonly packageName: string; readonly copies: ReadonlyArray<string> }>;
}> = [
  {
    name: "one copy of each",
    packages: {
      effect: entry("effect@4.2.2"),
      convex: entry("convex@1.52.0"),
      "jive-abstract-library": entry("jive-abstract-library@0.40.0", { effect: "^4.0.0" }),
    },
    allowed: [],
    found: [],
  },
  {
    name: "a second version nested under a dependency",
    packages: { effect: entry("effect@4.2.2"), "some-tool": entry("some-tool@1.0.0", { effect: "^3.0.0" }), "some-tool/effect": entry("effect@3.21.0") },
    allowed: [],
    found: [{ packageName: "effect", copies: ["4.2.2 at effect", "3.21.0 at some-tool/effect"] }],
  },
  {
    name: "the same version twice",
    packages: { effect: entry("effect@4.2.2"), "some-tool": entry("some-tool@1.0.0", { effect: "4.2.2" }), "some-tool/effect": entry("effect@4.2.2") },
    allowed: [],
    found: [],
  },
  {
    name: "a second version of convex",
    packages: { convex: entry("convex@1.52.0"), "some-tool": entry("some-tool@1.0.0", { convex: "1.40.0" }), "some-tool/convex": entry("convex@1.40.0") },
    allowed: [],
    found: [{ packageName: "convex", copies: ["1.52.0 at convex", "1.40.0 at some-tool/convex"] }],
  },
  {
    name: "an alias the list doesn't allow",
    packages: { effect: entry("effect@4.2.2"), "effect-v3": entry("effect@3.21.0") },
    allowed: [],
    found: [{ packageName: "effect", copies: ["4.2.2 at effect", "3.21.0 at effect-v3"] }],
  },
  {
    name: "an alias the list allows",
    packages: { effect: entry("effect@4.2.2"), "effect-v3": entry("effect@3.21.0") },
    allowed: [MIGRATION_ALIAS],
    found: [],
  },
  {
    name: "a copy under the package's own name, which no list can allow",
    packages: { effect: entry("effect@4.2.2"), "some-tool": entry("some-tool@1.0.0", { effect: "^3.0.0" }), "some-tool/effect": entry("effect@3.21.0") },
    allowed: [{ installName: "effect", packageName: "effect", reason: "never honoured" }],
    found: [{ packageName: "effect", copies: ["4.2.2 at effect", "3.21.0 at some-tool/effect"] }],
  },
  {
    name: "older copies of an abstract nested in another, which are normal",
    packages: {
      effect: entry("effect@4.2.2"),
      "jive-abstract-library": entry("jive-abstract-library@0.40.0"),
      "jive-abstract-abstraction": entry("jive-abstract-abstraction@0.12.0", { "jive-abstract-library": "0.35.0" }),
      "jive-abstract-abstraction/jive-abstract-library": entry("jive-abstract-library@0.35.0"),
    },
    allowed: [],
    found: [],
  },
];

test.each([...CASES])("$name", ({ packages, allowed, found }) => {
  const named: (typeof CASES)[number]["found"] = findExtraCopies({ lock: lock(packages), allowed }).map(({ packageName, copies }) => ({
    packageName,
    copies: copies.map(({ version, path }) => `${version} at ${path}`),
  }));
  expect(named).toEqual(found);
});

test("names what brings each copy in: the workspaces that declare it and the packages whose dependency resolves to it", () => {
  const packages = {
    effect: entry("effect@4.2.2"),
    "jive-abstract-library": entry("jive-abstract-library@0.40.0", { effect: "^4.0.0" }),
    "some-tool": entry("some-tool@1.0.0", { effect: "^3.0.0", helper: "1.0.0" }),
    "some-tool/effect": entry("effect@3.21.0"),
    "some-tool/helper": entry("helper@1.0.0", { effect: "^3.0.0" }),
  };
  const found = Option.getOrThrow(Arr.head(findExtraCopies({ lock: lock(packages), allowed: [] })));
  expect(found.copies.map(({ path, broughtInBy }) => ({ path, broughtInBy }))).toEqual([
    { path: "effect", broughtInBy: ["my-package", "jive-abstract-library"] },
    { path: "some-tool/effect", broughtInBy: ["some-tool", "some-tool/helper"] },
  ]);
  expect(formatExtraCopies(findExtraCopies({ lock: lock(packages), allowed: [] }))).toBe(
    [
      "bun.lock installs 2 copies of effect, of versions that differ, and a program must load one:",
      "  4.2.2 at effect, brought in by my-package, jive-abstract-library",
      "  3.21.0 at some-tool/effect, brought in by some-tool",
      'Make every dependency take the same version, then run bun install. A copy installed on purpose under a name of its own, as "effect-v3": "npm:effect@3" for a migration test, is allowed only through ALLOWED_COPIES in jive-abstract-library, with its reason.',
    ].join("\n"),
  );
});

test("names at most six of what brings a copy in, the outermost, and counts the rest", () => {
  const dependents = ["a", "b", "c", "d", "e", "f", "g", "h", "a/inner"];
  const printed = formatExtraCopies([{ packageName: "effect", copies: [{ version: "4.2.2", path: "effect", broughtInBy: dependents }] }]);
  expect(printed).toContain("  4.2.2 at effect, brought in by a, b, c, d, e, f and 2 more\n");
});

test("reads bun.lock as Bun writes it, with trailing commas, and refuses text that isn't a lockfile", () => {
  const written = `{\n  "lockfileVersion": 1,\n  "workspaces": {\n    "": { "name": "my-package", },\n  },\n  "packages": {\n    "effect": ["effect@4.2.2", "", {}, "sha512-x"],\n  },\n}\n`;
  expect(Option.map(parseBunLock(written), ({ packages }) => Object.keys(packages))).toEqual(Option.some(["effect"]));
  expect(parseBunLock(`{ "lockfileVersion": 1 }`)).toEqual(Option.some({ workspaces: {}, packages: {} }));
  expect(Option.isNone(parseBunLock("{ not json"))).toBe(true);
  expect(Option.isNone(parseBunLock(`{ "packages": [] }`))).toBe(true);
});

const tempDirs: Array<string> = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A package folder holding `lockText` as its bun.lock, or none. */
function makePackage(maybeLockText: Option.Option<string>): string {
  const dir = mkdtempSync(join(tmpdir(), "single-copy-packages-test-"));
  tempDirs.push(dir);
  for (const text of Option.toArray(maybeLockText)) writeFileSync(join(dir, BUN_LOCK_FILE), text);
  return dir;
}

const runCheck = (dir: string) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => checkSingleCopiesIn(dir)),
      Effect.provide(BunFileSystem.layer),
      Effect.result,
    ),
  );

const NOT_A_LOCKFILE = `bun.lock isn't JSONC whose "workspaces" and "packages" are objects: run bun install to write it again`;

const lockText = (packages: Readonly<Record<string, unknown>>) => jsonFileText({ lockfileVersion: 1, workspaces: ROOT_WORKSPACE, packages });

test("passes a package with one copy of each, and one without a bun.lock", async () => {
  expect(Result.isSuccess(await runCheck(makePackage(Option.some(lockText({ effect: entry("effect@4.2.2") })))))).toBe(true);
  expect(Result.isSuccess(await runCheck(makePackage(Option.none())))).toBe(true);
});

test("fails a package whose bun.lock holds two versions of effect, naming both, and one whose bun.lock isn't a lockfile", async () => {
  const aliased = lockText({ effect: entry("effect@4.2.2"), "effect-v3": entry("effect@3.21.0") });
  const twoVersions = await runCheck(makePackage(Option.some(aliased)));
  expect(Result.isFailure(twoVersions) ? twoVersions.failure : "").toContain("  3.21.0 at effect-v3, brought in by nothing bun.lock names");
  const broken = await runCheck(makePackage(Option.some("{ not json")));
  expect(Result.isFailure(broken) ? broken.failure : "").toBe(NOT_A_LOCKFILE);
});
