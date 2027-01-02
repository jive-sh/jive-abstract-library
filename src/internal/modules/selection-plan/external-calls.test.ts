import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { posix } from "node:path";
import { VIRTUAL_ROOT, classifyReadPath } from "./const-eval";
import { classifyCall, classifyCommand, isResolvedCommand, isResolvedRead } from "./external-calls";

const words = (...parts: ReadonlyArray<string | 0>): ReadonlyArray<Option.Option<string>> =>
  parts.map((part) => (typeof part === "string" ? Option.some(part) : Option.none()));

describe("classifyCall", () => {
  test.each([
    { declaredIn: "/repo/node_modules/@types/node/fs.d.ts", name: "readFileSync", effect: "Reads" },
    { declaredIn: "/repo/node_modules/@types/node/fs.d.ts", name: "writeFileSync", effect: "Neither" },
    { declaredIn: "C:\\repo\\node_modules\\@types\\node\\fs\\promises.d.ts", name: "readdir", effect: "Reads" },
    { declaredIn: "/repo/node_modules/@types/node/child_process.d.ts", name: "execFile", effect: "Starts" },
    { declaredIn: "/repo/node_modules/bun-types/bun.d.ts", name: "file", effect: "Reads" },
    { declaredIn: "/repo/node_modules/bun-types/bun.d.ts", name: "spawnSync", effect: "Starts" },
    { declaredIn: "/repo/node_modules/bun-types/bun.d.ts", name: "hash", effect: "Neither" },
    { declaredIn: "/repo/node_modules/effect/dist/FileSystem.d.ts", name: "readFileString", effect: "Reads" },
    { declaredIn: "/repo/node_modules/effect/dist/unstable/process/ChildProcess.d.ts", name: "make", effect: "Starts" },
    { declaredIn: "src/internal/modules/os-platform/interface.ts", name: "spawnProcess", effect: "Starts" },
    { declaredIn: "/repo/node_modules/jive-abstract-library/src/internal/modules/os-platform/interface.ts", name: "runDetached", effect: "Starts" },
    { declaredIn: "src/billing.ts", name: "readFile", effect: "Neither" },
  ])("$name declared in $declaredIn: $effect", ({ declaredIn, name, effect }) => {
    expect(classifyCall({ declaredIn, name })._tag).toBe(effect);
  });
});

describe("isResolvedCommand", () => {
  test.each([
    { name: "a file-blind outside tool", command: words("echo", 0), resolved: true },
    { name: "a file-blind outside tool by its path", command: words("/bin/sleep", "1"), resolved: true },
    { name: "a process-table query tool by its path", command: words("/bin/ps", "-p", 0), resolved: true },
    { name: "git with computed arguments is not exempt", command: words("git", "show", 0), resolved: false },
    { name: "git by its path is not exempt", command: words("/usr/bin/git", "status"), resolved: false },
    { name: "git diff is not exempt", command: words("git", "diff"), resolved: false },
    { name: "gh is not exempt", command: words("gh", "repo", "view"), resolved: false },
    { name: "tar is not exempt", command: words("tar", "-cf", "out.tar", "."), resolved: false },
    { name: "cp is not exempt", command: words("cp", "a", "b"), resolved: false },
    { name: "ln is not exempt", command: words("ln", "-s", "a", "b"), resolved: false },
    { name: "ls is not exempt", command: words("ls"), resolved: false },
    { name: "cat is not exempt", command: words("cat", "README.md"), resolved: false },
    { name: "a runtime given a script by a literal path", command: words("bun", "src/cli.ts", "90"), resolved: true },
    { name: "a runtime with flags before its script", command: words("node", "--enable-source-maps", "dist/cli.js"), resolved: true },
    { name: "a runtime with a preload flag before its script", command: words("bun", "--preload", "setup.ts", "src/cli.ts"), resolved: false },
    { name: "bun -e requires module parsing so words alone do not resolve it", command: words("bun", "-e", "console.log(1)"), resolved: false },
    { name: "a runtime given a computed script", command: words("bun", 0), resolved: false },
    { name: "a package script by name", command: words("bun", "run", "build"), resolved: false },
    { name: "a nested test run", command: words("bun", "test"), resolved: false },
    { name: "bunx", command: words("bunx", "tsc"), resolved: false },
    { name: "a computed program", command: words(0, "src/cli.ts"), resolved: false },
    { name: "the package's own command", command: words("jive-library", "cicd", "audit"), resolved: false },
    { name: "no argument", command: words(), resolved: false },
  ])("$name: $resolved", ({ command, resolved }) => {
    expect(isResolvedCommand(command)).toBe(resolved);
  });
});

describe("classifyCommand", () => {
  test("recognizes bun -e and bun --eval with a constant code string as BunEval", () => {
    expect(classifyCommand(words("bun", "-e", 'import "./a"'))).toMatchObject({ _tag: "BunEval", code: 'import "./a"' });
    expect(classifyCommand(words("/__jive_runtime__/bun", "--eval", "1 + 1"))).toMatchObject({ _tag: "BunEval", code: "1 + 1" });
    expect(classifyCommand(words("bun", "-e", 0))._tag).toBe("Computed");
  });
});

describe("isResolvedRead", () => {
  test.each([
    { name: "a literal path", path: words("fixtures/a.json"), resolved: true },
    { name: "a computed path", path: words(0), resolved: false },
    { name: "no argument", path: words(), resolved: false },
  ])("$name: $resolved", ({ path, resolved }) => {
    expect(isResolvedRead(path)).toBe(resolved);
  });
});

describe("classifyReadPath", () => {
  const files = new Set(["fixtures/a.json", "src/convex/onlyImporter.test.ts"]);
  const folders = new Set(["fixtures", "src", "src/convex"]);

  test("normalizes trailing slash on VIRTUAL_ROOT to '.' instead of empty string", () => {
    const joinedRoot = posix.join(VIRTUAL_ROOT, "src/convex", "../../");
    expect(joinedRoot).toBe(`${VIRTUAL_ROOT}/`);
    expect(classifyReadPath({ pathText: joinedRoot, file: "src/convex/onlyImporter.test.ts", files, folders })).toEqual({
      _tag: "Generated",
      file: ".",
    });
    expect(classifyReadPath({ pathText: VIRTUAL_ROOT, file: "src/convex/onlyImporter.test.ts", files, folders })).toEqual({
      _tag: "Generated",
      file: ".",
    });
    expect(classifyReadPath({ pathText: `${VIRTUAL_ROOT}/fixtures/`, file: "src/convex/onlyImporter.test.ts", files, folders })).toEqual({
      _tag: "Tracked",
      paths: ["fixtures"],
    });
  });
});
