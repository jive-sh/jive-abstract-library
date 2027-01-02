import { Effect, FileSystem, Option, pipe } from "effect";
import { dirname, join } from "node:path";
import { NODE_MODULES_DIR, PACKAGE_JSON_FILE } from "../../common/constants";

/**
 * The folder of an installed package, found as Node.js finds it for a file in one of `folders`, tried in order: in the
 * nearest node_modules at or above the folder's real path. So it is found wherever a package manager put it: in the
 * package's own node_modules, in a workspace's, or beside the package that depends on it in Bun's isolated store.
 *
 * Bun's own resolver would download a package it doesn't find.
 */
export function findPackage(input: {
  readonly name: string;
  readonly folders: ReadonlyArray<string>;
}): Effect.Effect<Option.Option<string>, string, FileSystem.FileSystem> {
  return pipe(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      for (const start of input.folders) {
        for (let folder = yield* fs.realPath(start); ; folder = dirname(folder)) {
          const packageDir = join(folder, NODE_MODULES_DIR, input.name);
          if (yield* fs.exists(join(packageDir, PACKAGE_JSON_FILE))) return Option.some(packageDir);
          if (folder === dirname(folder)) break;
        }
      }
      return Option.none();
    }),
    Effect.mapError((e) => `Cannot look for ${input.name}: ${e.message}`),
  );
}
