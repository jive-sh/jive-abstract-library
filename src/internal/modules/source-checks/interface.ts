import type { EffectGen } from "effective-modules";

export interface ISourceChecks {
  /**
   * Checks the JavaScript and TypeScript of the package in the current directory with the settings this library ships
   * (`bunfig.toml`): every check in `checks.ts` runs, and prints what it finds. Fails naming each check that found
   * something, and whatever the package has that would weaken one: settings of its own, or a file git tracks that the linter
   * would leave out. Fails too on a second package git tracks in it that is no template, test fixture or GitHub Action.
   */
  checkSource(): EffectGen<void, string>;

  /**
   * Lints as `checkSource` does, type-aware rules included, without the format check: the files at `paths`, or all of them when
   * there is none. Fails on a path with nothing to lint. `fix` has `bun lint` write the fixes it knows first; the
   * type-aware rules have none.
   */
  lintSource(input: LintInput): EffectGen<void, string>;
}

export interface LintInput {
  readonly paths: ReadonlyArray<string>;
  readonly fix: boolean;
}
