import { describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option, Result } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { installedPackageLayer } from "../../public/upgrade";
import { libraryModules } from "../index";
import type { IInstalledPackage, Install, PackageManagerName, PlatformPackage } from "./interface";

const PKG = "@jive-sh/skill-sync";
const TAGS = { latest: "0.4.5", "latest-darwin-arm64": "0.4.5-latest-darwin-arm64" };

/** A directory holding a fake `name` command that prints `stdout` and exits with `code`, as the only thing on PATH. */
function fakeManager(name: PackageManagerName, stdout: string, code = 0): Install {
  const dir = mkdtempSync(join(tmpdir(), "fake-manager-"));
  writeFileSync(join(dir, "out"), stdout);
  writeFileSync(join(dir, name), `#!/bin/sh\necho "$@" > "${dir}/args"\ncat "${dir}/out"\nexit ${code}\n`);
  chmodSync(join(dir, name), 0o755);
  return { packageManager: name, scope: "global", cwd: dir, packageDir: dir, env: { PATH: `${dir}:/bin:/usr/bin` } };
}

const distTags = (install: Install) => Effect.runPromise(Effect.result(Effect.provide(
  effunct(function* () {
    return yield* (yield* libraryModules.InstalledPackage).distTags({ packageName: PKG, install });
  })(),
  installedPackageLayer,
)));

describe.skipIf(process.platform === "win32")("distTags", () => {
  test("reads npm's, pnpm's and bun's JSON", async () => {
    for (const name of ["npm", "pnpm", "bun"] as const) {
      expect(await distTags(fakeManager(name, JSON.stringify(TAGS, null, 2)))).toEqual(Result.succeed(TAGS));
    }
  });

  test("reads yarn's event lines, past its warnings", async () => {
    const stdout = `${JSON.stringify({ type: "warning", data: "package.json: No license field" })}\n${JSON.stringify({ type: "inspect", data: TAGS })}\n`;
    expect(await distTags(fakeManager("yarn", stdout))).toEqual(Result.succeed(TAGS));
  });

  test("a yarn error is a failure even though yarn exits zero", async () => {
    const result = await distTags(fakeManager("yarn", `${JSON.stringify({ type: "error", data: "Received invalid response from npm." })}\n`));
    expect(Result.isFailure(result) && result.failure).toContain("Received invalid response from npm.");
  });

  test("a failing manager's output is in the failure", async () => {
    const result = await distTags(fakeManager("npm", "npm error code E404", 1));
    expect(Result.isFailure(result) && result.failure).toContain("npm error code E404");
  });
});

describe("platform", () => {
  const platformOf = (install: Install) => Effect.runPromise(Effect.provide(
    effunct(function* () {
      return yield* (yield* libraryModules.InstalledPackage).platform({ packageName: PKG, install });
    })(),
    installedPackageLayer,
  ));

  test("is the platform package installed beside the package, with the program its commands run", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "platform-test-")));
    for (const dir of [PKG, `${PKG}-linux-arm64`]) {
      mkdirSync(join(root, "node_modules", dir), { recursive: true });
      writeFileSync(join(root, "node_modules", dir, "package.json"), JSON.stringify({ name: PKG }));
    }
    const install: Install = { packageManager: "bun", scope: "global", cwd: root, packageDir: join(root, "node_modules", PKG), env: {} };
    expect(await platformOf(install)).toEqual(Option.some({
      id: "linux-arm64",
      programPath: join(root, "node_modules", `${PKG}-linux-arm64`, "multi-call-binary"),
    }));
  });

  test("is none when no platform package is installed", async () => {
    const root = mkdtempSync(join(tmpdir(), "platform-test-"));
    mkdirSync(join(root, "node_modules", PKG), { recursive: true });
    const install: Install = { packageManager: "bun", scope: "global", cwd: root, packageDir: join(root, "node_modules", PKG), env: {} };
    expect(await platformOf(install)).toEqual(Option.none());
  });
});

const onInstalledPackage = <A>(use: (installedPackage: IInstalledPackage) => EffectGen<A, string>) => Effect.runPromise(Effect.provide(
  effunct(function* () {
    return yield* use(yield* libraryModules.InstalledPackage);
  })(),
  installedPackageLayer,
));

describe.skipIf(process.platform === "win32")("installedProgram", () => {
  /** A command and the platform package's program, as separate files until a test links them. */
  function files() {
    const dir = mkdtempSync(join(tmpdir(), "installed-program-test-"));
    const platformPackage: PlatformPackage = { id: "linux-x64", programPath: join(dir, "multi-call-binary") };
    writeFileSync(platformPackage.programPath, "program");
    return { commandPath: join(dir, "command"), platformPackage };
  }
  const programOf = (input: ReturnType<typeof files>) => onInstalledPackage((installedPackage) => installedPackage.installedProgram(input));

  test("is the program's file once the command is linked to it, as postinstall.cjs leaves it", async () => {
    const input = files();
    linkSync(input.platformPackage.programPath, input.commandPath);
    const { dev, ino } = statSync(input.platformPackage.programPath, { bigint: true });
    expect(await programOf(input)).toEqual(Option.some({ device: dev, inode: ino }));
  });

  test("is none while the command is another file, such as the launcher the package ships, or missing", async () => {
    const input = files();
    expect(await programOf(input)).toEqual(Option.none());
    writeFileSync(input.commandPath, "#!/usr/bin/env node");
    expect(await programOf(input)).toEqual(Option.none());
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("unwritableInstallDirectory", () => {
  const unwritableOf = (install: Install) => onInstalledPackage((installedPackage) => installedPackage.unwritableInstallDirectory(install));
  function install() {
    const root = mkdtempSync(join(tmpdir(), "unwritable-install-test-"));
    mkdirSync(join(root, "node_modules", PKG), { recursive: true });
    return { packageManager: "bun", scope: "local", cwd: root, packageDir: join(root, "node_modules", PKG), env: {} } satisfies Install;
  }

  test("is none when this process can write where the manager runs and where the package is", async () => {
    expect(await unwritableOf(install())).toEqual(Option.none());
  });

  test("is the first of those it cannot write", async () => {
    const unwritableRoot = install();
    chmodSync(unwritableRoot.cwd, 0o555);
    const unwritableScope = install();
    chmodSync(join(unwritableScope.cwd, "node_modules", "@jive-sh"), 0o555);
    const found = [await unwritableOf(unwritableRoot), await unwritableOf(unwritableScope)];
    chmodSync(unwritableRoot.cwd, 0o755);
    chmodSync(join(unwritableScope.cwd, "node_modules", "@jive-sh"), 0o755);
    expect(found).toEqual([Option.some(unwritableRoot.cwd), Option.some(join(unwritableScope.cwd, "node_modules", "@jive-sh"))]);
  });
});
