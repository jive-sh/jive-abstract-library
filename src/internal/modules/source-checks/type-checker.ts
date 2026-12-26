import { Array as Arr, Effect, FileSystem, Option, Record, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import type { SourceFile } from "typescript7/ast";
import { API, type Checker, type Program } from "typescript7/async";
import { findPackage } from "../../common/find-package";
import { errorMessage } from "../../common/json";
import { shippedPackageDir } from "../../common/shipped-package";
import { TSCONFIG_FILE } from "../../common/typescript";
import type { LibraryModules } from "../index";
import { type PackageFiles, foldersOf } from "./package-files";

/** A file that only declares types for others: it is loaded, and has no values to check. */
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

/** A source file and the checker of the program it is in, the only one that can answer for its nodes. */
export interface CheckedFile {
  readonly path: string;
  readonly source: SourceFile;
  readonly checker: Checker;
}

/** A question to TypeScript's compiler, which runs as a process of its own. */
export const ask = <A>(question: () => Promise<A>): Effect.Effect<A, string> =>
  Effect.tryPromise({ try: question, catch: (e) => `TypeScript 7.1 did not answer: ${errorMessage(e)}` });

/**
 * The compiler TypeScript 7.1 installs for this machine. Its API looks for it beside its own files, which are inside the
 * executable once `jive-library` is compiled, so it is found from this library's installed package instead.
 */
function* compilerPath(): EffectGen<string, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const packageDir = yield* shippedPackageDir();
  const { platform, arch } = process;
  const compiler = `@typescript/typescript-${platform}-${arch}`;
  // The API's package depends on the compiler's, so that one is found from it.
  const maybeApi = yield* findPackage({ name: "typescript7", folders: [packageDir] });
  const maybeCompiler = Option.isSome(maybeApi) ? yield* findPackage({ name: compiler, folders: [maybeApi.value] }) : maybeApi;
  return Option.isSome(maybeCompiler)
    ? resolve(maybeCompiler.value, "lib", platform === "win32" ? "tsc.exe" : "tsc")
    : yield* Effect.fail(`TypeScript 7.1's compiler, ${compiler}, is not installed with jive-abstract-library, in ${packageDir}`);
}

/** The files under each tsconfig.json, by its path: a file belongs to the nearest one above it. */
function* groupByTsconfig(input: PackageFiles): EffectGen<Record<string, ReadonlyArray<string>>, string, FileSystem.FileSystem> {
  const { rootDir, files } = input;
  const fs = yield* FileSystem.FileSystem;
  const folders = Arr.dedupe(files.flatMap((file) => foldersOf({ rootDir, file })));
  const configured = yield* pipe(
    Effect.filter(folders, (folder) => fs.exists(resolve(folder, TSCONFIG_FILE)), { concurrency: "unbounded" }),
    Effect.mapError((e) => e.message),
  );
  const grouped = yield* Effect.forEach(files, (file) =>
    pipe(
      foldersOf({ rootDir, file }),
      Arr.findFirst((folder) => configured.includes(folder)),
      Option.match({
        onNone: () => Effect.fail(`no ${TSCONFIG_FILE} is above ${file}, so its types can't be checked`),
        onSome: (folder) => Effect.succeed({ file, tsconfig: resolve(folder, TSCONFIG_FILE) }),
      }),
    ),
  );
  return pipe(
    Arr.groupBy(grouped, ({ tsconfig }) => tsconfig),
    Record.map((group) => group.map(({ file }) => file)),
  );
}

function* openProgram(input: { readonly api: API; readonly tsconfig: string; readonly paths: ReadonlyArray<string> }): EffectGen<Program, string> {
  const { api, tsconfig, paths } = input;
  const { options } = yield* ask(() => api.parseConfigFile(tsconfig));
  // Whatever the package's tsconfig says: without the first, TypeScript leaves null and undefined out of every type, and
  // without the second, out of what an index reads.
  return yield* ask(() => api.createProgram(paths, { ...options, strictNullChecks: true, noUncheckedIndexedAccess: true, noEmit: true }));
}

/**
 * Type-checks `files` and hands each one with values in it to `use` with its checker, while the compiler runs. A file is
 * checked with the options of its nearest tsconfig.json whether or not that tsconfig's `include` covers it, so tests and
 * scripts are checked as source is.
 */
export function* withCheckedFiles<A>(
  input: PackageFiles,
  use: (file: CheckedFile) => Effect.Effect<A, string>,
): EffectGen<ReadonlyArray<A>, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const { rootDir } = input;
  const tsserverPath = yield* compilerPath();
  const groups = yield* groupByTsconfig(input);
  const checkGroup = (group: { readonly api: API; readonly tsconfig: string; readonly files: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const paths = group.files.map((file) => resolve(rootDir, file));
      const program = yield* openProgram({ api: group.api, tsconfig: group.tsconfig, paths });
      const { checker } = program.getProject();
      return yield* Effect.forEach(
        paths.filter((path) => !DECLARATION_FILE.test(path)),
        (path) =>
          pipe(
            ask(() => program.getSourceFile(path)),
            Effect.map(Option.fromUndefinedOr),
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.fail(`TypeScript 7.1 did not load ${path}`),
                onSome: (source) => use({ path: relative(rootDir, path).split(sep).join("/"), source, checker }),
              }),
            ),
          ),
        { concurrency: "unbounded" },
      );
    });
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => new API({ cwd: rootDir, tsserverPath })),
    (api) =>
      pipe(
        Effect.forEach(Object.entries(groups), ([tsconfig, files]) => checkGroup({ api, tsconfig, files }), { concurrency: "unbounded" }),
        Effect.map((perGroup) => perGroup.flat()),
      ),
    (api) => Effect.promise(() => api.close()),
  );
}
