import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, type FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { checkEnvironment } from "../../common/environment";
import { runEvery } from "../../common/run-every";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, cannotFollowLinks, readTsconfig, typeScriptCompiler } from "../../common/typescript";
import { makeCicdCommand } from "../../common/command";
import { libraryModules, type LibraryModules } from "../../modules";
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
  "type-check every TypeScript file git tracks, run the test files that depend on a file changed since the branch's last passed pipeline run, lint it, check its formatting and validate renovate.json: every check runs, and the failures are listed at the end",
  function* () {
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
