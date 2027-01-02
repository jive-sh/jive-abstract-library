import { Effect, FileSystem, Option, pipe } from "effect";
import { join } from "node:path";
import { NODE_MODULES_DIR } from "../../common/constants";
import { ifPresent } from "../os-platform/if-present";

/** The file names `bun test` runs (https://bun.com/docs/test/discovery), in any case. */
export const TEST_FILE = /[._](?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/i;

/**
 * Whether `bun test` finds a file to run in the package: it looks in every folder, one .gitignore lists or a link leads to
 * included, but node_modules and those whose name starts with a dot.
 */
export const hasTestFile = (rootDir: string): Effect.Effect<boolean, string, FileSystem.FileSystem> =>
  pipe(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folders = new Set([yield* fs.realPath(rootDir)]);
      // A Set visits what is added while it is walked, and a folder that several links lead to once.
      for (const folder of folders) {
        const names = (yield* fs.readDirectory(folder)).filter((name) => name !== NODE_MODULES_DIR && !name.startsWith("."));
        if (names.some((name) => TEST_FILE.test(name))) return true;
        for (const path of names.map((name) => join(folder, name))) {
          const maybeInfo = yield* ifPresent(fs.stat(path));
          if (Option.exists(maybeInfo, ({ type }) => type === "Directory")) folders.add(yield* fs.realPath(path));
        }
      }
      return false;
    }),
    Effect.mapError((e) => `Cannot look for test files: ${e.message}`),
  );
