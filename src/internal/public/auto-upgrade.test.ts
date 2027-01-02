import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Array as Arr, Effect, Exit, Layer, Logger, Option, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { TestClock } from "effect/testing";
import { effunct } from "effective-modules";
import { currentEnvironment, environmentVariable } from "../modules/os-platform/environment";
import { PLATFORMS } from "../modules/builder/interface";
import { DaemonImpl } from "../modules/daemon/impl";
import type { DaemonRegistration } from "../modules/daemon/interface";
import { InstalledPackageImpl } from "../modules/installed-package/impl";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import type { DetachedProcessInput, SpawnProcessInput } from "../modules/os-platform/interface";
import { keepUpgraded, RESTART_EXIT_CODE } from "./auto-upgrade";
import { upgrade } from "./upgrade";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "auto-upgrade-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** Root can read and write everything, whatever a file's mode says. */
const isRoot = Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);

const PKG = "@test/demo";
const platform = Option.getOrThrow(Arr.findFirst(PLATFORMS, (p) => p.os === process.platform && p.cpu === process.arch)).id;
/** Dist-tags naming `version` as latest, with this platform's build of it published. */
const published = (version: string) => ({ latest: version, [`latest-${platform}`]: `${version}-latest-${platform}` });
const quoteSh = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

type FakeInstall = ReturnType<typeof fakeInstall>;

/**
 * A bun install of `PKG` 1.0.0 in a throwaway directory, as `postinstall.cjs` leaves one: the command hard-linked
 * to the platform package's program. A fake `bun` first on `searchPath` answers `info` with `tags.json`, and `add`
 * installs the version it names the same way, unless `add-fails` exists, when it prints to both streams and exits 1.
 * It appends each call to `calls` and records the install script's.
 */
function fakeInstall(tags: Record<string, string>, scope: "local" | "global" | "npm" = "global") {
  const root = mkdtempSync(join(scratch, "install-"));
  const location = { global: ".bun/install/global", local: "project", npm: ".nvm/versions/node/v22.19.0/lib" };
  const global = join(root, location[scope]);
  const packageDir = join(global, "node_modules", PKG);
  const platformDir = join(global, "node_modules", `${PKG}-${platform}`);
  const program = join(platformDir, "multi-call-binary");
  const commandPath = join(packageDir, "bin", "demo");
  mkdirSync(join(packageDir, "bin"), { recursive: true });
  mkdirSync(platformDir, { recursive: true });
  const manifest = { dependencies: { [PKG]: "1.0.0" } };
  writeFileSync(join(global, "package.json"), JSON.stringify(manifest));
  if (scope === "local") writeFileSync(join(global, "bun.lock"), "{}");
  writeFileSync(join(packageDir, "postinstall.cjs"), "");
  writeFileSync(join(platformDir, "package.json"), JSON.stringify({ name: `${PKG}-${platform}` }));
  writeFileSync(join(root, "tags.json"), JSON.stringify(tags));

  const bin = join(root, "fake-bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "bun"),
    [
      "#!/bin/sh",
      `echo "$*" >> ${quoteSh(join(root, "calls"))}`,
      `if [ "$1" = info ] && [ -f manifest.next ]; then mv manifest.next package.json; fi`,
      `if [ "$1" = info ]; then echo "$PWD" > ${quoteSh(join(root, "info-cwd"))}; cat ${quoteSh(join(root, "tags.json"))}; exit 0; fi`,
      `if [ "$1" = add ]; then`,
      `  echo "$@ BUN_INSTALL=$BUN_INSTALL" > ${quoteSh(join(root, "added"))}`,
      `  if [ -e ${quoteSh(join(root, "add-fails"))} ]; then echo "resolving $4"; echo "error: EACCES: permission denied, open 'bun.lock'" >&2; exit 1; fi`,
      `  version="\${4##*@}"`,
      `  printf '{"name":"${PKG}","version":"%s"}' "$version" > ${quoteSh(join(packageDir, "package.json"))}`,
      `  printf 'program %s\\n' "$version" > ${quoteSh(`${program}.next`)} && mv -f ${quoteSh(`${program}.next`)} ${quoteSh(program)}`,
      `  ln -f ${quoteSh(program)} ${quoteSh(`${commandPath}.next`)} && mv -f ${quoteSh(`${commandPath}.next`)} ${quoteSh(commandPath)}`,
      `  exit 0`,
      `fi`,
      `echo "$@" > ${quoteSh(join(root, "install-script-ran"))}`,
    ].join("\n"),
  );
  chmodSync(join(bin, "bun"), 0o755);

  const install = { root, global, packageDir, program, commandPath, searchPath: `${bin}:/bin:/usr/bin` };
  installAsAnotherProcess({ install, version: "1.0.0" });
  finishInstall(install);
  return install;
}

