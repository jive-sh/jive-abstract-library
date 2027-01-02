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
import { type UntypedFolder, findUntypedFolders } from "../../modules/source-checks/nested-packages";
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

/** Files that root `tsconfig.json` leaves out, split into those ready to type-check and those missing dependencies or extended configs. */
interface LeftOutFiles {
  readonly checkable: ReadonlyArray<string>;
  readonly unchecked: ReadonlyArray<UntypedFolder>;
}

/**
 * Those that `tsc -p tsconfig.json` doesn't read: neither included nor imported by one that is. Files in a nested package
 * whose dependencies or extended `tsconfig.json` aren't installed are reported explicitly and still checked against available
 * types, rather than silently skipped.
 */
function* findLeftOut(input: PackageFiles & { readonly maybeBuiltOwnName: Option.Option<string> }): EffectGen<LeftOutFiles, string, TypeCheckModules> {
  const { rootDir, files, maybeBuiltOwnName } = input;
  const read = yield* filesReadBy(resolve(rootDir, TSCONFIG_FILE));
  const unread = files.filter((file) => !read.has(resolve(rootDir, file)));
  const unreadSet = new Set(unread);
  // Every file of a folder tells whether its dependencies are installed, not only the ones left out.
  const untypedFolders = yield* findUntypedFolders({ rootDir, files }, maybeBuiltOwnName);
  const unchecked = untypedFolders
    .map((each) => ({ ...each, files: each.files.filter((file) => unreadSet.has(file)).sort() }))
    .filter((each) => each.files.length > 0);
  const uncheckedSet = new Set(unchecked.flatMap((each) => each.files));
  return {
    checkable: unread.filter((file) => !uncheckedSet.has(file)),
    unchecked,
  };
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
  input: PackageFiles & {
    readonly tsconfig: string;
    readonly maybeOwn: Option.Option<OwnPackage>;
    readonly maybeFallbackTsconfig: Option.Option<string>;
  },
): EffectGen<void, string, TypeCheckModules> {
  const { rootDir, files, maybeOwn, maybeFallbackTsconfig } = input;
  const tsconfig = relative(rootDir, input.tsconfig).split(sep).join("/");
  yield* Effect.log(`Type-checking ${files.length} TypeScript file(s) more with the options of ${tsconfig}`);
  const checking = {
    rootDir,
    typeScriptDir: yield* typeScriptDir(rootDir),
    tsconfig: input.tsconfig,
    files: files.map((file) => resolve(rootDir, file)),
    // Lists, so that the script reads what isn't there as no entry.
    own: Option.toArray(maybeOwn).map(({ name, maybeBuiltIn }) => ({ name, folders: Option.toArray(maybeBuiltIn) })),
    fallbackTsconfigs: Option.toArray(maybeFallbackTsconfig),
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

/** Fails explicitly when any tracked TypeScript file lacks full type-check coverage due to uninstalled dependencies or extended configs. */
function refuseUnchecked(input: {
  readonly unchecked: ReadonlyArray<UntypedFolder>;
  readonly maybeOwn: Option.Option<OwnPackage>;
}): ReadonlyArray<Effect.Effect<void, string>> {
  const { unchecked, maybeOwn } = input;
  return unchecked.map(({ folder, files, missing, reason }) => {
    const onlyUnbuiltOwn =
      missing.length > 0 && Option.exists(maybeOwn, ({ name, maybeBuiltIn }) => Option.isNone(maybeBuiltIn) && missing.every((each) => each === name));
    const fix = onlyUnbuiltOwn
      ? `Run the jive:cicd:build hook first, or install the dependencies of ${folder}, so the audit can type-check every tracked TypeScript file`
      : `Install the dependencies of ${folder} so the audit can type-check every tracked TypeScript file`;
    const listed = files.map((file) => `  ${file}`).join("\n");
    return Effect.fail(`${files.length} TypeScript file(s) in ${folder} can't be type-checked: ${reason}:\n${listed}\n${fix}`);
  });
}

/**
 * Type-checks every TypeScript file git tracks that the package's tsconfig.json leaves out, each with the options of the
 * tsconfig.json nearest to it, as the rules that need types do. So a test, a script or a folder with a config of its own is
 * checked without anyone having to include it. A config of its own that type-checks less than the shared one fails, as the
 * package's own does. Tracked files in a nested package whose dependencies or extended config aren't installed fail explicitly
 * with missing coverage and are still checked against available types so real type errors surface immediately.
 */
export function* checkLeftOutFiles(): EffectGen<void, string, TypeCheckModules> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const tracked = yield* listTypeScript(rootDir);
  if (tracked.length === 0) return;
  const maybeOwn = yield* findOwnPackage(rootDir);
  const maybeBuiltOwn = Option.flatMap(maybeOwn, ({ name, maybeBuiltIn }) => Option.map(maybeBuiltIn, (builtDir) => ({ rootDir, name, builtDir })));
  const maybeBuiltOwnName = Option.map(maybeBuiltOwn, ({ name }) => name);
  const { checkable, unchecked } = yield* findLeftOut({ rootDir, files: tracked, maybeBuiltOwnName });
  const ownTsconfig = resolve(rootDir, TSCONFIG_FILE);

  const checkableGroups = pipe(
    yield* findTsconfigs({ rootDir, files: checkable }),
    Arr.flatMap(({ file, maybeTsconfig }) => Option.toArray(Option.map(maybeTsconfig, (tsconfig) => ({ file, tsconfig })))),
    Arr.groupBy(({ tsconfig }) => tsconfig),
  );
  const uncheckedFiles = Arr.dedupe(unchecked.flatMap(({ files }) => files));
  const uncheckedGroups = pipe(
    yield* findTsconfigs({ rootDir, files: uncheckedFiles }),
    Arr.flatMap(({ file, maybeTsconfig }) => Option.toArray(Option.map(maybeTsconfig, (tsconfig) => ({ file, tsconfig })))),
    Arr.groupBy(({ tsconfig }) => tsconfig),
  );

  yield* runEvery([
    ...Object.entries(checkableGroups).flatMap(([tsconfig, group]) => [
      // The type check refuses the package's own tsconfig.json itself.
      ...(tsconfig === ownTsconfig ? [] : [Effect.gen(() => refuseRelaxedOptions({ rootDir, tsconfig, maybeBuiltOwn }))]),
      Effect.gen(() => checkWith({ rootDir, tsconfig, maybeOwn, maybeFallbackTsconfig: Option.none(), files: group.map(({ file }) => file) })),
    ]),
    ...Object.entries(uncheckedGroups).map(([tsconfig, group]) =>
      Effect.gen(() =>
        checkWith({
          rootDir,
          tsconfig,
          maybeOwn,
          maybeFallbackTsconfig: tsconfig === ownTsconfig ? Option.none() : Option.some(ownTsconfig),
          files: group.map(({ file }) => file),
        }),
      ),
    ),
    ...refuseUnchecked({ unchecked, maybeOwn }),
  ]);
}
