import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Schema, pipe } from "effect";
import { effunct } from "effective-modules";
import { BuilderImpl } from "../../modules/builder/impl";
import { DeployerImpl } from "../../modules/deployer/impl";
import { JsonSchemaImpl } from "../../modules/json-schema/impl";
import { PACKAGE_SCHEMA_FILE } from "../../common/constants";
import { jsonFileText } from "../../common/json";
import { CI_STEP_TIMINGS_ENV } from "../../public/ci-step-timing";
import { parseCiStepTimings } from "../../public/ci-telemetry";
import { buildAndInstall } from "./build";

const readSchemaLink = (file: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ $schema: Schema.String })))(readFileSync(join(SCRATCH, file), "utf8")).$schema;

const SCRATCH = join(import.meta.dir, "..", "..", "..", "..", ".scratch", "build-writes-package-schema");

test("a build writes package.schema.json and points package.json's $schema at it", async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const timingsFile = join(SCRATCH, "build-timings.jsonl");
  const maybePrevTimings = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
  const previous = process.cwd();
  process.chdir(SCRATCH);
  process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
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
    expect(parseCiStepTimings(readFileSync(timingsFile, "utf8")).map(({ step, outcome }) => ({ step, outcome }))).toEqual([
      { step: "build:compile", outcome: "success" },
      { step: "build:install-local", outcome: "success" },
    ]);
  } finally {
    if (Option.isSome(maybePrevTimings)) {
      process.env[CI_STEP_TIMINGS_ENV] = maybePrevTimings.value;
    } else {
      Reflect.deleteProperty(process.env, CI_STEP_TIMINGS_ENV);
    }
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});
