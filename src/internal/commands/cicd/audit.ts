import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { OUTDIR, PACKAGE_JSON_FILE } from "../../common/constants";
import { checkEnvironment, environmentVariable } from "../../common/environment";
import { parseJson } from "../../common/json";
import { BUILD_TARGET_ENV_VAR_NAME } from "../../common/pipeline-context";
import { runEvery } from "../../common/run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, cannotFollowLinks, readTsconfig, typeScriptCompiler } from "../../common/typescript";
import { makeCicdCommand } from "../../common/command";
import { libraryModules, type LibraryModules } from "../../modules";
import { platformBinaryFile } from "../../modules/builder/impl";
import { BASE_PACKAGE_DIR, PLATFORMS, PRIMARY_PLATFORM_TARGET, findPlatformById, type Platform } from "../../modules/builder/interface";
import { SPAWN_PROCESS_DEFAULTS } from "../../modules/os-platform/interface";
import { TestSelection } from "../../modules/test-selection/interface";
import { hasTestFile } from "../../modules/test-selection/test-files";
import { findChangedFiles, type ChangedFiles } from "../../public/test-selection";
import { withCiStepTiming } from "../../public/ci-step-timing";
import { checkLeftOutFiles } from "./left-out-files";
import { checkRenovateConfig } from "./renovate-config";

type AuditModules = LibraryModules.OSPlatform | LibraryModules.Git | LibraryModules.PipelineHistory | LibraryModules.TestSelection | FileSystem.FileSystem;

/** Files whose modification alone cannot affect TypeScript type-checking (e.g. documentation or Renovate config). */
const NON_TYPECHECK_FILE = /^(?:renovate\.json|.*\.md)$/i;

const PlatformManifest = Schema.Struct({
  name: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
  os: Schema.Array(Schema.NonEmptyString),
  cpu: Schema.Array(Schema.NonEmptyString),
  files: Schema.Array(Schema.NonEmptyString),
});

/** Verifies a cross-compile-only platform leg's compiled package under `dist/<platform.id>/`. */
export function* verifyPlatformArtifact(platform: Platform): EffectGen<void, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const packageDir = resolve(rootDir, OUTDIR, platform.id);
  const manifestPath = resolve(packageDir, PACKAGE_JSON_FILE);
  const binaryFile = platformBinaryFile(platform);
  const binaryPath = resolve(packageDir, binaryFile);

  const manifestText = yield* pipe(
    fs.readFileString(manifestPath),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} is missing or unreadable: ${e.message}`),
  );
  const parsed = yield* parseJson({ subject: `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE}`, text: manifestText });
  const manifest = yield* pipe(
    Schema.decodeUnknownEffect(PlatformManifest)(parsed),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} is invalid: ${e.message}`),
  );

  if (!manifest.os.includes(platform.os) || !manifest.cpu.includes(platform.cpu)) {
    return yield* Effect.fail(
      `${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} has os=${JSON.stringify(manifest.os)}, cpu=${JSON.stringify(manifest.cpu)} (expected os=["${platform.os}"], cpu=["${platform.cpu}"])`,
    );
  }
  if (!manifest.files.includes(binaryFile)) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${PACKAGE_JSON_FILE} files list does not include "${binaryFile}"`);
  }

  const stat = yield* pipe(
    fs.stat(binaryPath),
    Effect.mapError((e) => `${OUTDIR}/${platform.id}/${binaryFile} is missing or unreadable: ${e.message}`),
  );
  if (stat.type !== "File") {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is not a regular file (found ${stat.type})`);
  }
  if (Number(stat.size) <= 0) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is empty (0 bytes)`);
  }
  if (process.platform !== "win32" && platform.os !== "win32" && (stat.mode & 0o111) === 0) {
    return yield* Effect.fail(`${OUTDIR}/${platform.id}/${binaryFile} is not executable (mode ${(stat.mode & 0o777).toString(8)})`);
  }

  yield* Effect.log(`Verified compiled platform package ${OUTDIR}/${platform.id} (${binaryFile}, ${Number(stat.size)} bytes)`);
}

/** Runs one check's program in the package's folder, and says how it exited. */
function* runCheck(input: { readonly command: string; readonly args: ReadonlyArray<string> }): EffectGen<number, string, LibraryModules.OSPlatform> {
  const { exitCode } = yield* (yield* libraryModules.OSPlatform).spawnProcess({
    ...SPAWN_PROCESS_DEFAULTS,
    ...input,
    maybeEnv: Option.some(yield* Effect.sync(checkEnvironment)),
    stdout: "inherit",
    stderr: "inherit",
  });
  return exitCode;
}

/**
 * Type-checks the whole package: what its tsconfig.json includes, as `tsc` does, then every other TypeScript file git tracks.
 * tsc fails when it finds nothing to check, which is right for a tsconfig.json that misses the package's TypeScript and wrong
 * for a package that has none, so only the second is passed over. When comparing against a passed CI run and structural
 * change analysis confirms zero code, config, or dependency inputs changed (such as a `package.json` version-only bump),
 * type-checking is safely skipped.
 */
function* typeCheck(changed: ChangedFiles): EffectGen<void, string, AuditModules> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const files = yield* (yield* libraryModules.Git).listFiles();
  const maybeTsconfig = yield* readTsconfig(rootDir);
  // A tsconfig.json can name files git leaves out, or JavaScript.
  if (!files.some((file) => TYPESCRIPT_FILE.test(file)) && !Option.exists(maybeTsconfig, ({ fileNames }) => fileNames.length > 0)) {
    yield* Effect.log("Nothing to type-check: the package has no TypeScript file");
    return;
  }
  if (changed._tag === "Compared") {
    const impact = yield* (yield* libraryModules.TestSelection).analyzeChanges({
      changedFiles: changed.files,
      maybeBaseCommit: Option.some(changed.commitSha),
    });
    if (impact._tag === "Scoped" && impact.dirtyPackages.length === 0 && impact.dirtyFiles.every((file) => NON_TYPECHECK_FILE.test(file))) {
      yield* Effect.log(`Skipping type-check: no TypeScript, JavaScript, config, or dependency inputs changed since ${changed.commitSha}`);
      return;
    }
  }
  if (yield* cannotFollowLinks(rootDir)) {
    return yield* Effect.fail(
      `Bun's isolated install links each dependency to a store, and TypeScript finds what a dependency itself depends on only by following` +
        ` the link. Turn that on in ${TSCONFIG_FILE}: "compilerOptions": { "preserveSymlinks": false }`,
    );
  }
  const { command, args } = yield* typeScriptCompiler(rootDir);
  const typeChecking = [...args, "--noEmit", "-p", TSCONFIG_FILE];
  yield* Effect.log(`Type-checking with ${typeChecking.join(" ")}`);
  const included = Effect.gen(function* () {
    const exitCode = yield* runCheck({ command, args: typeChecking });
    if (exitCode !== 0) return yield* Effect.fail(`tsc exited ${exitCode}`);
  });
  // Without a tsconfig.json, tsc has said so, and nothing says how to check any file.
  yield* runEvery([included, ...(Option.isSome(maybeTsconfig) ? [Effect.gen(checkLeftOutFiles)] : [])]);
}

