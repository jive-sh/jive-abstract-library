import { afterAll, describe, expect, test } from "bun:test";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Record, Result, Schema, pipe } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jsonFileText } from "../modules/package/json";
import { GENERATED_PACKAGE_JSON_FIELDS, makeJivePackageJsonSchema, makePackageJsonSchema, PackageJsonSchema } from "./manifest";
import { listCopyablePaths, resolveCopyEntries } from "./copy";
import { loadPackageJsonIn } from "./package-json";
import {
  PACKAGE_SCHEMA_FILE,
  PACKAGE_SCHEMA_REF,
  auditPackageManifest,
  buildPackageManifest,
  renderPackageSchema,
  verifyPackageSchema,
  writePackageSchema,
} from "./package-schema";

const scratch = mkdtempSync(join(tmpdir(), "jive-package-schema-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CustomAbstractSchema = makeJivePackageJsonSchema({
  widget: Schema.Struct({
    color: Schema.NonEmptyString,
  }),
});

const validLibraryManifest = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "@acme/sample-lib",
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
    library: {
      copy: ["README.md"],
    },
  },
};

const validCustomManifest = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "@acme/sample-widget",
  version: "0.1.0",
  license: "MIT",
  scripts: {
    "jive:cicd:build:plan": "jive-widget cicd build-plan",
    "jive:cicd:build": "jive-widget cicd build",
    "jive:cicd:audit": "jive-widget cicd audit",
    "jive:cicd:deploy:plan": "jive-widget cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-widget cicd upload-artifacts",
    "jive:cicd:deploy": "jive-widget cicd deploy",
  },
  jive: {
    widget: {
      color: "blue",
    },
  },
};

function makeDir(files: Readonly<Record<string, string>>): string {
  const rootDir = mkdtempSync(join(scratch, "pkg-"));
  for (const [rel, contents] of Object.entries(files)) {
    mkdirSync(join(rootDir, rel, ".."), { recursive: true });
    writeFileSync(join(rootDir, rel), contents);
  }
  return rootDir;
}

const run = <A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>) => Effect.runPromise(pipe(effect, Effect.provide(BunFileSystem.layer)));
const runResult = <A>(effect: Effect.Effect<A, string, FileSystem.FileSystem>) =>
  Effect.runPromise(pipe(effect, Effect.result, Effect.provide(BunFileSystem.layer)));

const ParsedSchema = Schema.fromJsonString(
  Schema.Struct({
    $schema: Schema.String,
    additionalProperties: Schema.Boolean,
    required: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
    properties: Schema.Record(Schema.String, Schema.Unknown),
  }),
);

const CloudflareBackendSchema = makeJivePackageJsonSchema({
  cloudflare: Schema.OptionFromOptionalKey(
    Schema.Struct({
      organization: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
      stage: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
    }),
  ),
});

const validCloudflareManifest = {
  $schema: PACKAGE_SCHEMA_REF,
  name: "@acme/sample-cloudflare",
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
};

/** Evaluates Draft-07 top-level `properties` (boolean `false` bans) and `additionalProperties` against a candidate manifest. */
function editorSchemaTopLevelRejections(schemaText: string, candidate: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
  const parsed = Schema.decodeUnknownSync(ParsedSchema)(schemaText);
  return Object.keys(candidate).filter((key) => {
    const maybeProp = Record.get(parsed.properties, key);
    if (Option.isSome(maybeProp)) return maybeProp.value === false;
    return !parsed.additionalProperties;
  });
}

describe("renderPackageSchema", () => {
  test("renders draft-07 JSON Schema with additionalProperties, banned generated fields, and exact $schema literal", () => {
    const text = renderPackageSchema(PackageJsonSchema);
    const parsed = Schema.decodeUnknownSync(ParsedSchema)(text);
    expect(parsed.$schema).toBe("http://json-schema.org/draft-07/schema#");
    expect(parsed.additionalProperties).toBe(true);
    expect(parsed.properties["files"]).toBe(false);
    expect(parsed.properties["exports"]).toBe(false);
    expect(parsed.properties["repository"]).toBe(false);
    expect(JSON.stringify(parsed.properties["$schema"])).toContain(PACKAGE_SCHEMA_REF);
  });
});

