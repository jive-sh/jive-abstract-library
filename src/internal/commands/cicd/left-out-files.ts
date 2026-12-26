import { Array as Arr, Effect, Equal, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import { OUTDIR, PACKAGE_JSON_FILE } from "../../common/constants";
import { checkEnvironment } from "../../common/environment";
import { readManifestFile } from "../../common/manifest-file";
import { runEvery } from "../../common/run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, filesReadBy, typeScriptDir } from "../../common/typescript";
import { libraryModules, type LibraryModules } from "../../modules";
import { SPAWN_PROCESS_DEFAULTS } from "../../modules/os-platform/interface";
import { findUntypedFolders } from "../../modules/source-checks/nested-packages";
import { type PackageFiles, findTsconfigs } from "../../modules/source-checks/package-files";
import checkTypesText from "./check-types.cjs" with { type: "text" };

type TypeCheckModules = LibraryModules.OSPlatform | LibraryModules.Git | FileSystem.FileSystem;

/** Embedded as text because the published CLI is a compiled binary with no source files on disk for `node` to run. */
const CHECK_TYPES = Schema.decodeUnknownSync(Schema.String)(checkTypesText);

/** A file that only declares types: with the shared settings TypeScript checks none of these, read or not. */
const DECLARATION_FILE = /\.d\.(?:[^./]+\.)?[cm]?ts$/;

/** The TypeScript files git tracks, but for one deleted and not committed yet, and those that only declare types. */
function* listTypeScript(rootDir: string): EffectGen<ReadonlyArray<string>, string, TypeCheckModules> {
  const fs = yield* FileSystem.FileSystem;
  const tracked = (yield* (yield* libraryModules.Git).listTrackedFiles()).filter((file) => TYPESCRIPT_FILE.test(file) && !DECLARATION_FILE.test(file));
  return yield* Effect.filter(tracked, (file) => Effect.mapError(fs.exists(resolve(rootDir, file)), (e) => e.message), { concurrency: 16 });
}

/**
 * Those that `tsc -p tsconfig.json` doesn't read: neither included nor imported by one that is. It leaves out, and says so, the
 * packages inside this one, such as a fixture or a template, whose dependencies nobody installed.
 */
function* findLeftOut(input: PackageFiles): EffectGen<ReadonlyArray<string>, string, TypeCheckModules> {
  const { rootDir, files } = input;
  const read = yield* filesReadBy(resolve(rootDir, TSCONFIG_FILE));
  const unread = files.filter((file) => !read.has(resolve(rootDir, file)));
  // Every file of a folder tells whether its dependencies are installed, not only the ones left out.
  const folders = (yield* findUntypedFolders(input)).map(({ folder }) => folder).filter((folder) => unread.some((file) => file.startsWith(`${folder}/`)));
  const checkable = unread.filter((file) => !folders.some((folder) => file.startsWith(`${folder}/`)));
  if (checkable.length < unread.length) {
    const uninstalled = unread.length - checkable.length;
    yield* Effect.log(`${uninstalled} TypeScript file(s) can't be type-checked, as the dependencies of ${folders.join(", ")} aren't installed`);
  }
  return checkable;
}

const Named = Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String) });
/** What the package.json in a folder is called; none when there is no such file, or it says no name. */
function* findPackageName(folder: string): EffectGen<Option.Option<string>, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const path = resolve(folder, PACKAGE_JSON_FILE);
  if (!(yield* Effect.mapError(fs.exists(path), (e) => e.message))) return Option.none();
  const { name } = yield* pipe(
    Schema.decodeUnknownEffect(Named)(yield* readManifestFile(path)),
    Effect.mapError((e) => `${path} can't be read: ${e.message}`),
  );
  return name;
}

/** The package under its own name, as its build left it: each abstract's build has a folder of its own for it in dist. */
interface BuiltPackage {
  readonly name: string;
  readonly folder: string;
}
function* findBuiltPackage(rootDir: string): EffectGen<Option.Option<BuiltPackage>, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const maybeName = yield* findPackageName(rootDir);
  const outDir = resolve(rootDir, OUTDIR);
  if (Option.isNone(maybeName) || !(yield* Effect.mapError(fs.exists(outDir), (e) => e.message))) return Option.none();
  const inside = [...(yield* Effect.mapError(fs.readDirectory(outDir), (e) => e.message))].sort().map((each) => resolve(outDir, each));
  const folders = yield* Effect.filter(inside, (path) =>
    pipe(
      fs.stat(path),
      Effect.map(({ type }) => type === "Directory"),
      Effect.mapError((e) => e.message),
    ),
  );
  const names = yield* Effect.forEach(folders, (folder) =>
    Effect.map(
      Effect.gen(() => findPackageName(folder)),
      (maybeOther) => ({ folder, maybeOther }),
    ),
  );
  return Option.map(
    Arr.findFirst(names, ({ maybeOther }) => Equal.equals(maybeOther, maybeName)),
    ({ folder }) => ({ name: maybeName.value, folder }),
  );
}

/** Type-checks files with the options of one tsconfig.json, by its path. */
function* checkWith(
  input: PackageFiles & { readonly tsconfig: string; readonly maybeBuilt: Option.Option<BuiltPackage> },
): EffectGen<void, string, TypeCheckModules> {
  const { rootDir, files, maybeBuilt } = input;
  const tsconfig = relative(rootDir, input.tsconfig).split(sep).join("/");
  yield* Effect.log(`Type-checking ${files.length} TypeScript file(s) more with the options of ${tsconfig}`);
  const checking = {
    typeScriptDir: yield* typeScriptDir(rootDir),
    tsconfig: input.tsconfig,
    files: files.map((file) => resolve(rootDir, file)),
    // A list, so that the script reads one that isn't there as no entry.
    built: Option.toArray(maybeBuilt),
  };
  const { exitCode } = yield* (yield* libraryModules.OSPlatform).spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: "node",
    args: ["-e", CHECK_TYPES, JSON.stringify(checking)],
    maybeEnv: Option.some(yield* Effect.sync(checkEnvironment)),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode !== 0) return yield* Effect.fail(`the type check of files that ${TSCONFIG_FILE} leaves out exited ${exitCode}, with the options of ${tsconfig}`);
}

/**
 * Type-checks every TypeScript file git tracks that the package's tsconfig.json leaves out, each with the options of the
 * tsconfig.json nearest to it, as the rules that need types do. So a test, a script or a folder with a config of its own is
 * checked without anyone having to include it.
 */
export function* checkLeftOutFiles(): EffectGen<void, string, TypeCheckModules> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const tracked = yield* listTypeScript(rootDir);
  if (tracked.length === 0) return;
  const files = yield* findLeftOut({ rootDir, files: tracked });
  const groups = pipe(
    yield* findTsconfigs({ rootDir, files }),
    Arr.flatMap(({ file, maybeTsconfig }) => Option.toArray(Option.map(maybeTsconfig, (tsconfig) => ({ file, tsconfig })))),
    Arr.groupBy(({ tsconfig }) => tsconfig),
  );
  const maybeBuilt = yield* findBuiltPackage(rootDir);
  yield* runEvery(
    Object.entries(groups).map(([tsconfig, group]) => Effect.gen(() => checkWith({ rootDir, tsconfig, maybeBuilt, files: group.map(({ file }) => file) }))),
  );
}
