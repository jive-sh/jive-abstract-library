import { posix } from "node:path";

/**
 * The ESLint files `bun lint` reads from the package or any folder above it, whatever `--config` says. One can turn rules
 * off or leave files out.
 */
export const ESLINT_FILES: ReadonlyArray<string> = [
  ".eslintrc",
  ...["js", "cjs", "json", "yaml", "yml"].map((extension) => `.eslintrc.${extension}`),
  ".eslintignore",
  ...["js", "mjs", "cjs", "ts", "mts", "cts"].map((extension) => `eslint.config.${extension}`),
];

/** The other files `bun lint` and `bun fmt` read settings, ignored files or accepted findings from. */
const OTHER_SETTINGS_FILE =
  /^(?:eslint-suppressions\.json|\.oxlintrc(?:\..+)?|oxlint\.config\.[cm]?[jt]s|oxlint-suppressions\.json|\.prettierrc(?:\..+)?|\.prettierignore|prettier\.config\.[cm]?[jt]s|\.oxfmtrc(?:\..+)?|oxfmt\.config\.[cm]?[jt]s)$/;

const PACKAGE_JSON_SETTINGS = ["eslintConfig", "eslintIgnore", "prettier"] as const;
const BUNFIG_SETTINGS = ["lint", "fmt", "format"] as const;

export function isSettingsFile(path: string): boolean {
  const name = posix.basename(path);
  return ESLINT_FILES.includes(name) || OTHER_SETTINGS_FILE.test(name);
}

export const settingsInPackageJson = (keys: ReadonlyArray<string>): ReadonlyArray<string> => PACKAGE_JSON_SETTINGS.filter((key) => keys.includes(key));

export const settingsInBunfig = (keys: ReadonlyArray<string>): ReadonlyArray<string> => BUNFIG_SETTINGS.filter((key) => keys.includes(key));
