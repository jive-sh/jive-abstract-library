import { Effect, Option } from "effect";
import { resolveCopyEntries } from "../../public/copy";
import { packageRootDir } from "../../public/daemons";
import { genPackageJsonSchema } from "../../public/dev-server";
import { PackageJsonSchema, type PackageJson } from "../../public/manifest";

/** This package's own manifest, which its build writes to package.schema.json and its audit checks. */
export const libraryManifest = {
  schema: PackageJsonSchema,
  maybeJsonSchema: Option.some(genPackageJsonSchema),
  validate: (manifest: PackageJson) =>
    Effect.gen(function* () {
      const rootDir = yield* packageRootDir;
      yield* resolveCopyEntries({ rootDir, copy: manifest.jive.library.copy, extraReservedPaths: [] });
    }),
};
