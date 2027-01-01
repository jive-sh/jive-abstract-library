import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger, Option, Result, pipe } from "effect";
import { effunct } from "effective-modules";
import { detectInstall, sharedDaemonPackage } from "./detect";
import type { Install } from "./interface";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "detect-install-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PKG = "@jive-sh/skill-sync";
const SEARCH_PATH = "/from/the/registration:/usr/bin";

test("only direct commands in the shared Linux image qualify for daemon startup", () => {
  const dir = "/opt/bun-global/node_modules/@jive-sh/jive";
  const name = "@jive-sh/jive";
  const command = `${dir}/bin/jive-ssh-sign`;
  expect(sharedDaemonPackage(command, name)).toEqual(Option.some(dir));
  expect(sharedDaemonPackage(`/workspace${command}`, name)).toEqual(Option.none());
  expect(sharedDaemonPackage(`${dir}/node_modules/${name}/bin/jive`, name)).toEqual(Option.none());
  expect(sharedDaemonPackage(`${dir}/dist/base/bin/jive`, name)).toEqual(Option.none());
  expect(sharedDaemonPackage(command, "@jive-sh/another")).toEqual(Option.none());
});

/** A real directory tree, so detection sees the same realpaths and lockfiles it would on a machine. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(scratch, "tree-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, ".."), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

/** Detects the install `commandPath` is in, and everything logged on the way. */
function detectLogging(
  commandPath: string,
  environment: Record<string, string>,
): { readonly maybeInstall: Option.Option<Install>; readonly logs: ReadonlyArray<string> } {
  const logs: Array<string> = [];
  const maybeInstall = Effect.runSync(
    pipe(
      effunct(detectInstall)({ packageName: PKG, commandPath, searchPath: SEARCH_PATH, environment }),
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            logs.push(`${logLevel}: ${String(message)}`);
          }),
        ]),
      ),
    ),
  );
  return { maybeInstall, logs };
}
const detect = (commandPath: string, environment: Record<string, string> = { PATH: "/usr/bin", HOME: "/home/me" }) =>
  detectLogging(commandPath, environment).maybeInstall;

