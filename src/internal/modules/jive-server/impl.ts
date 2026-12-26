import { Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { environmentVariable } from "../../common/environment";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import type { IJiveServer, ProvisionPackageInput } from "./interface";

/** The jive CLI the deploy runs, by exact version so a release of jive never changes a deploy by itself. */
export const JIVE_CLI_PACKAGE = "@jive-sh/jive@0.26.0";

/** A package registry is the `connector-package-registry` kind; the organization's configuration picks npm. */
const PACKAGE_REGISTRY_KIND = "connector-package-registry";

/** Explicit opt-in for a package whose publishing wrapper supplies no provisioning configuration. */
export const organizationNpmOptIn = (): boolean => Option.contains(environmentVariable("JIVE_PROVISION_NPM"), "organization");

/**
 * Makes sure the package exists and the job can publish it. The CLI requests the GitHub Actions
 * identity for this organization and calls its npm provisioning route directly.
 */
export class JiveCliProvisioningImpl extends implementing(libraryModules.JiveServer)
  .uses(libraryModules.OSPlatform)
  implements IJiveServer {
  *provisionPackage(input: ProvisionPackageInput): EffectGen<void, string> {
    yield* Effect.log(`Provisioning ${input.packageName} through ${JIVE_CLI_PACKAGE} (${PACKAGE_REGISTRY_KIND})`);
    yield* this.jive(
      ["provision", PACKAGE_REGISTRY_KIND, input.packageName, "--instance", JSON.stringify({ packageName: input.packageName })],
      `provision ${input.packageName}`,
    );
  }

  private *jive(args: ReadonlyArray<string>, purpose: string): EffectGen<void, string> {
    const { exitCode } = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "bun",
      args: ["x", JIVE_CLI_PACKAGE, ...args],
      stdout: "inherit",
      stderr: "inherit",
    });
    if (exitCode !== 0) {
      return yield* Effect.fail(`jive could not ${purpose} (\`jive ${args.slice(0, 2).join(" ")}\` exited ${exitCode}), so nothing was published`);
    }
  }
}
