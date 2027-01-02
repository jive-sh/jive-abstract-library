import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { type BunLock, dependentsOf, installedCopies, parseBunLock } from "../../modules/test-selection/bun-lock";
import { BUN_LOCK_FILE } from "../../common/constants";
import { libraryModules, type LibraryModules } from "../../modules";

/**
 * Packages a program must load once. Two copies of effect don't know each other's services, tags or errors, and two of
 * convex don't share its validators and function references, so code that type-checks fails while it runs.
 */
export const SINGLE_COPY_PACKAGES: ReadonlyArray<string> = ["effect", "convex"];

/** A copy installed on purpose beside the one the package uses, under a name of its own, and why. */
export interface AllowedCopy {
  /** The name it is installed under, as `effect-v3` for `"effect-v3": "npm:effect@3"`. */
  readonly installName: string;
  readonly packageName: string;
  readonly reason: string;
}

/**
 * The copies every package may install on purpose. Only a copy under a name of its own can be listed: one under the
 * package's own name is what the package imports, so a second version of it is never on purpose.
 */
export const ALLOWED_COPIES: ReadonlyArray<AllowedCopy> = [];

/** One installed version of a package that should have one, and what brings it in. */
export interface Copy {
  readonly version: string;
  /** Where bun.lock installs it, as `effect` or `some-package/effect`. */
  readonly path: string;
  /** The workspaces that declare it and the packages whose dependency resolves to it. */
  readonly broughtInBy: ReadonlyArray<string>;
}

/** A package that should have one copy, and the copies of it, of more than one version. */
export interface ExtraCopies {
  readonly packageName: string;
  readonly copies: ReadonlyArray<Copy>;
}

/** The packages of SINGLE_COPY_PACKAGES a bun.lock installs in more than one version, but for copies `allowed` lists. */
export function findExtraCopies(input: { readonly lock: BunLock; readonly allowed: ReadonlyArray<AllowedCopy> }): ReadonlyArray<ExtraCopies> {
  const { lock, allowed } = input;
  const isAllowed = (copy: { readonly installName: string; readonly packageName: string }) =>
    copy.installName !== copy.packageName && allowed.some((each) => each.installName === copy.installName && each.packageName === copy.packageName);
  const copies = installedCopies(lock).filter((copy) => SINGLE_COPY_PACKAGES.includes(copy.packageName) && !copy.platformSpecific && !isAllowed(copy));
  return SINGLE_COPY_PACKAGES.flatMap((packageName) => {
    const ofPackage = copies.filter((copy) => copy.packageName === packageName);
    if (Arr.dedupe(ofPackage.map(({ version }) => version)).length <= 1) return [];
    return [{ packageName, copies: ofPackage.map(({ version, path }) => ({ version, path, broughtInBy: dependentsOf({ lock, path }) })) }];
  });
}

/** The most dependents a copy's line names: the top copy of a large repository has dozens. */
const SHOWN_DEPENDENTS = 6;

/** The dependents no other one in the list contains: `some-tool` stands for `some-tool/helper`, which it brings in. */
const outermost = (paths: ReadonlyArray<string>): ReadonlyArray<string> =>
  paths.filter((path) => !paths.some((other) => other !== path && path.startsWith(`${other}/`)));

function describeCopy({ version, path, broughtInBy }: Copy): string {
  const shown = outermost(broughtInBy);
  if (shown.length === 0) return `  ${version} at ${path}, brought in by nothing ${BUN_LOCK_FILE} names`;
  const more = shown.length > SHOWN_DEPENDENTS ? ` and ${shown.length - SHOWN_DEPENDENTS} more` : "";
  return `  ${version} at ${path}, brought in by ${shown.slice(0, SHOWN_DEPENDENTS).join(", ")}${more}`;
}

/** What the audit prints for the packages `findExtraCopies` found. */
export function formatExtraCopies(found: ReadonlyArray<ExtraCopies>): string {
  return [
    ...found.flatMap(({ packageName, copies }) => [
      `${BUN_LOCK_FILE} installs ${copies.length} copies of ${packageName}, of versions that differ, and a program must load one:`,
      ...copies.map(describeCopy),
    ]),
    "Make every dependency take the same version, then run bun install. A copy installed on purpose under a name of its own, as " +
      '"effect-v3": "npm:effect@3" for a migration test, is allowed only through ALLOWED_COPIES in jive-abstract-library, with its reason.',
  ].join("\n");
}

/** Refuses a package whose bun.lock installs more than one version of effect or of convex. */
export function* checkSingleCopies(): EffectGen<void, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  yield* checkSingleCopiesIn(rootDir);
}

/** Runs the check against `rootDir`'s bun.lock. A package without one has nothing installed to check. */
export function* checkSingleCopiesIn(rootDir: string): EffectGen<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const lockPath = resolve(rootDir, BUN_LOCK_FILE);
  const exists = yield* pipe(
    fs.exists(lockPath),
    Effect.mapError((e) => `Cannot read ${BUN_LOCK_FILE}: ${e.message}`),
  );
  if (!exists) {
    yield* Effect.log(`No ${BUN_LOCK_FILE}, so no copies of ${SINGLE_COPY_PACKAGES.join(" or ")} to check`);
    return;
  }
  const text = yield* pipe(
    fs.readFileString(lockPath),
    Effect.mapError((e) => `Cannot read ${BUN_LOCK_FILE}: ${e.message}`),
  );
  const maybeLock = parseBunLock(text);
  if (Option.isNone(maybeLock)) {
    return yield* Effect.fail(`${BUN_LOCK_FILE} isn't JSONC whose "workspaces" and "packages" are objects: run bun install to write it again`);
  }
  const found = findExtraCopies({ lock: maybeLock.value, allowed: ALLOWED_COPIES });
  if (found.length > 0) return yield* Effect.fail(formatExtraCopies(found));
  yield* Effect.log(`Checked ${BUN_LOCK_FILE}: one version each of ${SINGLE_COPY_PACKAGES.join(" and ")}`);
}