/** Puts `content` at `file` as a new file, the way an install replaces one, so a process holding the old one keeps it. */
function replaceFile(file: string, content: string) {
  writeFileSync(`${file}.next`, content);
  renameSync(`${file}.next`, file);
}

/**
 * What another process's install of `version` leaves before `postinstall.cjs` has run: the new manifest and program, and
 * at the command the launcher the package ships.
 */
function installAsAnotherProcess(input: { readonly install: FakeInstall; readonly version: string }) {
  writeFileSync(join(input.install.packageDir, "package.json"), JSON.stringify({ name: PKG, version: input.version }));
  replaceFile(input.install.program, `program ${input.version}\n`);
  replaceFile(input.install.commandPath, "#!/usr/bin/env node\n// the launcher the package ships\n");
}

/** What `postinstall.cjs` does to finish an install: links the command to the program. */
function finishInstall(install: FakeInstall) {
  linkSync(install.program, `${install.commandPath}.next`);
  renameSync(`${install.commandPath}.next`, install.commandPath);
}

const callsOf = (install: FakeInstall, command: string) =>
  existsSync(join(install.root, "calls"))
    ? readFileSync(join(install.root, "calls"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith(`${command} `)).length
    : 0;

/** A registration naming `executable`, as `postinstall.cjs` records one, whose `searchPath` finds the fake bun. */
function registration(install: FakeInstall, executable: string): DaemonRegistration {
  return {
    id: "jive-daemon.test.demo.demo.0000000000",
    name: "demo",
    packageName: PKG,
    packageDir: install.packageDir,
    workingDirectory: install.global,
    kind: "launchd",
    unit: "jive-daemon.test.demo.demo.0000000000",
    logPath: join(install.root, "demo.log"),
    executable,
    registeredAt: "2026-12-16T00:00:00.000Z",
    searchPath: install.searchPath,
    files: [],
    unregister: [],
  };
}

interface Seen {
  readonly logs: ReadonlyArray<string>;
  /** Whether `keepUpgraded` has returned. */
  readonly returned: boolean;
}

/**
 * Runs `keepUpgraded` in this process against `install`, as a daemon its service manager started (so it finds the fake
 * bun on its registration's search path), with `install.root` as its home, moving the clock 5 minutes at a time so each
 * move runs one more check. Each stage moves the clock until its `until` holds, then makes its `change`. A move made
 * before a check has reached its sleep only delays that check to the next move.
 */
async function checkInProcess(input: {
  readonly install: FakeInstall;
  readonly policy: NonNullable<Parameters<typeof keepUpgraded>[1]>;
  readonly stages: ReadonlyArray<{ readonly until: (seen: Seen) => boolean; readonly change: () => void }>;
}) {
  const logs: string[] = [];
  const capture = Logger.make(({ message }) => {
    logs.push(Array.isArray(message) ? message.join(" ") : String(message));
  });
  const host = new OSPlatformImpl();
  const osPlatform = OSPlatformImpl.mockLayer({
    *getHomeDirectory() {
      return input.install.root;
    },
    getCurrentPlatform: host.getCurrentPlatform,
    spawnProcess: host.spawnProcess,
    runDetached: host.runDetached,
  });
  const daemon = DaemonImpl.mockLayer({
    *currentRegistration() {
      return Option.some(registration(input.install, input.install.commandPath));
    },
  });
  const maybeExit = await Effect.runPromise(
    pipe(
      Effect.gen(function* () {
        const options = { packageName: PKG, maybeCommandPath: Option.some(input.install.commandPath) };
        const fiber = yield* Effect.forkChild(effunct(keepUpgraded)(options, input.policy));
        for (const stage of input.stages) {
          for (let moves = 0; !stage.until({ logs, returned: Option.isSome(Option.fromUndefinedOr(fiber.pollUnsafe())) }); moves++) {
            if (moves === 400) return yield* Effect.die(`a stage never ended; logged:\n${logs.join("\n")}`);
            yield* Effect.promise(() => Bun.sleep(25));
            yield* TestClock.adjust("5 minutes");
          }
          stage.change();
        }
        return Option.fromUndefinedOr(fiber.pollUnsafe());
      }),
      Effect.provide(pipe(InstalledPackageImpl.Layer, Layer.provideMerge(daemon), Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer))),
      Effect.provide(TestClock.layer()),
      Effect.provide(Logger.layer([capture])),
    ),
  );
  return { logs, exit: maybeExit };
}

