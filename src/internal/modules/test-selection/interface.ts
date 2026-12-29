import { Data, type Option } from "effect";
import type { EffectGen } from "effective-modules";

/** Which of the package's test files a change needs run. */
export type TestSelection = Data.TaggedEnum<{
  /** Every test file, because of `reason`: a global manifest/lockfile/config field changed, a toolchain package changed, or an import can't be followed. */
  Everything: { readonly reason: string };
  /**
   * The test files that depend on a changed file or upgraded package, as `/`-separated paths from the package root,
   * out of `total` test files; none when no test depends on any.
   */
  Affected: { readonly testFiles: ReadonlyArray<string>; readonly total: number };
}>;
export const TestSelection = Data.taggedEnum<TestSelection>();

/** Result of structurally classifying changed paths, manifests, and lockfiles before walking the import graph. */
export type ChangeImpact = Data.TaggedEnum<{
  /** A global config/manifest/lockfile/toolchain input changed, so every check must run. */
  Everything: { readonly reason: string };
  /**
   * Changes resolved to exact dirty repo files and dirty bare package names, plus human-readable notes describing
   * any structural `package.json` or `bun.lock` diffs that were evaluated.
   */
  Scoped: {
    readonly dirtyFiles: ReadonlyArray<string>;
    readonly dirtyPackages: ReadonlyArray<string>;
    readonly notes: ReadonlyArray<string>;
  };
}>;
export const ChangeImpact = Data.taggedEnum<ChangeImpact>();

export interface ITestSelection {
  /**
   * Classifies `changedFiles` against `maybeBaseCommit` by structurally diffing `package.json` and `bun.lock` files
   * instead of treating them as blanket invalidation triggers.
   */
  analyzeChanges(input: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly maybeBaseCommit: Option.Option<string>;
  }): EffectGen<ChangeImpact, string>;

  /**
   * The test files (the names `bun test` finds: `*.test.ts`, `*_spec.js` and so on) that git tracks in the current
   * directory and that depend on any of `changedFiles` (`/`-separated paths from that directory) or any dependency
   * upgraded in `package.json` / `bun.lock` since `maybeBaseCommit`, directly or through other files.
   *
   * Pure `package.json` metadata changes (such as `version`, `description`, `keywords`) mark zero files dirty.
   * Dependency upgrades mark only the tracked files that import the affected package(s) (exact or subpath, runtime
   * or `import type`) and their reverse-import-graph closures dirty.
   *
   * Everything is selected when a global `package.json` field, global lockfile field, global/toolchain dependency,
   * `bunfig.toml`, `tsconfig*.json`, or binary/other lockfile changed, when `package.json`/`bun.lock` cannot be diffed,
   * or when a test depends on a file with an import nothing can follow.
   */
  selectTestsAffectedBy(changedFiles: ReadonlyArray<string>): EffectGen<TestSelection, string>;
  selectTestsAffectedBy(changedFiles: ReadonlyArray<string>, maybeBaseCommit: Option.Option<string>): EffectGen<TestSelection, string>;

  /**
   * Selects which files from `candidateFiles` (`/`-separated paths from the current directory) depend on any of
   * `changedFiles` or upgraded dependencies, directly or through other tracked files, using the same import and
   * string-literal dependency graph and conservative fallback rules as `selectTestsAffectedBy`. Used by extending
   * abstracts (such as Expo web E2E selection) so dependency tracing stays in one place.
   */
  selectFilesAffectedBy(input: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
  }): EffectGen<TestSelection, string>;
  selectFilesAffectedBy(input: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
    readonly maybeBaseCommit: Option.Option<string>;
  }): EffectGen<TestSelection, string>;
}
