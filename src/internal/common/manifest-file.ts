import { Effect, FileSystem, Schema, pipe } from "effect";
import { jsonFileText, parseJson } from "./json";

const Manifest = Schema.Record(Schema.String, Schema.Unknown);

/** Reads a built package's package.json, every field of it whatever it holds. */
export const readManifestFile = (path: string): Effect.Effect<typeof Manifest.Type, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const text = yield* pipe(
      (yield* FileSystem.FileSystem).readFileString(path),
      Effect.mapError((e) => `Cannot read ${path}: ${e.message}`),
    );
    const json = yield* parseJson({ subject: path, text });
    return yield* pipe(
      Schema.decodeUnknownEffect(Manifest)(json),
      Effect.mapError((e) => `${path} is not a JSON object: ${e.message}`),
    );
  });

/** Sets fields of a built package's package.json, leaving the others and their order as they are, and returns it as written. */
export const updateManifestFile = (path: string, fields: typeof Manifest.Type): Effect.Effect<typeof Manifest.Type, string, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const manifest = { ...(yield* readManifestFile(path)), ...fields };
    yield* pipe(
      (yield* FileSystem.FileSystem).writeFileString(path, jsonFileText(manifest)),
      Effect.mapError((e) => `Cannot write ${path}: ${e.message}`),
    );
    return manifest;
  });
