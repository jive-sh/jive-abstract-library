import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, Result, pipe } from "effect";
import { findParentTraversalReferences, findParentTraversalScripts, refuseParentTraversalScriptsIn } from "./package-scripts";

const scratch = mkdtempSync(join(tmpdir(), "jive-package-scripts-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("findParentTraversalReferences", () => {
  test.each([
    { label: "installed binary", command: "jive-library cicd build" },
    {
      label: "chained local scripts",
      command: "bun src/entrypoints/jive-library.ts cicd audit && bun src/internal/commands/maintainer/main.ts compiled-binary-tests",
    },
    { label: "dot-relative script", command: "bun ./scripts/check.ts" },
    { label: "env var and local entrypoint", command: "JIVE_ORGANIZATION=jive-sh bun src/entrypoints/jive-library.ts cicd deploy" },
    { label: "flags with local path", command: "bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig" },
    { label: "git two-dot range", command: "git diff main..HEAD" },
    { label: "git remote branch range", command: "git diff origin/main..HEAD" },
    { label: "git slash-to-slash range", command: "git diff origin/main..origin/feature" },
    { label: "git three-dot range", command: "git diff main...HEAD" },
    { label: "git open-start range", command: "git log ..HEAD" },
    { label: "git open-end range", command: "git log main.." },
    { label: "bare ellipsis", command: "echo ..." },
    { label: "quoted ellipsis", command: 'echo "loading..."' },
    { label: "spread syntax in inline JS", command: "bun -e 'const xs = [...a, ...b]'" },
    { label: "double-dot filename", command: "bun ./foo..bar/script.ts" },
    { label: "double-dot hidden name", command: "echo ..hidden" },
    { label: "sed regex with two dots", command: "sed 's/../x/g' file.txt" },
    { label: "in-folder normalized path", command: "bun src/../src/index.ts" },
    { label: "deep in-folder normalized path", command: "bun a/b/../../src/index.ts" },
    { label: "HTTPS URL with git range", command: "curl -fsSL https://github.com/org/repo/compare/main..HEAD" },
    { label: "HTTPS URL with dot-dot segment", command: "curl -fsSL https://example.com/a/../b" },
    { label: "file URL inside folder", command: "bun add file:./local-pkg" },
    { label: "JSON payload", command: 'printf \'%s\\n\' \'{"tasks":[{"id":"base","runsOn":"ubuntu-latest"}]}\'' },
    { label: "current directory dot", command: "bun test ." },
  ])("accepts valid script ($label)", ({ command }) => {
    expect(findParentTraversalReferences(command)).toEqual([]);
  });

  test.each([
    {
      label: "single-level sibling checkout",
      command: "bun ../jive-abstract-library/src/entrypoints/jive-library.ts cicd build",
      expected: ["../jive-abstract-library/src/entrypoints/jive-library.ts"],
    },
    {
      label: "two-level sibling checkout",
      command: "bun ../../jive-abstract-library/src/entrypoints/jive-library.ts cicd build",
      expected: ["../../jive-abstract-library/src/entrypoints/jive-library.ts"],
    },
    {
      label: "double-quoted parent path",
      command: 'bun "../jive-abstract-library/src/entrypoints/jive-library.ts" cicd build',
      expected: ["../jive-abstract-library/src/entrypoints/jive-library.ts"],
    },
    {
      label: "single-quoted parent path with spaces",
      command: "bun '../my sibling/tool.ts'",
      expected: ["../my sibling/tool.ts"],
    },
    {
      label: "Windows single-backslash traversal",
      command: "bun ..\\jive-abstract-library\\src\\entrypoints\\jive-library.ts cicd build",
      expected: ["..\\jive-abstract-library\\src\\entrypoints\\jive-library.ts"],
    },
    {
      label: "Windows double-backslash traversal",
      command: "bun ..\\\\tool.ts",
      expected: ["..\\\\tool.ts"],
    },
    {
      label: "quoted Windows traversal",
      command: 'bun ".\\..\\escape.ts"',
      expected: [".\\..\\escape.ts"],
    },
    {
      label: "Windows trailing backslash traversal",
      command: "dir ..\\ && echo done",
      expected: ["..\\"],
    },
    {
      label: "dot-slash then parent traversal",
      command: "bun ./../escape.ts",
      expected: ["./../escape.ts"],
    },
    {
      label: "nested directory escaping above root",
      command: "bun dir/../../escape.ts",
      expected: ["dir/../../escape.ts"],
    },
    {
      label: "cd to parent directory",
      command: "cd .. && bun run build",
      expected: [".."],
    },
    {
      label: "quoted bare parent directory",
      command: 'cd ".." && ls',
      expected: [".."],
    },
    {
      label: "flag value with equals",
      command: "bun --config=../tsconfig.json build",
      expected: ["../tsconfig.json"],
    },
    {
      label: "flag value with bare parent",
      command: "bun --cwd=.. test",
      expected: [".."],
    },
    {
      label: "env var assignment",
      command: "CONFIG=../shared.json bun run start",
      expected: ["../shared.json"],
    },
    {
      label: "PATH colon-separated entry",
      command: "PATH=../bin:$PATH bun test",
      expected: ["../bin"],
    },
    {
      label: "NODE_PATH colon-separated entry",
      command: "NODE_PATH=.:../lib bun test",
      expected: ["../lib"],
    },
    {
      label: "comma-separated flag paths",
      command: "bun --watch=src,../other test",
      expected: ["../other"],
    },
    {
      label: "shell redirection without space",
      command: "bun src/index.ts >../out.txt",
      expected: ["../out.txt"],
    },
    {
      label: "stderr redirection without space",
      command: "bun src/index.ts 2>../err.txt",
      expected: ["../err.txt"],
    },
    {
      label: "subshell command substitution",
      command: "bun $(../resolve-tool.sh)",
      expected: ["../resolve-tool.sh"],
    },
    {
      label: "backtick command substitution",
      command: "bun `../resolve-tool.sh`",
      expected: ["../resolve-tool.sh"],
    },
    {
      label: "sh -c double-quoted subcommand",
      command: 'sh -c "bun ../tool.ts && cd .."',
      expected: ["../tool.ts", ".."],
    },
    {
      label: "bash -c single-quoted subcommand",
      command: "bash -c 'cd ../sibling && bun test'",
      expected: ["../sibling"],
    },
    {
      label: "inline eval importing parent path",
      command: "bun -e 'import(\"../jive-abstract-library\")'",
      expected: ["../jive-abstract-library"],
    },
    {
      label: "file scheme parent traversal",
      command: "bun add file:../sibling",
      expected: ["file:../sibling"],
    },
    {
      label: "file double-slash scheme parent traversal",
      command: "bun add file://../sibling",
      expected: ["file://../sibling"],
    },
    {
      label: "PWD variable parent traversal",
      command: "bun $PWD/../sibling.ts",
      expected: ["$PWD/../sibling.ts"],
    },
    {
      label: "braced PWD variable parent traversal",
      command: "bun ${PWD}/../sibling.ts",
      expected: ["${PWD}/../sibling.ts"],
    },
    {
      label: "Windows CD variable parent traversal",
      command: "bun %CD%\\..\\sibling.ts",
      expected: ["%CD%\\..\\sibling.ts"],
    },
  ])("rejects parent traversal ($label)", ({ command, expected }) => {
    expect(findParentTraversalReferences(command)).toEqual(expected);
  });
});

