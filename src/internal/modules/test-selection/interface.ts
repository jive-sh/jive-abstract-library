import { Data } from "effect";
import type { EffectGen } from "effective-modules";

/** Which of the package's test files a change needs run. */
export type TestSelection = Data.TaggedEnum<{
  /** Every test file, because of `reason`: a manifest, lockfile or tsconfig changed, or an import can't be followed. */
  Everything: { readonly reason: string };
  /**
   * The test files that depend on a changed file, as `/`-separated paths from the package root, out of `total` test
   * files; none when no test depends on any.
   */
  Affected: { readonly testFiles: ReadonlyArray<string>; readonly total: number };
}>;
export const TestSelection = Data.taggedEnum<TestSelection>();

export interface ITestSelection {
  /**
   * The test files (the names `bun test` finds: `*.test.ts`, `*_spec.js` and so on) that git tracks in the current
   * directory and that depend on any of `changedFiles` (`/`-separated paths from that directory), directly or through
   * other files. A file depends on every module it imports, resolved the way TypeScript resolves it with the package's
   * own `tsconfig.json`, and on every tracked file or folder one of its string literals names, from its own folder or
   * the package root (a test that spawns `src/entrypoints/cli.ts` or reads `fixtures/`).
   *
   * Everything is selected when a `package.json`, lockfile, `bunfig.toml` or `tsconfig*.json` changed, or when a test
   * depends on a file with an import nothing can follow: a computed `import(...)` or `require(...)`, or a relative
   * path that is not there.
   */
  selectTestsAffectedBy(changedFiles: ReadonlyArray<string>): EffectGen<TestSelection, string>;

  /**
   * Selects which files from `candidateFiles` (`/`-separated paths from the current directory) depend on any of
   * `changedFiles`, directly or through other tracked files, using the same import and string-literal dependency graph
   * and conservative fallback rules as `selectTestsAffectedBy`. Used by extending abstracts (such as Expo web E2E
   * selection) so dependency tracing stays in one place.
   */
  selectFilesAffectedBy(input: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
  }): EffectGen<TestSelection, string>;
}