/** Runs the test files that depend on what changed since the branch last passed. */
function* testChanges(changed: ChangedFiles): EffectGen<void, string, AuditModules> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  if (!(yield* hasTestFile(rootDir))) {
    yield* Effect.log("Nothing to test: the package has no test file");
    return;
  }
  const selection = yield* selectTests(changed);
  if (selection._tag === "Affected" && selection.testFiles.length === 0) {
    yield* Effect.log(`None of the ${selection.total} test files depends on a changed file, so no test runs`);
    return;
  }
  yield* Effect.log(
    selection._tag === "Everything"
      ? `Running every test file: ${selection.reason}`
      : `Running the ${selection.testFiles.length} of ${selection.total} test files that depend on a changed file:\n  ${selection.testFiles.join("\n  ")}`,
  );
  // `bun test` takes an argument starting with ./ as a path, and any other as a filter on paths.
  const exitCode = yield* runCheck({
    command: "bun",
    args: ["test", ...(selection._tag === "Everything" ? [] : selection.testFiles.map((file) => `./${file}`))],
  });
  if (exitCode !== 0) return yield* Effect.fail(`bun test exited ${exitCode}`);
}

/** The tests the files changed since the last passed pipeline run need, or every test when there is none. */
function* selectTests(changed: ChangedFiles): EffectGen<TestSelection, string, AuditModules> {
  if (changed._tag === "Unavailable") return TestSelection.Everything({ reason: changed.reason });
  return yield* (yield* libraryModules.TestSelection).selectTestsAffectedBy(changed.files, Option.some(changed.commitSha));
}

export const audit = makeCicdCommand(
  "audit",
  "type-check every TypeScript file git tracks, run the test files that depend on a file changed since the branch's last passed pipeline run, lint it, check its formatting and validate renovate.json (or verify the compiled platform artifact on cross-compile-only JIVE_BUILD_TARGET legs)",
  function* () {
    const maybeTarget = yield* Effect.sync(() => environmentVariable(BUILD_TARGET_ENV_VAR_NAME));
    if (Option.isSome(maybeTarget)) {
      const target = maybeTarget.value.trim();
      if (target !== BASE_PACKAGE_DIR && target !== PRIMARY_PLATFORM_TARGET) {
        const maybePlatform = findPlatformById(target);
        if (Option.isNone(maybePlatform)) {
          const valid = [BASE_PACKAGE_DIR, ...PLATFORMS.map((platform) => platform.id)].join(", ");
          return yield* Effect.fail(`Unknown ${BUILD_TARGET_ENV_VAR_NAME} "${target}". Expected one of: ${valid}`);
        }
        yield* pipe(
          withCiStepTiming(
            "audit:platform-artifact",
            Effect.gen(() => verifyPlatformArtifact(maybePlatform.value)),
          ),
          Effect.provide(BunFileSystem.layer),
        );
        return;
      }
    }

    const sourceChecks = yield* libraryModules.SourceChecks;
    const changed = yield* findChangedFiles();
    yield* pipe(
      runEvery([
        withCiStepTiming(
          "audit:tsc",
          Effect.gen(() => typeCheck(changed)),
        ),
        withCiStepTiming(
          "audit:test",
          Effect.gen(() => testChanges(changed)),
        ),
        withCiStepTiming("audit:renovate", Effect.gen(checkRenovateConfig)),
        Effect.gen(() => sourceChecks.checkSource()),
      ]),
      Effect.provide(BunFileSystem.layer),
    );
  },
);
