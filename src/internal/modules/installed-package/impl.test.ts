import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { installedPackageLayer } from "../../public/upgrade";
import { libraryModules } from "../index";
import { jsonFileText } from "../package/json";
import { InstallRun, type IInstalledPackage, type Install, type PackageManagerName, type PlatformPackage } from "./interface";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "installed-package-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
/** Root can read and write everything, whatever a file's mode says. */
const isRoot = Option.exists(Option.fromUndefinedOr(process.getuid), (getuid) => getuid() === 0);

const PKG = "@jive-sh/skill-sync";
const TAGS = { latest: "0.4.5", "latest-darwin-arm64": "0.4.5-latest-darwin-arm64" };

/** A directory holding a fake `name` command that prints `stdout` and exits with `code`, as the only thing on PATH. */
function fakeManager(name: PackageManagerName, stdout: string, code = 0): Install {
  const dir = mkdtempSync(join(scratch, "fake-manager-"));
  writeFileSync(join(dir, "out"), stdout);
  writeFileSync(join(dir, name), `#!/bin/sh\necho "$@" > "${dir}/args"\ncat "${dir}/out"\nexit ${code}\n`);
  chmodSync(join(dir, name), 0o755);
  return { packageManager: name, scope: "global", cwd: dir, packageDir: dir, env: { PATH: `${dir}:/bin:/usr/bin` } };
}

const distTags = (install: Install) =>
  Effect.runPromise(
    Effect.result(
      Effect.provide(
        effunct(function* () {
          return yield* (yield* libraryModules.InstalledPackage).distTags({ packageName: PKG, install });
        })(),
        installedPackageLayer,
      ),
    ),
  );

describe.skipIf(process.platform === "win32")("distTags", () => {
  test("reads npm's, pnpm's and bun's JSON", async () => {
    for (const name of ["npm", "pnpm", "bun"] as const) {
      expect(await distTags(fakeManager(name, jsonFileText(TAGS)))).toEqual(Result.succeed(TAGS));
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

  test("yarn events that answer nothing are a failure with all it printed", async () => {
    const stdout = `${JSON.stringify({ type: "info", data: "nothing" })}\nnot an event\n${JSON.stringify({ type: "inspect" })}\n`;
    const result = await distTags(fakeManager("yarn", stdout));
    expect(Result.isFailure(result) && result.failure).toEndWith(stdout.trim());
  });

  test("a failing manager's output is in the failure", async () => {
    const result = await distTags(fakeManager("npm", "npm error code E404", 1));
    expect(Result.isFailure(result) && result.failure).toContain("npm error code E404");
  });
});

describe("platform", () => {
  const platformOf = (install: Install) =>
    Effect.runPromise(
      Effect.provide(
        effunct(function* () {
          return yield* (yield* libraryModules.InstalledPackage).platform({ packageName: PKG, install });
        })(),
        installedPackageLayer,
      ),
    );

  test("is the platform package installed beside the package, with the program its commands run", async () => {
    const root = mkdtempSync(join(scratch, "platform-"));
    for (const dir of [PKG, `${PKG}-linux-arm64`]) {
      mkdirSync(join(root, "node_modules", dir), { recursive: true });
      writeFileSync(join(root, "node_modules", dir, "package.json"), JSON.stringify({ name: PKG }));
    }
    const install: Install = { packageManager: "bun", scope: "global", cwd: root, packageDir: join(root, "node_modules", PKG), env: {} };
    expect(await platformOf(install)).toEqual(
      Option.some({
        id: "linux-arm64",
        programPath: join(root, "node_modules", `${PKG}-linux-arm64`, "multi-call-binary"),
      }),
    );
  });

  test("is none when no platform package is installed", async () => {
    const root = mkdtempSync(join(scratch, "platform-"));
    mkdirSync(join(root, "node_modules", PKG), { recursive: true });
    const install: Install = { packageManager: "bun", scope: "global", cwd: root, packageDir: join(root, "node_modules", PKG), env: {} };
    expect(await platformOf(install)).toEqual(Option.none());
  });
});

const resultOnInstalledPackage = <A>(use: (installedPackage: IInstalledPackage) => EffectGen<A, string>) =>
  Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* use(yield* libraryModules.InstalledPackage);
      })(),
      Effect.result,
      Effect.provide(installedPackageLayer),
      Effect.provide(Logger.layer([])),
    ),
  );
const onInstalledPackage = async <A>(use: (installedPackage: IInstalledPackage) => EffectGen<A, string>) =>
  Result.getOrThrow(await resultOnInstalledPackage(use));

