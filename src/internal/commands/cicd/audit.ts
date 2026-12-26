import { Effect, Option, Record } from "effect";
import type { EffectGen } from "effective-modules";
import { currentEnvironment } from "../../common/environment";
import { typeScriptCompilerPath } from "../../common/typescript";
import { makeCicdCommand } from "../../common/command";
import { libraryModules, type LibraryModules } from "../../modules";
import { SPAWN_PROCESS_DEFAULTS } from "../../modules/os-platform/interface";
import { TestSelection } from "../../modules/test-selection/interface";

type AuditModules = LibraryModules.OSPlatform | LibraryModules.Git | LibraryModules.PipelineHistory | LibraryModules.TestSelection;

/** Type-checks the whole package, then runs the test files that depend on what changed since the branch last passed. */
export function* typeCheckAndTestChanges(): EffectGen<void, string, AuditModules> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const rootDir = yield* osPlatform.getCurrentDirectory();
  const { os } = yield* osPlatform.getCurrentPlatform();
  // The checks get this process's environment without the token the pipeline gives the audit to read its run history.
  const checkSettings = {
    ...SPAWN_PROCESS_DEFAULTS,
    maybeEnv: Option.some(Record.remove(yield* Effect.sync(currentEnvironment), "GITHUB_TOKEN")),
    stdout: "inherit",
    stderr: "inherit",
  } as const;

  const tscPath = typeScriptCompilerPath({ rootDir, os });
  yield* Effect.log(`Type-checking with ${tscPath} --noEmit -p tsconfig.json`);
  const typeCheck = yield* osPlatform.spawnProcess({
    ...checkSettings,
    command: tscPath,
    args: ["--noEmit", "-p", "tsconfig.json"],
  });
  if (typeCheck.exitCode !== 0) return yield* Effect.fail(`tsc exited ${typeCheck.exitCode}`);

  const selection = yield* selectTests();
  if (selection._tag === "Affected" && selection.testFiles.length === 0) {
    yield* Effect.log(`None of the ${selection.total} test files depends on a changed file, so no test runs`);
    return;
  }
  yield* Effect.log(selection._tag === "Everything"
    ? `Running every test file: ${selection.reason}`
    : `Running the ${selection.testFiles.length} of ${selection.total} test files that depend on a changed file:\n  ${selection.testFiles.join("\n  ")}`);
  const tests = yield* osPlatform.spawnProcess({
    ...checkSettings,
    command: "bun",
    // Every test file of a package may be none, which `bun test` fails by default. The files a change selects exist, so
    // running none of those stays a failure. `bun test` takes an argument starting with ./ as a path, and any other as a
    // filter on paths.
    args: ["test", ...(selection._tag === "Everything" ? ["--pass-with-no-tests"] : selection.testFiles.map((file) => `./${file}`))],
  });
  if (tests.exitCode !== 0) return yield* Effect.fail(`bun test exited ${tests.exitCode}`);
}

/** The tests the files changed since this branch's last passed pipeline run need, or every test when there is none. */
function* selectTests(): EffectGen<TestSelection, string, AuditModules> {
  const lastPassedRun = yield* (yield* libraryModules.PipelineHistory).findLastPassedRun();
  if (lastPassedRun._tag === "NotFound") {
    return TestSelection.Everything({ reason: `there is no passed run to compare with: ${lastPassedRun.reason}` });
  }
  const { commitSha, url } = lastPassedRun;
  const changes = yield* (yield* libraryModules.Git).listFilesChangedSince(commitSha);
  if (changes._tag === "CommitUnavailable") {
    yield* Effect.logWarning(changes.reason);
    return TestSelection.Everything({ reason: `${commitSha}, which the last passed run ${url} tested, can't be fetched` });
  }
  const changedFiles = changes.files;
  yield* Effect.log(
    `${changedFiles.length} file(s) changed since ${commitSha}, which the last passed run ${url} tested`
    + (changedFiles.length > 0 ? `:\n  ${changedFiles.join("\n  ")}` : ""),
  );
  return yield* (yield* libraryModules.TestSelection).selectTestsAffectedBy(changedFiles);
}

export const audit = makeCicdCommand(
  "audit",
  "type-check the package, then run the test files that depend on a file changed since the branch's last passed pipeline run",
  typeCheckAndTestChanges,
);
