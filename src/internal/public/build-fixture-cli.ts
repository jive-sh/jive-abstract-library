/**
 * A small abstract's CLI built from this package's public surface, run as a real process by build.test.ts in a
 * package folder of its own. Its manifest has a block of its own, `jive.fixture`, as jive-abstract-abstraction's has
 * `jive.abstract`; its build adds a file to `dist/base/` in `finishBase`, as that abstract adds its template, and its
 * `build-failing` command's step fails.
 */
import { Effect, FileSystem, Layer, Option, Schema, pipe } from "effect";
import { BunFileSystem, BunRuntime, BunServices } from "@effect/platform-bun";
import { join } from "node:path";
import {
  Cli,
  LibrarySchema,
  defineBuildCommand,
  discoverLibrarySchema,
  makeJivePackageJsonSchema,
  packageRootDir,
  resolveCopyEntries,
  type PackageJsonSchemaGenerator,
} from "../../index";

/** The file `finishBase` writes, inside the folder the fixture package lists in `jive.library.copy`. */
export const FINISHED_FILE = join("extras", "finished-by-consumer.txt");
export const FINISHED_TEXT = "written by finishBase\n";
export const FAILING_STEP_MESSAGE = "the consumer's finishBase failed";

const FixtureSchema = Schema.Struct({ greeting: Schema.String });
const PackageJsonSchema = makeJivePackageJsonSchema({ library: LibrarySchema, fixture: FixtureSchema });

const genPackageJsonSchema: PackageJsonSchemaGenerator = Effect.gen(function* () {
  const library = yield* discoverLibrarySchema({ rootDir: yield* packageRootDir, extraReservedPaths: [] });
  return makeJivePackageJsonSchema({ library, fixture: FixtureSchema });
});

/** The manifest this abstract would hand to both `defineBuildCommand` and `defineAuditCommand`. */
export const fixtureManifest = {
  schema: PackageJsonSchema,
  maybeJsonSchema: Option.some(genPackageJsonSchema),
  validate: (manifest: Schema.Schema.Type<typeof PackageJsonSchema>) =>
    Effect.gen(function* () {
      yield* resolveCopyEntries({ rootDir: yield* packageRootDir, copy: manifest.jive.library.copy, extraReservedPaths: [] });
    }),
};

const fixture = Cli.make("buildfixture", {
  cicd: {
    build: defineBuildCommand({
      abstraction: "build-fixture",
      description: "jive-abstract-library's build, adding a file to dist/base before the local install",
      layer: BunFileSystem.layer,
      maybeManifest: Option.some(fixtureManifest),
      finishBase: ({ basePackageDir }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          yield* pipe(
            fs.writeFileString(join(basePackageDir, FINISHED_FILE), FINISHED_TEXT),
            Effect.mapError((e) => `Cannot write ${FINISHED_FILE}: ${e.message}`),
          );
        }),
    }),
    "build-failing": defineBuildCommand({
      abstraction: "build-fixture",
      description: "jive-abstract-library's build with a finishBase step that fails",
      layer: Layer.empty,
      maybeManifest: Option.some(fixtureManifest),
      finishBase: () => Effect.fail(FAILING_STEP_MESSAGE),
    }),
  },
});

if (import.meta.main) BunRuntime.runMain(pipe(Cli.run(fixture, { version: "0.0.0" }), Effect.provide(BunServices.layer)));
