import type { EffectGen } from "effective-modules";

export interface ISourceChecks {
  /**
   * Checks the JavaScript and TypeScript of the package in the current directory with the settings this library ships
   * (`bunfig.toml`): every check in `checks.ts` runs, and prints what it finds. Fails naming each check that found
   * something, and before running any when the package has something that would weaken one: settings of its own, or a file
   * git tracks that the linter would leave out.
   */
  checkSource(): EffectGen<void, string>;
}