const logged =
  (text: string) =>
  ({ logs }: Seen) =>
    logs.some((line) => line.includes(text));
/** The last stage of a check that ends by returning. */
const RETURNED = { until: ({ returned }: Seen) => returned, change: () => {} };

test("on Windows only autoUpgradeGlobal skips the update query, installer and exit", async () => {
  const tags = published("1.0.1");
  const install = fakeInstall(tags);
  const options = { packageName: PKG, maybeCommandPath: Option.some(install.commandPath) };
  const calls: string[] = [];
  const osPlatform = OSPlatformImpl.mockLayer({
    *getCurrentPlatform() {
      return { os: "win32", cpu: "x64" };
    },
    *getHomeDirectory() {
      return install.root;
    },
    *spawnProcess({ command, args }: SpawnProcessInput) {
      calls.push(`${command} ${Option.getOrThrow(Option.fromUndefinedOr(args[0]))}`);
      return { exitCode: 0, stdout: JSON.stringify(tags), stderr: "" };
    },
    *startDetached({ command }: DetachedProcessInput) {
      calls.push(command);
    },
  });
  const daemon = DaemonImpl.mockLayer({
    *currentRegistration() {
      calls.push("registration");
      return Option.some<DaemonRegistration>({ ...registration(install, install.commandPath), kind: "scheduled-task" });
    },
  });
  const layer = pipe(InstalledPackageImpl.Layer, Layer.provideMerge(daemon), Layer.provideMerge(osPlatform), Layer.provideMerge(BunFileSystem.layer));
  const maybeGlobalExit = await Effect.runPromise(pipe(effunct(keepUpgraded)(options, "global"), Effect.provide(layer)));
  expect(maybeGlobalExit).toEqual(Option.none());
  expect(calls).toEqual([]);

  const maybeLegacyExit = await Effect.runPromise(pipe(effunct(keepUpgraded)(options), Effect.provide(layer)));
  expect(maybeLegacyExit).toEqual(Option.some(0));
  expect(calls).toEqual(["registration", "bun info", "powershell.exe"]);
});

