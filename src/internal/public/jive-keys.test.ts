import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Schema, pipe } from "effect";
import { name as LIBRARY } from "../../../package.json";
import { PACKAGE_SCHEMA_REF } from "../common/constants";
import { findUnknownJiveKeys } from "./jive-keys";
import { LibrarySchema, PackageJsonSchema, makeJivePackageJsonSchema } from "./manifest";

const scratch = join(tmpdir(), `jive-keys-${Bun.randomUUIDv7()}`);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const MANIFEST = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "@example/widgets",
  version: "1.0.0",
  license: "MIT",
  keywords: ["widgets"],
  scripts: {
    "jive:cicd:build:plan": "jive-library cicd build-plan",
    "jive:cicd:build": "jive-library cicd build",
    "jive:cicd:audit": "jive-library cicd audit",
    "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
    "jive:cicd:deploy": "jive-library cicd deploy",
  },
  jive: {
    cicd: {
      deploy: { verb: "Publish", branches: { main: ["latest"] }, previews: true, sequentially: false },
      runsOnPullRequests: true,
      runsOn: "ubuntu-latest",
    },
    library: { copy: ["README.md"] },
  },
};

/** An abstract's own block beside `library`, as jive-abstract-abstraction's `abstract` is. */
const AbstractSchema = makeJivePackageJsonSchema({
  library: LibrarySchema,
  abstract: Schema.Struct({ replacements: Schema.Record(Schema.String, Schema.String) }),
});

const unknownIn = <A, I>(input: { readonly manifest: object; readonly schema: Schema.Codec<A, I, never, never> }) => {
  mkdirSync(scratch, { recursive: true });
  const rootDir = mkdtempSync(join(scratch, "package-"));
  writeFileSync(join(rootDir, "package.json"), JSON.stringify(input.manifest));
  return Effect.runPromise(pipe(findUnknownJiveKeys({ rootDir, schema: input.schema }), Effect.provide(BunFileSystem.layer)));
};

const withJive = (jive: object) => ({ ...MANIFEST, jive: { ...MANIFEST.jive, ...jive } });

test.each([
  {
    place: "a block's setting, misspelled",
    manifest: withJive({ library: { copy: ["README.md"], cop: [] } }),
    said: "package.json's jive.library.cop is not a setting: did you mean jive.library.copy?",
  },
  {
    place: "a setting deep in a block, misspelled",
    manifest: withJive({ cicd: { ...MANIFEST.jive.cicd, deploy: { ...MANIFEST.jive.cicd.deploy, previewz: true } } }),
    said: "package.json's jive.cicd.deploy.previewz is not a setting: did you mean jive.cicd.deploy.previews?",
  },
  {
    place: "a block nothing knows",
    manifest: withJive({ libary: { copy: [] } }),
    said: "package.json's jive.libary is not a setting: did you mean jive.library?",
  },
  {
    place: "a key far from every setting",
    manifest: withJive({ library: { copy: ["README.md"], publishToMirror: true } }),
    said: "package.json's jive.library.publishToMirror is not a setting: the settings there are copy",
  },
  {
    place: "a setting jive-abstract-library had, daemons",
    manifest: withJive({ library: { copy: ["README.md"], daemons: ["watcher"] } }),
    said: "package.json's jive.library.daemons is no longer a setting, and nothing reads it: delete it",
  },
  {
    place: "a setting jive-abstract-library had, provisionWithJive",
    manifest: withJive({ library: { copy: ["README.md"], provisionWithJive: true } }),
    said: "package.json's jive.library.provisionWithJive is no longer a setting, and nothing reads it: delete it",
  },
  {
    place: "another abstract's block in a library package",
    manifest: withJive({ abstract: { replacements: {} } }),
    said: "package.json's jive.abstract is not a setting: the settings there are cicd, library",
  },
])("refuses $place, naming it and what was meant", async ({ manifest, said }) => {
  expect(await unknownIn({ manifest, schema: PackageJsonSchema })).toEqual([said]);
});

test("knows an abstract's own block through that abstract's schema", async () => {
  expect(await unknownIn({ manifest: withJive({ abstract: { replacements: { "example-app": "packageName" } } }), schema: AbstractSchema })).toEqual([]);
  expect(await unknownIn({ manifest: withJive({ abstract: { replacements: {}, replacement: {} } }), schema: AbstractSchema })).toEqual([
    "package.json's jive.abstract.replacement is not a setting: did you mean jive.abstract.replacements?",
  ]);
});

test("knows the block jive-abstract-abstraction's template step reads in this library's own package.json, and there alone", async () => {
  const own = { ...withJive({ abstract: { replacements: { "example-library": "packageName" } } }), name: LIBRARY };
  expect(await unknownIn({ manifest: own, schema: PackageJsonSchema })).toEqual([]);
});

test("leaves every key outside the jive block, and a manifest with every setting right, alone", async () => {
  expect(await unknownIn({ manifest: { ...MANIFEST, workspaces: ["packages/*"], engines: { bun: ">=1.5.0" } }, schema: PackageJsonSchema })).toEqual([]);
});
