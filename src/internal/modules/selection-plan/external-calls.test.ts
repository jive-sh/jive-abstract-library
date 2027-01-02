import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { classifyCall, isResolvedCommand, isResolvedRead } from "./external-calls";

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
    { name: "an outside tool with computed arguments", command: words("git", "show", 0), resolved: true },
    { name: "a runtime given a script by a literal path", command: words("bun", "src/cli.ts", "90"), resolved: true },
    { name: "a runtime with flags before its script", command: words("node", "--enable-source-maps", "dist/cli.js"), resolved: true },
    { name: "a runtime given a computed script", command: words("bun", 0), resolved: false },
    { name: "a package script by name", command: words("bun", "run", "build"), resolved: false },
    { name: "a nested test run", command: words("bun", "test"), resolved: false },
    { name: "bunx", command: words("bunx", "tsc"), resolved: false },
    { name: "a computed program", command: words(0, "src/cli.ts"), resolved: false },
    { name: "the package's own command", command: words("jive-library", "cicd", "audit"), resolved: false },
    { name: "an outside tool by its path", command: words("/usr/bin/git", "status"), resolved: true },
    { name: "no argument", command: words(), resolved: false },
  ])("$name: $resolved", ({ command, resolved }) => {
    expect(isResolvedCommand(command)).toBe(resolved);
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
