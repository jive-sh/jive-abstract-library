import { Array as Arr, Option, Record as Rec, Schema, String as Str, pipe } from "effect";
import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME, PIPELINE_CONTEXT_ENV_VAR_NAME } from "../../public/pipeline-context";
import { buildCiTelemetryCliEnv, redactCiTelemetryText, resolveCiOrganization } from "../../public/ci-telemetry";
import { isEnvironment, LOCAL_ENVIRONMENT } from "../../public/manifest";
import type { SetupPackageRegistryInput } from "./interface";

export const PACKAGE_REGISTRY_RESOURCE_TARGET = "package-registry.package";
export const PACKAGE_REGISTRY_SETUP_ACTION = "setup";
export const DEFAULT_PACKAGE_REGISTRY_SETUP_TIMEOUT_MS = 60_000;

const REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const WORKFLOWS_DIR_MARKER = ".github/workflows/";
const NPM_TOKEN_PATTERN = /\bnpm_[A-Za-z0-9]{10,}\b/g;

const PipelineContextSetupFields = Schema.fromJsonString(
  Schema.Struct({
    repository: Schema.OptionFromOptionalKey(
      Schema.Struct({
        owner: Schema.NonEmptyString,
        name: Schema.NonEmptyString,
      }),
    ),
    workflowFile: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
  }),
);

/** Resolved inputs for invoking `jive org <org> on package-registry.package setup`. */
export interface PackageRegistrySetupContext {
  readonly organization: string;
  readonly packageName: string;
  readonly repository: string;
  readonly maybeWorkflowFile: Option.Option<string>;
  readonly maybeEnvironment: Option.Option<string>;
}

/** Command and arguments for invoking `package-registry.package setup`. */
export interface PackageRegistrySetupCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const trimmed = (maybeRaw: Option.Option<string>): Option.Option<string> =>
  pipe(
    maybeRaw,
    Option.map((raw) => raw.trim()),
    Option.filter((text) => text !== ""),
  );

const isTruthyFlag = (maybeRaw: Option.Option<string>): boolean =>
  Option.exists(trimmed(maybeRaw), (value) => {
    const lowered = value.toLowerCase();
    return lowered === "true" || lowered === "1";
  });

/** True when running inside a CI environment (`CI=true`/`1` or `GITHUB_ACTIONS=true`/`1`). */
export function isPackageRegistrySetupCi(env: Readonly<Record<string, string>>): boolean {
  return isTruthyFlag(Rec.get(env, "CI")) || isTruthyFlag(Rec.get(env, "GITHUB_ACTIONS"));
}

/** Extracts the workflow filename (for example `"pipeline.yml"`) from `GITHUB_WORKFLOW_REF`. */
export function resolveWorkflowFile(maybeWorkflowRef: Option.Option<string>): Option.Option<string> {
  return pipe(
    trimmed(maybeWorkflowRef),
    Option.map((workflowRef) => pipe(workflowRef, Str.split("@"), Arr.headNonEmpty)),
    Option.flatMap((refPath) => {
      const idx = refPath.indexOf(WORKFLOWS_DIR_MARKER);
      if (idx === -1) return Option.none();
      const file = refPath.slice(idx + WORKFLOWS_DIR_MARKER.length).trim();
      return file !== "" && !file.includes("/") ? Option.some(file) : Option.none();
    }),
  );
}

/**
 * Resolves the organization, repository, workflow file, and deploy environment needed to run
 * `jive org <org> on package-registry.package setup`. Returns none outside CI or when required
 * organization/repository context is absent.
 */