describe.skipIf(process.platform === "win32")("autoUpgrade, in this process with a moved clock", () => {
  test("autoUpgradeGlobal keeps npm on the running prefix when another prefix is configured", async () => {
    const install = fakeInstall(published("1.0.1"), "npm");
    const prefix = resolve(install.global, "..");
    const other = join(install.root, "other prefix");
    const npm = join(install.root, "fake-bin", "npm");
    mkdirSync(other);
    writeFileSync(join(other, "version"), "0.9.0");
    writeFileSync(
      npm,
      [
        "#!/bin/sh",
        'if [ "$1" = view ]; then exec bun info; fi',
        'test "$1" = install && test "$2" = -g || exit 2',
        `target=${quoteSh(other)}`,
        "shift 2",
        'if [ "$1" = --prefix ]; then target="$2"; shift 2; fi',
        `printf '%s\\n' "$target" >> ${quoteSh(join(install.root, "targets"))}`,
        `if [ "$target" = ${quoteSh(other)} ]; then echo "$1" > ${quoteSh(join(other, "version"))}; exit 3; fi`,
        `test "$target" = ${quoteSh(prefix)} || exit 4`,
        `test "$#" -eq 1 && test "$1" = "${PKG}@1.0.1" || exit 5`,
        'exec bun add --no-cache -g "$1"',
      ].join("\n"),
    );
    chmodSync(npm, 0o755);
    const { exit } = await checkInProcess({
      install,
      policy: "global",
      stages: [{ until: (seen) => seen.returned || logged("failed:")(seen), change: () => {} }],
    });
    expect(readFileSync(join(install.root, "targets"), "utf8")).toBe(`${prefix}\n`);
    expect(readFileSync(join(other, "version"), "utf8")).toBe("0.9.0");
    expect(readFileSync(install.commandPath, "utf8")).toBe("program 1.0.1\n");
    expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
  }, 30_000);

  test("autoUpgradeGlobal skips an install removed from the manifest during the registry lookup", async () => {
    const install = fakeInstall(published("1.0.1"));
    const replacement = JSON.stringify({ dependencies: { other: "1.0.0" } });
    writeFileSync(join(install.global, "manifest.next"), replacement);
    await checkInProcess({
      install,
      policy: "global",
      stages: [{ until: logged("is no longer a direct global installation"), change: () => {} }],
    });
    expect(callsOf(install, "add")).toBe(0);
    expect(readFileSync(join(install.global, "package.json"), "utf8")).toBe(replacement);
  }, 30_000);

  test.skipIf(isRoot)(
    "autoUpgradeGlobal leaves a read-only global manifest alone even when the directory is writable",
    async () => {
      const install = fakeInstall(published("1.0.1"));
      const manifest = join(install.global, "package.json");
      chmodSync(manifest, 0o444);
      try {
        await checkInProcess({ install, policy: "global", stages: [{ until: logged(`cannot write ${manifest}`), change: () => {} }] });
        expect(callsOf(install, "add")).toBe(0);
        expect(readFileSync(install.commandPath, "utf8")).toBe("program 1.0.0\n");
      } finally {
        chmodSync(manifest, 0o644);
      }
    },
    30_000,
  );

  test("restarts onto an install another process made, once that install has finished", async () => {
    const install = fakeInstall(published("1.0.0"));
    const { logs, exit } = await checkInProcess({
      install,
      policy: "any",
      stages: [
        { until: logged(`Keeping ${PKG} 1.0.0 up to date`), change: () => installAsAnotherProcess({ install, version: "1.0.1" }) },
        { until: logged(`${install.commandPath} is being replaced by an install of ${PKG}; waiting for it to finish`), change: () => finishInstall(install) },
        RETURNED,
      ],
    });
    expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
    expect(logs).toContain(`${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0; exiting so the service manager starts this daemon on it`);
    expect(callsOf(install, "add")).toBe(0);
  }, 30_000);

  test.skipIf(isRoot)(
    "leaves installing to whoever can write the install, and restarts once they have",
    async () => {
      const install = fakeInstall(published("1.0.1"));
      chmodSync(install.global, 0o555);
      const { logs, exit } = await checkInProcess({
        install,
        policy: "any",
        stages: [
          {
            until: () => callsOf(install, "info") >= 3,
            change: () => {
              installAsAnotherProcess({ install, version: "1.0.1" });
              finishInstall(install);
            },
          },
          RETURNED,
        ],
      }).finally(() => chmodSync(install.global, 0o755));
      expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
      expect(callsOf(install, "add")).toBe(0);
      expect(logs.filter((line) => line.includes("cannot write"))).toEqual([
        `${PKG} 1.0.1 is published, but this process cannot write ${install.global}, so it leaves installing it to whoever can and restarts on it once they have`,
      ]);
      expect(logs).toContain(`${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0; exiting so the service manager starts this daemon on it`);
    },
    30_000,
  );

  test.skipIf(isRoot)(
    "says once that it can't look at its command, and goes on checking once it can",
    async () => {
      const install = fakeInstall(published("1.0.0"));
      const bin = join(install.packageDir, "bin");
      const couldNotTell = `Could not tell whether an install replaced ${install.commandPath}: Cannot look at ${install.commandPath}: PermissionDenied`;
      const { logs, exit } = await checkInProcess({
        install,
        policy: "any",
        stages: [
          { until: () => callsOf(install, "info") >= 1, change: () => chmodSync(bin, 0o000) },
          {
            until: logged(couldNotTell),
            change: () => {
              chmodSync(bin, 0o755);
              installAsAnotherProcess({ install, version: "1.0.1" });
              finishInstall(install);
            },
          },
          RETURNED,
        ],
      }).finally(() => chmodSync(bin, 0o755));
      expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
      expect(logs).toContain(`${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0; exiting so the service manager starts this daemon on it`);
      expect(logs.filter((line) => line.startsWith(couldNotTell))).toHaveLength(1);
      // While the folder was closed. Once it is open, a check may see the install this test makes half done, and say so.
      const whileClosed = logs.slice(
        0,
        logs.findIndex((line) => line.startsWith(couldNotTell)),
      );
      expect(whileClosed.filter((line) => line.includes("is being replaced"))).toEqual([]);
    },
    30_000,
  );

  /** Puts a link to itself at `file`, which can't be looked at or followed by anyone, root included. */
  const makeUnreadable = (file: string) => {
    rmSync(file);
    symlinkSync(file, file);
  };

  test.each([
    {
      name: "its command can't be followed",
      breakInstall: (install: FakeInstall) => makeUnreadable(install.commandPath),
      repair: (install: FakeInstall) => {
        rmSync(install.commandPath);
        linkSync(install.program, install.commandPath);
      },
      said: (install: FakeInstall) => `Could not start keeping ${PKG} up to date: Cannot tell where ${install.commandPath} is installed: `,
    },
    {
      name: "its program can't be looked at",
      breakInstall: (install: FakeInstall) => makeUnreadable(install.program),
      repair: (install: FakeInstall) => {
        rmSync(install.program);
        linkSync(install.commandPath, install.program);
      },
      said: (install: FakeInstall) => `Could not tell whether an install replaced ${install.commandPath}: Cannot look at ${install.program}: `,
    },
    {
      name: "its version can't be read",
      breakInstall: (install: FakeInstall) => writeFileSync(join(install.packageDir, "package.json"), "{}"),
      repair: (install: FakeInstall) => writeFileSync(join(install.packageDir, "package.json"), JSON.stringify({ name: PKG, version: "1.0.0" })),
      said: (install: FakeInstall) => `Could not check for a newer ${PKG}: ${join(install.packageDir, "package.json")} has no version: `,
    },
  ])(
    "upgrades once it can when, as it starts, $name, having said so once",
    async ({ breakInstall, repair, said }) => {
      const install = fakeInstall(published("1.0.1"));
      breakInstall(install);
      let checksWhileBroken = 0;
      const { logs, exit } = await checkInProcess({
        install,
        policy: "any",
        stages: [
          {
            until: (seen) => {
              if (logged(said(install))(seen)) checksWhileBroken++;
              return checksWhileBroken > 3;
            },
            change: () => repair(install),
          },
          RETURNED,
        ],
      });
      expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
      expect(callsOf(install, "add")).toBe(1);
      expect(logs).toEqual([
        expect.stringContaining(said(install)),
        `Keeping ${PKG} 1.0.0 up to date: checking every 5 minutes with bun in ${install.global}`,
        `Upgrading ${PKG} from 1.0.0 to 1.0.1 with bun`,
        `${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0; exiting so the service manager starts this daemon on it`,
      ]);
    },
    30_000,
  );

  test("restarts onto an install made while it still couldn't read the version it started on", async () => {
    const install = fakeInstall(published("1.0.0"));
    writeFileSync(join(install.packageDir, "package.json"), "{}");
    const { logs, exit } = await checkInProcess({
      install,
      policy: "any",
      stages: [
        {
          until: logged("has no version"),
          change: () => {
            replaceFile(install.program, "program 1.0.1\n");
            finishInstall(install);
          },
        },
        RETURNED,
      ],
    });
    expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
    expect(logs.join("\n")).toContain("in place of the version this process started on; exiting so the service manager starts this daemon on it");
  }, 30_000);

  test("restarts onto an install whose version it can't read, saying why it can't", async () => {
    const install = fakeInstall(published("1.0.0"));
    const { logs, exit } = await checkInProcess({
      install,
      policy: "any",
      stages: [
        {
          until: logged(`Keeping ${PKG} 1.0.0 up to date`),
          change: () => {
            installAsAnotherProcess({ install, version: "1.0.1" });
            writeFileSync(join(install.packageDir, "package.json"), "{}");
            finishInstall(install);
          },
        },
        RETURNED,
      ],
    });
    expect(exit).toEqual(Option.some(Exit.succeed(Option.some(RESTART_EXIT_CODE))));
    expect(logs.join("\n")).toContain(
      `${install.packageDir} now holds a new ${PKG}, whose version can't be read (${join(install.packageDir, "package.json")} has no version: `,
    );
  }, 30_000);

  test("keeps each failed install's output and exit code, the newest five", async () => {
    const install = fakeInstall(published("1.0.1"));
    writeFileSync(join(install.root, "add-fails"), "");
    const { logs } = await checkInProcess({
      install,
      policy: "any",
      stages: [{ until: ({ logs }) => logs.filter((line) => line.includes("failed:")).length >= 6, change: () => {} }],
    });
    const directory = onlyUpgradeLogDirectory(install);
    const records = readdirSync(directory)
      .filter((name) => name.startsWith("failed-install-"))
      .sort();
    expect(records.length).toBe(5);
    const newest = join(directory, Option.getOrThrow(Arr.last(records)));
    expect(readFileSync(newest, "utf8")).toMatch(
      new RegExp(
        [
          `^Installing ${PKG}@1\\.0\\.1 in ${install.global} exited with code 1 at [0-9T:.Z-]+\\.\\n`,
          "\\nStandard output:\\n",
          `Running: bun add --no-cache -g ${PKG}@1\\.0\\.1\\nresolving ${PKG}@1\\.0\\.1\\n`,
          "\\nStandard error:\\n",
          "error: EACCES: permission denied, open 'bun\\.lock'\\n$",
        ].join(""),
      ),
    );
    expect(Arr.last(logs.filter((line) => line.includes("failed:")))).toEqual(
      Option.some(
        `Upgrading ${PKG} to 1.0.1 failed: installing ${PKG}@1.0.1 exited with code 1: error: EACCES: permission denied, open 'bun.lock'; its output is in ${newest}; trying again in 5 minutes`,
      ),
    );
  }, 30_000);
});

