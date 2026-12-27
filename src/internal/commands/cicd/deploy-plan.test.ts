import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Record, Schema } from "effect";
import { DeployPlan } from "../../public/deploy-plan";
import { currentEnvironment } from "../../common/environment";
import { PIPELINE_CONTEXT_EXAMPLE } from "../../common/pipeline-context";

const ENTRYPOINT = resolve(import.meta.dir, "../../../entrypoints/jive-library.ts");
const NAME = "jive-deploy-plan-test";

let asked = 0;
/** A registry that lists `NAME` at 1.0.0 only, which the built package points npm at through `publishConfig`. */
const registry = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    asked += 1;
    return new URL(request.url).pathname === `/${NAME}`
      ? Response.json({
          name: NAME,
          "dist-tags": { latest: "1.0.0" },
          versions: { "1.0.0": { name: NAME, version: "1.0.0", dist: { tarball: `http://127.0.0.1/${NAME}-1.0.0.tgz` } } },
          time: { "1.0.0": "2026-10-26T00:00:00.000Z" },
        })
      : new Response("{}", { status: 404 });
  },
});
const scratch = mkdtempSync(join(tmpdir(), "deploy-plan-test-"));
afterAll(() => {
  registry.stop(true);
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs a hook in a workspace whose build stamped `version`, with no npm token, returning its exit code and output. */
async function runHook(input: { readonly hook: string; readonly version: string; readonly manifestFields: object }) {
  const { hook, version, manifestFields } = input;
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
  // Async spawn: the fake registry is served from this process, so a synchronous spawn would block it.
  const child = Bun.spawn(["bun", ENTRYPOINT, "cicd", hook], {
    cwd: dir,
    // npm keeps a compile cache in the temporary folder.
    env: {
      ...Record.remove(currentEnvironment(), "NPM_TOKEN"),
      TMPDIR: scratch,
      JIVE_DEPLOY_ENVIRONMENT: "latest",
      JIVE_PIPELINE_CONTEXT: JSON.stringify(PIPELINE_CONTEXT_EXAMPLE),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exitCode };
}
const deployPlan = (version: string) => runHook({ hook: "deploy-plan", version, manifestFields: {} });

test('prints only {"deploy":false} when the registry already lists this version', async () => {
  const { stdout, stderr, exitCode } = await deployPlan("1.0.0");
  expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: '{"deploy":false}\n' });
  expect(stderr).toContain(`${NAME}@1.0.0 is already on ${registry.url.href}`);
}, 60_000);

test("plans no deploy of a private package's new version, saying why on stderr, and deploy refuses one, both without npm", async () => {
  const before = asked;
  const isPrivate = { version: "1.0.1", manifestFields: { private: true } };
  const why = `${NAME} is marked private in its package.json, so it is never published\n`;
  const plan = await runHook({ hook: "deploy-plan", ...isPrivate });
  expect({ exitCode: plan.exitCode, stdout: plan.stdout }).toEqual({ exitCode: 0, stdout: '{"deploy":false}\n' });
  expect(plan.stderr).toEndWith(why);
  const deploy = await runHook({ hook: "deploy", ...isPrivate });
  expect(deploy).toEqual({ exitCode: 1, stdout: "", stderr: `✗ ${why}` });
  expect(asked).toBe(before);
}, 60_000);

test("prints only the plan to publish, with the version's npm page, when it does not", async () => {
  const { stdout, exitCode } = await deployPlan("1.0.1");
  expect({ exitCode, stdout }).toEqual({
    exitCode: 0,
    stdout: `{"deploy":true,"url":"https://www.npmjs.com/package/${NAME}/v/1.0.1"}\n`,
  });
  expect(Schema.decodeUnknownSync(Schema.fromJsonString(DeployPlan))(stdout)).toEqual({ deploy: true, url: `https://www.npmjs.com/package/${NAME}/v/1.0.1` });
}, 60_000);
