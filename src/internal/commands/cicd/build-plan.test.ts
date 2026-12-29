import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Option, Record, Schema } from "effect";
import { currentEnvironment } from "../../common/environment";
import { PIPELINE_CONTEXT_EXAMPLE, PIPELINE_CONTEXT_ENV_VAR_NAME, type PipelineContext } from "../../common/pipeline-context";
import { BuildPlan } from "../../public/build-plan";
import { computeBuildPlan } from "./build-plan";

const ENTRYPOINT = resolve(import.meta.dir, "../../../entrypoints/jive-library.ts");
const scratch = mkdtempSync(join(tmpdir(), "build-plan-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PR_CONTEXT: PipelineContext = {
  ...PIPELINE_CONTEXT_EXAMPLE,
  sourceBranch: "feature/fast-pr",
  event: { type: "PULL_REQUEST", id: "42", destinationBranch: "main" },
};

const WORKFLOW_RUN_CONTEXT: PipelineContext = {
  ...PIPELINE_CONTEXT_EXAMPLE,
  event: { type: "DIRECT_WORKFLOW_RUN" },
};

test("computeBuildPlan returns base task for pure libraries and platform tasks for CLI/daemon packages", () => {
  expect(computeBuildPlan({ hasCommands: false, maybeContext: Option.some(PIPELINE_CONTEXT_EXAMPLE) })).toEqual({
    tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
  });

  expect(computeBuildPlan({ hasCommands: false, maybeContext: Option.some(PR_CONTEXT) })).toEqual({
    tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
  });

  expect(computeBuildPlan({ hasCommands: true, maybeContext: Option.some(PR_CONTEXT) })).toEqual({
    tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
  });

  for (const maybeContext of [Option.some(PIPELINE_CONTEXT_EXAMPLE), Option.some(WORKFLOW_RUN_CONTEXT), Option.none<PipelineContext>()]) {
    expect(computeBuildPlan({ hasCommands: true, maybeContext })).toEqual({
      tasks: [
        { id: "darwin-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "darwin-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-arm64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
        { id: "windows-x64", runsOn: "ubuntu-latest", requiredSecrets: [] },
      ],
      ordering: "parallel",
      assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
    });
  }
});

async function runBuildPlan(input: {
  readonly files: Readonly<Record<string, string>>;
  readonly maybePipelineContext: Option.Option<string>;
}) {
  const dir = mkdtempSync(join(scratch, "pkg-"));
  for (const [relPath, contents] of Object.entries(input.files)) {
    const absPath = join(dir, relPath);
    mkdirSync(join(absPath, ".."), { recursive: true });
    writeFileSync(absPath, contents);
  }
  const baseEnv = Record.remove(currentEnvironment(), PIPELINE_CONTEXT_ENV_VAR_NAME);
  const env = Option.match(input.maybePipelineContext, {
    onNone: () => baseEnv,
    onSome: (ctx) => ({ ...baseEnv, [PIPELINE_CONTEXT_ENV_VAR_NAME]: ctx }),
  });
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", "build-plan"], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

test("CLI prints pure JSON BuildPlan for pure libraries, PR CLI builds, and full 5-platform CLI/daemon builds", async () => {
  const pureLib = await runBuildPlan({
    files: { "src/index.ts": "export const x = 1;\n", "src/entrypoints/helper.test.ts": "export {};\n" },
    maybePipelineContext: Option.some(JSON.stringify(PIPELINE_CONTEXT_EXAMPLE)),
  });
  expect(pureLib.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(pureLib.stdout)).toEqual({
    tasks: [{ id: "base", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
  });

  const prCli = await runBuildPlan({
    files: { "src/entrypoints/my-cli.ts": "console.log('hi');\n" },
    maybePipelineContext: Option.some(JSON.stringify(PR_CONTEXT)),
  });
  expect(prCli.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(prCli.stdout)).toEqual({
    tasks: [{ id: "linux-x64", runsOn: "ubuntu-latest", requiredSecrets: [] }],
    ordering: "parallel",
    assemble: { runsOn: "ubuntu-latest", requiredSecrets: [] },
  });

  const daemonCommit = await runBuildPlan({
    files: { "src/daemons/watcher.ts": "console.log('daemon');\n" },
    maybePipelineContext: Option.some(JSON.stringify(PIPELINE_CONTEXT_EXAMPLE)),
  });
  expect(daemonCommit.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(daemonCommit.stdout).tasks.map((t) => t.id)).toEqual([
    "darwin-arm64",
    "darwin-x64",
    "linux-arm64",
    "linux-x64",
    "windows-x64",
  ]);

  // Local fallback without JIVE_PIPELINE_CONTEXT.
  const localCli = await runBuildPlan({
    files: { "src/entrypoints/my-cli.ts": "console.log('hi');\n" },
    maybePipelineContext: Option.none(),
  });
  expect(localCli.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(BuildPlan), { onExcessProperty: "error" })(localCli.stdout).tasks).toHaveLength(5);

  // Malformed JIVE_PIPELINE_CONTEXT fails loudly without polluting stdout.
  const badContext = await runBuildPlan({
    files: { "src/index.ts": "export const x = 1;\n" },
    maybePipelineContext: Option.some("{bad json"),
  });
  expect(badContext.exitCode).toBe(1);
  expect(badContext.stdout).toBe("");
  expect(badContext.stderr).toContain(PIPELINE_CONTEXT_ENV_VAR_NAME);
}, 60_000);
