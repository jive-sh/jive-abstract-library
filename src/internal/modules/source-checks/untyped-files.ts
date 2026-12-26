import { type FileSystem, Option } from "effect";
import type { EffectGen } from "effective-modules";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, cannotFollowLinks } from "../../common/typescript";
import type { LibraryModules } from "../index";
import { findUntypedFolders } from "./nested-packages";
import { type PackageFiles, findTsconfigs } from "./package-files";

/** Files whose types can't be known, which the rules that need types leave out. */
export interface UntypedFiles {
  readonly files: ReadonlyArray<string>;
  /** How many files, where, and why, as the audit says it. */
  readonly description: string;
}

/**
 * Every file whose types can't be known. TypeScript that nothing excuses is never one of them, whatever the package lacks:
 * without a tsconfig.json it fails the type check and the rules that need one.
 */
export function* findUntypedFiles(input: PackageFiles): EffectGen<ReadonlyArray<UntypedFiles>, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const { rootDir, files } = input;
  // The type check fails on this, so nothing escapes through it.
  if (yield* cannotFollowLinks(rootDir)) {
    return [{ files, description: `every file: no dependency has types until ${TSCONFIG_FILE} says "preserveSymlinks": false` }];
  }

  const scripts = yield* findTsconfigs({ rootDir, files: files.filter((file) => !TYPESCRIPT_FILE.test(file)) });
  // With a tsconfig.json, `bun lint` itself leaves out the JavaScript it doesn't cover.
  const bare = scripts.filter(({ maybeTsconfig }) => Option.isNone(maybeTsconfig)).map(({ file }) => file);
  const folders = yield* findUntypedFolders(input);
  return [
    ...(bare.length === 0 ? [] : [{ files: bare, description: `${bare.length} JavaScript file(s): no ${TSCONFIG_FILE} says what types they can use` }]),
    ...folders.map(({ folder, files: untyped, total, missing }) => ({
      files: untyped,
      description: `${untyped.length} of the ${total} files in ${folder}: they import what isn't there (${missing.join(", ")})`,
    })),
  ];
}