describe.skipIf(process.platform === "win32")("installedProgram", () => {
  /** A command and the platform package's program, as separate files until a test links them. */
  function files() {
    const dir = mkdtempSync(join(scratch, "installed-program-"));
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

describe.skipIf(process.platform === "win32" || isRoot)("a file that is there but can't be looked at", () => {
  /** Runs `use` with `directory` closed to this process, and opens it again however that ends. */
  async function whileClosed<A>(directory: string, use: () => Promise<A>): Promise<A> {
    chmodSync(directory, 0o000);
    try {
      return await use();
    } finally {
      chmodSync(directory, 0o755);
    }
  }

  test("fails installedProgram, rather than looking like an install that is replacing the command", async () => {
    const closed = mkdtempSync(join(scratch, "closed-"));
    const commandPath = join(closed, "command");
    writeFileSync(commandPath, "");
    const looked = await whileClosed(closed, () =>
      resultOnInstalledPackage((installedPackage) =>
        installedPackage.installedProgram({ commandPath, platformPackage: { id: "linux-x64", programPath: commandPath } }),
      ),
    );
    expect(looked).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringMatching(new RegExp(`^Cannot look at ${commandPath}: PermissionDenied`)) }),
    );
  });

  test("fails an install whose install script can't be looked for, rather than skipping the script", async () => {
    const install = fakeManager("bun", "");
    const modules = join(install.cwd, "node_modules");
    mkdirSync(modules);
    const result = await whileClosed(modules, () => installVersion(install));
    expect(result).toEqual(
      expect.objectContaining({
        _tag: "Failure",
        failure: expect.stringMatching(new RegExp(`^Cannot tell whether to run bun ${join(modules, PKG, "postinstall.cjs")}: PermissionDenied`)),
      }),
    );
  });
});

/** Installs 1.0.0: in a child of this process, as `upgrade` does, unless told otherwise. */
const installVersion = (install: Install, run: InstallRun = InstallRun.Attached()) =>
  resultOnInstalledPackage((installedPackage) => installedPackage.installVersion({ packageName: PKG, install, version: "1.0.0", policy: "any", run }));

describe.skipIf(process.platform === "win32")("a failed install in a process of its own", () => {
  /** Installs with a manager that runs `script`; returns the failure and the record it names. */
  async function failInstall(script: (outputDirectory: string) => ReadonlyArray<string>) {
    const install = fakeManager("bun", "");
    const outputDirectory = join(install.cwd, "output");
    writeFileSync(join(install.cwd, "bun"), ["#!/bin/sh", ...script(outputDirectory), "exit 5"].join("\n"));
    const result = await installVersion(install, InstallRun.Detached({ systemdUnit: false, outputDirectory }));
    const failure = Option.getOrThrow(Result.getFailure(result));
    return { failure, record: readFileSync(failure.slice(failure.lastIndexOf(" ") + 1), "utf8") };
  }

  test("keeps what it printed, and names its last error", async () => {
    const { failure, record } = await failInstall(() => ["echo resolving", "echo 'error: EACCES' >&2"]);
    expect(failure).toStartWith(`installing ${PKG}@1.0.0 exited with code 5: error: EACCES; its output is in `);
    expect(record).toEndWith(`\n\nStandard output:\nRunning: bun add --no-cache -g ${PKG}@1.0.0\nresolving\n\nStandard error:\nerror: EACCES\n`);
  });

  test.skipIf(isRoot)("says which output it could not read, rather than that the install printed nothing", async () => {
    const { failure, record } = await failInstall((outputDirectory) => ["echo lost >&2", `chmod 000 "${outputDirectory}/last-install.stderr"`]);
    expect(failure).toStartWith(`installing ${PKG}@1.0.0 exited with code 5; its output is in `);
    expect(record).toMatch(/\n\nStandard error:\n\(it could not be read: PermissionDenied.*\)\n$/);
  });
});

describe.skipIf(process.platform === "win32")("installing in a child of this process", () => {
  test("runs the manager, then the install script it left, and stops at a failure", async () => {
    const install = fakeManager("bun", "");
    writeFileSync(join(install.cwd, "bun"), `#!/bin/sh\necho "$@" >> "${install.cwd}/calls"\n[ "$1" = add ] || exit 6\n`);
    expect(Result.isSuccess(await installVersion(install))).toBe(true);
    expect(readFileSync(join(install.cwd, "calls"), "utf8")).toBe(`add --no-cache -g ${PKG}@1.0.0\n`);

    const script = join(install.cwd, "node_modules", PKG, "postinstall.cjs");
    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(script, "");
    expect(await installVersion(install)).toEqual(Result.fail(`bun ${script} exited with code 6`));
  });
});

describe.skipIf(process.platform === "win32" || isRoot)("unwritableInstallDirectory", () => {
  const unwritableOf = (install: Install) => onInstalledPackage((installedPackage) => installedPackage.unwritableInstallDirectory(install));
  function install() {
    const root = mkdtempSync(join(scratch, "unwritable-install-"));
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
    const scope = join(unwritableScope.cwd, "node_modules", "@jive-sh");
    chmodSync(scope, 0o555);
    try {
      expect(await unwritableOf(unwritableRoot)).toEqual(Option.some(unwritableRoot.cwd));
      expect(await unwritableOf(unwritableScope)).toEqual(Option.some(scope));
    } finally {
      chmodSync(unwritableRoot.cwd, 0o755);
      chmodSync(scope, 0o755);
    }
  });
});
