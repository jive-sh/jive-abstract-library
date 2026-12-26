import { Array as Arr, Data, Effect, FileSystem, Option, Record, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { posix, resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, filesReadBy } from "../../common/typescript";
import { libraryModules, type LibraryModules } from "../../modules";
import { findUntypedFolders } from "../../modules/source-checks/nested-packages";
import { type PackageFiles, findTsconfigs } from "../../modules/source-checks/package-files";

type UnreadModules = LibraryModules.OSPlatform | LibraryModules.Git | FileSystem.FileSystem;

/** A file that only declares types: with the shared settings TypeScript checks none of these, read or not. */
const DECLARATION_FILE = /\.d\.(?:[^./]+\.)?[cm]?ts$/;
/** What a package calls its TypeScript configs: `tsconfig.json` and the likes of `tsconfig.check.json`. */
const ANY_TSCONFIG = /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/;

/** Folders and configs get one line each, whatever they hold, so that the list stays short beside the audit's failures. */
const NAMES_PER_FOLDER = 20;

/** Why the type check doesn't read a file. */
export type UnreadReason = Data.TaggedEnum<{
  /** Of two files whose names differ only in extension, TypeScript reads the `.ts` one, here `by`. */
  Shadowed: { readonly by: string };
  /** No config reads it. */
  InNone: {};
  /** A config reads it that is not the `tsconfig.json` nearest to it. */
  InAnother: { readonly tsconfig: string };
  /** The `tsconfig.json` nearest to it reads it, and is not the package's own. */
  InItsFolders: { readonly tsconfig: string };
  /** It is in `folder`, a package of its own whose dependencies nobody installed, where no type check can say anything. */
  Uninstalled: { readonly folder: string };
}>;
export const UnreadReason = Data.taggedEnum<UnreadReason>();

export interface UnreadFile {
  readonly file: string;
  readonly reason: UnreadReason;
}

/** The files that the type check, which has read `read`, leaves out, each with the reason. */
function* explainUnread(input: PackageFiles & { readonly read: ReadonlySet<string> }): EffectGen<ReadonlyArray<UnreadFile>, string, UnreadModules> {
  const { rootDir, files, read } = input;
  const uninstalled = yield* findUntypedFolders({ rootDir, files });
  const configs = (yield* (yield* libraryModules.Git).listTrackedFiles()).filter((file) => ANY_TSCONFIG.test(file) && file !== TSCONFIG_FILE);
  const readings = yield* Effect.forEach(configs, (tsconfig) =>
    Effect.map(
      Effect.gen(() => filesReadBy(resolve(rootDir, tsconfig))),
      (its) => ({ tsconfig, its }),
    ),
  );
  return (yield* findTsconfigs({ rootDir, files })).map(({ file, maybeTsconfig }) => {
    const maybeFolder = Arr.findFirst(uninstalled, ({ folder }) => file.startsWith(`${folder}/`));
    if (Option.isSome(maybeFolder)) return { file, reason: UnreadReason.Uninstalled({ folder: maybeFolder.value.folder }) };
    const by = file.replace(/\.tsx$/, ".ts");
    if (by !== file && read.has(resolve(rootDir, by))) return { file, reason: UnreadReason.Shadowed({ by }) };
    const reading = readings.filter(({ its }) => its.has(resolve(rootDir, file))).map(({ tsconfig }) => tsconfig);
    const maybeNearest = Arr.findFirst(reading, (tsconfig) => Option.contains(maybeTsconfig, resolve(rootDir, tsconfig)));
    if (Option.isSome(maybeNearest)) return { file, reason: UnreadReason.InItsFolders({ tsconfig: maybeNearest.value }) };
    return {
      file,
      reason: Option.match(
        Option.orElse(
          Arr.findFirst(reading, (tsconfig) => isUnder({ file, tsconfig })),
          () => Arr.head(reading),
        ),
        { onNone: () => UnreadReason.InNone(), onSome: (tsconfig) => UnreadReason.InAnother({ tsconfig }) },
      ),
    };
  });
}

/** Whether a config is in a folder the file is in, rather than one that only imports it. */
const isUnder = ({ file, tsconfig }: { readonly file: string; readonly tsconfig: string }): boolean =>
  posix.dirname(tsconfig) === "." || file.startsWith(`${posix.dirname(tsconfig)}/`);

/** `test/` for `test/fakes/a.ts`, and `./` for a file in the package's own folder. */
const topFolder = (file: string): string => (file.includes("/") ? file.replace(/\/.*$/, "/") : "./");

const linesByFolder = (files: ReadonlyArray<string>): ReadonlyArray<string> =>
  Object.entries(Arr.groupBy(files, topFolder)).map(([folder, inside]) => {
    const names = inside.slice(0, NAMES_PER_FOLDER).map((file) => posix.relative(folder, file));
    return `${folder}: ${names.join(", ")}${inside.length > NAMES_PER_FOLDER ? ` and ${inside.length - NAMES_PER_FOLDER} more` : ""}`;
  });

/** Without the names of the files: the config itself gives them. */
const linesByConfig = (files: ReadonlyArray<{ readonly file: string; readonly tsconfig: string }>): ReadonlyArray<string> =>
  pipe(
    Arr.groupBy(files, ({ tsconfig }) => tsconfig),
    Record.toEntries,
    Arr.map(([tsconfig, inside]) => `${tsconfig}: ${inside.length} in ${Arr.dedupe(inside.map(({ file }) => topFolder(file))).join(", ")}`),
  );

/** The list as the audit prints it, or none when every file is read or excused. `total` counts the package's TypeScript files. */
export function describeUnread(input: { readonly unread: ReadonlyArray<UnreadFile>; readonly total: number }): Option.Option<string> {
  const having = <Tag extends UnreadReason["_tag"]>(tag: Tag) =>
    input.unread.flatMap(({ file, reason }) => (UnreadReason.$is(tag)(reason) ? [{ file, ...reason }] : []));
  const inNone = having("InNone").map(({ file }) => file);
  const inAnother = having("InAnother");
  const inItsFolders = having("InItsFolders");
  const shadowed = having("Shadowed");
  const uninstalled = having("Uninstalled");
  const counted = inNone.length + inAnother.length + inItsFolders.length + shadowed.length;
  if (counted === 0) return Option.none();

  const groups = [
    {
      files: inNone,
      what: `in no tsconfig. Add their folders to "include" in ${TSCONFIG_FILE}, or take them out of its "exclude"`,
      lines: linesByFolder(inNone),
    },
    {
      files: inAnother,
      what: `only in another tsconfig, which this audit doesn't run. Add them to ${TSCONFIG_FILE} as well, or, if they need other options, move that config to ${TSCONFIG_FILE} in their folder`,
      lines: linesByConfig(inAnother),
    },
    {
      files: inItsFolders,
      what: `in a ${TSCONFIG_FILE} of their own folder, which that version reads: nothing to set up`,
      lines: linesByConfig(inItsFolders),
    },
    {
      files: shadowed,
      what: `skipped, since TypeScript reads one of two files whose names differ only in extension. Rename one`,
      lines: shadowed.map(({ file, by }) => `${file}, beside ${by}`),
    },
  ].filter(({ files }) => files.length > 0);
  return Option.some(
    [
      `The type check doesn't read ${counted} of the ${input.total} TypeScript files git tracks, so a type error in one passes. A later version of ${PACKAGE_NAME} will fail on it:`,
      ...groups.flatMap(({ files, what, lines }) => [`  ${files.length} ${what}:`, ...lines.map((line) => `    ${line}`)]),
      ...(uninstalled.length === 0
        ? []
        : [
            `  ${uninstalled.length} more can't be checked, as the dependencies of ${Arr.dedupe(uninstalled.map(({ folder }) => folder)).join(", ")} aren't installed`,
          ]),
    ].join("\n"),
  );
}

/**
 * Prints which TypeScript files git tracks that the type check doesn't read, and how to have each read. Never fails: a later
 * version will, and until then a package learns here what that will find.
 */
export function* listUnreadFiles(): EffectGen<void, never, UnreadModules> {
  yield* pipe(
    Effect.gen(function* () {
      const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
      const fs = yield* FileSystem.FileSystem;
      const tracked = (yield* (yield* libraryModules.Git).listTrackedFiles()).filter((file) => TYPESCRIPT_FILE.test(file) && !DECLARATION_FILE.test(file));
      // One deleted and not committed yet is still tracked.
      const files = yield* Effect.filter(tracked, (file) => Effect.mapError(fs.exists(resolve(rootDir, file)), (e) => e.message), { concurrency: 16 });
      if (files.length === 0) return;
      const read = yield* filesReadBy(resolve(rootDir, TSCONFIG_FILE));
      const left = files.filter((file) => !read.has(resolve(rootDir, file)));
      // When it reads none, the type check has failed and said so.
      if (left.length === 0 || left.length === files.length) return;
      const maybeList = describeUnread({ unread: yield* explainUnread({ rootDir, files: left, read }), total: files.length });
      if (Option.isSome(maybeList)) yield* Effect.log(maybeList.value);
    }),
    Effect.catch((reason) => Effect.log(`Can't list the TypeScript files the type check doesn't read: ${reason}`)),
  );
}
