import { afterAll, expect, test } from "bun:test";
import { Effect, Option, Result, Schema, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeJivePackageJsonSchema, PackageJsonSchema } from "./manifest";
import { loadPackageJson } from "./package-json";

const OtherAbstractSchema = makeJivePackageJsonSchema({
  "other-abstract": Schema.Struct({ project: Schema.NonEmptyString }),
});

const manifest = {
  $schema: "./package.schema.json",
  name: "@example/backend",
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
  private: true,
  jive: {
    cicd: {
      deploy: { verb: "Deploy to", branches: { main: ["Production"] }, previews: false, sequentially: true },
      runsOnPullRequests: true,
      runsOn: "ubuntu-latest",
    },
    "other-abstract": { project: "example" },
  },
};

const scratch = mkdtempSync(join(tmpdir(), "jive-package-json-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function loadWith<A, I>(schema: Schema.Codec<A, I, never, never>, contents: string) {
  const rootDir = mkdtempSync(join(scratch, "package-"));
  writeFileSync(join(rootDir, "package.json"), contents);
  const previous = process.cwd();
  process.chdir(rootDir);
  return Effect.runPromise(Effect.result(pipe(loadPackageJson(schema), Effect.provide(BunFileSystem.layer)))).finally(() => process.chdir(previous));
}

const loadFrom = (contents: string) => loadWith(OtherAbstractSchema, contents);

test("another abstract's block decodes beside cicd", async () => {
  const result = await loadFrom(JSON.stringify(manifest));
  expect(Result.isSuccess(result) && result.success.jive["other-abstract"].project).toBe("example");
});

test("a private package needs no npm token among its secrets, and says that it is private", async () => {
  const cicd = { ...manifest.jive.cicd, requiredSecrets: [] };
  const library = { copy: [] };
  const result = await loadWith(PackageJsonSchema, JSON.stringify({ ...manifest, jive: { cicd, library } }));
  expect(
    Result.map(result, (loaded) => ({
      maybePrivate: loaded.private,
      maybeSecrets: Option.flatMap(loaded.jive.cicd, (config) => Option.fromUndefinedOr(config.requiredSecrets)),
    })),
  ).toEqual(Result.succeed({ maybePrivate: Option.some(true), maybeSecrets: Option.some([]) }));
});

test("a missing hook is reported by name", async () => {
  const { "jive:cicd:deploy": _deploy, ...scripts } = manifest.scripts;
  const result = await loadFrom(JSON.stringify({ ...manifest, scripts }));
  expect(Result.isFailure(result) && result.failure).toContain("jive:cicd:deploy");
});

test("malformed JSON names the file rather than throwing", async () => {
  const result = await loadFrom("{ not json");
  expect(Result.isFailure(result) && result.failure).toContain("package.json is not valid JSON");
});

test("$schema must be the exact ./package.schema.json literal", async () => {
  const wrongSchema = await loadFrom(JSON.stringify({ ...manifest, $schema: "./other.schema.json" }));
  expect(Result.isFailure(wrongSchema) && wrongSchema.failure).toContain("./package.schema.json");

  const { $schema: _omit, ...missing } = manifest;
  const missingSchema = await loadFrom(JSON.stringify(missing));
  expect(Result.isFailure(missingSchema) && missingSchema.failure).toContain("$schema");
});

test("a reserved environment name is rejected for every abstract, not only the library", () => {
  const withLocal = {
    ...manifest,
    jive: { ...manifest.jive, cicd: { ...manifest.jive.cicd, deploy: { ...manifest.jive.cicd.deploy, branches: { main: ["local"] } } } },
  };
  expect(() => Schema.decodeUnknownSync(OtherAbstractSchema)(withLocal)).toThrow(/reserved/);
});

// The build and the audit refuse both keys (jive-keys.test.ts); every other hook reads such a package.json as before.
test("the loader reads a legacy library package.json with excess daemons or provisionWithJive keys without them", async () => {
  const legacyLibraryManifest = JSON.stringify({
    $schema: manifest.$schema,
    name: manifest.name,
    version: manifest.version,
    license: manifest.license,
    scripts: manifest.scripts,
    jive: {
      cicd: manifest.jive.cicd,
      library: { daemons: ["watcher"], copy: ["README.md"] },
    },
  }).replace('"copy":["README.md"]', '"copy":["README.md"],"provisionWithJive":null');
  const result = await loadWith(PackageJsonSchema, legacyLibraryManifest);
  expect(Result.isSuccess(result) && result.success.jive.library).toEqual({ copy: ["README.md"] });
});

test("a plan-driven package defining jive:cicd:build:plan needs neither jive:cicd:get-config nor jive.cicd", async () => {
  const planManifest = {
    $schema: "./package.schema.json",
    name: "@example/modern-lib",
    version: "0.1.0",
    license: "MIT",
    scripts: {
      "jive:cicd:build:plan": "jive-library cicd build-plan",
      "jive:cicd:build": "jive-library cicd build",
      "jive:cicd:audit": "jive-library cicd audit",
      "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
      "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
      "jive:cicd:deploy": "jive-library cicd deploy",
    },
    jive: {
      library: { copy: ["README.md"] },
    },
  };
  const result = await loadWith(PackageJsonSchema, JSON.stringify(planManifest));
  expect(Result.isSuccess(result)).toBe(true);
  expect(Result.isSuccess(result) && Option.isNone(result.success.jive.cicd)).toBe(true);
});

test("a legacy package without jive:cicd:build:plan still requires jive.cicd and jive:cicd:get-config", async () => {
  const missingBothHooks = {
    ...manifest,
    scripts: {
      "jive:cicd:build": "x",
      "jive:cicd:audit": "x",
      "jive:cicd:deploy:plan": "x",
      "jive:cicd:upload-artifacts": "x",
      "jive:cicd:deploy": "x",
    },
  };
  const missingBothResult = await loadFrom(JSON.stringify(missingBothHooks));
  expect(Result.isFailure(missingBothResult) && missingBothResult.failure).toContain("jive:cicd:build:plan");

  const legacyWithoutCicd = {
    ...manifest,
    jive: { "other-abstract": { project: "example" } },
  };
  const missingCicdResult = await loadFrom(JSON.stringify(legacyWithoutCicd));
  expect(Result.isFailure(missingCicdResult) && missingCicdResult.failure).toContain("jive.cicd is required");
});
