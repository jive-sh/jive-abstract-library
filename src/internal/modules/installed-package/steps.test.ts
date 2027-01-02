import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import type { Install } from "./interface";
import { installSteps, shellScript } from "./steps";

const PKG = "@jive-sh/skill-sync";
const BUN_GLOBAL: Install = {
  packageManager: "bun",
  scope: "global",
  cwd: "/home/me/.bun/install/global",
  packageDir: `/home/me/.bun/install/global/node_modules/${PKG}`,
  env: {},
};

const scratch = mkdtempSync(join(tmpdir(), "steps-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("installSteps", () => {
  test("bun installs the exact version, then runs the install script through the install's node_modules", () => {
    expect(installSteps({ packageName: PKG, install: BUN_GLOBAL, version: "0.4.5" })).toEqual([
      { argv: ["bun", "add", "--no-cache", "-g", `${PKG}@0.4.5`], onlyIfExists: Option.none() },
      {
        argv: ["bun", `/home/me/.bun/install/global/node_modules/${PKG}/postinstall.cjs`],
        onlyIfExists: Option.some(`/home/me/.bun/install/global/node_modules/${PKG}/postinstall.cjs`),
      },
    ]);
  });

  test("pnpm's install script is found through the link, not the old version's store directory", () => {
    const steps = installSteps({
      packageName: PKG,
      install: { ...BUN_GLOBAL, packageManager: "pnpm", cwd: "/p/global/5", packageDir: `/p/global/5/node_modules/.pnpm/x@0.4.4/node_modules/${PKG}` },
      version: "latest",
    });
    expect(steps.map((step) => step.argv)).toEqual([
      ["pnpm", "add", "-g", `${PKG}@latest`],
      ["node", `/p/global/5/node_modules/${PKG}/postinstall.cjs`],
    ]);
  });

  test("only the global upgrade policy pins npm to the validated prefix", () => {
    const cwd = "/home/a user/.nvm/versions/node/v22.19.0/lib";
    const install: Install = {
      packageManager: "npm",
      scope: "global",
      cwd,
      packageDir: `${cwd}/node_modules/${PKG}`,
      env: { npm_config_prefix: "/other" },
    };
    const input = { packageName: PKG, install, version: "1.0.0" };
    expect(installSteps(input, "global").map((step) => step.argv)).toEqual([
      ["npm", "install", "-g", "--prefix", "/home/a user/.nvm/versions/node/v22.19.0", `${PKG}@1.0.0`],
    ]);
    expect(installSteps(input, "any").map((step) => step.argv)).toEqual([["npm", "install", "-g", `${PKG}@1.0.0`]]);
  });

  test("npm runs install scripts itself, so it is one step", () => {
    expect(
      installSteps({ packageName: PKG, install: { ...BUN_GLOBAL, packageManager: "npm", scope: "local" }, version: "1.0.0" }).map((step) => step.argv),
    ).toEqual([["npm", "install", `${PKG}@1.0.0`]]);
  });
});

describe.skipIf(process.platform === "win32")("shellScript", () => {
  const run = (script: string) => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["/bin/sh", "-c", script]);
    return { status: exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  };
  const makeDirectory = () => mkdtempSync(join(scratch, "run-"));
  const outputIn = (dir: string) => ({ stdoutPath: join(dir, "stdout"), stderrPath: join(dir, "stderr") });

  test("runs every step in order in the directory, quoting arguments", () => {
    const dir = makeDirectory();
    const result = run(
      shellScript({
        steps: [
          { argv: ["sh", "-c", 'echo "it\'s $1" > out', "-", "one two"], onlyIfExists: Option.none() },
          { argv: ["sh", "-c", "echo second >> out"], onlyIfExists: Option.none() },
        ],
        cwd: dir,
        output: outputIn(dir),
      }),
    );
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("it's one two\nsecond\n");
  });

  test("a step whose file is missing is skipped, and one whose file an earlier step created runs", () => {
    const dir = makeDirectory();
    const result = run(
      shellScript({
        steps: [
          { argv: ["touch", "made"], onlyIfExists: Option.none() },
          { argv: ["touch", "ran-made"], onlyIfExists: Option.some(join(dir, "made")) },
          { argv: ["touch", "ran-missing"], onlyIfExists: Option.some(join(dir, "missing")) },
        ],
        cwd: dir,
        output: outputIn(dir),
      }),
    );
    expect(result.status).toBe(0);
    expect([existsSync(join(dir, "ran-made")), existsSync(join(dir, "ran-missing"))]).toEqual([true, false]);
  });

  test("stops at the first failure with its exit code", () => {
    const dir = makeDirectory();
    writeFileSync(join(dir, "marker"), "");
    const result = run(
      shellScript({
        steps: [
          { argv: ["sh", "-c", "exit 7"], onlyIfExists: Option.none() },
          { argv: ["rm", "marker"], onlyIfExists: Option.none() },
        ],
        cwd: dir,
        output: outputIn(dir),
      }),
    );
    expect(result.status).toBe(7);
    expect(existsSync(join(dir, "marker"))).toBe(true);
  });

  test("writes what it and its steps print to the output files, replacing what they held, and nothing to its own", () => {
    const dir = makeDirectory();
    writeFileSync(join(dir, "stdout"), "an earlier run's output\n");
    const result = run(
      shellScript({
        steps: [{ argv: ["sh", "-c", "echo to-stdout; echo to-stderr >&2; exit 3"], onlyIfExists: Option.none() }],
        cwd: dir,
        output: outputIn(dir),
      }),
    );
    expect({ status: result.status, stdout: result.stdout, stderr: result.stderr }).toEqual({ status: 3, stdout: "", stderr: "" });
    expect(readFileSync(join(dir, "stdout"), "utf8")).toBe("Running: sh -c echo to-stdout; echo to-stderr >&2; exit 3\nto-stdout\n");
    expect(readFileSync(join(dir, "stderr"), "utf8")).toBe("to-stderr\n");
  });

  test("a directory it cannot enter is a failure it writes down", () => {
    const dir = makeDirectory();
    const result = run(
      shellScript({
        steps: [{ argv: ["touch", "never"], onlyIfExists: Option.none() }],
        cwd: join(dir, "missing"),
        output: outputIn(dir),
      }),
    );
    expect(result.status).toBe(1);
    expect(readFileSync(join(dir, "stderr"), "utf8")).toContain(join(dir, "missing"));
  });
});
