import { Effect } from "effect";
import { runWithLayer } from "../public/cicd-command";
import { layerLive } from "../modules/layer";
import { libraryModules } from "../modules";
import { flag } from "../public/cli";
import { command } from "../public/cli/tree";

/**
 * `jive-library lint`: what the audit lints with, for a person at work. It takes none of `bun lint`'s other flags, since those
 * can leave out a rule, and this has to find what the audit's lint finds.
 */
export const lint = command({
  description: "lint with every rule the audit has, the type-aware ones too: the files and folders given, or the whole package",
  flags: { fix: flag.boolean({ description: "Write the fixes bun lint knows first. The type-aware rules have none" }) },
  *run({ flags, args }) {
    yield* runWithLayer(layerLive, function* () {
      yield* (yield* libraryModules.SourceChecks).lintSource({ paths: args, fix: flags.fix });
      yield* Effect.log("Lint complete. The audit also checks the types, the tests and the format");
    });
  },
});
