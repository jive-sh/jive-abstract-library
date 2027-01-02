import { Option, Record, Schema, Struct } from "effect";
import { PACKAGE_SCHEMA_REF } from "../common/constants";
import { RESERVED_COPY_PATHS } from "./copy";

/**
 * The shape a package.json must have to be built and published by this template.
 *
 * This is the template's entire public surface: the watch daemon turns it into the JSON Schema
 * written beside a package's own package.json, which that package points its `$schema` field at,
 * and the `cicd` commands decode against it at runtime.
 */

/** Fields the builder generates into the published manifests, so a source package.json must not set them. */
export const GENERATED_PACKAGE_JSON_FIELDS = ["files", "exports", "repository"] as const;

/** The CI/CD hooks Jive's plan-driven reusable pipeline invokes; every migrated package defines these six scripts. */
export const REQUIRED_SCRIPTS = [
  "jive:cicd:build:plan",
  "jive:cicd:build",
  "jive:cicd:audit",
  "jive:cicd:deploy:plan",
  "jive:cicd:upload-artifacts",
  "jive:cicd:deploy",
] as const;

const COMMON_REQUIRED_SCRIPTS = ["jive:cicd:build", "jive:cicd:audit", "jive:cicd:deploy:plan", "jive:cicd:upload-artifacts", "jive:cicd:deploy"] as const;

const BUILD_PLAN_SCRIPT = "jive:cicd:build:plan";
const GET_CONFIG_SCRIPT = "jive:cicd:get-config";

/** Deploy environment that installs the build locally instead of publishing it. */
export const LOCAL_ENVIRONMENT = "local";

/** Deploy environment whose version is pinned to the commit that produced it. */
export const PREVIEW_ENVIRONMENT = "preview";

/** Deploy environment published under npm's default dist-tag, with no prerelease on the base package. */
export const LATEST_ENVIRONMENT = "latest";

/** Environments the pipeline owns; a package cannot claim them as its own deploy targets. */
export const RESERVED_ENVIRONMENTS = [LOCAL_ENVIRONMENT, PREVIEW_ENVIRONMENT] as const;

export function isEnvironment(name: string, environment: string): boolean {
  return name.toLowerCase() === environment;
}

/**
 * Matches a name case-insensitively without a regex flag, since JSON Schema's `pattern` is applied
 * without one — the generated schema has to carry the same rule the decoder does.
 */
