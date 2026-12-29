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

test("passes when extending additional presets and declaring repo-local packageRules without automerge", async () => {
  const config = JSON.stringify({
    $schema: "https://docs.renovatebot.com/renovate-schema.json",
    extends: [RENOVATE_PRESET, "github>acme/.github"],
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
