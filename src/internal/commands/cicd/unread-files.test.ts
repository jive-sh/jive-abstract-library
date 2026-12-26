import { expect, test } from "bun:test";
import { Option } from "effect";
import { type UnreadFile, UnreadReason, describeUnread } from "./unread-files";

/** The list's words and length. audit.test.ts runs it on packages. */

const inNone = (files: ReadonlyArray<string>): ReadonlyArray<UnreadFile> => files.map((file) => ({ file, reason: UnreadReason.InNone() }));
const numbered = (folder: string, count: number) => Array.from({ length: count }, (_, index) => `${folder}/file-${index + 1}.ts`);

test("gives every reason once, with each file, config or folder it applies to and what to do", () => {
  const unread: ReadonlyArray<UnreadFile> = [
    ...inNone(["test/hooks.test.ts", "test/fakes/api.ts", "scripts/run.ts", "config.ts"]),
    { file: "worker/a.ts", reason: UnreadReason.InAnother({ tsconfig: "tsconfig.check.json" }) },
    { file: "component/b.ts", reason: UnreadReason.InAnother({ tsconfig: "tsconfig.check.json" }) },
    { file: "dashboard/c.ts", reason: UnreadReason.InAnother({ tsconfig: "tsconfig.dashboard.json" }) },
    { file: "design/src/d.ts", reason: UnreadReason.InItsFolders({ tsconfig: "design/tsconfig.json" }) },
    { file: "src/view.tsx", reason: UnreadReason.Shadowed({ by: "src/view.ts" }) },
    { file: "test/fixture/e.ts", reason: UnreadReason.Uninstalled({ folder: "test/fixture" }) },
  ];
  expect(describeUnread({ unread, total: 40 })).toEqual(
    Option.some(
      [
        "The type check doesn't read 9 of the 40 TypeScript files git tracks, so a type error in one passes. A later version of jive-abstract-library will fail on it:",
        '  4 in no tsconfig. Add their folders to "include" in tsconfig.json, or take them out of its "exclude":',
        "    test/: hooks.test.ts, fakes/api.ts",
        "    scripts/: run.ts",
        "    ./: config.ts",
        "  3 only in another tsconfig, which this audit doesn't run. Add them to tsconfig.json as well, or, if they need other options, move that config to tsconfig.json in their folder:",
        "    tsconfig.check.json: 2 in worker/, component/",
        "    tsconfig.dashboard.json: 1 in dashboard/",
        "  1 in a tsconfig.json of their own folder, which that version reads: nothing to set up:",
        "    design/tsconfig.json: 1 in design/",
        "  1 skipped, since TypeScript reads one of two files whose names differ only in extension. Rename one:",
        "    src/view.tsx, beside src/view.ts",
        "  1 more can't be checked, as the dependencies of test/fixture aren't installed",
      ].join("\n"),
    ),
  );
});

test("stays short however many files there are", () => {
  const unread = [
    ...inNone([...numbered("test", 70), ...numbered("scripts", 20)]),
    ...numbered("app", 300).map((file) => ({ file, reason: UnreadReason.InAnother({ tsconfig: "tsconfig.check.json" }) })),
  ];
  const lines = Option.getOrThrow(describeUnread({ unread, total: 500 })).split("\n");
  expect(lines).toHaveLength(6);
  expect(lines.filter((line) => line.startsWith("    test/: file-1.ts, ") && line.endsWith(", file-20.ts and 50 more"))).toHaveLength(1);
  expect(lines.filter((line) => line.endsWith(", file-20.ts"))).toHaveLength(1);
  expect(lines).toContain("    tsconfig.check.json: 300 in app/");
});

test("says nothing when the only files left are in packages whose dependencies aren't installed", () => {
  const unread = [{ file: "test/fixture/e.ts", reason: UnreadReason.Uninstalled({ folder: "test/fixture" }) }];
  expect(describeUnread({ unread, total: 2 })).toEqual(Option.none());
  expect(describeUnread({ unread: [], total: 2 })).toEqual(Option.none());
});
