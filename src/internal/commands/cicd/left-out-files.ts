import { Array as Arr, Effect, Equal, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import { OUTDIR, PACKAGE_JSON_FILE } from "../../common/constants";
import { checkEnvironment } from "../../modules/os-platform/environment";
import { readManifestFile } from "../../modules/package/manifest-file";
import { runEvery } from "../../public/run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, filesReadBy, typeScriptDir } from "../../modules/typescript/tsconfig";
import { libraryModules, type LibraryModules } from "../../modules";
import { PLATFORMS } from "../../modules/builder/interface";
import { SPAWN_PROCESS_DEFAULTS } from "../../modules/os-platform/interface";
import { findUntypedFolders } from "../../modules/source-checks/nested-packages";
import { type PackageFiles, findTsconfigs } from "../../modules/source-checks/package-files";
import { refuseRelaxedOptions } from "../../modules/source-checks/strict-options";
import checkTypesText from "./check-types.cjs" with { type: "text" };

type TypeCheckModules = LibraryModules.OSPlatform | LibraryModules.Git | FileSystem.FileSystem;

/** Embedded as text because the published CLI is a compiled binary with no source files on disk for `node` to run. */
const CHECK_TYPES = Schema.decodeUnknownSync(Schema.String)(checkTypesText);

/** What check-types.cjs exits with when a file imports the package by its own name and no build left it anywhere. */
const NEEDS_BUILD = 3;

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
  const folders = Arr.dedupe((yield* findUntypedFolders(input)).map(({ folder }) => folder)).filter((folder) =>
    unread.some((file) => file.startsWith(`${folder}/`)),
  );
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

/** The folders of a build that hold a program for one platform, under the package's own name too. */
const PLATFORM_FOLDERS: ReadonlySet<string> = new Set(PLATFORMS.map(({ id }) => id));

/** The package under its own name. Each abstract's build has a folder of its own for it in dist, and there is none before a build. */
interface OwnPackage {
  readonly name: string;
  readonly maybeBuiltIn: Option.Option<string>;
}
function* findOwnPackage(rootDir: string): EffectGen<Option.Option<OwnPackage>, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const maybeName = yield* findPackageName(rootDir);
  const outDir = resolve(rootDir, OUTDIR);
  if (Option.isNone(maybeName)) return Option.none();
  const name = maybeName.value;
  if (!(yield* Effect.mapError(fs.exists(outDir), (e) => e.message))) return Option.some({ name, maybeBuiltIn: Option.none() });
  const inside = (yield* Effect.mapError(fs.readDirectory(outDir), (e) => e.message))
    .filter((each) => !PLATFORM_FOLDERS.has(each))
    .sort()
    .map((each) => resolve(outDir, each));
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
  const maybeBuilt = Arr.findFirst(names, ({ maybeOther }) => Equal.equals(maybeOther, maybeName));
  return Option.some({ name, maybeBuiltIn: Option.map(maybeBuilt, ({ folder }) => folder) });
}

/** Type-checks files with the options of one tsconfig.json, by its path. */
function* checkWith(
  input: PackageFiles & { readonly tsconfig: string; readonly maybeOwn: Option.Option<OwnPackage> },
): EffectGen<void, string, TypeCheckModules> {
  const { rootDir, files, maybeOwn } = input;
  const tsconfig = relative(rootDir, input.tsconfig).split(sep).join("/");
  yield* Effect.log(`Type-checking ${files.length} TypeScript file(s) more with the options of ${tsconfig}`);
  const checking = {
    typeScriptDir: yield* typeScriptDir(rootDir),
    tsconfig: input.tsconfig,
    files: files.map((file) => resolve(rootDir, file)),
    // Lists, so that the script reads what isn't there as no entry.
    own: Option.toArray(maybeOwn).map(({ name, maybeBuiltIn }) => ({ name, folders: Option.toArray(maybeBuiltIn) })),
  };
  const { exitCode } = yield* (yield* libraryModules.OSPlatform).spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    command: "node",
    args: ["-e", CHECK_TYPES, JSON.stringify(checking)],
    maybeEnv: Option.some(yield* Effect.sync(checkEnvironment)),
    stdout: "inherit",
    stderr: "inherit",
  });
  if (exitCode === 0) return;
  const failure = `the type check of files that ${TSCONFIG_FILE} leaves out exited ${exitCode}, with the options of ${tsconfig}`;
  if (exitCode !== NEEDS_BUILD) return yield* Effect.fail(failure);
  return yield* Effect.fail(`${failure}. A file there imports this package by its name, and it isn't built: run the jive:cicd:build hook first`);
}

/**
 * Type-checks every TypeScript file git tracks that the package's tsconfig.json leaves out, each with the options of the
 * tsconfig.json nearest to it, as the rules that need types do. So a test, a script or a folder with a config of its own is
 * checked without anyone having to include it. A config of its own that type-checks less than the shared one fails, as the
 * package's own does.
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
  const maybeOwn = yield* findOwnPackage(rootDir);
  const ownTsconfig = resolve(rootDir, TSCONFIG_FILE);
  yield* runEvery(
    Object.entries(groups).flatMap(([tsconfig, group]) => [
      // The type check refuses the package's own tsconfig.json itself.
      ...(tsconfig === ownTsconfig ? [] : [Effect.gen(() => refuseRelaxedOptions({ rootDir, tsconfig }))]),
      Effect.gen(() => checkWith({ rootDir, tsconfig, maybeOwn, files: group.map(({ file }) => file) })),
    ]),
  );
}
