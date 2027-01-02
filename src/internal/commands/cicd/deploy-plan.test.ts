import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { Option, Record, Schema } from "effect";
import { DeployPlan, UnifiedDeployPlan } from "../../public/deploy-plan";
import { NPM_PACKAGE_SPEC } from "../../common/constants";
import { checkEnvironment, environmentVariable } from "../../modules/os-platform/environment";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME, PIPELINE_CONTEXT_EXAMPLE, type PipelineContext } from "../../public/pipeline-context";

const ENTRYPOINT = resolve(import.meta.dir, "../../../entrypoints/jive-library.ts");
const NAME = "jive-deploy-plan-test";
const published = { name: NAME, version: "1.0.0" };
const tarballPath = `/${NAME}/-/${NAME}-${published.version}.tgz`;
const bytes = await new Bun.Archive({ "package/package.json": JSON.stringify(published) }, { compress: "gzip" }).bytes();
const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

let asked = 0;
let downloads = 0;
let corruptDownload = false;
/** A registry that lists `NAME` at 1.0.0 only, which the built package points npm at through `publishConfig`. */
const registry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    asked += 1;
    const url = new URL(request.url);
    if (url.pathname === tarballPath && request.method === "GET") {
      downloads += 1;
      return new Response(corruptDownload ? "wrong bytes" : bytes, { headers: { "Content-Type": "application/octet-stream" } });
    }
    if (url.pathname !== `/${NAME}`) return new Response("{}", { status: 404 });
    const dist = { tarball: new URL(tarballPath, url).href, integrity };
    return Response.json({
      name: NAME,
      "dist-tags": { latest: published.version },
      versions: { [published.version]: { ...published, dist } },
      time: { [published.version]: "2026-10-26T00:00:00.000Z" },
    });
  },
});
const scratch = mkdtempSync(join(tmpdir(), "deploy-plan-test-"));
// Use the runner's npm for real view requests without letting bunx download npm from the public registry.
writeFileSync(join(scratch, "bunx"), `#!/bin/sh\n[ "$1" = '${NPM_PACKAGE_SPEC}' ] || exit 1\nshift\nexec npm "$@"\n`, { mode: 0o755 });
afterAll(async () => {
  await registry.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs a hook in a workspace whose build stamped `version`, with no npm token, returning its exit code and output. */
async function runHook(input: {
  readonly hook: string;
  readonly version: string;
  readonly manifestFields: object;
  readonly maybeEnvironment: Option.Option<string>;
  readonly context: PipelineContext;
}) {
  const { hook, version, manifestFields, maybeEnvironment, context } = input;
  const dir = mkdtempSync(join(scratch, "package-"));
  mkdirSync(join(dir, "dist", "base"), { recursive: true });
  writeFileSync(
    join(dir, "dist", "base", "package.json"),
    JSON.stringify({
      name: NAME,
      version: `${version}-local`,
      publishConfig: { registry: registry.url.href },
      ...manifestFields,
    }),
  );
  const baseEnv = Record.remove(Record.remove(checkEnvironment(), "NPM_TOKEN"), DEPLOY_ENVIRONMENT_ENV_VAR_NAME);
  const env = {
    ...baseEnv,
    PATH: `${scratch}${delimiter}${Option.getOrThrow(environmentVariable("PATH"))}`,
    BUN_CONFIG_REGISTRY: registry.url.href,
    npm_config_registry: registry.url.href,
    npm_config_cache: join(dir, "npm-cache"),
    npm_config_update_notifier: "false",
    NO_PROXY: "127.0.0.1",
    TMPDIR: scratch,
    JIVE_PIPELINE_CONTEXT: JSON.stringify(context),
    ...Option.match(maybeEnvironment, {
      onNone: () => ({}),
      onSome: (environment) => ({ [DEPLOY_ENVIRONMENT_ENV_VAR_NAME]: environment }),
    }),
  };
  // Async spawn: the fake registry is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", hook], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}

const legacyDeployPlan = (version: string) =>
  runHook({ hook: "deploy-plan", version, manifestFields: {}, maybeEnvironment: Option.some("latest"), context: PIPELINE_CONTEXT_EXAMPLE });

const unifiedDeployPlan = (input: { readonly version: string; readonly manifestFields: object; readonly context: PipelineContext }) =>
  runHook({ hook: "deploy-plan", maybeEnvironment: Option.none(), ...input });

test('legacy mode prints only {"deploy":false} when the registry already lists this version', async () => {
  const before = downloads;
  const { stdout, stderr, exitCode } = await legacyDeployPlan("1.0.0");
  expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: '{"deploy":false}\n' });
  expect(stderr).toContain(`${NAME}@1.0.0 is already on ${registry.url.href}`);
  expect(downloads).toBe(before + 1);
}, 60_000);

test("a listed but corrupt base fails a unified plan without emitting empty tasks or scheduling publication", async () => {
  corruptDownload = true;
  try {
    const { exitCode, stdout, stderr } = await unifiedDeployPlan({ version: published.version, manifestFields: {}, context: PIPELINE_CONTEXT_EXAMPLE });
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("does not match its registry integrity");
  } finally {
    corruptDownload = false;
  }
}, 60_000);

test("legacy mode plans no deploy of a private package's new version, saying why on stderr, and deploy refuses one, both without npm", async () => {
  const before = asked;
  const isPrivate = { version: "1.0.1", manifestFields: { private: true }, maybeEnvironment: Option.some("latest"), context: PIPELINE_CONTEXT_EXAMPLE };
  const why = `${NAME} is marked private in its package.json, so it is never published\n`;
  const plan = await runHook({ hook: "deploy-plan", ...isPrivate });
  expect({ exitCode: plan.exitCode, stdout: plan.stdout }).toEqual({ exitCode: 0, stdout: '{"deploy":false}\n' });
  expect(plan.stderr).toEndWith(why);
  const deploy = await runHook({ hook: "deploy", ...isPrivate });
  expect(deploy).toEqual({ exitCode: 1, stdout: "", stderr: `✗ ${why}` });
  expect(asked).toBe(before);
}, 60_000);

test("legacy mode prints only the plan to publish, with the version's npm page, when it does not", async () => {
  const { stdout, exitCode } = await legacyDeployPlan("1.0.1");
  expect({ exitCode, stdout }).toEqual({
    exitCode: 0,
    stdout: `{"deploy":true,"url":"https://www.npmjs.com/package/${NAME}/v/1.0.1"}\n`,
  });
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan))(stdout)).toEqual({ deploy: true, url: `https://www.npmjs.com/package/${NAME}/v/1.0.1` });
}, 60_000);

