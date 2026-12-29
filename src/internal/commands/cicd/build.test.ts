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
import { BUILD_TARGET_ENV_VAR_NAME } from "../../common/pipeline-context";
import { CI_STEP_TIMINGS_ENV } from "../../public/ci-step-timing";
import { parseCiStepTimings } from "../../public/ci-telemetry";
import { buildAndInstall } from "./build";

const readSchemaLink = (file: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ $schema: Schema.String })))(readFileSync(join(SCRATCH, file), "utf8")).$schema;

const SCRATCH = join(import.meta.dir, "..", "..", "..", "..", ".scratch", "build-writes-package-schema");

test("a local build (JIVE_BUILD_TARGET unset) uses localOnly=true, writes package.schema.json, and installs locally", async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const receivedInputs: Array<{ readonly localOnly: boolean; readonly maybeTarget: Option.Option<string> }> = [];
  const timingsFile = join(SCRATCH, "build-timings.jsonl");
  const maybePrevTimings = Option.fromUndefinedOr(process.env[CI_STEP_TIMINGS_ENV]);
  const maybePrevTarget = Option.fromUndefinedOr(process.env[BUILD_TARGET_ENV_VAR_NAME]);
  const previous = process.cwd();
  process.chdir(SCRATCH);
  process.env[CI_STEP_TIMINGS_ENV] = timingsFile;
  Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
  try {
    await Effect.runPromise(
      pipe(
        effunct(buildAndInstall)(),
        Effect.provide(
          pipe(
            Layer.mergeAll(
              BuilderImpl.mockLayer({
                *build(input) {
                  steps.push("build");
                  receivedInputs.push(input);
                  return { platforms: [], hasCommands: false };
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
    expect(receivedInputs).toEqual([{ localOnly: true, maybeTarget: Option.none() }]);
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
    if (Option.isSome(maybePrevTarget)) {
      process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePrevTarget.value;
    } else {
      Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
    }
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

test.each(["darwin-arm64", "linux-x64"])("JIVE_BUILD_TARGET=%s passes target to Builder and skips package.schema.json and installLocally", async (target) => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const receivedInputs: Array<{ readonly localOnly: boolean; readonly maybeTarget: Option.Option<string> }> = [];
  const maybePrevTarget = Option.fromUndefinedOr(process.env[BUILD_TARGET_ENV_VAR_NAME]);
  const previous = process.cwd();
  process.chdir(SCRATCH);
  process.env[BUILD_TARGET_ENV_VAR_NAME] = target;
  try {
    await Effect.runPromise(
      pipe(
        effunct(buildAndInstall)(),
        Effect.provide(
          pipe(
            Layer.mergeAll(
              BuilderImpl.mockLayer({
                *build(input) {
                  steps.push("build");
                  receivedInputs.push(input);
                  return { platforms: [target], hasCommands: true };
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
    expect(steps).toEqual(["build"]);
    expect(receivedInputs).toEqual([{ localOnly: false, maybeTarget: Option.some(target) }]);
    expect(existsSync(join(SCRATCH, PACKAGE_SCHEMA_FILE))).toBe(false);
  } finally {
    if (Option.isSome(maybePrevTarget)) {
      process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePrevTarget.value;
    } else {
      Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
    }
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});

test("JIVE_BUILD_TARGET=base writes package.schema.json and skips installLocally for CLI packages without host binary", async () => {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true });
  writeFileSync(join(SCRATCH, "package.json"), jsonFileText({ name: "@acme/widget", version: "0.1.0" }));
  const steps: string[] = [];
  const maybePrevTarget = Option.fromUndefinedOr(process.env[BUILD_TARGET_ENV_VAR_NAME]);
  const previous = process.cwd();
  process.chdir(SCRATCH);
  process.env[BUILD_TARGET_ENV_VAR_NAME] = "base";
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
                  return { platforms: [], hasCommands: true };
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
    expect(steps).toEqual(["build"]);
    expect(existsSync(join(SCRATCH, PACKAGE_SCHEMA_FILE))).toBe(true);
  } finally {
    if (Option.isSome(maybePrevTarget)) {
      process.env[BUILD_TARGET_ENV_VAR_NAME] = maybePrevTarget.value;
    } else {
      Reflect.deleteProperty(process.env, BUILD_TARGET_ENV_VAR_NAME);
    }
    process.chdir(previous);
    rmSync(SCRATCH, { recursive: true, force: true });
  }
});
