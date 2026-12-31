import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { CI_TELEMETRY_DISABLED_ENV } from "../../common/constants";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME, PIPELINE_CONTEXT_ENV_VAR_NAME } from "../../common/pipeline-context";
import {
  buildPackageRegistrySetupCommand,
  buildPackageRegistrySetupEnv,
  isPackageRegistrySetupCi,
  redactPackageRegistrySetupText,
  resolvePackageRegistrySetupContext,
  resolveWorkflowFile,
} from "./package-registry-setup";

describe("package-registry setup helpers", () => {
  test("detects CI environment independently of telemetry opt-out", () => {
    expect(isPackageRegistrySetupCi({})).toBe(false);
    expect(isPackageRegistrySetupCi({ CI: "false" })).toBe(false);
    expect(isPackageRegistrySetupCi({ CI: "true" })).toBe(true);
    expect(isPackageRegistrySetupCi({ CI: "1" })).toBe(true);
    expect(isPackageRegistrySetupCi({ GITHUB_ACTIONS: "true" })).toBe(true);
    expect(isPackageRegistrySetupCi({ GITHUB_ACTIONS: "1" })).toBe(true);
    expect(isPackageRegistrySetupCi({ CI: "true", [CI_TELEMETRY_DISABLED_ENV]: "1" })).toBe(true);
  });

  test("extracts the workflow filename from GITHUB_WORKFLOW_REF", () => {
    expect(resolveWorkflowFile(Option.some("jive-sh/jive-abstract-library/.github/workflows/pipeline.yml@refs/heads/main"))).toEqual(
      Option.some("pipeline.yml"),
    );
    expect(resolveWorkflowFile(Option.some("o/r/.github/workflows/release.yaml@refs/tags/v1.0.0"))).toEqual(Option.some("release.yaml"));
    expect(resolveWorkflowFile(Option.some(".github/workflows/pipeline.yml"))).toEqual(Option.some("pipeline.yml"));
    expect(resolveWorkflowFile(Option.none())).toEqual(Option.none());
    expect(resolveWorkflowFile(Option.some(""))).toEqual(Option.none());
    expect(resolveWorkflowFile(Option.some("o/r/not-a-workflow.yml@refs/heads/main"))).toEqual(Option.none());
    expect(resolveWorkflowFile(Option.some("o/r/.github/workflows/@refs/heads/main"))).toEqual(Option.none());
    expect(resolveWorkflowFile(Option.some("o/r/.github/workflows/nested/pipeline.yml@refs/heads/main"))).toEqual(Option.none());
  });

  test("resolves organization, repository, workflowFile, and environment in CI and skips when absent", () => {
    const pipelineContext = JSON.stringify({
      repository: { owner: "Jive-SH", name: "example-lib" },
      workflowFile: "deploy.yml",
    });

    // Outside CI -> none
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.some({ owner: "jive-sh", name: "example-lib" }),
        env: { JIVE_ORGANIZATION: "jive-sh", GITHUB_REPOSITORY: "jive-sh/example-lib" },
      }),
    ).toEqual(Option.none());

    // Missing repository context -> none
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
        env: { CI: "true", JIVE_ORGANIZATION: "jive-sh" },
      }),
    ).toEqual(Option.none());

    // Invalid organization -> none
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
        env: { CI: "true", JIVE_ORGANIZATION: "invalid org!", GITHUB_REPOSITORY: "jive-sh/example-lib" },
      }),
    ).toEqual(Option.none());

    // Empty package name -> none
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "   ",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.none(),
        env: { CI: "true", JIVE_ORGANIZATION: "jive-sh", GITHUB_REPOSITORY: "jive-sh/example-lib" },
      }),
    ).toEqual(Option.none());

    // Explicit org + GitHub env vars + deploy environment
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "@jive-sh/jive",
        maybeEnvironment: Option.some("latest"),
        maybeRepository: Option.some({ owner: "other", name: "repo" }),
        env: {
          GITHUB_ACTIONS: "true",
          JIVE_ORGANIZATION: "Custom-Org",
          GITHUB_REPOSITORY_OWNER: "jive-sh",
          GITHUB_REPOSITORY: "jive-sh/jive",
          GITHUB_WORKFLOW_REF: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
        },
      }),
    ).toEqual(
      Option.some({
        organization: "custom-org",
        packageName: "@jive-sh/jive",
        repository: "jive-sh/jive",
        maybeWorkflowFile: Option.some("pipeline.yml"),
        maybeEnvironment: Option.some("latest"),
      }),
    );

    // Falls back to JIVE_PIPELINE_CONTEXT and JIVE_DEPLOY_ENVIRONMENT
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.none(),
        maybeRepository: Option.none(),
        env: {
          CI: "true",
          [PIPELINE_CONTEXT_ENV_VAR_NAME]: pipelineContext,
          [DEPLOY_ENVIRONMENT_ENV_VAR_NAME]: "preview",
        },
      }),
    ).toEqual(
      Option.some({
        organization: "jive-sh",
        packageName: "example-lib",
        repository: "Jive-SH/example-lib",
        maybeWorkflowFile: Option.some("deploy.yml"),
        maybeEnvironment: Option.some("preview"),
      }),
    );

    // Falls back to maybeRepository and omits optional workflowFile / local environment
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.some("local"),
        maybeRepository: Option.some({ owner: "jive-sh", name: "example-lib" }),
        env: { CI: "true" },
      }),
    ).toEqual(
      Option.some({
        organization: "jive-sh",
        packageName: "example-lib",
        repository: "jive-sh/example-lib",
        maybeWorkflowFile: Option.none(),
        maybeEnvironment: Option.none(),
      }),
    );

    // Derives organization from GITHUB_REPOSITORY owner when JIVE_ORGANIZATION and GITHUB_REPOSITORY_OWNER are absent
    expect(
      resolvePackageRegistrySetupContext({
        packageName: "example-lib",
        maybeEnvironment: Option.none(),
        maybeRepository: Option.none(),
        env: { CI: "true", GITHUB_REPOSITORY: "Jive-SH/example-lib" },
      }),
    ).toEqual(
      Option.some({
        organization: "jive-sh",
        packageName: "example-lib",
        repository: "Jive-SH/example-lib",
        maybeWorkflowFile: Option.none(),
        maybeEnvironment: Option.none(),
      }),
    );
  });

  test("builds exact CLI command with jive binary or bunx fallback and optional flags", () => {
    const fullContext = {
      organization: "jive-sh",
      packageName: "@jive-sh/jive",
      repository: "jive-sh/jive",
      maybeWorkflowFile: Option.some("pipeline.yml"),
      maybeEnvironment: Option.some("latest"),
    };

    expect(buildPackageRegistrySetupCommand({ context: fullContext, maybeJiveBin: Option.some("/usr/local/bin/jive") })).toEqual({
      command: "/usr/local/bin/jive",
      args: [
        "org",
        "jive-sh",
        "on",
        "package-registry.package",
        "setup",
        "--id",
        "@jive-sh/jive",
        "--repository",
        "jive-sh/jive",
        "--workflowFile",
        "pipeline.yml",
        "--environment",
        "latest",
      ],
    });

    expect(buildPackageRegistrySetupCommand({ context: fullContext, maybeJiveBin: Option.none() })).toEqual({
      command: "bunx",
      args: [
        "@jive-sh/jive",
        "org",
        "jive-sh",
        "on",
        "package-registry.package",
        "setup",
        "--id",
        "@jive-sh/jive",
        "--repository",
        "jive-sh/jive",
        "--workflowFile",
        "pipeline.yml",
        "--environment",
        "latest",
      ],
    });

    expect(
      buildPackageRegistrySetupCommand({
        context: {
          organization: "jive-sh",
          packageName: "jive-abstract-library",
          repository: "jive-sh/jive-abstract-library",
          maybeWorkflowFile: Option.none(),
          maybeEnvironment: Option.none(),
        },
        maybeJiveBin: Option.some("jive"),
      }),
    ).toEqual({
      command: "jive",
      args: ["org", "jive-sh", "on", "package-registry.package", "setup", "--id", "jive-abstract-library", "--repository", "jive-sh/jive-abstract-library"],
    });
  });

  test("isolates deploy secrets from subprocess env and redacts tokens in diagnostic text", () => {
    const isolated = buildPackageRegistrySetupEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/runner",
        JIVE_HOME: "/stale/jive-home",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret-token",
        GITHUB_WORKFLOW_REF: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
        NPM_TOKEN: "npm_supersecretvalue123",
        GITHUB_TOKEN: "ghs_supersecretvalue",
      },
      Option.some("/tmp/isolated-jive-home"),
    );

    expect(isolated).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/runner",
      JIVE_HOME: "/tmp/isolated-jive-home",
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/id",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-secret-token",
      GITHUB_WORKFLOW_REF: "jive-sh/jive/.github/workflows/pipeline.yml@refs/heads/main",
      CI: "true",
    });

    const scrubbed = redactPackageRegistrySetupText(
      "refused:\nBearer super-secret\nnpm_1234567890abcdef\nsecret-npm-val\neyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl",
      {
        NPM_TOKEN: "secret-npm-val",
        GITHUB_TOKEN: "ghs_secret",
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-req-secret",
      },
    );
    expect(scrubbed).not.toContain("\n");
    expect(scrubbed).not.toContain("super-secret");
    expect(scrubbed).not.toContain("npm_1234567890abcdef");
    expect(scrubbed).not.toContain("secret-npm-val");
    expect(scrubbed).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(scrubbed).toContain("Bearer [redacted]");
    expect(scrubbed).toContain("[redacted-npm-token]");
    expect(scrubbed).toContain("[redacted-jwt]");
  });
});
