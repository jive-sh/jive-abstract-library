import type { EffectGen } from "effective-modules";

export interface ProvisionPackageInput {
  readonly packageName: string;
}

/** Jive, reached as the pipeline job this process runs in. */
export interface IJiveServer {
  /**
   * Makes sure the package exists and the signed job may publish it
   * (`jive provision connector-package-registry <name>`). A refusal fails the deploy before publish.
   */
  provisionPackage(input: ProvisionPackageInput): EffectGen<void, string>;
}
