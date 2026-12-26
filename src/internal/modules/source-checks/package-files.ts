import { resolve } from "node:path";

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
