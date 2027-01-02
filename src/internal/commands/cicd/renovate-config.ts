import { Array as Arr, Effect, FileSystem, Option, Record, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { PACKAGE_JSON_FILE, RENOVATE_CONFIG_FILE, RENOVATE_PRESET } from "../../common/constants";
import { jsonFileText, parseJson } from "../../modules/package/json";
import { libraryModules, type LibraryModules } from "../../modules";

/** The platforms whose own folder Renovate 45.57.0 reads a config from: every one but `local` (lib/constants/platforms.ts). */
const RENOVATE_PLATFORMS: ReadonlyArray<string> = [
  "github",
  "gitlab",
  "azure",
  "bitbucket",
  "bitbucket-server",
  "codecommit",
  "forgejo",
  "gerrit",
  "gitea",
  "scm-manager",
];
const jsonForms = (stem: string): ReadonlyArray<string> => [`${stem}.json`, `${stem}.jsonc`, `${stem}.json5`];

/**
 * Every file besides the root `renovate.json` that Renovate 45.57.0 reads its config from (lib/config/app-strings.ts: the
 * `renovate.json` forms, those in `.github/`, `.gitlab/` and each other platform's folder, and the `.renovaterc` forms), and
 * Dependabot's. Renovate uses the first it finds, so one of these could take over if `renovate.json` went.
 */
export const COMPETING_DEPENDENCY_CONFIG_FILES: ReadonlyArray<string> = [
  ...jsonForms("renovate").filter((file) => file !== RENOVATE_CONFIG_FILE),
  ...RENOVATE_PLATFORMS.flatMap((platform) => jsonForms(`.${platform}/renovate`)),
  ".renovaterc",
  ...jsonForms(".renovaterc"),
  ".github/dependabot.yml",
  ".github/dependabot.yaml",
];

/** The settings that let Renovate merge by itself, refused wherever they are. */
const AUTOMERGE_FLAGS: ReadonlyArray<string> = ["automerge", "platformAutomerge"];
const WORKFLOW_OWNS_MERGING = "Jive's dependency-update workflow owns verification and merging";

const isJsonObject = Schema.is(Schema.JsonObject);
const isJsonArray = Schema.is(Schema.Array(Schema.Json));

const MINIMAL_RENOVATE_CONFIG = jsonFileText({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: [RENOVATE_PRESET],
}).trimEnd();

/** A step of the way to a setting: an object's key or an array's index. */
type Segment = string | number;

/** Where a setting is, as a message names it: `renovate.json`, `renovate.json's "lockFileMaintenance"`, `renovate.json's packageRules[1]`. */
function placeOf(path: ReadonlyArray<Segment>): string {
  const parts = path.flatMap((segment, index) => {
    if (typeof segment === "number") return [];
    const maybeIndex = Option.filter(Arr.get(path, index + 1), (next): next is number => typeof next === "number");
    return [Option.match(maybeIndex, { onNone: () => `"${segment}"`, onSome: (at) => `${segment}[${at}]` })];
  });
  return parts.length === 0 ? RENOVATE_CONFIG_FILE : `${RENOVATE_CONFIG_FILE}'s ${parts.join(".")}`;
}

/** A JSON value that sets something. A null sets nothing in a Renovate config, so the walk leaves it out. */
type Setting = NonNullable<Schema.Json>;

/** What one setting of an object at `scope` does that the check refuses. */
function issuesOf(input: { readonly scope: string; readonly key: string; readonly value: Setting; readonly isTop: boolean }): ReadonlyArray<string> {
  const { scope, key, value, isTop } = input;
  if (AUTOMERGE_FLAGS.includes(key)) return value === true ? [`${scope} enables "${key}": remove it — ${WORKFLOW_OWNS_MERGING}`] : [];
  if (key === "ignorePresets") return [`${scope} sets "ignorePresets": remove it — it can drop "${RENOVATE_PRESET}" or a preset that one extends`];
  if (key !== "extends") return [];
  // Renovate resolves a preset wherever an object says `extends`, packageRules included, and a preset can extend others and
  // live anywhere, so no list of presets that turn automerge on could be complete: only the shared one, at the top, passes.
  const presets = isJsonArray(value) ? Arr.getSomes(value.map((each) => Option.fromNullOr(each))) : [value];
  return presets
    .filter((preset) => !(isTop && preset === RENOVATE_PRESET))
    .map(
      (preset) =>
        `${scope} extends ${JSON.stringify(preset)}: remove it — ${RENOVATE_CONFIG_FILE} extends "${RENOVATE_PRESET}" alone, at its top level, since any other preset can turn on automerge, itself or through the presets it extends`,
    );
}

/** Everything the check refuses in `value`, at `path` of `renovate.json`, and in each object and array inside it. */
function findIssues(value: Setting, path: ReadonlyArray<Segment>): ReadonlyArray<string> {
  if (isJsonArray(value)) return value.flatMap((each, index) => Option.toArray(Option.fromNullOr(each)).flatMap((item) => findIssues(item, [...path, index])));
  if (!isJsonObject(value)) return [];
  const scope = placeOf(path);
  return Object.entries(value).flatMap((entry) =>
    Option.toArray(Option.fromNullOr(entry[1])).flatMap((child) => [
      ...issuesOf({ scope, key: entry[0], value: child, isTop: path.length === 0 }),
      ...findIssues(child, [...path, entry[0]]),
    ]),
  );
}

const formatFailures = (issues: ReadonlyArray<string>): string =>
  issues.length === 1 ? Option.getOrElse(Arr.head(issues), () => "") : `Renovate configuration check failed:\n  ${issues.join("\n  ")}`;

/**
 * Verifies that the package configures Renovate in its root `renovate.json` alone, extending the shared Jive preset and
 * nothing else, with no setting anywhere in it that lets Renovate merge by itself or drops the shared preset.
 */
export function* checkRenovateConfig(): EffectGen<void, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  yield* checkRenovateConfigIn(rootDir);
}

