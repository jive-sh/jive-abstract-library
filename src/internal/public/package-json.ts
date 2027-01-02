import { Effect, FileSystem, Option, Record, Schema, SchemaIssue, pipe } from "effect";
import { resolve } from "node:path";
import { PACKAGE_JSON_FILE } from "../common/constants";
import { parseJson } from "../modules/package/json";
import { packageRootDir } from "./daemons";
import { GENERATED_PACKAGE_JSON_FIELDS } from "./manifest";
import { runEvery } from "./run-every";

const formatSchemaError = SchemaIssue.makeFormatterDefault();

const ManifestObject = Schema.Record(Schema.String, Schema.Unknown);

const GENERATED_FIELD_SET: ReadonlySet<string> = new Set(GENERATED_PACKAGE_JSON_FIELDS);

/** A build-generated `package.json` field that must not be hand-written in a source manifest. */
export type GeneratedPackageJsonField = (typeof GENERATED_PACKAGE_JSON_FIELDS)[number];

/** Input for reading and decoding a package's `package.json` from an explicit root directory. */
export interface LoadPackageJsonInput<A, I> {
  readonly rootDir: string;
  readonly schema: Schema.Codec<A, I, never, never>;
}

/** Returns any build-generated fields (`files`, `exports`, `repository`) hand-written in a parsed source `package.json`. */
export function findGeneratedPackageJsonFields(parsed: unknown): ReadonlyArray<GeneratedPackageJsonField> {
  return Option.match(Schema.decodeUnknownOption(ManifestObject)(parsed), {
    onNone: () => [],
    onSome: (record) => GENERATED_PACKAGE_JSON_FIELDS.filter((field) => Record.has(record, field)),
  });
}

function formatGeneratedFieldsFailure(fields: ReadonlyArray<GeneratedPackageJsonField>): string {
  return fields
    .map(
      (field) =>
        `${PACKAGE_JSON_FILE} must not set "${field}": the build generates it into the published manifest; delete "${field}" from ${PACKAGE_JSON_FILE}`,
    )
    .join("\n✗ ");
}

function withoutGeneratedFields(parsed: unknown): unknown {
  return Option.match(Schema.decodeUnknownOption(ManifestObject)(parsed), {
    onNone: () => parsed,
    onSome: (record) => Record.filter(record, (_value, key) => !GENERATED_FIELD_SET.has(key)),
  });
}

/**
 * Checks `package.json` in `rootDir` (when present) for hand-written build-generated fields (`files`, `exports`,
 * `repository`) and fails naming each offending field.
 */
export function refuseGeneratedPackageJsonFieldsIn(rootDir: string): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const manifestPath = resolve(rootDir, PACKAGE_JSON_FILE);
    const exists = yield* pipe(
      fs.exists(manifestPath),
      Effect.mapError((e) => `Cannot check ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    if (!exists) return;
    const text = yield* pipe(
      fs.readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    const parsed = yield* parseJson({ subject: PACKAGE_JSON_FILE, text });
    const generated = findGeneratedPackageJsonFields(parsed);
    if (generated.length > 0) {
      return yield* Effect.fail(formatGeneratedFieldsFailure(generated));
    }
  });
}

/**
 * Reads `package.json` from `input.rootDir` and decodes it against an abstract's manifest schema, so every
 * abstract reports a missing file, malformed JSON, hand-written build-generated fields (`files`, `exports`,
 * `repository`), and a schema mismatch with the same messages. Other keys the schema does not model are ignored,
 * since a package.json carries npm metadata fields no abstract owns.
 */
export function loadPackageJsonIn<A, I>(input: LoadPackageJsonInput<A, I>): Effect.Effect<A, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const manifestPath = resolve(input.rootDir, PACKAGE_JSON_FILE);
    const text = yield* pipe(
      (yield* FileSystem.FileSystem).readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    const parsed = yield* parseJson({ subject: PACKAGE_JSON_FILE, text });
    const decode = (value: unknown) =>
      pipe(
        Schema.decodeUnknownEffect(input.schema, { onExcessProperty: "ignore" })(value),
        Effect.catchTag("SchemaError", (e) => Effect.fail(`${PACKAGE_JSON_FILE} does not match the abstract's schema:\n${formatSchemaError(e.issue)}`)),
      );
    const generated = findGeneratedPackageJsonFields(parsed);
    if (generated.length > 0) {
      yield* runEvery([Effect.fail(formatGeneratedFieldsFailure(generated)), Effect.asVoid(decode(withoutGeneratedFields(parsed)))]);
    }
    return yield* decode(parsed);
  });
}

/**
 * Reads the working directory's package.json and decodes it against an abstract's manifest schema, so every
 * abstract reports a missing file, malformed JSON, hand-written build-generated fields (`files`, `exports`,
 * `repository`), and a schema mismatch with the same messages. Other keys the schema does not model are ignored,
 * since a package.json carries npm metadata fields no abstract owns.
 */
export function loadPackageJson<A, I>(schema: Schema.Codec<A, I, never, never>): Effect.Effect<A, string, FileSystem.FileSystem> {
  return Effect.flatMap(packageRootDir, (rootDir) => loadPackageJsonIn({ rootDir, schema }));
}
