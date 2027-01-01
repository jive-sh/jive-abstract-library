import { BunFileSystem } from "@effect/platform-bun";
import { afterAll, expect, test } from "bun:test";
import { Effect, Result, pipe } from "effect";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RENOVATE_CONFIG_FILE, RENOVATE_PRESET } from "../../common/constants";
import { COMPETING_DEPENDENCY_CONFIG_FILES, checkRenovateConfigIn } from "./renovate-config";

const tempDirs: Array<string> = [];
afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(files: Readonly<Record<string, string>>): string {
  const dir = mkdtempSync(join(tmpdir(), "renovate-config-test-"));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const runCheck = (dir: string) =>
  Effect.runPromise(
    pipe(
      Effect.gen(() => checkRenovateConfigIn(dir)),
      Effect.provide(BunFileSystem.layer),
      Effect.result,
    ),
  );

const VALID_CONFIG = JSON.stringify({
  $schema: "https://docs.renovatebot.com/renovate-schema.json",
  extends: [RENOVATE_PRESET],
});

test("passes for a minimal renovate.json extending the shared Jive preset", async () => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: VALID_CONFIG }));
  expect(Result.isSuccess(result)).toBe(true);
});

test("passes for the shared preset alone with repo-local packageRules and automerge turned off", async () => {
  const config = JSON.stringify({
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: [RENOVATE_PRESET],
    automerge: false,
    platformAutomerge: false,
    lockFileMaintenance: { automerge: false },
    packageRules: [
      {
        description: "Freeze historical compatibility-test alias",
        matchManagers: ["npm"],
        matchDepNames: ["workflow-platform-2"],
        enabled: false,
      },
    ],
  });
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: config }));
  expect(Result.isSuccess(result)).toBe(true);
});

test("fails with an actionable snippet when renovate.json is missing", async () => {
  const result = await runCheck(makeDir({}));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(`${RENOVATE_CONFIG_FILE} is missing`);
    expect(result.failure).toContain(RENOVATE_PRESET);
  }
});

test("fails when renovate.json is not valid JSON", async () => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: "{ not json" }));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(`${RENOVATE_CONFIG_FILE} is not valid JSON`);
  }
});

test("fails when renovate.json does not extend the shared Jive preset", async () => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: JSON.stringify({ extends: ["config:recommended"] }) }));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(`must extend "${RENOVATE_PRESET}"`);
  }
});

test("fails when top-level automerge or platformAutomerge is enabled", async () => {
  const result = await runCheck(
    makeDir({
      [RENOVATE_CONFIG_FILE]: JSON.stringify({
        extends: [RENOVATE_PRESET],
        automerge: true,
        platformAutomerge: true,
      }),
    }),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain('renovate.json enables "automerge"');
    expect(result.failure).toContain('renovate.json enables "platformAutomerge"');
  }
});

test("fails when lockFileMaintenance or a packageRule enables automerge", async () => {
  const result = await runCheck(
    makeDir({
      [RENOVATE_CONFIG_FILE]: JSON.stringify({
        extends: [RENOVATE_PRESET],
        lockFileMaintenance: { automerge: true },
        packageRules: [
          { matchPackageNames: ["foo"], automerge: false },
          { matchPackageNames: ["bar"], automerge: true, platformAutomerge: true },
        ],
      }),
    }),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain('renovate.json\'s "lockFileMaintenance" enables "automerge"');
    expect(result.failure).toContain('renovate.json\'s packageRules[1] enables "automerge"');
    expect(result.failure).toContain('renovate.json\'s packageRules[1] enables "platformAutomerge"');
  }
});

test.each(COMPETING_DEPENDENCY_CONFIG_FILES.map((competing) => ({ competing })))(
  "refuses competing dependency-bot config file $competing",
  async ({ competing }) => {
    const result = await runCheck(
      makeDir({
        [RENOVATE_CONFIG_FILE]: VALID_CONFIG,
        [competing]: "{}\n",
      }),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure).toContain(`${competing}: delete it and configure Renovate in ${RENOVATE_CONFIG_FILE} alone`);
    }
  },
);

test("refuses every config file Renovate 45.57.0 reads besides renovate.json, in each platform's folder and form", () => {
  const stems = [
    "renovate",
    ".github/renovate",
    ".gitlab/renovate",
    ".gitea/renovate",
    ".forgejo/renovate",
    ".bitbucket/renovate",
    ".azure/renovate",
    ".renovaterc",
  ];
  const expected = [...stems.flatMap((stem) => [`${stem}.json`, `${stem}.jsonc`, `${stem}.json5`]), ".renovaterc"].filter(
    (file) => file !== RENOVATE_CONFIG_FILE,
  );
  expect(COMPETING_DEPENDENCY_CONFIG_FILES).toEqual(expect.arrayContaining(expected));
  expect(COMPETING_DEPENDENCY_CONFIG_FILES).not.toContain(RENOVATE_CONFIG_FILE);
});