describe("detectInstall", () => {
  test("bun global, through the ~/.bun/bin link, runs bun in its global directory with BUN_INSTALL set", () => {
    const root = tree({ [`.bun/install/global/node_modules/${PKG}/bin/skill-sync`]: "", ".bun/install/global/package.json": "{}" });
    mkdirSync(join(root, ".bun/bin"), { recursive: true });
    symlinkSync(join(root, `.bun/install/global/node_modules/${PKG}/bin/skill-sync`), join(root, ".bun/bin/skill-sync"));
    const install = Option.getOrThrow(detect(join(root, ".bun/bin/skill-sync")));
    expect(install).toMatchObject({
      packageManager: "bun",
      scope: "global",
      cwd: join(root, ".bun/install/global"),
      packageDir: join(root, `.bun/install/global/node_modules/${PKG}`),
    });
    expect(install.env).toEqual({ PATH: SEARCH_PATH, HOME: "/home/me", BUN_INSTALL: join(root, ".bun") });
  });

  test("npm global under nvm runs in the prefix's lib directory", () => {
    const root = tree({ [`.nvm/versions/node/v24.0.0/lib/node_modules/${PKG}/bin/skill-sync`]: "" });
    const install = Option.getOrThrow(detect(join(root, `.nvm/versions/node/v24.0.0/lib/node_modules/${PKG}/bin/skill-sync`)));
    expect(install).toMatchObject({ packageManager: "npm", scope: "global", cwd: join(root, ".nvm/versions/node/v24.0.0/lib") });
    expect(install.env).toEqual({ PATH: SEARCH_PATH, HOME: "/home/me" });
  });

  test("pnpm global finds its global directory past the .pnpm store, and sets PNPM_HOME", () => {
    const real = `Library/pnpm/global/5/node_modules/.pnpm/@jive-sh+skill-sync@0.4.4/node_modules/${PKG}/bin/skill-sync`;
    const root = tree({ [real]: "" });
    const install = Option.getOrThrow(detect(join(root, real)));
    expect(install).toMatchObject({
      packageManager: "pnpm",
      scope: "global",
      cwd: join(root, "Library/pnpm/global/5"),
      packageDir: join(root, `Library/pnpm/global/5/node_modules/.pnpm/@jive-sh+skill-sync@0.4.4/node_modules/${PKG}`),
    });
    expect(install.env).toEqual({ PATH: SEARCH_PATH, HOME: "/home/me", PNPM_HOME: join(root, "Library/pnpm") });
  });

  test("the search path replaces PATH however the environment spells it", () => {
    const root = tree({ [`.bun/install/global/node_modules/${PKG}/bin/skill-sync`]: "" });
    const install = Option.getOrThrow(detect(join(root, `.bun/install/global/node_modules/${PKG}/bin/skill-sync`), { Path: "C:/old" }));
    expect(install.env).toEqual({ PATH: SEARCH_PATH, BUN_INSTALL: join(root, ".bun") });
  });

  test("local install takes the project's declared package manager over its lockfile", () => {
    const root = tree({
      "project/package.json": JSON.stringify({ packageManager: "pnpm@10.0.0" }),
      "project/package-lock.json": "{}",
      [`project/node_modules/${PKG}/bin/skill-sync`]: "",
    });
    const install = Option.getOrThrow(detect(join(root, `project/node_modules/${PKG}/bin/skill-sync`)));
    expect(install).toMatchObject({ packageManager: "pnpm", scope: "local", cwd: join(root, "project") });
  });

  test("local install falls back to the lockfile", () => {
    const root = tree({ "project/package.json": "{}", "project/bun.lock": "", [`project/node_modules/${PKG}/bin/x`]: "" });
    expect(Option.getOrThrow(detect(join(root, `project/node_modules/${PKG}/bin/x`))).packageManager).toBe("bun");
  });

  test.each([
    { name: "packageManager", manifest: { packageManager: "yarn@1.22.22" }, manager: "yarn" },
    { name: "devEngines", manifest: { devEngines: { packageManager: { name: "bun", version: "1" } } }, manager: "bun" },
    {
      name: "the first of several devEngines it knows",
      manifest: { devEngines: { packageManager: [{ version: "1" }, { name: "deno" }, { name: "pnpm" }, { name: "npm" }] } },
      manager: "pnpm",
    },
    { name: "packageManager before devEngines", manifest: { packageManager: "npm@11", devEngines: { packageManager: { name: "bun" } } }, manager: "npm" },
    { name: "the lockfile, for a manager it doesn't know", manifest: { packageManager: "deno@2" }, manager: "yarn" },
    { name: "the lockfile, for a field of another shape", manifest: { packageManager: 4, devEngines: "bun" }, manager: "yarn" },
  ])("local install takes the manager from $name", ({ manifest, manager }) => {
    const command = `project/node_modules/${PKG}/bin/x`;
    const root = tree({ "project/package.json": JSON.stringify(manifest), "project/yarn.lock": "", [command]: "" });
    expect(Option.getOrThrow(detect(join(root, command)))).toMatchObject({ packageManager: manager });
  });

  test("local install in a workspace's package finds the lockfile above it, and falls back to npm without any", () => {
    const command = `project/packages/a/node_modules/${PKG}/bin/x`;
    const withLockfile = tree({ "project/pnpm-lock.yaml": "", "project/packages/a/package.json": "{}", [command]: "" });
    expect(Option.getOrThrow(detect(join(withLockfile, command)))).toMatchObject({ packageManager: "pnpm", cwd: join(withLockfile, "project/packages/a") });
    const without = tree({ "project/packages/a/package.json": "{}", [command]: "" });
    expect(Option.getOrThrow(detect(join(without, command)))).toMatchObject({ packageManager: "npm" });
  });

  test("a project whose package.json can't be read says so, and its lockfile decides", () => {
    const command = `project/node_modules/${PKG}/bin/x`;
    const root = tree({ "project/package.json": "{ not json", "project/bun.lock": "", [command]: "" });
    const { maybeInstall, logs } = detectLogging(join(root, command), {});
    expect(Option.getOrThrow(maybeInstall)).toMatchObject({ packageManager: "bun", scope: "local" });
    expect(logs).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Warn: Cannot tell which package manager ${join(root, "project/package.json")} declares, so its lockfile decides: ${join(root, "project/package.json")} is not valid JSON: JSON Parse error`,
        ),
      ),
    ]);
  });

  test("a command that is there and can't be followed fails, and one that is gone is taken by its path", () => {
    const command = `project/node_modules/${PKG}/bin/x`;
    const root = tree({ "project/bun.lock": "", [command]: "" });
    rmSync(join(root, command));
    expect(Option.getOrThrow(detect(join(root, command)))).toMatchObject({ packageManager: "bun", cwd: join(root, "project") });
    symlinkSync(join(root, command), join(root, command));
    const detected = Effect.runSync(
      Effect.result(effunct(detectInstall)({ packageName: PKG, commandPath: join(root, command), searchPath: SEARCH_PATH, environment: {} })),
    );
    expect(detected).toEqual(Result.fail(expect.stringMatching(new RegExp(`^Cannot tell where ${join(root, command)} is installed: .*ELOOP`))));
  });

  test("a command outside any install is not guessed at", () => {
    const root = tree({ "checkout/dist/base/bin/skill-sync": "" });
    expect(Option.isNone(detect(join(root, "checkout/dist/base/bin/skill-sync")))).toBe(true);
  });
});
