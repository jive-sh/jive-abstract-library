import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { isBuiltin } from "node:module";
import { dirname, extname, relative, resolve } from "node:path";
import { NODE_MODULES_DIR, PACKAGE_JSON_FILE } from "../../common/constants";
import { errorMessage } from "../../common/json";
import { readManifestFile } from "../../common/manifest-file";
import { type PackageFiles, foldersOf } from "./package-files";

/** The files of a folder with a package.json of its own whose types can't be known, because they import what isn't there. */
export interface UntypedFolder {
  /** From the package root, `/`-separated. */
  readonly folder: string;
  readonly files: ReadonlyArray<string>;
  /** How many of the package's files are in the folder, these included. */
  readonly total: number;
  readonly missing: ReadonlyArray<string>;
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

/** Whether a package is in the folder's node_modules or in one above it, where Node.js and Bun look. */
function* isInstalled(input: { readonly name: string; readonly folder: string }): EffectGen<boolean, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  for (let folder = input.folder; ; folder = dirname(folder)) {
    const exists = yield* pipe(
      fs.exists(resolve(folder, NODE_MODULES_DIR, input.name)),
      Effect.mapError((e) => e.message),
    );
    if (exists) return true;
    if (folder === dirname(folder)) return false;
  }
}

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

/** What a file imports that isn't there, itself or through other files of its folder. */
function* missingImports(input: {
  readonly path: string;
  readonly folder: string;
  readonly declared: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const { folder, declared } = input;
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
      for (const name of declared.filter((each) => specifier === each || specifier.startsWith(`${each}/`))) {
        if (!(yield* isInstalled({ name, folder: dirname(path) }))) missing.add(name);
      }
    }
  }
  return [...missing];
}

/**
 * The files whose types can't be known because the folder they are in is a package of its own, a fixture or a template,
 * whose dependencies nobody installed: every import of one is `any`.
 *
 * A file is only one of them if it can't run here either: it imports, for a value and not just a type, a package that its
 * folder's package.json declares and that isn't installed, or a file that isn't there. So giving a folder of a package's
 * own source a package.json hides nothing in it: source that runs has all it imports.
 */
export function* findUntypedFolders(input: PackageFiles): EffectGen<ReadonlyArray<UntypedFolder>, string, FileSystem.FileSystem> {
  const { rootDir, files } = input;
  const fs = yield* FileSystem.FileSystem;
  const folders = Arr.dedupe(files.flatMap((file) => foldersOf({ rootDir, file }))).filter((folder) => folder !== rootDir);
  const nested = yield* pipe(
    Effect.filter(folders, (folder) => fs.exists(resolve(folder, PACKAGE_JSON_FILE)), { concurrency: "unbounded" }),
    Effect.mapError((e) => e.message),
  );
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
          return { file, missing: yield* missingImports({ path: resolve(rootDir, file), folder, declared }) };
        }),
      );
      const untyped = imports.filter(({ missing }) => missing.length > 0);
      return {
        folder: relative(rootDir, folder).replaceAll("\\", "/"),
        files: untyped.map(({ file }) => file),
        total: own.length,
        missing: Arr.dedupe(untyped.flatMap(({ missing }) => missing)),
      };
    }),
  );
  return found.filter((each) => each.files.length > 0);
}
