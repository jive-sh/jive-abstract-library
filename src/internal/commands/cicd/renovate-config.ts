import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { RENOVATE_CONFIG_FILE, RENOVATE_PRESET } from "../../common/constants";
import { jsonFileText, parseJson } from "../../common/json";
import { libraryModules, type LibraryModules } from "../../modules";

/** Alternative dependency-bot config locations refused so Renovate stays configured in `renovate.json` alone. */
export const COMPETING_DEPENDENCY_CONFIG_FILES = [
  "renovate.json5",
  ".github/renovate.json",
  ".github/renovate.json5",
  ".renovaterc",
  ".renovaterc.json",
  ".github/dependabot.yml",
  ".github/dependabot.yaml",
] as const;

const AutomergeFlags = Schema.Struct({
  automerge: Schema.OptionFromOptionalKey(Schema.Boolean),
  platformAutomerge: Schema.OptionFromOptionalKey(Schema.Boolean),
});

const RenovateConfig = Schema.Struct({
  extends: Schema.OptionFromOptionalKey(Schema.Array(Schema.String)),
  automerge: Schema.OptionFromOptionalKey(Schema.Boolean),
  platformAutomerge: Schema.OptionFromOptionalKey(Schema.Boolean),
  lockFileMaintenance: Schema.OptionFromOptionalKey(AutomergeFlags),
  packageRules: Schema.OptionFromOptionalKey(Schema.Array(AutomergeFlags)),
});

const MINIMAL_RENOVATE_CONFIG = jsonFileText({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: [RENOVATE_PRESET],
}).trimEnd();

function checkAutomergeDisabled(input: { readonly scope: string; readonly flags: typeof AutomergeFlags.Type }): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (Option.contains(input.flags.automerge, true)) {
    issues.push(`${input.scope} enables "automerge": remove it — Jive's dependency-update workflow owns verification and merging`);
  }
  if (Option.contains(input.flags.platformAutomerge, true)) {
    issues.push(`${input.scope} enables "platformAutomerge": remove it — Jive's dependency-update workflow owns verification and merging`);
  }
  return issues;
}

const formatFailures = (issues: ReadonlyArray<string>): string =>
  issues.length === 1 ? Option.getOrElse(Arr.head(issues), () => "") : `Renovate configuration check failed:\n  ${issues.join("\n  ")}`;

/**
 * Verifies that the package carries a root `renovate.json` extending the shared Jive preset, with no competing
 * Renovate/Dependabot config files and no blind Renovate automerge enabled.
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
    Schema.decodeUnknownEffect(RenovateConfig)(parsed),
    Effect.mapError((e) => `${RENOVATE_CONFIG_FILE} has an invalid structure: ${e.message}`),
  );

  const extendsList = Option.getOrElse(config.extends, (): ReadonlyArray<string> => []);
  if (!extendsList.includes(RENOVATE_PRESET)) {
    issues.push(`${RENOVATE_CONFIG_FILE} must extend "${RENOVATE_PRESET}" in its "extends" array`);
  }

  issues.push(...checkAutomergeDisabled({ scope: RENOVATE_CONFIG_FILE, flags: config }));

  if (Option.isSome(config.lockFileMaintenance)) {
    issues.push(
      ...checkAutomergeDisabled({
        scope: `${RENOVATE_CONFIG_FILE}'s "lockFileMaintenance"`,
        flags: config.lockFileMaintenance.value,
      }),
    );
  }

  const packageRules = Option.getOrElse(config.packageRules, (): ReadonlyArray<typeof AutomergeFlags.Type> => []);
  for (const [index, rule] of packageRules.entries()) {
    issues.push(
      ...checkAutomergeDisabled({
        scope: `${RENOVATE_CONFIG_FILE}'s packageRules[${index}]`,
        flags: rule,
      }),
    );
  }

  if (issues.length > 0) {
    return yield* Effect.fail(formatFailures(issues));
  }

  yield* Effect.log(`Checked ${RENOVATE_CONFIG_FILE}`);
}
