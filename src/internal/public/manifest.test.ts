import { afterAll, expect, test } from "bun:test";
import { Effect, JsonSchema, Option, Result, Schema } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverDaemonNames } from "./daemons";
import { makeJivePackageJsonSchema, makePackageJsonSchema, PackageJsonSchema, type LibrarySchemaInput } from "./manifest";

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

const CloudflareBackendSchema = makeJivePackageJsonSchema({
  cloudflare: Schema.OptionFromOptionalKey(
    Schema.Struct({
      organization: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
      stage: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
    }),
  ),
});

function cloudflareManifestWith(extra: Readonly<Record<string, unknown>>) {
  return {
    $schema: "./package.schema.json",
    name: "@acme/cloudflare-worker",
    version: "0.1.0",
    license: "MIT",
    private: true,
    scripts: {
      "jive:cicd:build:plan": "jive-backend-cloudflare cicd build-plan",
      "jive:cicd:build": "jive-backend-cloudflare cicd build",
      "jive:cicd:audit": "jive-backend-cloudflare cicd audit",
      "jive:cicd:deploy:plan": "jive-backend-cloudflare cicd deploy-plan",
      "jive:cicd:upload-artifacts": "jive-backend-cloudflare cicd upload-artifacts",
      "jive:cicd:deploy": "jive-backend-cloudflare cicd deploy",
    },
    jive: {
      cloudflare: {
        organization: "acme",
        stage: "prod",
      },
    },
    ...extra,
  };
}

test.each([
  { field: "files", value: ["dist"] },
  { field: "exports", value: { ".": "./dist/index.js" } },
  { field: "repository", value: { type: "git", url: "git+https://github.com/acme/repo.git" } },
])("direct library and helper schemas reject hand-written $field even when ignoring excess properties", ({ field, value }) => {
  const libraryManifest = { ...manifestWith({ copy: ["README.md"] }), [field]: value };
  for (const schema of [PackageJsonSchema, makePackageJsonSchema({ copyablePaths: ["README.md"] })]) {
    const result = Effect.runSync(Effect.result(Schema.decodeUnknownEffect(schema, { onExcessProperty: "ignore" })(libraryManifest)));
    expect(Result.isFailure(result)).toBe(true);
    expect(String(Option.getOrThrow(Result.getFailure(result)))).toContain(field);
  }

  const cloudflareResult = Effect.runSync(
    Effect.result(Schema.decodeUnknownEffect(CloudflareBackendSchema, { onExcessProperty: "ignore" })(cloudflareManifestWith({ [field]: value }))),
  );
  expect(Result.isFailure(cloudflareResult)).toBe(true);
  expect(String(Option.getOrThrow(Result.getFailure(cloudflareResult)))).toContain(field);
});

test("direct library and helper schemas accept clean manifests with unrelated supported npm metadata", () => {
  const npmMetadata = {
    description: "Clean package",
    keywords: ["jive", "workers"],
    homepage: "https://example.com/package",
    bugs: { url: "https://github.com/acme/repo/issues" },
    author: "Acme Contributors",
    engines: { bun: ">=1.5.0" },
    publishConfig: { access: "public" },
  };
  const libraryResult = Effect.runSync(
    Effect.result(Schema.decodeUnknownEffect(PackageJsonSchema, { onExcessProperty: "ignore" })({ ...manifestWith({ copy: [] }), ...npmMetadata })),
  );
  const cloudflareResult = Effect.runSync(
    Effect.result(Schema.decodeUnknownEffect(CloudflareBackendSchema, { onExcessProperty: "ignore" })(cloudflareManifestWith(npmMetadata))),
  );
  expect(Result.isSuccess(libraryResult)).toBe(true);
  expect(Result.isSuccess(cloudflareResult)).toBe(true);
});

const scratch = mkdtempSync(join(tmpdir(), "jive-daemons-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("daemon discovery reads src/daemons, sorted, ignoring tests and non-sources", async () => {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  mkdirSync(join(rootDir, "src", "daemons"), { recursive: true });
  for (const file of ["beta.ts", "alpha.ts", "alpha.test.ts", "notes.md"]) {
    writeFileSync(join(rootDir, "src", "daemons", file), "");
  }

  const names = await Effect.runPromise(discoverDaemonNames(rootDir).pipe(Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual(["alpha", "beta"]);
});

test("a package without src/daemons has no daemons rather than failing", async () => {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  const names = await Effect.runPromise(discoverDaemonNames(rootDir).pipe(Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual([]);
});