describe("writePackageSchema", () => {
  test("writes package.schema.json, sets $schema at the top of package.json, and is idempotent", async () => {
    const { $schema: _omit, ...withoutSchema } = validCustomManifest;
    const rootDir = makeDir({ "package.json": jsonFileText(withoutSchema) });

    const first = await run(writePackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(first).toBe(true);
    expect(readFileSync(join(rootDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(CustomAbstractSchema));
    const updatedPackageJson = readFileSync(join(rootDir, "package.json"), "utf8");
    expect(updatedPackageJson).toStartWith(`{\n  "$schema": "${PACKAGE_SCHEMA_REF}",`);

    const second = await run(writePackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(second).toBe(false);
  });

  test("accepts a dynamic schema generator effect", async () => {
    const rootDir = makeDir({
      "package.json": jsonFileText(validLibraryManifest),
      "README.md": "# Hi\n",
    });
    const dynamicSchema = Effect.map(listCopyablePaths({ rootDir, extraReservedPaths: [] }), (copyablePaths) => makePackageJsonSchema({ copyablePaths }));

    const changed = await run(writePackageSchema({ rootDir, schema: dynamicSchema }));
    expect(changed).toBe(true);
    expect(readFileSync(join(rootDir, PACKAGE_SCHEMA_FILE), "utf8")).toContain('"README.md"');
  });
});

describe("verifyPackageSchema", () => {
  test("passes when $schema points to ./package.schema.json and package.schema.json matches", async () => {
    const rootDir = makeDir({ "package.json": jsonFileText(validCustomManifest) });
    await run(writePackageSchema({ rootDir, schema: CustomAbstractSchema }));

    const result = await runResult(verifyPackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(Result.isSuccess(result)).toBe(true);
  });

  test("fails with actionable guidance when package.schema.json is missing without writing it", async () => {
    const rootDir = makeDir({ "package.json": jsonFileText(validCustomManifest) });

    const result = await runResult(verifyPackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(Result.isFailure(result)).toBe(true);
    const message = Option.getOrThrow(Result.getFailure(result));
    expect(message).toContain(`${PACKAGE_SCHEMA_FILE} is missing`);
    expect(message).toContain("bun run jive:cicd:build");
    expect(message).toContain("bun run dev");
  });

  test("fails with actionable guidance when package.schema.json is out of date", async () => {
    const rootDir = makeDir({
      "package.json": jsonFileText(validCustomManifest),
      [PACKAGE_SCHEMA_FILE]: '{"$schema":"http://json-schema.org/draft-07/schema#"}\n',
    });

    const result = await runResult(verifyPackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(Result.isFailure(result)).toBe(true);
    const message = Option.getOrThrow(Result.getFailure(result));
    expect(message).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);
    expect(message).toContain("bun run jive:cicd:build");
  });

  test("fails when $schema is missing or points elsewhere", async () => {
    const wrongSchema = { ...validCustomManifest, $schema: "./other.schema.json" };
    const rootDir = makeDir({
      "package.json": jsonFileText(wrongSchema),
      [PACKAGE_SCHEMA_FILE]: renderPackageSchema(CustomAbstractSchema),
    });

    const result = await runResult(verifyPackageSchema({ rootDir, schema: CustomAbstractSchema }));
    expect(Result.isFailure(result)).toBe(true);
    const message = Option.getOrThrow(Result.getFailure(result));
    expect(message).toContain(`package.json must declare "$schema": "${PACKAGE_SCHEMA_REF}"`);
    expect(message).toContain("./other.schema.json");
  });
});

describe("buildPackageManifest and auditPackageManifest", () => {
  test("buildPackageManifest writes package.schema.json, sets $schema, validates manifest and cross-field rules", async () => {
    const { $schema: _omit, ...withoutSchema } = validLibraryManifest;
    const rootDir = makeDir({
      "package.json": jsonFileText(withoutSchema),
      "README.md": "# Lib\n",
    });
    const dynamicSchema = Effect.map(listCopyablePaths({ rootDir, extraReservedPaths: [] }), (copyablePaths) => makePackageJsonSchema({ copyablePaths }));

    const manifest = await run(
      buildPackageManifest(
        {
          rootDir,
          schema: PackageJsonSchema,
          maybeJsonSchema: Option.some(dynamicSchema),
        },
        (decoded) => Effect.asVoid(resolveCopyEntries({ rootDir, copy: decoded.jive.library.copy, extraReservedPaths: [] })),
      ),
    );
    expect(manifest.name).toBe("@acme/sample-lib");

    const auditResult = await runResult(
      auditPackageManifest(
        {
          rootDir,
          schema: PackageJsonSchema,
          maybeJsonSchema: Option.some(dynamicSchema),
        },
        (decoded) => Effect.asVoid(resolveCopyEntries({ rootDir, copy: decoded.jive.library.copy, extraReservedPaths: [] })),
      ),
    );
    expect(Result.isSuccess(auditResult)).toBe(true);
  });

  test("buildPackageManifest still writes package.schema.json when manifest config is invalid so editors show errors immediately", async () => {
    const invalid = { ...validCustomManifest, jive: { widget: { color: "" } } };
    const rootDir = makeDir({ "package.json": jsonFileText(invalid) });

    const result = await runResult(
      buildPackageManifest({
        rootDir,
        schema: CustomAbstractSchema,
        maybeJsonSchema: Option.none(),
      }),
    );
    expect(Result.isFailure(result)).toBe(true);
    expect(Option.getOrThrow(Result.getFailure(result))).toContain("package.json does not match the abstract's schema");
    expect(readFileSync(join(rootDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(renderPackageSchema(CustomAbstractSchema));
  });

  test("auditPackageManifest reports both cross-field validation errors and stale package.schema.json together", async () => {
    const badCopy = { ...validLibraryManifest, jive: { library: { copy: ["MISSING.md"] } } };
    const rootDir = makeDir({
      "package.json": jsonFileText(badCopy),
      [PACKAGE_SCHEMA_FILE]: "{}\n",
    });

    const result = await runResult(
      auditPackageManifest(
        {
          rootDir,
          schema: PackageJsonSchema,
          maybeJsonSchema: Option.none(),
        },
        (decoded) => Effect.asVoid(resolveCopyEntries({ rootDir, copy: decoded.jive.library.copy, extraReservedPaths: [] })),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    const message = Option.getOrThrow(Result.getFailure(result));
    expect(message).toContain('"MISSING.md" does not exist');
    expect(message).toContain(`${PACKAGE_SCHEMA_FILE} is out of date`);
  });

  test("generated editor JSON schema and runtime validation agree on generated fields and npm metadata across library and helper schemas", async () => {
    const npmMetadata = {
      description: "Clean metadata",
      keywords: ["jive"],
      homepage: "https://example.com",
      bugs: { url: "https://github.com/acme/repo/issues" },
      author: "Acme",
      engines: { bun: ">=1.5.0" },
    };
    const variants: ReadonlyArray<{ readonly extra: Readonly<Record<string, unknown>>; readonly rejectedFields: ReadonlyArray<string> }> = [
      { extra: {}, rejectedFields: [] },
      { extra: npmMetadata, rejectedFields: [] },
      { extra: { files: ["dist"] }, rejectedFields: ["files"] },
      { extra: { exports: { ".": "./dist/index.js" } }, rejectedFields: ["exports"] },
      { extra: { repository: { type: "git", url: "git+https://github.com/acme/repo.git" } }, rejectedFields: ["repository"] },
      {
        extra: { files: ["dist"], exports: { ".": "./dist/index.js" }, repository: "https://github.com/acme/repo" },
        rejectedFields: [...GENERATED_PACKAGE_JSON_FIELDS],
      },
    ];

    async function assertEditorAndRuntimeAgree<A, I>(entry: {
      readonly schema: Schema.Codec<A, I, never, never>;
      readonly baseManifest: Readonly<Record<string, unknown>>;
      readonly enforcesInEffectSchema: boolean;
    }): Promise<void> {
      const schemaText = renderPackageSchema(entry.schema);
      const parsed = Schema.decodeUnknownSync(ParsedSchema)(schemaText);
      expect(parsed.$schema).toBe("http://json-schema.org/draft-07/schema#");
      expect(parsed.additionalProperties).toBe(true);
      for (const field of GENERATED_PACKAGE_JSON_FIELDS) {
        expect(parsed.properties[field]).toBe(false);
        expect(Option.getOrElse(parsed.required, () => [])).not.toContain(field);
      }

      for (const variant of variants) {
        const candidate = { ...entry.baseManifest, ...variant.extra };
        const editorRejections = editorSchemaTopLevelRejections(schemaText, candidate);
        expect(editorRejections).toEqual(variant.rejectedFields);
        const editorAccepts = editorRejections.length === 0;

        const rootDir = makeDir({
          "package.json": jsonFileText(candidate),
          [PACKAGE_SCHEMA_FILE]: schemaText,
        });
        const loadResult = await runResult(loadPackageJsonIn({ rootDir, schema: entry.schema }));
        const auditResult = await runResult(auditPackageManifest({ rootDir, schema: entry.schema, maybeJsonSchema: Option.none() }));
        const buildResult = await runResult(buildPackageManifest({ rootDir, schema: entry.schema, maybeJsonSchema: Option.none() }));

        expect(Result.isSuccess(loadResult)).toBe(editorAccepts);
        expect(Result.isSuccess(auditResult)).toBe(editorAccepts);
        expect(Result.isSuccess(buildResult)).toBe(editorAccepts);

        if (entry.enforcesInEffectSchema) {
          const directDecode = Effect.runSync(Effect.result(Schema.decodeUnknownEffect(entry.schema, { onExcessProperty: "ignore" })(candidate)));
          expect(Result.isSuccess(directDecode)).toBe(editorAccepts);
        }

        if (!editorAccepts) {
          const loadMessage = Option.getOrThrow(Result.getFailure(loadResult));
          const auditMessage = Option.getOrThrow(Result.getFailure(auditResult));
          for (const field of variant.rejectedFields) {
            expect(loadMessage).toContain(field);
            expect(auditMessage).toContain(field);
          }
          expect(readFileSync(join(rootDir, PACKAGE_SCHEMA_FILE), "utf8")).toBe(schemaText);
        }
      }
    }

    await assertEditorAndRuntimeAgree({ schema: PackageJsonSchema, baseManifest: validLibraryManifest, enforcesInEffectSchema: true });
    await assertEditorAndRuntimeAgree({
      schema: makePackageJsonSchema({ copyablePaths: ["README.md"] }),
      baseManifest: validLibraryManifest,
      enforcesInEffectSchema: true,
    });
    await assertEditorAndRuntimeAgree({ schema: CustomAbstractSchema, baseManifest: validCustomManifest, enforcesInEffectSchema: true });
    await assertEditorAndRuntimeAgree({ schema: CloudflareBackendSchema, baseManifest: validCloudflareManifest, enforcesInEffectSchema: true });
    await assertEditorAndRuntimeAgree({
      schema: Schema.Struct({ $schema: Schema.Literal(PACKAGE_SCHEMA_REF), name: Schema.NonEmptyString, version: Schema.NonEmptyString }),
      baseManifest: { $schema: PACKAGE_SCHEMA_REF, name: "@acme/plain", version: "0.1.0" },
      enforcesInEffectSchema: false,
    });
  });
});
