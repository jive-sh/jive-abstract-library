import { BunFileSystem } from "@effect/platform-bun";
import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { makeCicdCommand } from "../../common/command";
import { DAEMON_SOURCE_DIR, ENTRYPOINT_SOURCE_DIR } from "../../common/constants";
import { readOptionalPipelineContext, type PipelineContext } from "../../common/pipeline-context";
import { BASE_PACKAGE_DIR, PLATFORMS, PRIMARY_PLATFORM_TARGET } from "../../modules/builder/interface";
import { BuildPlan } from "../../public/build-plan";
import { packageRootDir } from "../../public/daemons";

const DEFAULT_BUILD_RUNNER = "ubuntu-latest";
const COMMAND_SOURCE_DIRS = [ENTRYPOINT_SOURCE_DIR, DAEMON_SOURCE_DIR] as const;
const SOURCE_SUFFIX = ".ts";
const TEST_SUFFIX = ".test.ts";

/** Computes the plan-driven CI/CD `BuildPlan` for a library or CLI/daemon package. */
export function computeBuildPlan(input: { readonly hasCommands: boolean; readonly maybeContext: Option.Option<PipelineContext> }): BuildPlan {
  const assemble = { runsOn: DEFAULT_BUILD_RUNNER, requiredSecrets: [] };
  if (!input.hasCommands) {
    return {
      tasks: [{ id: BASE_PACKAGE_DIR, runsOn: DEFAULT_BUILD_RUNNER, requiredSecrets: [] }],
      ordering: "parallel",
      assemble,
    };
  }

  const isPullRequest = Option.exists(input.maybeContext, (context) => context.event.type === "PULL_REQUEST");
  if (isPullRequest) {
    return {
      tasks: [{ id: PRIMARY_PLATFORM_TARGET, runsOn: DEFAULT_BUILD_RUNNER, requiredSecrets: [] }],
      ordering: "parallel",
      assemble,
    };
  }

  return {
    tasks: PLATFORMS.map((platform) => ({ id: platform.id, runsOn: DEFAULT_BUILD_RUNNER, requiredSecrets: [] })),
    ordering: "parallel",
    assemble,
  };
}

/** True when `rootDir` contains at least one `.ts` entrypoint or daemon source file (excluding `.test.ts`). */
export function* hasCommandSources(rootDir: string): EffectGen<boolean, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  for (const dir of COMMAND_SOURCE_DIRS) {
    const absoluteDir = resolve(rootDir, dir);
    const exists = yield* pipe(
      fs.exists(absoluteDir),
      Effect.mapError((e) => e.message),
    );
    if (!exists) continue;
    const children = yield* pipe(
      fs.readDirectory(absoluteDir),
      Effect.mapError((e) => e.message),
    );
    if (children.some((child) => child.endsWith(SOURCE_SUFFIX) && !child.endsWith(TEST_SUFFIX))) {
      return true;
    }
  }
  return false;
}

export const buildPlan = makeCicdCommand(
  "build-plan",
  "print the CI/CD build plan (matrix targets and post-matrix assemble runner) as JSON for Jive's context job",
  function* () {
    const maybeContext = yield* readOptionalPipelineContext("build-plan");
    const rootDir = yield* packageRootDir;
    const hasCommands = yield* Effect.provide(
      Effect.gen(() => hasCommandSources(rootDir)),
      BunFileSystem.layer,
    );
    const plan = computeBuildPlan({ hasCommands, maybeContext });
    const encoded = yield* pipe(
      Schema.encodeUnknownEffect(BuildPlan, { onExcessProperty: "error" })(plan),
      Effect.mapError((e) => `build-plan produced an invalid plan: ${e.message}`),
    );
    process.stdout.write(`${JSON.stringify(encoded)}\n`);
  },
);
