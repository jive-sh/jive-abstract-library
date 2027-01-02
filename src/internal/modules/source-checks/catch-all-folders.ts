import { Array as Arr, Effect, Option } from "effect";

/**
 * A folder named for being shared rather than for what its files do. Code belongs in the module that owns its concept,
 * named like its neighbours, and a folder like this collects whatever has no owner yet. Any case: `Utils` is one too.
 */
const CATCH_ALL_FOLDER = /^(?:utils|common|shared|helpers)$/i;

/** A test fixture, whose files are what a test reads, not the package's code: the same folders the second-package check allows. */
const FIXTURE_FOLDER = /^fixtures?$/;

/**
 * Each folder that holds a file git tracks and is named utils, common, shared or helpers, by its `/`-separated path from
 * the package root, once however many files it holds, outermost first. A folder inside a test fixture is left alone.
 */
export function findCatchAllFolders(trackedFiles: ReadonlyArray<string>): ReadonlyArray<string> {
  const folders = trackedFiles.flatMap((file) => {
    const segments = file.split("/").slice(0, -1);
    const checked = Option.match(
      Arr.findFirstIndex(segments, (segment) => FIXTURE_FOLDER.test(segment)),
      { onNone: () => segments, onSome: (fixture) => segments.slice(0, fixture) },
    );
    return checked.flatMap((segment, index) => (CATCH_ALL_FOLDER.test(segment) ? [checked.slice(0, index + 1).join("/")] : []));
  });
  return Arr.dedupe(folders).toSorted();
}

/** Fails naming each folder `findCatchAllFolders` found. */
export const refuseCatchAllFolders = (folders: ReadonlyArray<string>): Effect.Effect<void, string> =>
  folders.length === 0
    ? Effect.void
    : Effect.fail(
        "A folder is named for what its files do, never utils, common, shared or helpers, so the audit refuses:" +
          folders.map((folder) => `\n  ${folder}/: move each file to the module that owns its concept`).join(""),
      );
