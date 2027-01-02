import { Effect, Option, Schema, pipe } from "effect";
import { JivePackageConfig } from "../../public/manifest";
import { libraryModules } from "../../modules";
import { makeCicdCommand } from "../../public/cicd-command";

export const getConfig = makeCicdCommand("get-config", "print this package's validated jive config as JSON for the pipeline's context job", function* () {
  const { jive } = yield* (yield* libraryModules.Package).load();
  if (Option.isNone(jive.cicd)) {
    return yield* Effect.fail(
      "jive.cicd is missing from package.json — get-config is only for packages using legacy jive.cicd config; migrated packages use jive:cicd:build:plan instead",
    );
  }
  const encoded = yield* pipe(
    Schema.encodeUnknownEffect(JivePackageConfig)({ ...jive, cicd: jive.cicd.value }),
    Effect.mapError((e) => `get-config produced invalid config: ${e.message}`),
  );
  process.stdout.write(`${JSON.stringify(encoded)}\n`);
});