export function resolvePackageRegistrySetupContext(
  input: SetupPackageRegistryInput & { readonly env: Readonly<Record<string, string>> },
): Option.Option<PackageRegistrySetupContext> {
  const { env } = input;
  if (!isPackageRegistrySetupCi(env)) return Option.none();

  const maybePackageName = trimmed(Option.some(input.packageName));
  if (Option.isNone(maybePackageName)) return Option.none();

  const maybePipelineContextRaw = Rec.get(env, PIPELINE_CONTEXT_ENV_VAR_NAME);
  const maybePipelineFields = pipe(
    trimmed(maybePipelineContextRaw),
    Option.flatMap((text) => Schema.decodeUnknownOption(PipelineContextSetupFields, { onExcessProperty: "ignore" })(text)),
  );
  const maybePipelineRepo = Option.orElse(input.maybeRepository, () => Option.flatMap(maybePipelineFields, ({ repository }) => repository));

  const maybeGithubRepo = pipe(
    trimmed(Rec.get(env, "GITHUB_REPOSITORY")),
    Option.filter((repo) => REPOSITORY_PATTERN.test(repo)),
  );
  const maybeRepository = pipe(
    maybeGithubRepo,
    Option.orElse(() => Option.map(maybePipelineRepo, ({ owner, name }) => `${owner}/${name}`)),
    Option.filter((repo) => REPOSITORY_PATTERN.test(repo)),
  );
  if (Option.isNone(maybeRepository)) return Option.none();

  const maybeRepoOwnerFallback = pipe(
    trimmed(Rec.get(env, "GITHUB_REPOSITORY_OWNER")),
    Option.orElse(() => Option.map(maybePipelineRepo, ({ owner }) => owner)),
    Option.orElse(() => Option.map(maybeGithubRepo, (repo) => pipe(repo, Str.split("/"), Arr.headNonEmpty))),
  );
  const maybeOrganization = resolveCiOrganization({
    maybeExplicitOrganization: Rec.get(env, "JIVE_ORGANIZATION"),
    maybeRepositoryOwner: maybeRepoOwnerFallback,
    maybePipelineContext: maybePipelineContextRaw,
  });
  if (Option.isNone(maybeOrganization)) return Option.none();

  const maybePipelineWorkflowFile = pipe(
    maybePipelineFields,
    Option.flatMap(({ workflowFile }) => workflowFile),
    trimmed,
    Option.filter((file) => !file.includes("/")),
  );
  const maybeWorkflowFile = Option.orElse(resolveWorkflowFile(Rec.get(env, "GITHUB_WORKFLOW_REF")), () => maybePipelineWorkflowFile);

  const maybeEnvironment = pipe(
    trimmed(input.maybeEnvironment),
    Option.orElse(() => trimmed(Rec.get(env, DEPLOY_ENVIRONMENT_ENV_VAR_NAME))),
    Option.filter((environment) => !isEnvironment(environment, LOCAL_ENVIRONMENT)),
  );

  return Option.some({
    organization: maybeOrganization.value,
    packageName: maybePackageName.value,
    repository: maybeRepository.value,
    maybeWorkflowFile,
    maybeEnvironment,
  });
}

/**
 * Builds the exact CLI command and arguments for `package-registry.package setup`, using `jive`
 * on PATH when available or falling back to `bunx @jive-sh/jive`.
 */
export function buildPackageRegistrySetupCommand(input: {
  readonly context: PackageRegistrySetupContext;
  readonly maybeJiveBin: Option.Option<string>;
}): PackageRegistrySetupCommand {
  const { context, maybeJiveBin } = input;
  const setupArgs: ReadonlyArray<string> = [
    "org",
    context.organization,
    "on",
    PACKAGE_REGISTRY_RESOURCE_TARGET,
    PACKAGE_REGISTRY_SETUP_ACTION,
    "--id",
    context.packageName,
    "--repository",
    context.repository,
    ...Option.match(context.maybeWorkflowFile, { onNone: () => [], onSome: (file) => ["--workflowFile", file] }),
    ...Option.match(context.maybeEnvironment, { onNone: () => [], onSome: (environment) => ["--environment", environment] }),
  ];
  return Option.match(maybeJiveBin, {
    onNone: () => ({ command: "bunx", args: ["@jive-sh/jive", ...setupArgs] }),
    onSome: (jiveBin) => ({ command: jiveBin, args: setupArgs }),
  });
}

/**
 * Builds an isolated environment for the `jive` setup subprocess so deploy secrets (`NPM_TOKEN`,
 * `GITHUB_TOKEN`) and runner-local `JIVE_HOME` session files never leak into it while GitHub OIDC
 * credentials remain available.
 */
export function buildPackageRegistrySetupEnv(
  sourceEnv: Readonly<Record<string, string>>,
  maybeIsolatedJiveHome: Option.Option<string> = Option.none(),
): Readonly<Record<string, string>> {
  const maybeWorkflowRef = trimmed(Rec.get(sourceEnv, "GITHUB_WORKFLOW_REF"));
  return {
    ...buildCiTelemetryCliEnv(sourceEnv, maybeIsolatedJiveHome),
    ...Option.match(maybeWorkflowRef, { onNone: () => ({}), onSome: (workflowRef) => ({ GITHUB_WORKFLOW_REF: workflowRef }) }),
  };
}

/** Scrubs tokens, JWTs, bearer credentials, and whitespace into a single concise warning detail. */
export function redactPackageRegistrySetupText(text: string, env: Readonly<Record<string, string>>): string {
  const secretValues = Arr.getSomes([
    Rec.get(env, "NPM_TOKEN"),
    Rec.get(env, "GITHUB_TOKEN"),
    Rec.get(env, "ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    Rec.get(env, "ACTIONS_ID_TOKEN_REQUEST_URL"),
  ]);
  return redactCiTelemetryText(text, secretValues).replace(NPM_TOKEN_PATTERN, "[redacted-npm-token]").slice(0, 300);
}
