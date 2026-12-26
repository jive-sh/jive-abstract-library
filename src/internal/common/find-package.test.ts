import { afterAll, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, pipe } from "effect";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findPackage } from "./find-package";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "find-package-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const install = (path: string) => {
  mkdirSync(join(scratch, path), { recursive: true });
  writeFileSync(join(scratch, path, "package.json"), "{}");
};
const find = (name: string, ...folders: ReadonlyArray<string>) =>
  Effect.runPromise(pipe(findPackage({ name, folders: folders.map((folder) => join(scratch, folder)) }), Effect.provide(BunFileSystem.layer)));

const STORE = "isolated/node_modules/.bun";
install("hoisted/node_modules/tool");
install("hoisted/packages/web/node_modules/@acme/own");
install(`${STORE}/abstract@1.0.0/node_modules/abstract`);
install(`${STORE}/tool@2.0.0/node_modules/tool`);
mkdirSync(join(scratch, "isolated/packages/web/node_modules"), { recursive: true });
symlinkSync(join(scratch, STORE, "abstract@1.0.0/node_modules/abstract"), join(scratch, "isolated/packages/web/node_modules/abstract"));
symlinkSync(join(scratch, STORE, "tool@2.0.0/node_modules/tool"), join(scratch, STORE, "abstract@1.0.0/node_modules/tool"));

test.each([
  { where: "the package's own node_modules", name: "@acme/own", folders: ["hoisted/packages/web"], found: "hoisted/packages/web/node_modules/@acme/own" },
  { where: "the workspace's", name: "tool", folders: ["hoisted/packages/web"], found: "hoisted/node_modules/tool" },
  {
    where: "beside the package that depends on it, reached through a link",
    name: "tool",
    folders: ["isolated/packages/web/node_modules/abstract"],
    found: `${STORE}/abstract@1.0.0/node_modules/tool`,
  },
  {
    where: "the second folder's, when the first has none",
    name: "tool",
    folders: ["isolated/packages/web", "hoisted/packages/web"],
    found: "hoisted/node_modules/tool",
  },
])("finds a package in $where", async ({ name, folders, found }) => {
  expect(await find(name, ...folders)).toEqual(Option.some(join(scratch, found)));
});

test("finds none that isn't installed there, though it is in the store or on npm", async () => {
  expect(await find("tool", "isolated/packages/web")).toEqual(Option.none());
  expect(await find("left-pad", dirname("hoisted/packages/web"))).toEqual(Option.none());
});
