import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { currentEnvironment } from "../common/environment";

/**
 * runLibraryHook as an abstract's hook calls it: a hook made with makeCicdCommandFactory, bundled into an abstract's package
 * and run as its own process, in the package it audits. A script stands in for the installed `jive-library`, in the two
 * places an install puts the library.
 */

// Tests here start several processes, which on a busy machine wait for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "library-hook-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const write = (path: string, text: string) => {
  mkdirSync(dirname(join(scratch, path)), { recursive: true });
  writeFileSync(join(scratch, path), text);
};
const LIBRARY = "node_modules/jive-abstract-library";
const ABSTRACT = "node_modules/jive-abstract-sample";
/** Beside the abstract, as Bun's hoisted install, npm and a package's own folder have it. */
const HOISTED = `hoisted/${ABSTRACT}`;
/** In Bun's isolated store, where only the abstract's own links lead to the library. */
const ISOLATED = `isolated/node_modules/.bun/jive-abstract-sample@1.0.0/${ABSTRACT}`;

write(
  "program.ts",
  `import { Effect, Layer } from "effect";
import { BunRuntime } from "@effect/platform-bun";
import { makeCicdCommandFactory, runLibraryHook } from ${JSON.stringify(join(import.meta.dir, "../../index.ts"))};
const { makeCicdCommand } = makeCicdCommandFactory(Layer.empty);
const audit = makeCicdCommand("audit", "the library's audit", function* () { yield* runLibraryHook("audit"); });
BunRuntime.runMain(Effect.gen(() => audit.run({ flags: {}, args: [] })));`,
);
for (const abstract of [HOISTED, ISOLATED, `none/${ABSTRACT}`]) {
  const { success, logs } = await Bun.build({
    entrypoints: [join(scratch, "program.ts")],
    target: "bun",
    outdir: join(scratch, abstract, "dist"),
    root: scratch,
    plugins: [
      {
        name: "packages from this repository",
        setup: (build) => {
          build.onResolve({ filter: /^(?:effect|@effect\/platform-bun)$/ }, ({ path }) => ({ path: Bun.resolveSync(path, import.meta.dir) }));
        },
      },
    ],
  });
  if (!success) throw new Error(logs.join("\n"));
}
for (const abstract of [HOISTED, ISOLATED]) {
  const library = join(dirname(dirname(abstract)), LIBRARY);
  write(join(library, "package.json"), "{}");
  write(join(library, "bin/jive-library"), `#!/bin/sh\necho "answer to $*"\necho "log in $(pwd) with $LIBRARY_HOOK_TEST" >&2\nexit "$HOOK_EXIT_CODE"\n`);
  chmodSync(join(scratch, library, "bin/jive-library"), 0o755);
}
// Each package under audit names the abstract alone. The isolated one is in a workspace.
write("hoisted/package.json", "{}");
write("none/package.json", "{}");
write("isolated/packages/docs/package.json", "{}");
mkdirSync(join(scratch, "isolated/packages/docs/node_modules"));
symlinkSync(join(scratch, ISOLATED), join(scratch, "isolated/packages/docs", ABSTRACT));

async function runAbstractsAudit(input: { readonly packageDir: string; readonly hookExitCode: number }) {
  const cwd = join(scratch, input.packageDir);
  const child = Bun.spawn([process.execPath, join(ABSTRACT, "dist/program.js")], {
    cwd,
    // PATH holds only the system's commands: the library is not on it.
    env: { ...currentEnvironment(), PATH: "/usr/bin:/bin", LIBRARY_HOOK_TEST: "this environment", HOOK_EXIT_CODE: String(input.hookExitCode) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { cwd, stdout, stderr, exitCode };
}

test.each([
  { install: "hoisted", packageDir: "hoisted", library: `hoisted/${LIBRARY}` },
  { install: "isolated", packageDir: "isolated/packages/docs", library: join(dirname(dirname(ISOLATED)), LIBRARY) },
])(
  "runs the hook of the library the abstract depends on in a $install install, here, with this environment and only the hook's output on stdout",
  async ({ packageDir, library }) => {
    const { cwd, stdout, stderr, exitCode } = await runAbstractsAudit({ packageDir, hookExitCode: 0 });
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
    expect(stdout).toBe("answer to cicd audit\n");
    expect(stderr).toContain(`Running jive-abstract-library's audit hook: ${join(scratch, library, "bin/jive-library")} cicd audit`);
    expect(stderr).toContain(`log in ${cwd} with this environment`);
  },
);

test("fails the calling hook when the library's hook fails", async () => {
  const { stderr, exitCode } = await runAbstractsAudit({ packageDir: "hoisted", hookExitCode: 3 });
  expect(exitCode).toBe(1);
  expect(stderr).toContain("✗ jive-library cicd audit exited 3");
});

test("fails, saying where it looked and what the abstract must do, when the library is not installed", async () => {
  const { cwd, stdout, stderr, exitCode } = await runAbstractsAudit({ packageDir: "none", hookExitCode: 0 });
  expect({ stdout, exitCode }).toEqual({ stdout: "", exitCode: 1 });
  expect(stderr).toContain(`✗ jive-abstract-library is not installed for ${join(cwd, ABSTRACT, "dist")} or ${cwd}, so its audit hook can't run`);
  expect(stderr).toContain(`must have it in its "dependencies"`);
});