function caseInsensitivePattern(name: string): string {
  return [...name].map((letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`).join("");
}

const reservedEnvironmentPattern = new RegExp(`^(?!(?:${RESERVED_ENVIRONMENTS.map(caseInsensitivePattern).join("|")})$).+$`);

const reservedEnvironmentMessage = `${RESERVED_ENVIRONMENTS.map((name) => `"${name}"`).join(" and ")} are reserved by the pipeline and cannot be deploy environments`;

/**
 * A deploy target. One check serves both validators: the decoder runs the predicate, and the
 * generated JSON Schema gets the equivalent pattern plus `patternErrorMessage`, a keyword VS Code
 * shows in place of the raw regex.
 */
const EnvironmentName = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (name: string) => (RESERVED_ENVIRONMENTS.some((reserved) => isEnvironment(name, reserved)) ? `"${name}": ${reservedEnvironmentMessage}` : true),
    {
      toJsonSchema: () => ({
        pattern: reservedEnvironmentPattern.source,
        patternErrorMessage: reservedEnvironmentMessage,
      }),
    },
  ),
).annotate({
  description: 'A deploy target name, e.g. "Production" or "latest". "local" and "preview" are reserved.',
});

const RunsOnLabels = Schema.Union([Schema.NonEmptyString, Schema.NonEmptyArray(Schema.NonEmptyString)]);

/**
 * The `cicd` block. Every field is required: the schema is the list of options a package author
 * can see, so a default hidden in the tooling would be an option nobody knows exists. Templates
 * supply the sensible values in the package they scaffold.
 *
 * Exported for other Jive templates to embed rather than restate.
 */
export const CicdSchema = Schema.Struct({
  deploy: Schema.Struct({
    verb: Schema.NonEmptyString.annotate({
      description: 'Verb shown in the deploy job\'s display name, e.g. "Deploy to" or "Publish Tag".',
    }),
    branches: Schema.Record(Schema.String, Schema.NonEmptyArray(EnvironmentName)).annotate({
      description:
        'Maps each deployable branch to its ordered, non-empty list of target environments, e.g. {"main": ["Staging", "Production"]}. To stop a branch deploying, remove its entry. {} means this package never deploys on a branch push.',
    }),
    previews: Schema.Boolean.annotate({
      description: 'If true, a pull request run — or a manual run on a branch absent from deploy.branches — deploys a "Preview" environment after the build.',
    }),
    sequentially: Schema.Boolean.annotate({
      description:
        "If true, a branch's environments deploy one at a time, in the order listed, each waiting for the previous to finish. If false, they all deploy at once.",
    }),
  }),
  requiredSecrets: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).annotate({
      description:
        'Secret names the pipeline exports into the environment for the build and deploy hooks, e.g. ["NPM_TOKEN"]. A secret absent from this list is never passed through, however it is set on the repository.',
    }),
  ),
  runsOnPullRequests: Schema.Boolean.annotate({
    description: "If true, opening or pushing to a pull request runs the build and audit pipeline, plus a preview deploy when deploy.previews is also true.",
  }),
  runsOn: Schema.Union([
    RunsOnLabels,
    // group and labels are individually optional because GitHub accepts either alone; this mirrors
    // its own runs-on type rather than adding a Jive option.
    Schema.Struct({
      group: Schema.NonEmptyString,
      labels: Schema.optionalKey(RunsOnLabels),
    }),
    Schema.Struct({
      group: Schema.optionalKey(Schema.NonEmptyString),
      labels: RunsOnLabels,
    }),
  ]).annotate({
    description:
      'Runner for the build and deploy jobs: a string, a string array, or a {group, labels} object — the same shapes GitHub Actions\' own "runs-on" accepts.',
  }),
});
export type CicdConfig = Schema.Schema.Type<typeof CicdSchema>;

/**
 * Files and folders copied verbatim into the published package, by path from the package root. Which paths are
 * allowed is decided by the package's files (`listCopyablePaths`), so the decoder takes any list and the build checks
 * it against them, while the generated JSON Schema offers exactly the allowed paths.
 */
const CopyDeclarations = Schema.Array(Schema.NonEmptyString);

const copyDescription =
  'Files and folders, by path from the package root, that the build copies verbatim into the published package and adds to its "files" and "exports" (a file as "./<path>", a folder as "./<path>/*"), e.g. ["README.md", "LICENSE"]. Anything the build generates or manages cannot be listed: ' +
  RESERVED_COPY_PATHS.map((path) => `"${path}"`).join(", ") +
  ", and a node_modules or .git folder at any depth. The build fails on an entry that does not exist.";

/** What `makeLibrarySchema` narrows the `library` block to: the copyable paths a package actually has. */
export interface LibrarySchemaInput {
  readonly copyablePaths: ReadonlyArray<string>;
}

/**
 * The `library` block — configuration owned by this template, as `cicd` is owned by the pipeline.
 *
 * `copyablePaths` limits `copy` to the package's own files and folders that the build neither generates nor
 * manages. The decoded type is unchanged, so the same `PackageJson` type describes both forms.
 *
 * Exported so other templates can embed it rather than restate it.
 */
export function makeLibrarySchema(input: LibrarySchemaInput): typeof LibrarySchema {
  return Schema.Struct({
    copy: CopyDeclarations.annotate({ description: copyDescription }).check(
      Schema.makeFilter(() => true, {
        toJsonSchema: () => ({
          items: { enum: [...input.copyablePaths] },
          uniqueItems: true,
        }),
      }),
    ),
  });
}

export const LibrarySchema = Schema.Struct({
  copy: CopyDeclarations.annotate({ description: copyDescription }),
});
export type LibraryConfig = Schema.Schema.Type<typeof LibrarySchema>;

/**
 * The `jive` block of a package.json — everything Jive owns in a consuming package's manifest,
 * and what `jive:cicd:get-config` prints. A template adds its own keys alongside `cicd`.
 */
export const JivePackageConfig = Schema.Struct({
  cicd: CicdSchema,
  library: LibrarySchema,
});
export type JivePackageConfig = Schema.Schema.Type<typeof JivePackageConfig>;

const requiredScriptFields = {
  ...Struct.Record(COMMON_REQUIRED_SCRIPTS, Schema.NonEmptyString),
  [BUILD_PLAN_SCRIPT]: Schema.optionalKey(Schema.NonEmptyString),
  [GET_CONFIG_SCRIPT]: Schema.optionalKey(Schema.NonEmptyString),
};

const generatedFields = Struct.Record(GENERATED_PACKAGE_JSON_FIELDS, Schema.optionalKey(Schema.Never));

/**
 * The package.json fields every package extending a Jive abstract has, with the abstract's own blocks
 * (`library` here) placed beside the optional transitional `cicd` block under `jive`. Packages using the
 * plan-driven contract define `jive:cicd:build:plan` and need neither `jive:cicd:get-config` nor `jive.cicd`;
 * unmigrated packages keep `jive:cicd:get-config` and `jive.cicd` until they migrate.
 */
function jivePackageJsonFields<const AbstractFields extends Schema.Struct.Fields>(abstractFields: AbstractFields) {
  return {
    $schema: Schema.Literal(PACKAGE_SCHEMA_REF).annotate({
      description: `Path to this package's generated schema, ${PACKAGE_SCHEMA_REF}. Build and dev write that file and set this field.`,
    }),
    name: Schema.NonEmptyString.check(Schema.isPattern(/^(?:@[^/]+\/[^/]+|(?!@)[^/]+)$/)),
    version: Schema.NonEmptyString,
    license: Schema.NonEmptyString,
    description: Schema.OptionFromOptionalKey(Schema.NonEmptyString),
    type: Schema.OptionFromOptionalKey(Schema.Literal("module")),
    private: Schema.OptionFromOptionalKey(
      Schema.Boolean.annotate({
        description: "If true, npm never gets this package: a deploy that would publish it is skipped.",
      }),
    ),
    scripts: Schema.StructWithRest(Schema.Struct(requiredScriptFields), [Schema.Record(Schema.String, Schema.String)]).check(
      Schema.makeFilter((scripts) =>
        Option.isSome(Option.fromUndefinedOr(scripts[BUILD_PLAN_SCRIPT])) || Option.isSome(Option.fromUndefinedOr(scripts[GET_CONFIG_SCRIPT]))
          ? true
          : `scripts must define "${BUILD_PLAN_SCRIPT}" (or legacy "${GET_CONFIG_SCRIPT}")`,
      ),
    ),
    dependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    devDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    peerDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    peerDependenciesMeta: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))),
    publishConfig: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    jive: Schema.Struct({ cicd: Schema.OptionFromOptionalKey(CicdSchema), ...abstractFields }),
    ...generatedFields,
  };
}

