import { expect, test } from "bun:test";
import { ESLINT_FILES, isSettingsFile } from "./package-settings";

/** Every name found to change what Bun 1.5.0's `bun lint` or `bun fmt` reports, by trying each with the shipped settings. */
const READ_FROM_ABOVE = [
  ".eslintrc",
  ".eslintrc.json",
  ".eslintrc.yaml",
  ".eslintrc.yml",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintignore",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "eslint.config.cts",
];
const OTHER_FILES = [
  "eslint-suppressions.json",
  "oxlint-suppressions.json",
  ".oxlintrc.json",
  ".oxlintrc.jsonc",
  "oxlint.config.ts",
  "oxlint.config.mts",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.json5",
  ".prettierrc.yaml",
  ".prettierrc.yml",
  ".prettierrc.toml",
  ".prettierrc.js",
  ".prettierrc.ts",
  ".prettierrc.mjs",
  ".prettierrc.mts",
  ".prettierrc.cjs",
  ".prettierrc.cts",
  ".prettierignore",
  "prettier.config.js",
  "prettier.config.ts",
  "prettier.config.mjs",
  "prettier.config.mts",
  "prettier.config.cjs",
  "prettier.config.cts",
  ".oxfmtrc.json",
  ".oxfmtrc.jsonc",
  "oxfmt.config.ts",
  "oxfmt.config.mts",
];
const SOURCE_FILES = [
  "src/index.ts",
  "src/eslint.config.helper.ts",
  "src/prettier.ts",
  "src/my-eslint.config.ts",
  "eslint.md",
  ".editorconfig",
  "bunfig.toml",
  "package.json",
];

test.each([...READ_FROM_ABOVE, ...OTHER_FILES].flatMap((name) => [name, `src/nested/${name}`]))("%s sets up linting or formatting", (path) => {
  expect(isSettingsFile(path)).toBe(true);
});

test("every ESLint file is looked for in the folders above the package", () => {
  expect(ESLINT_FILES.toSorted()).toEqual(READ_FROM_ABOVE.toSorted());
});

test.each(SOURCE_FILES)("%s does not", (path) => {
  expect(isSettingsFile(path)).toBe(false);
});
