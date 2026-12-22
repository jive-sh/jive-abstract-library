import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PLATFORMS } from "../modules/builder/interface";

const PKG = "@test/demo";
const platform = PLATFORMS.find((p) => p.os === process.platform && p.cpu === process.arch)!.id;

/** What the fake `bun add` does after recording its arguments. */
interface FakeAdd {
  readonly exitCode: number;
  readonly stderr?: string;
  /** The version it writes into the installed package's manifest, as a real install would. */
  readonly installsVersion?: string;
}

/**
 * A bun global install of `PKG` 1.0.0 in a throwaway directory, and a fake `bun` that answers `info` with
 * the given dist-tags, records `add` and then does what `add` says, and records running the install script.
 */
function fakeInstall(tags: Record<string, string>, add: FakeAdd = { exitCode: 0 }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "auto-upgrade-test-")));
  const global = join(root, ".bun/install/global");
  const packageDir = join(global, "node_modules", PKG);
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  writeFileSync(join(global, "package.json"), "{}");
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: PKG, version: "1.0.0" }));
  writeFileSync(join(packageDir, "bin", "demo"), "");
  writeFileSync(join(packageDir, "postinstall.cjs"), "");
  mkdirSync(join(global, "node_modules", `${PKG}-${platform}`), { recursive: true });
  writeFileSync(join(global, "node_modules", `${PKG}-${platform}`, "package.json"), JSON.stringify({ name: PKG }));

  const bin = join(root, "fake-bin");
  mkdirSync(bin);
  writeFileSync(join(root, "tags.json"), JSON.stringify(tags));
  writeFileSync(join(root, "add-stderr"), add.stderr ?? "");
  if (add.installsVersion !== undefined) {
    writeFileSync(join(root, "installed-package.json"), JSON.stringify({ name: PKG, version: add.installsVersion }));
  }
  writeFileSync(join(bin, "bun"), [
    "#!/bin/sh",
    `if [ "$1" = info ]; then echo "$PWD" > "${root}/info-cwd"; cat "${root}/tags.json"; exit 0; fi`,
    `if [ "$1" = add ]; then echo "$@ BUN_INSTALL=$BUN_INSTALL" > "${root}/added"; cat "${root}/add-stderr" >&2; `
      + (add.installsVersion === undefined ? "" : `cp "${root}/installed-package.json" "${packageDir}/package.json"; `)
      + `exit ${add.exitCode}; fi`,
    `echo "$@" > "${root}/install-script-ran"`,
  ].join("\n"));
  chmodSync(join(bin, "bun"), 0o755);
  return { root, commandPath: join(packageDir, "bin", "demo"), searchPath: `${bin}:/bin:/usr/bin` };
}

/**
 * Registers the process `runAutoUpgrade` starts (bun itself) as a daemon, in a daemon registry under the install's
 * root, which `runAutoUpgrade` makes the home directory. Its kind is launchd so that, on Linux too, the install runs
 * in a plain detached shell rather than through systemd-run.
 */
function registerAsDaemon(install: ReturnType<typeof fakeInstall>): void {
  const registry = join(install.root, ".jive", "daemons");
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, "jive-daemon.test.demo.json"), JSON.stringify({
    id: "jive-daemon.test.demo", name: "demo", packageName: PKG, packageDir: join(install.commandPath, "..", ".."),
    workingDirectory: install.root, kind: "launchd", unit: "jive-daemon.test.demo", logPath: join(install.root, "demo.log"),
    executable: process.execPath, registeredAt: new Date().toISOString(), searchPath: install.searchPath, files: [], unregister: [],
  }));
}