describe("findParentTraversalScripts and refuseParentTraversalScriptsIn", () => {
  test("reports every offending script while ignoring clean scripts and non-string values", () => {
    const findings = findParentTraversalScripts({
      scripts: {
        build: "jive-library cicd build",
        "build:local": "bun ../jive-abstract-library/src/entrypoints/jive-library.ts cicd build",
        "deploy:local": "bun ../jive-abstract-library/src/entrypoints/jive-library.ts cicd deploy",
        diff: "git diff main..HEAD",
        malformed: 42,
      },
    });
    expect(findings).toEqual([
      {
        scriptName: "build:local",
        command: "bun ../jive-abstract-library/src/entrypoints/jive-library.ts cicd build",
        references: ["../jive-abstract-library/src/entrypoints/jive-library.ts"],
      },
      {
        scriptName: "deploy:local",
        command: "bun ../jive-abstract-library/src/entrypoints/jive-library.ts cicd deploy",
        references: ["../jive-abstract-library/src/entrypoints/jive-library.ts"],
      },
    ]);
  });

  test("returns empty when scripts field is absent or manifest is not an object", () => {
    expect(findParentTraversalScripts({ name: "sample" })).toEqual([]);
    expect(findParentTraversalScripts("not-an-object")).toEqual([]);
  });

  test("refuseParentTraversalScriptsIn passes when package.json is absent or has clean scripts", async () => {
    const emptyDir = mkdtempSync(join(scratch, "empty-"));
    const missingResult = await Effect.runPromise(pipe(refuseParentTraversalScriptsIn(emptyDir), Effect.result, Effect.provide(BunFileSystem.layer)));
    expect(Result.isSuccess(missingResult)).toBe(true);

    const cleanDir = mkdtempSync(join(scratch, "clean-"));
    writeFileSync(
      join(cleanDir, "package.json"),
      JSON.stringify({ name: "clean", scripts: { build: "jive-library cicd build", diff: "git diff main..HEAD" } }),
    );
    const cleanResult = await Effect.runPromise(pipe(refuseParentTraversalScriptsIn(cleanDir), Effect.result, Effect.provide(BunFileSystem.layer)));
    expect(Result.isSuccess(cleanResult)).toBe(true);
  });

  test("refuseParentTraversalScriptsIn fails naming each offending script and parent reference", async () => {
    const badDir = mkdtempSync(join(scratch, "bad-"));
    writeFileSync(
      join(badDir, "package.json"),
      JSON.stringify({
        name: "bad",
        scripts: {
          "build:local": "bun ../../jive-abstract-library/src/entrypoints/jive-library.ts cicd build",
          "cd:escape": "cd .. && ls",
        },
      }),
    );

    const result = await Effect.runPromise(pipe(refuseParentTraversalScriptsIn(badDir), Effect.result, Effect.provide(BunFileSystem.layer)));
    expect(Result.isFailure(result)).toBe(true);
    const message = Option.getOrThrow(Result.getFailure(result));
    expect(message).toContain(
      'package.json script "build:local" references a parent directory ("../../jive-abstract-library/src/entrypoints/jive-library.ts")',
    );
    expect(message).toContain('package.json script "cd:escape" references a parent directory ("..")');
  });
});
