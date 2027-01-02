import { Effect, FileSystem, Schema, SchemaIssue, pipe } from "effect";
import { resolve } from "node:path";
import { PACKAGE_JSON_FILE } from "../common/constants";
import { parseJson } from "../modules/package/json";
import { packageRootDir } from "./daemons";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** Input for reading and decoding a package's `package.json` from an explicit root directory. */
export interface LoadPackageJsonInput<A, I> {
  readonly rootDir: string;
  readonly schema: Schema.Codec<A, I, never, never>;
}

/**
 * Reads `package.json` from `input.rootDir` and decodes it against an abstract's manifest schema, so every
 * abstract reports a missing file, malformed JSON and a schema mismatch with the same messages. Keys the
 * schema does not model are ignored, since a package.json carries fields no abstract owns.
 */
export function loadPackageJsonIn<A, I>(input: LoadPackageJsonInput<A, I>): Effect.Effect<A, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const manifestPath = resolve(input.rootDir, PACKAGE_JSON_FILE);
    const text = yield* pipe(
      (yield* FileSystem.FileSystem).readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    const parsed = yield* parseJson({ subject: PACKAGE_JSON_FILE, text });
    return yield* pipe(
      Schema.decodeUnknownEffect(input.schema, { onExcessProperty: "ignore" })(parsed),
      Effect.catchTag("SchemaError", (e) => Effect.fail(`${PACKAGE_JSON_FILE} does not match the abstract's schema:\n${formatSchemaError(e.issue)}`)),
    );
  });
}

/**
 * Reads the working directory's package.json and decodes it against an abstract's manifest schema, so every
 * abstract reports a missing file, malformed JSON and a schema mismatch with the same messages. Keys the
 * schema does not model are ignored, since a package.json carries fields no abstract owns.
 */
export function loadPackageJson<A, I>(schema: Schema.Codec<A, I, never, never>): Effect.Effect<A, string, FileSystem.FileSystem> {
  return Effect.flatMap(packageRootDir, (rootDir) => loadPackageJsonIn({ rootDir, schema }));
}
