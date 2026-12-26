import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { TSCONFIG_FILE } from "../../common/typescript";

/** Files of a package, by `/`-separated path from its root. */
export interface PackageFiles {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
}

/** The folders a file is in, nearest first, up to the package's own. */
export function foldersOf(input: { readonly rootDir: string; readonly file: string }): ReadonlyArray<string> {
  const parts = input.file.split("/");
  return parts.map((_, index) => resolve(input.rootDir, ...parts.slice(0, parts.length - 1 - index)));
}

/** Each file with the tsconfig.json it belongs to: the nearest one above it in the package. */
export function* findTsconfigs(
  input: PackageFiles,
): EffectGen<ReadonlyArray<{ readonly file: string; readonly maybeTsconfig: Option.Option<string> }>, string, FileSystem.FileSystem> {
  const { rootDir, files } = input;
  const fs = yield* FileSystem.FileSystem;
  const folders = Arr.dedupe(files.flatMap((file) => foldersOf({ rootDir, file })));
  const configured = yield* pipe(
    Effect.filter(folders, (folder) => fs.exists(resolve(folder, TSCONFIG_FILE)), { concurrency: "unbounded" }),
    Effect.mapError((e) => e.message),
  );
  return files.map((file) => ({
    file,
    maybeTsconfig: pipe(
      foldersOf({ rootDir, file }),
      Arr.findFirst((folder) => configured.includes(folder)),
      Option.map((folder) => resolve(folder, TSCONFIG_FILE)),
    ),
  }));
}