/** Runs autoUpgrade in its own process, as a daemon would, until it exits, `done` holds or 20 seconds pass. */
async function runAutoUpgrade(
  install: ReturnType<typeof fakeInstall>,
  done: (output: string) => boolean,
): Promise<{ readonly output: string; readonly exitCode: number | null }> {
  const library = resolve(import.meta.dir, "auto-upgrade.ts");
  const child = spawn(process.execPath, ["-e", `import { autoUpgrade } from ${JSON.stringify(library)};
    autoUpgrade({ packageName: ${JSON.stringify(PKG)}, commandPath: ${JSON.stringify(install.commandPath)} });`], {
    cwd: install.root, env: { ...process.env, PATH: install.searchPath, HOME: install.root }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let exitCode: number | null = null;
  let exited = false;
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  child.once("exit", (code) => { exitCode = code; exited = true; });
  for (let waited = 0; waited < 20_000 && !exited && !done(output); waited += 100) await Bun.sleep(100);
  await Bun.sleep(300);
  child.kill();
  return { output, exitCode };
}

describe.skipIf(process.platform === "win32")("autoUpgrade", () => {
  test("installs a newer version once this platform's build is out, with the manager that installed it", async () => {
    const install = fakeInstall({ latest: "1.0.1", [`latest-${platform}`]: `1.0.1-latest-${platform}` });
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "install-script-ran")));
    expect(readFileSync(join(install.root, "info-cwd"), "utf8").trim()).toBe(join(install.root, ".bun/install/global"));
    expect(readFileSync(join(install.root, "added"), "utf8").trim())
      .toBe(`add --no-cache -g ${PKG}@1.0.1 BUN_INSTALL=${join(install.root, ".bun")}`);
    expect(readFileSync(join(install.root, "install-script-ran"), "utf8").trim())
      .toBe(join(install.root, ".bun/install/global/node_modules", PKG, "postinstall.cjs"));
    expect(output).toContain(`Upgrading ${PKG} from 1.0.0 to 1.0.1 with bun`);
    expect(output).toContain("this process was not restarted");
  }, 30_000);

  test("waits while this platform's build of the new version is not published", async () => {
    const install = fakeInstall({ latest: "1.0.1", [`latest-${platform}`]: `1.0.0-latest-${platform}` });
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "info-cwd")));
    expect(existsSync(join(install.root, "added"))).toBe(false);
    expect(output).toContain(`${PKG} 1.0.1 is published but its ${platform} build is not yet`);
  }, 30_000);

  test("does nothing when the installed version is the latest", async () => {
    const install = fakeInstall({ latest: "1.0.0", [`latest-${platform}`]: `1.0.0-latest-${platform}` });
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "info-cwd")));
    expect(existsSync(join(install.root, "added"))).toBe(false);
    expect(output).toContain(`Keeping ${PKG} 1.0.0 up to date`);
    expect(output).not.toContain(`Upgrading ${PKG} from`);
  }, 30_000);

  test("says once that it will not upgrade a command outside an install", async () => {
    const install = fakeInstall({});
    const commandPath = join(install.root, "checkout/dist/base/bin/demo");
    mkdirSync(join(commandPath, ".."), { recursive: true });
    writeFileSync(commandPath, "");
    const { output } = await runAutoUpgrade({ ...install, commandPath }, () => false);
    expect(output.match(/Not upgrading/g)).toEqual(["Not upgrading"]);
  }, 30_000);

  test("a failed install logs the error the package manager printed, not only its exit code", async () => {
    const error = "error: EACCES: permission denied, open '/opt/bun-global/package.json'";
    const install = fakeInstall(
      { latest: "1.0.1", [`latest-${platform}`]: `1.0.1-latest-${platform}` },
      { exitCode: 1, stderr: error },
    );
    const { output } = await runAutoUpgrade(install, (output) => output.includes("trying again in"));
    expect(output).toContain(`Upgrading ${PKG} to 1.0.1 failed: installing ${PKG}@1.0.1 exited with code 1:\n`);
    expect(output).toContain(`Running: bun add --no-cache -g ${PKG}@1.0.1\n${error}`);
  }, 30_000);

  test("a daemon exits for its service manager to restart it once a newer version is installed where it runs from", async () => {
    const install = fakeInstall(
      { latest: "1.0.1", [`latest-${platform}`]: `1.0.1-latest-${platform}` },
      { exitCode: 0, installsVersion: "1.0.1" },
    );
    registerAsDaemon(install);
    const { output, exitCode } = await runAutoUpgrade(install, () => false);
    expect(exitCode).toBe(1);
    expect(output).toContain(`${PKG} 1.0.1 is installed but this process runs 1.0.0; exiting so its service manager starts 1.0.1`);
  }, 30_000);

  test("a process run by hand is told to restart once a newer version is installed, and keeps running", async () => {
    const install = fakeInstall(
      { latest: "1.0.1", [`latest-${platform}`]: `1.0.1-latest-${platform}` },
      { exitCode: 0, installsVersion: "1.0.1" },
    );
    const { output, exitCode } = await runAutoUpgrade(install, (output) => output.includes("restart it to run"));
    expect(exitCode).toBeNull();
    expect(output).toContain(`${PKG} 1.0.1 is installed but this process runs 1.0.0; restart it to run 1.0.1`);
    expect(output).not.toContain("still holds");
  }, 30_000);
});
