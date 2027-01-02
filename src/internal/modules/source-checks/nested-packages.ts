import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { isBuiltin } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";
import { PACKAGE_JSON_FILE } from "../../common/constants";
import { findPackage } from "../installed-package/find-package";
import { errorMessage } from "../package/json";
import { readManifestFile } from "../package/manifest-file";
import { TSCONFIG_FILE, filesReadBy, packageConfigsOf, readTsconfig } from "../typescript/tsconfig";
import { type PackageFiles, findTsconfigs, foldersOf } from "./package-files";

/** The files of a folder with a package.json of its own whose types can't be known, for one reason. A folder can have two. */
export interface UntypedFolder {
  /** From the package root, `/`-separated. */
  readonly folder: string;
  readonly files: ReadonlyArray<string>;
  /** How many of the package's files are in the folder, these included. */
  readonly total: number;
  /** The missing package or import names behind `reason`. */
  readonly missing: ReadonlyArray<string>;
  /** What is missing there, as the audit says it. */
  readonly reason: string;
}

const Dependencies = Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String));
const Manifest = Schema.Struct({ dependencies: Dependencies, devDependencies: Dependencies, peerDependencies: Dependencies });

const MODULE_FILE = /^\.(?:[cm]?[jt]s|[jt]sx)$/;

/** What a module can't run without: its static imports, less the ones that only name types, which are erased. */
function staticImports(input: { readonly path: string; readonly text: string }): Effect.Effect<ReadonlyArray<string>, string> {
  const extension = extname(input.path);
  const loader = extension.endsWith("x") ? "tsx" : extension.endsWith("ts") ? "ts" : "js";
  return Effect.try({
    try: () => {
      const imports = new Bun.Transpiler({ loader, trimUnusedImports: true }).scanImports(input.text);
      return imports.filter(({ kind }) => kind === "import-statement").map(({ path }) => path);
    },
    catch: (thrown) => `${input.path} can't be parsed: ${thrown instanceof AggregateError ? thrown.errors.map(errorMessage).join("; ") : errorMessage(thrown)}`,
  });
}

/** The file an import names. Bun says the same of one that isn't there and one it may not read, so both are none. */
const resolveImport = Option.liftThrowable(Bun.resolveSync);

/** The packages a manifest declares. */
function* declaredPackages(folder: string): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const path = resolve(folder, PACKAGE_JSON_FILE);
  const manifest = yield* pipe(
    Schema.decodeUnknownEffect(Manifest)(yield* readManifestFile(path)),
    Effect.mapError((e) => `${path} can't be read: ${e.message}`),
  );
  return [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies].flatMap(
    Option.match({ onNone: (): ReadonlyArray<string> => [], onSome: (packages) => Object.keys(packages) }),
  );
}

/** Which of the packages a manifest declares a module or a config is from. */
const declaredFor = (input: { readonly specifier: string; readonly declared: ReadonlyArray<string> }): ReadonlyArray<string> =>
  input.declared.filter((each) => input.specifier === each || input.specifier.startsWith(`${each}/`));

/** Whether a declared package is installed from `from` or available as the repository's own built package. */
const isAvailablePackage = (input: {
  readonly name: string;
  readonly from: string;
  readonly maybeBuiltOwnName: Option.Option<string>;
}): Effect.Effect<boolean, string, FileSystem.FileSystem> =>
  Option.contains(input.maybeBuiltOwnName, input.name)
    ? Effect.succeed(true)
    : Effect.map(findPackage({ name: input.name, folders: [input.from] }), Option.isSome);

/** The packages whose config a tsconfig.json extends, that the manifest declares and nobody installed. */
function* missingConfigs(input: {
  readonly tsconfig: string;
  readonly declared: ReadonlyArray<string>;
  readonly maybeBuiltOwnName: Option.Option<string>;
}): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const extended = packageConfigsOf(input.tsconfig).flatMap(({ specifier, from }) =>
    declaredFor({ specifier, declared: input.declared }).map((name) => ({ name, from })),
  );
  const missing = yield* Effect.filter(extended, ({ name, from }) =>
    Effect.map(isAvailablePackage({ name, from, maybeBuiltOwnName: input.maybeBuiltOwnName }), (available) => !available),
  );
  return missing.map(({ name }) => name);
}