/** Where a daemon's failed installs of this package are recorded, of which there is one. */
function onlyUpgradeLogDirectory(install: FakeInstall): string {
  const upgrades = join(install.root, ".jive/logs/upgrades");
  const directories = readdirSync(upgrades);
  expect(directories).toHaveLength(1);
  return join(upgrades, Option.getOrThrow(Arr.head(directories)));
}

/**
 * Runs autoUpgrade in its own process, as a daemon would, until it exits, `done` holds or 20 seconds pass; its exit code
 * is none when it had to be stopped.
 */
async function runAutoUpgrade(
  install: FakeInstall,
  done: () => boolean,
  entry: "autoUpgrade" | "autoUpgradeGlobal" = "autoUpgrade",
): Promise<{ output: string; maybeExitCode: Option.Option<number> }> {
  const library = resolve(import.meta.dir, "auto-upgrade.ts");
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { ${entry} } from ${JSON.stringify(library)};
    import { Option } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
    ${entry}({ packageName: ${JSON.stringify(PKG)}, maybeCommandPath: Option.some(${JSON.stringify(install.commandPath)}) });`,
    ],
    {
      cwd: install.root,
      env: { ...currentEnvironment(), PATH: install.searchPath, HOME: install.root },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const printed = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  const readExitCode = () => Option.fromNullOr(child.exitCode);
  for (let waited = 0; waited < 20_000 && Option.isNone(readExitCode()) && !done(); waited += 100) await Bun.sleep(100);
  await Bun.sleep(300);
  // Before the kill below, which gives a process that is still running an exit code too.
  const maybeOwnExitCode = readExitCode();
  child.kill();
  return { output: (await printed).join(""), maybeExitCode: maybeOwnExitCode };
}

describe.skipIf(process.platform === "win32")("autoUpgrade, in its own process", () => {
  test("autoUpgradeGlobal leaves a project's pinned dependency and lockfile alone", async () => {
    const install = fakeInstall(published("1.0.1"), "local");
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "calls")), "autoUpgradeGlobal");
    expect(output).toContain(`${install.packageDir} is not a direct global installation`);
    expect(existsSync(join(install.root, "calls"))).toBe(false);
    expect(readFileSync(join(install.global, "package.json"), "utf8")).toBe(JSON.stringify({ dependencies: { [PKG]: "1.0.0" } }));
    expect(readFileSync(join(install.global, "bun.lock"), "utf8")).toBe("{}");
  }, 30_000);

  test("autoUpgradeGlobal leaves a checkout linked from the global package directory alone", async () => {
    const install = fakeInstall(published("1.0.1"));
    const checkout = join(install.root, "checkout");
    renameSync(install.packageDir, checkout);
    symlinkSync(checkout, install.packageDir);
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "calls")), "autoUpgradeGlobal");
    expect(output).toContain(`${install.commandPath} is not inside an install of it`);
    expect(existsSync(join(install.root, "calls"))).toBe(false);
    expect(realpathSync(install.packageDir)).toBe(checkout);
  }, 30_000);

  test("autoUpgradeGlobal skips a hoisted dependency of another global package", async () => {
    const install = fakeInstall(published("1.0.1"));
    writeFileSync(join(install.global, "package.json"), JSON.stringify({ dependencies: { other: "1.0.0" } }));
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "calls")), "autoUpgradeGlobal");
    expect(output).toContain(`${install.packageDir} is not a direct global installation`);
    expect(existsSync(join(install.root, "calls"))).toBe(false);
    expect(existsSync(join(install.root, "install-script-ran"))).toBe(false);
  }, 30_000);

  test("autoUpgradeGlobal skips a nested dependency of another global package", async () => {
    const install = fakeInstall(published("1.0.1"));
    const nested = join(install.global, "node_modules/other/node_modules", PKG);
    mkdirSync(join(nested, ".."), { recursive: true });
    renameSync(install.packageDir, nested);
    const commandPath = join(nested, "bin", "demo");
    const { output } = await runAutoUpgrade({ ...install, commandPath }, () => existsSync(join(install.root, "calls")), "autoUpgradeGlobal");
    expect(output).toContain(`${nested} is not a direct global installation`);
    expect(existsSync(join(install.root, "calls"))).toBe(false);
  }, 30_000);

  test("installs a newer version once this platform's build is out, with the manager that installed it", async () => {
    const install = fakeInstall(published("1.0.1"));
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "install-script-ran")));
    expect(readFileSync(join(install.root, "info-cwd"), "utf8").trim()).toBe(install.global);
    expect(readFileSync(join(install.root, "added"), "utf8").trim()).toBe(`add --no-cache -g ${PKG}@1.0.1 BUN_INSTALL=${join(install.root, ".bun")}`);
    expect(readFileSync(join(install.root, "install-script-ran"), "utf8").trim()).toBe(join(install.packageDir, "postinstall.cjs"));
    expect(output).toContain(`Upgrading ${PKG} from 1.0.0 to 1.0.1 with bun`);
    expect(output).toContain(
      `${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0, but no service manager started this process, so it runs 1.0.0 until it is restarted`,
    );
  }, 30_000);

  for (const entry of ["autoUpgrade", "autoUpgradeGlobal"] as const) {
    test(`${entry} installs one newer global version and exits so the service manager starts it`, async () => {
      const install = fakeInstall(published("1.0.1"));
      mkdirSync(join(install.root, ".jive/daemons"), { recursive: true });
      writeFileSync(
        join(install.root, ".jive/daemons/jive-daemon.test.demo.demo.0000000000.json"),
        JSON.stringify(registration(install, realpathSync(process.execPath))),
      );
      const { output, maybeExitCode } = await runAutoUpgrade(install, () => false, entry);
      expect(callsOf(install, "add")).toBe(1);
      expect(readFileSync(install.commandPath, "utf8")).toBe("program 1.0.1\n");
      expect(maybeExitCode).toEqual(Option.some(RESTART_EXIT_CODE));
      expect(output).toContain(`Upgrading ${PKG} from 1.0.0 to 1.0.1 with bun`);
      expect(output).toContain(`${install.packageDir} now holds ${PKG} 1.0.1 in place of 1.0.0; exiting so the service manager starts this daemon on it`);
    }, 30_000);
  }

  test("waits while this platform's build of the new version is not published", async () => {
    const install = fakeInstall({ latest: "1.0.1", [`latest-${platform}`]: `1.0.0-latest-${platform}` });
    const { output } = await runAutoUpgrade(install, () => existsSync(join(install.root, "info-cwd")));
    expect(existsSync(join(install.root, "added"))).toBe(false);
    expect(output).toContain(`${PKG} 1.0.1 is published but its ${platform} build is not yet`);
  }, 30_000);

  test("does nothing when the installed version is the latest", async () => {
    const install = fakeInstall(published("1.0.0"));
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
    expect(output.split("Not upgrading")).toHaveLength(2);
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("upgrade", () => {
  const originalPath = Option.getOrThrow(environmentVariable("PATH"));

  test("installs the latest version the way the command was installed, found on this process's PATH", async () => {
    const install = fakeInstall({});
    process.env["PATH"] = install.searchPath;
    try {
      expect(await Effect.runPromise(Effect.result(upgrade({ packageName: PKG, maybeCommandPath: Option.some(install.commandPath) })))).toEqual(
        expect.objectContaining({ _tag: "Success" }),
      );
    } finally {
      process.env["PATH"] = originalPath;
    }
    expect(readFileSync(join(install.root, "added"), "utf8").trim()).toBe(`add --no-cache -g ${PKG}@latest BUN_INSTALL=${join(install.root, ".bun")}`);
  });

  test("is about this process's own executable unless told otherwise, and fails for one no manager installed", async () => {
    expect(await Effect.runPromise(Effect.result(upgrade({ packageName: PKG, maybeCommandPath: Option.none() })))).toEqual(
      Result.fail(`could not tell how ${PKG} was installed from ${process.execPath}; upgrade it with your package manager`),
    );
  });
});