test("unified mode schedules Publish Tag latest on main COMMIT and DIRECT_WORKFLOW_RUN for unpublished public versions", async () => {
  for (const event of [{ type: "COMMIT" as const }, { type: "DIRECT_WORKFLOW_RUN" as const }]) {
    const { stdout, exitCode } = await unifiedDeployPlan({
      version: "1.0.1",
      manifestFields: {},
      context: { ...PIPELINE_CONTEXT_EXAMPLE, sourceBranch: "main", event },
    });
    expect(exitCode).toBe(0);
    expect(Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(stdout)).toEqual({
      tasks: [
        {
          name: "Publish Tag latest",
          environment: "latest",
          url: `https://www.npmjs.com/package/${NAME}/v/1.0.1`,
          runsOn: "ubuntu-latest",
          requiredSecrets: ["NPM_TOKEN"],
        },
      ],
      ordering: "sequential",
    });
  }
}, 60_000);

test("unified mode emits empty tasks when version is already published, package is private, or branch/event is non-deployable", async () => {
  const beforeDownloads = downloads;
  const alreadyPublished = await unifiedDeployPlan({
    version: "1.0.0",
    manifestFields: {},
    context: PIPELINE_CONTEXT_EXAMPLE,
  });
  expect(alreadyPublished.exitCode).toBe(0);
  expect(downloads).toBe(beforeDownloads + 1);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(alreadyPublished.stdout)).toEqual({
    tasks: [],
    ordering: "sequential",
  });

  const before = asked;
  const privatePkg = await unifiedDeployPlan({
    version: "1.0.1",
    manifestFields: { private: true },
    context: PIPELINE_CONTEXT_EXAMPLE,
  });
  expect(privatePkg.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(privatePkg.stdout)).toEqual({
    tasks: [],
    ordering: "sequential",
  });

  const featureBranch = await unifiedDeployPlan({
    version: "1.0.1",
    manifestFields: {},
    context: { ...PIPELINE_CONTEXT_EXAMPLE, sourceBranch: "verify/build-plan-aot", event: { type: "COMMIT" } },
  });
  expect(featureBranch.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(featureBranch.stdout)).toEqual({
    tasks: [],
    ordering: "sequential",
  });

  const pullRequest = await unifiedDeployPlan({
    version: "1.0.1",
    manifestFields: {},
    context: { ...PIPELINE_CONTEXT_EXAMPLE, sourceBranch: "main", event: { type: "PULL_REQUEST", id: "12", destinationBranch: "main" } },
  });
  expect(pullRequest.exitCode).toBe(0);
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(UnifiedDeployPlan), { onExcessProperty: "error" })(pullRequest.stdout)).toEqual({
    tasks: [],
    ordering: "sequential",
  });
  expect(asked).toBe(before);
}, 60_000);