/** What a file imports that isn't there, itself or through other files of its folder. */
function* missingImports(input: {
  readonly path: string;
  readonly folder: string;
  readonly declared: ReadonlyArray<string>;
  readonly maybeBuiltOwnName: Option.Option<string>;
}): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const { folder, declared, maybeBuiltOwnName } = input;
  const fs = yield* FileSystem.FileSystem;
  const missing = new Set<string>();
  const reached = new Set([input.path]);
  // A Set visits what is added while it is walked.
  for (const path of reached) {
    if (!MODULE_FILE.test(extname(path))) continue;
    const text = yield* pipe(
      fs.readFileString(path),
      Effect.mapError((e) => e.message),
    );
    for (const specifier of yield* staticImports({ path, text })) {
      if (isBuiltin(specifier) || specifier.startsWith("bun:")) continue;
      if (specifier.startsWith(".")) {
        Option.match(resolveImport(specifier, dirname(path)), {
          onNone: () => missing.add(specifier),
          onSome: (imported) => (imported.startsWith(`${folder}/`) ? reached.add(imported) : reached),
        });
        continue;
      }
      for (const name of declaredFor({ specifier, declared })) {
        if (!(yield* isAvailablePackage({ name, from: dirname(path), maybeBuiltOwnName }))) missing.add(name);
      }
    }
  }
  return [...missing];
}

/**
 * The files of a nested package that its own tsconfig.json covers when that extends a package nobody installed. TypeScript
 * then reads them with other settings, under which even an installed package can have no types.
 */
function* findUnconfigured(
  input: PackageFiles & { readonly folder: string; readonly declared: ReadonlyArray<string>; readonly maybeBuiltOwnName: Option.Option<string> },
): EffectGen<{ readonly files: ReadonlyArray<string>; readonly missing: ReadonlyArray<string> }, string, FileSystem.FileSystem> {
  const { rootDir, files, folder, declared, maybeBuiltOwnName } = input;
  const covered = (yield* findTsconfigs({ rootDir, files })).flatMap(({ file, maybeTsconfig }) =>
    Option.toArray(Option.map(maybeTsconfig, (tsconfig) => ({ file, tsconfig }))),
  );
  // One above the folder is the package's own, whose type check fails on what is missing.
  const tsconfigs = Arr.dedupe(covered.map(({ tsconfig }) => tsconfig)).filter((tsconfig) => tsconfig.startsWith(`${folder}/`));
  const incomplete = (yield* Effect.forEach(tsconfigs, (tsconfig) =>
    Effect.gen(function* () {
      return { tsconfig, missing: yield* missingConfigs({ tsconfig, declared, maybeBuiltOwnName }) };
    }),
  )).filter(({ missing }) => missing.length > 0);
  if (incomplete.length === 0) return { files: [], missing: [] };
  // What the package's own type check reads is its source, whatever package.json and tsconfig.json are put beside it.
  const source = Option.isSome(yield* readTsconfig(rootDir)) ? yield* filesReadBy(resolve(rootDir, TSCONFIG_FILE)) : new Set<string>();
  return {
    files: covered
      .filter(({ file, tsconfig }) => incomplete.some((each) => each.tsconfig === tsconfig) && !source.has(resolve(rootDir, file)))
      .map(({ file }) => file),
    missing: Arr.dedupe(incomplete.flatMap(({ missing }) => missing)),
  };
}

/** The packages inside this one: each folder the files are in, below the package's root, that holds a package.json of its own. */
function* findNestedPackages(input: PackageFiles): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const { rootDir, files } = input;
  const fs = yield* FileSystem.FileSystem;
  const folders = Arr.dedupe(files.flatMap((file) => foldersOf({ rootDir, file }))).filter((folder) => folder !== rootDir);
  return yield* pipe(
    Effect.filter(folders, (folder) => fs.exists(resolve(folder, PACKAGE_JSON_FILE)), { concurrency: "unbounded" }),
    Effect.mapError((e) => e.message),
  );
}

