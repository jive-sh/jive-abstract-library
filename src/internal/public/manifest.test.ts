import { afterAll, expect, test } from "bun:test";
import { Effect, JsonSchema, Schema, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverDaemonNames } from "./daemons";
import { makePackageJsonSchema, PackageJsonSchema, type LibrarySchemaInput } from "./manifest";

/** The part of the generated JSON Schema that describes the `library` block. */
const objectWith = <Fields extends Schema.Struct.Fields>(properties: Fields) => Schema.Struct({ properties: Schema.Struct(properties) });
const LibraryNode = Schema.Struct({
  required: Schema.Array(Schema.String),
  properties: Schema.Struct({
    copy: Schema.Struct({ description: Schema.String, allOf: Schema.Tuple([Schema.Unknown]) }),
  }),
});
const LibraryProperties = Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) });
const readLibraryProperties = Schema.decodeUnknownSync(objectWith({ jive: objectWith({ library: LibraryProperties }) }));
const readDocument = Schema.decodeUnknownSync(objectWith({ jive: objectWith({ library: LibraryNode }) }));
const libraryNode = (input: LibrarySchemaInput): typeof LibraryNode.Type =>
  readDocument(JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(makePackageJsonSchema(input))).schema).properties.jive.properties.library;

test("the generated schema offers exactly the copyable paths for copy, requires copy, and omits daemons", () => {
  const copyablePaths = ["LICENSE", "README.md", "docs", "docs/guide.md"];
  const {
    required,
    properties: { copy },
  } = libraryNode({ copyablePaths });
  expect(copy.allOf).toEqual([{ items: { enum: copyablePaths }, uniqueItems: true }]);
  expect(required).toEqual(["copy"]);
  expect(copy.description).toContain('"package.json", "package.schema.json", "src", "dist"');
  const rawLibrary = readLibraryProperties(JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(makePackageJsonSchema({ copyablePaths }))).schema);
  expect(Object.keys(rawLibrary.properties.jive.properties.library.properties)).toEqual(["copy"]);
});

/**
 * The pinning is for the editor alone. The decoder runs in CI and inside a published binary, where
 * package files may not be present to read, so it must stay the looser shape — and one `PackageJson`
 * type has to describe both.
 */
function manifestWith(library: object) {
  return {
    $schema: "./package.schema.json",
    name: "example",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      "jive:cicd:get-config": "x",
      "jive:cicd:build": "x",
      "jive:cicd:audit": "x",
      "jive:cicd:deploy:plan": "x",
      "jive:cicd:upload-artifacts": "x",
      "jive:cicd:deploy": "x",
    },
    jive: {
      cicd: {
        deploy: { verb: "Publish", branches: {}, previews: false, sequentially: true },
        runsOnPullRequests: true,
        runsOn: "ubuntu-latest",
      },
      library,
    },
  };
}

test("pinning the schema does not narrow what it decodes", () => {
  const manifest = manifestWith({ copy: ["not-on-disk.md"] });
  for (const schema of [PackageJsonSchema, makePackageJsonSchema({ copyablePaths: ["README.md"] })]) {
    expect(Schema.decodeUnknownSync(schema)(manifest).jive.library.copy).toEqual(["not-on-disk.md"]);
  }
});

const scratch = mkdtempSync(join(tmpdir(), "jive-daemons-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("daemon discovery reads src/daemons, sorted, ignoring tests and non-sources", async () => {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  mkdirSync(join(rootDir, "src", "daemons"), { recursive: true });
  for (const file of ["beta.ts", "alpha.ts", "alpha.test.ts", "notes.md"]) {
    writeFileSync(join(rootDir, "src", "daemons", file), "");
  }

  const names = await Effect.runPromise(pipe(discoverDaemonNames(rootDir), Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual(["alpha", "beta"]);
});

test("a package without src/daemons has no daemons rather than failing", async () => {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  const names = await Effect.runPromise(pipe(discoverDaemonNames(rootDir), Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual([]);
});
