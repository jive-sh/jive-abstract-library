export {};

const repository = "jive-sh/jive-abstract-library";
const ref = "refs/heads/main";
const env = Bun.env;

try {
  if (
    env.GITHUB_REPOSITORY?.toLowerCase() !== repository ||
    env.GITHUB_REF !== ref ||
    env.GITHUB_WORKFLOW_REF?.toLowerCase() !== `${repository}/.github/workflows/pipeline.yml@${ref}` ||
    env.JIVE_DEPLOY_ENVIRONMENT !== "latest" ||
    env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    !env.ACTIONS_ID_TOKEN_REQUEST_URL ||
    !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
  ) {
    console.error("Unexpected GitHub deploy identity");
    process.exit(1);
  }

  const requestUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  requestUrl.searchParams.set("audience", "npm:registry.npmjs.org");
  const identity = await fetch(requestUrl, {
    headers: { Authorization: `Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
    redirect: "error",
  });
  if (!identity.ok) {
    console.error(`GitHub OIDC HTTP ${identity.status}`);
    process.exit(1);
  }
  const { value }: { value?: unknown } = await identity.json();
  if (typeof value !== "string" || value.length === 0) {
    console.error("GitHub OIDC response did not contain a token");
    process.exit(1);
  }

  const exchange = await fetch("https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/jive-abstract-library", {
    method: "POST",
    headers: { Authorization: `Bearer ${value}` },
    redirect: "error",
  });
  await exchange.body?.cancel();
  console.log(`npm OIDC exchange HTTP ${exchange.status}`);
} catch {
  console.error("OIDC diagnostic could not complete");
  process.exitCode = 1;
}