test("refuses a renovate key in package.json, which Renovate reads as a config too", async () => {
  const result = await runCheck(
    makeDir({ [RENOVATE_CONFIG_FILE]: VALID_CONFIG, "package.json": JSON.stringify({ name: "a", renovate: { automerge: true } }) }),
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(`package.json's "renovate": delete it and configure Renovate in ${RENOVATE_CONFIG_FILE} alone`);
  }
});

test("passes a package.json without a renovate key", async () => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: VALID_CONFIG, "package.json": JSON.stringify({ name: "a", scripts: {} }) }));
  expect(Result.isSuccess(result)).toBe(true);
});

const ALONE = `${RENOVATE_CONFIG_FILE} extends "${RENOVATE_PRESET}" alone, at its top level`;

test.each([
  { where: "beside the shared preset", config: { extends: [RENOVATE_PRESET, ":automergeAll"] }, says: `renovate.json extends ":automergeAll": remove it` },
  {
    where: "from another organization",
    config: { extends: [RENOVATE_PRESET, "github>acme/.github"] },
    says: `renovate.json extends "github>acme/.github": remove it`,
  },
  {
    where: "in a packageRule",
    config: { extends: [RENOVATE_PRESET], packageRules: [{ matchPackageNames: ["a"], extends: [":automergeAll"] }] },
    says: `renovate.json's packageRules[0] extends ":automergeAll": remove it`,
  },
  {
    where: "in lockFileMaintenance",
    config: { extends: [RENOVATE_PRESET], lockFileMaintenance: { extends: [":automergeAll"] } },
    says: `renovate.json's "lockFileMaintenance" extends ":automergeAll": remove it`,
  },
  {
    where: "in a manager's block",
    config: { extends: [RENOVATE_PRESET], npm: { extends: [":automergeMinor"] } },
    says: `renovate.json's "npm" extends ":automergeMinor": remove it`,
  },
  {
    where: "in a packageRule of a manager's block",
    config: { extends: [RENOVATE_PRESET], npm: { packageRules: [{ matchPackageNames: ["a"], extends: [":automergeAll"] }] } },
    says: `renovate.json's "npm".packageRules[0] extends ":automergeAll": remove it`,
  },
  {
    where: "and the shared preset again in a packageRule",
    config: { extends: [RENOVATE_PRESET], packageRules: [{ matchPackageNames: ["a"], extends: [RENOVATE_PRESET] }] },
    says: `renovate.json's packageRules[0] extends "${RENOVATE_PRESET}": remove it`,
  },
])("refuses a preset $where, naming the setting and what to do", async ({ config, says }) => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: JSON.stringify(config) }));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(says);
    expect(result.failure).toContain(ALONE);
  }
});

test.each([
  { where: "at the top level", config: { ignorePresets: [RENOVATE_PRESET] }, says: 'renovate.json sets "ignorePresets": remove it' },
  {
    where: "in a packageRule",
    config: { packageRules: [{ ignorePresets: [":automergeDisabled"] }] },
    says: `renovate.json's packageRules[0] sets "ignorePresets": remove it`,
  },
])("refuses ignorePresets $where, which can drop the shared preset", async ({ config, says }) => {
  const result = await runCheck(makeDir({ [RENOVATE_CONFIG_FILE]: JSON.stringify({ extends: [RENOVATE_PRESET], ...config }) }));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toContain(says);
  }
});

test("refuses automerge in update-type and manager blocks, and in a manager's packageRules, at any depth", async () => {
  const result = await runCheck(
    makeDir({
      [RENOVATE_CONFIG_FILE]: JSON.stringify({
        extends: [RENOVATE_PRESET],
        major: { automerge: true },
        minor: { platformAutomerge: true },
        vulnerabilityAlerts: { automerge: true },
        npm: { automerge: true, packageRules: [{ matchPackageNames: ["a"], automerge: true }] },
        patch: { automerge: false },
      }),
    }),
  );
  const refused = [
    '"major" enables "automerge"',
    '"minor" enables "platformAutomerge"',
    '"vulnerabilityAlerts" enables "automerge"',
    '"npm" enables "automerge"',
    '"npm".packageRules[0] enables "automerge"',
  ];
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    for (const scope of refused) expect(result.failure).toContain(`renovate.json's ${scope}`);
    expect(result.failure).not.toContain('"patch"');
  }
});
