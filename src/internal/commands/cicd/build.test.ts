import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { BuilderImpl } from "../../modules/builder/impl";
import { DeployerImpl } from "../../modules/deployer/impl";
import { JsonSchemaImpl } from "../../modules/json-schema/impl";
import { PACKAGE_SCHEMA_FILE } from "../../common/constants";
import { jsonFileText } from "../../common/json";
import { buildAndInstall } from "./build";

const readSchemaLink = (file: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ $schema: Schema.String })))(readFileSync(join(SCRATCH, file), "utf8")).$schema;

const SCRATCH = join(import.meta.dir, "..", "..", "..", "..", ".scratch", "build-writes-package-schema");

test("a build writes package.schema.json and points package.json's $schema at it", async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const previous = process.cwd();
  process.chdir(SCRATCH);
  try {
    await Effect.runPromise(
      pipe(
        effunct(buildAndInstall)(),
        Effect.provide(
          pipe(
            Layer.mergeAll(
              BuilderImpl.mockLayer({
                *build() {
                  steps.push("build");
                  return { platforms: [] };
                },
              }),
              DeployerImpl.mockLayer({
                *installLocally() {
                  steps.push("install");
                },
              }),
              JsonSchemaImpl.Layer,
            ),
            Layer.provideMerge(BunFileSystem.layer),
          ),
        ),
      ),
    );
    expect(steps).toEqual(["build", "install"]);
    expect(existsSync(join(SCRATCH, PACKAGE_SCHEMA_FILE))).toBe(true);
    expect(readSchemaLink(PACKAGE_SCHEMA_FILE)).toBe("http://json-schema.org/draft-07/schema#");
    expect(readSchemaLink("package.json")).toBe(`./${PACKAGE_SCHEMA_FILE}`);
  } finally {
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});