/** An abstract's template, and that template's own template. */
const TEMPLATE_FOLDER = /^src\/template(?:\/src\/template)?$/;
/** A test fixture: a package in a folder named fixture or fixtures, or below one. The package can't change what counts. */
const FIXTURE_FOLDER = /(?:^|\/)fixtures?(?:\/|$)/;
/**
 * A GitHub Action of the repository's own pipeline: GitHub runs an action from the folder its action.yml is in, so one that
 * installs dependencies needs a package.json there, and it is never published.
 */
const ACTION_FOLDER = /^\.github\/actions\/[^/]+$/;
const ALLOWED_FOLDERS: ReadonlyArray<RegExp> = [TEMPLATE_FOLDER, FIXTURE_FOLDER, ACTION_FOLDER];

/**
 * Each package.json git tracks below the package's root that is no template, test fixture or GitHub Action, by `/`-separated
 * path from the root: a repository holds one package. A package.json git doesn't track, such as one a build or a test writes,
 * is left alone.
 */
export function* findSecondPackages(input: {
  readonly rootDir: string;
  readonly trackedFiles: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const { rootDir, trackedFiles } = input;
  const tracked = new Set(trackedFiles);
  const nested = yield* findNestedPackages({ rootDir, files: trackedFiles });
  return nested
    .map((folder) => relative(rootDir, folder).replaceAll("\\", "/"))
    .filter((folder) => tracked.has(`${folder}/${PACKAGE_JSON_FILE}`) && !ALLOWED_FOLDERS.some((allowed) => allowed.test(folder)))
    .map((folder) => `${folder}/${PACKAGE_JSON_FILE}`)
    .sort();
}

/**
 * The files whose types can't be known because the folder they are in is a package of its own, a fixture or a template,
 * whose dependencies nobody installed. There are two kinds:
 *
 * - A file that can't run here either: it imports, for a value and not just a type, a package that its folder's package.json
 *   declares and that isn't installed, or a file that isn't there. Every import of one is `any`.
 * - One whose own tsconfig.json extends a package that the folder's package.json declares and that isn't installed.
 *
 * So giving a folder of a package's own source a package.json hides nothing in it: source that runs has all it imports, and
 * a file that the package's own tsconfig.json reads is never of the second kind.
 */
export function* findUntypedFolders(
  input: PackageFiles,
  maybeBuiltOwnName: Option.Option<string> = Option.none(),
): EffectGen<ReadonlyArray<UntypedFolder>, string, FileSystem.FileSystem> {
  const { rootDir, files } = input;
  const nested = yield* findNestedPackages(input);
  const found = yield* Effect.forEach(nested, (folder) =>
    Effect.gen(function* () {
      const own = files.filter((file) =>
        Option.contains(
          Arr.findFirst(foldersOf({ rootDir, file }), (each) => nested.includes(each)),
          folder,
        ),
      );
      const declared = yield* declaredPackages(folder);
      const imports = yield* Effect.forEach(own, (file) =>
        Effect.gen(function* () {
          return { file, missing: yield* missingImports({ path: resolve(rootDir, file), folder, declared, maybeBuiltOwnName }) };
        }),
      );
      const importing = imports.filter((each) => each.missing.length > 0);
      const others = imports.filter((each) => each.missing.length === 0).map(({ file }) => file);
      const unconfigured = yield* findUnconfigured({ rootDir, files: others, folder, declared, maybeBuiltOwnName });
      const inFolder = { folder: relative(rootDir, folder).replaceAll("\\", "/"), total: own.length };
      const missingImporting = Arr.dedupe(importing.flatMap((each) => each.missing));
      return [
        {
          ...inFolder,
          files: importing.map(({ file }) => file),
          missing: missingImporting,
          reason: `they import what isn't there (${missingImporting.join(", ")})`,
        },
        {
          ...inFolder,
          files: unconfigured.files,
          missing: unconfigured.missing,
          reason: `their ${TSCONFIG_FILE} extends what isn't there (${unconfigured.missing.join(", ")})`,
        },
      ];
    }),
  );
  return found.flat().filter((each) => each.files.length > 0);
}