/** Runs the `renovate.json` invariant checks against `rootDir`. */
export function* checkRenovateConfigIn(rootDir: string): EffectGen<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const fsOp = <A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> =>
    pipe(
      effect,
      Effect.mapError((e) => e.message),
    );

  const issues: Array<string> = [];

  for (const competing of COMPETING_DEPENDENCY_CONFIG_FILES) {
    if (yield* fsOp(fs.exists(resolve(rootDir, competing)))) {
      issues.push(`${competing}: delete it and configure Renovate in ${RENOVATE_CONFIG_FILE} alone`);
    }
  }

  // Renovate reads package.json's "renovate" key as a config too. A package.json that can't be read is for other checks to say.
  const manifestPath = resolve(rootDir, PACKAGE_JSON_FILE);
  if (yield* fsOp(fs.exists(manifestPath))) {
    const maybeManifest = yield* Effect.option(
      pipe(
        fs.readFileString(manifestPath),
        Effect.mapError((e) => e.message),
        Effect.flatMap((text) => parseJson({ subject: PACKAGE_JSON_FILE, text })),
        Effect.flatMap((parsed) => Effect.mapError(Schema.decodeUnknownEffect(Schema.JsonObject)(parsed), (e) => e.message)),
      ),
    );
    if (Option.exists(maybeManifest, (manifest) => Record.has(manifest, "renovate"))) {
      issues.push(`${PACKAGE_JSON_FILE}'s "renovate": delete it and configure Renovate in ${RENOVATE_CONFIG_FILE} alone`);
    }
  }

  const configPath = resolve(rootDir, RENOVATE_CONFIG_FILE);
  if (!(yield* fsOp(fs.exists(configPath)))) {
    issues.push(`${RENOVATE_CONFIG_FILE} is missing. Add one extending "${RENOVATE_PRESET}":\n${MINIMAL_RENOVATE_CONFIG}`);
    return yield* Effect.fail(formatFailures(issues));
  }

  const text = yield* pipe(
    fs.readFileString(configPath),
    Effect.mapError((e) => `Cannot read ${RENOVATE_CONFIG_FILE}: ${e.message}`),
  );
  const parsed = yield* parseJson({ subject: RENOVATE_CONFIG_FILE, text });
  const config = yield* pipe(
    Schema.decodeUnknownEffect(Schema.JsonObject)(parsed),
    Effect.mapError((e) => `${RENOVATE_CONFIG_FILE} has an invalid structure: ${e.message}`),
  );

  const extendsShared = Option.exists(
    Option.flatMap(Record.get(config, "extends"), (extended) => Option.fromNullOr(extended)),
    (extended) => isJsonArray(extended) && extended.includes(RENOVATE_PRESET),
  );
  if (!extendsShared) {
    issues.push(`${RENOVATE_CONFIG_FILE} must extend "${RENOVATE_PRESET}" in its "extends" array`);
  }
  issues.push(...findIssues(config, []));

  if (issues.length > 0) {
    return yield* Effect.fail(formatFailures(issues));
  }

  yield* Effect.log(`Checked ${RENOVATE_CONFIG_FILE}`);
}