function packageJsonFields(library: typeof LibrarySchema) {
  return jivePackageJsonFields({ library });
}

function hasDecodedCicd(jive: Readonly<Record<string, unknown>>): boolean {
  return Option.isSome(Option.flatMap(Record.get(jive, "cicd"), (value) => (Option.isOption(value) ? value : Option.none())));
}

function withCicdPlanCheck<S extends Schema.Top>(schema: S, hasBuildPlan: (value: S["Type"]) => boolean, hasCicd: (value: S["Type"]) => boolean) {
  return schema.check(
    Schema.makeFilter((manifest) =>
      hasBuildPlan(manifest) || hasCicd(manifest) ? true : `jive.cicd is required when scripts does not define "${BUILD_PLAN_SCRIPT}"`,
    ),
  );
}

/**
 * The package.json schema for a package extending another abstract: the fields every Jive package has
 * (the required hooks, optional transitional `jive.cicd`, the usual npm fields, and the ban on
 * build-generated `files`, `exports`, and `repository`), plus that abstract's own blocks under
 * `jive`, e.g. `makeJivePackageJsonSchema({ "backend-convex": BackendConvexSchema })`. Other unknown top-level
 * keys are left to the decoder's `onExcessProperty` setting.
 */
export function makeJivePackageJsonSchema<const AbstractFields extends Schema.Struct.Fields>(abstractFields: AbstractFields) {
  return withCicdPlanCheck(
    Schema.Struct(jivePackageJsonFields(abstractFields)),
    (manifest) => Option.isSome(Option.fromUndefinedOr(manifest.scripts[BUILD_PLAN_SCRIPT])),
    (manifest) => hasDecodedCicd(manifest.jive),
  );
}

/**
 * This template's package.json schema, narrowed to the paths a package may copy.
 *
 * This is the function a template's `genPackageJsonSchema` hook ultimately returns: given the files found on disk,
 * it yields the schema that offers only copyable paths.
 */
export function makePackageJsonSchema(input: LibrarySchemaInput): typeof PackageJsonSchema {
  return withCicdPlanCheck(
    Schema.Struct(packageJsonFields(makeLibrarySchema(input))),
    (manifest) => Option.isSome(Option.fromUndefinedOr(manifest.scripts[BUILD_PLAN_SCRIPT])),
    (manifest) => Option.isSome(manifest.jive.cicd),
  );
}

export const PackageJsonSchema = withCicdPlanCheck(
  Schema.Struct(packageJsonFields(LibrarySchema)),
  (manifest) => Option.isSome(Option.fromUndefinedOr(manifest.scripts[BUILD_PLAN_SCRIPT])),
  (manifest) => Option.isSome(manifest.jive.cicd),
);
export type PackageJson = Schema.Schema.Type<typeof PackageJsonSchema>;
