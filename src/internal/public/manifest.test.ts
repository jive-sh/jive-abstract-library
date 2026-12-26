import { afterAll, describe, expect, test } from "bun:test";
import { Effect, JsonSchema, Option, Result, Schema } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverDaemonNames } from "./daemons";
import { makePackageJsonSchema, PackageJsonSchema, ProvisionWithJiveSchema, type LibrarySchemaInput } from "./manifest";

/** The part of the generated JSON Schema that describes the `library` block. */
const objectWith = <Fields extends Schema.Struct.Fields>(properties: Fields) => Schema.Struct({ properties: Schema.Struct(properties) });
const LibraryNode = Schema.Struct({
  required: Schema.Array(Schema.String),
  properties: Schema.Struct({
    daemons: Schema.Struct({ allOf: Schema.Tuple([Schema.Unknown]) }),
    copy: Schema.Struct({ description: Schema.String, allOf: Schema.Tuple([Schema.Unknown]) }),
    provisionWithJive: Schema.Unknown,
  }),
});
const readDocument = Schema.decodeUnknownSync(objectWith({ jive: objectWith({ library: LibraryNode }) }));
const libraryNode = (input: LibrarySchemaInput): typeof LibraryNode.Type =>
  readDocument(JsonSchema.toDocumentDraft07(Schema.toJsonSchemaDocument(makePackageJsonSchema(input))).schema).properties.jive.properties.library;

test("the generated schema pins the list to exactly the daemons that exist", () => {
  // Bounded on both sides, so neither a missing nor a repeated name passes; order is left free.
  expect(libraryNode({ daemonNames: ["alpha", "beta"], copyablePaths: [] }).properties.daemons.allOf).toEqual([
    { items: { enum: ["alpha", "beta"] }, uniqueItems: true, minItems: 2, maxItems: 2 },
  ]);
});

test("the generated schema offers exactly the copyable paths for copy, each once, and requires the field", () => {
  const copyablePaths = ["LICENSE", "README.md", "docs", "docs/guide.md"];
  const {
    required,
    properties: { copy },
  } = libraryNode({ daemonNames: [], copyablePaths });
  expect(copy.allOf).toEqual([{ items: { enum: copyablePaths }, uniqueItems: true }]);
  expect(required).toContain("copy");
  expect(copy.description).toContain('"package.json", "package.schema.json", "src", "dist"');
});

test("a package with no daemons gets a schema that accepts only an empty list", () => {
  expect(libraryNode({ daemonNames: [], copyablePaths: [] }).properties.daemons.allOf).toEqual([expect.objectContaining({ minItems: 0, maxItems: 0 })]);
});

const SERVER = { serverUrl: "https://api.jive.sh" };

/**
 * The pinning is for the editor alone. The decoder runs in CI and inside a published binary, where
 * `src/daemons/` may not be present to read, so it must stay the looser shape — and one `PackageJson`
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
  const manifest = manifestWith({ daemons: ["unlisted"], copy: ["not-on-disk.md"], provisionWithJive: SERVER });
  for (const schema of [PackageJsonSchema, makePackageJsonSchema({ daemonNames: ["alpha"], copyablePaths: ["README.md"] })]) {
    expect(Schema.decodeUnknownSync(schema)(manifest).jive.library.daemons).toEqual(["unlisted"]);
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

  const names = await Effect.runPromise(discoverDaemonNames(rootDir).pipe(Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual(["alpha", "beta"]);
});

test("a package without src/daemons has no daemons rather than failing", async () => {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  const names = await Effect.runPromise(discoverDaemonNames(rootDir).pipe(Effect.provide(BunFileSystem.layer)));
  expect(names).toEqual([]);
});

describe("provisionWithJive", () => {
  const inPackageJson = Schema.decodeUnknownResult(PackageJsonSchema);
  const provisioning = (library: object) =>
    Result.map(inPackageJson(manifestWith({ daemons: [], copy: [], ...library })), ({ jive }) => jive.library.provisionWithJive);

  test("null decodes to none and encodes back to null, as package.json holds it", () => {
    const Block = Schema.fromJsonString(Schema.Struct({ provisionWithJive: ProvisionWithJiveSchema }));
    const text = '{"provisionWithJive":null}';
    const decoded = Schema.decodeUnknownSync(Block)(text);
    expect(decoded).toEqual({ provisionWithJive: Option.none() });
    expect(Schema.encodeSync(Block)(decoded)).toBe(text);
  });

  test("a server decodes to some, over https or plain http to this machine", () => {
    for (const serverUrl of ["https://api.jive.sh", "http://127.0.0.1:3210", "http://localhost:3210"]) {
      expect(provisioning({ provisionWithJive: { serverUrl } })).toEqual(Result.succeed(Option.some({ serverUrl })));
    }
  });

  test.each([
    { name: "leaving it out", library: {}, why: "Missing key" },
    { name: "a relative URL", library: { provisionWithJive: { serverUrl: "api.jive.sh" } }, why: '"api.jive.sh" is not an absolute URL' },
    {
      name: "plain http elsewhere",
      library: { provisionWithJive: { serverUrl: "http://api.jive.sh" } },
      why: '"http://api.jive.sh" must use https (plain http only to localhost or 127.0.0.1)',
    },
  ])("refuses $name, saying why", ({ library, why }) => {
    expect(Result.mapError(provisioning(library), ({ message }) => message)).toEqual(
      expect.objectContaining({ _tag: "Failure", failure: expect.stringContaining(why) }),
    );
  });

  test("the generated schema describes it, so an author can discover it", () => {
    const {
      required,
      properties: { provisionWithJive },
    } = libraryNode({ daemonNames: [], copyablePaths: [] });
    expect(required).toContain("provisionWithJive");
    expect(JSON.stringify(provisionWithJive)).toContain("its organization server with GitHub OIDC");
    expect(JSON.stringify(provisionWithJive)).toContain("The Jive server deployment's URL");
  });
});
