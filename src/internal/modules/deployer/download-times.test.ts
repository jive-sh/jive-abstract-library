import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { currentEnvironment } from "../os-platform/environment";
import { parseReleaseDownloadTimes } from "./download-times";

const scratch = mkdtempSync(join(tmpdir(), "download-times-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("reading download times back from a deploy job's log", () => {
  test("reads skill-sync 0.4.8's release, ignoring the other lines that start with Publishing or name the base", () => {
    // Messages from https://github.com/jive-sh/skill-sync/actions/runs/40247421100, timestamps removed.
    const messages = [
      "  - base: 0.4.8-local",
      "Publishing @jive-sh/skill-sync",
      "Commit 3851a86e, built from version 0.4.8 in dist",
      "  - base: 0.4.8 (tag latest)",
      "Publishing 5 platform packages in parallel",
      "npm notice Publishing to https://registry.npmjs.org/ with tag latest-darwin-arm64 and public access",
      "  - darwin-arm64 downloads after 116s: https://registry.npmjs.org/@jive-sh/skill-sync/-/skill-sync-0.4.8-latest-darwin-arm64.tgz",
      "  Still waiting after 138s for linux-x64 (@jive-sh/skill-sync@0.4.8-latest-linux-x64): the registry does not list it yet",
      "  - linux-x64 downloads after 427s: https://registry.npmjs.org/@jive-sh/skill-sync/-/skill-sync-0.4.8-latest-linux-x64.tgz",
      "Publishing base package",
    ];
    expect(parseReleaseDownloadTimes(messages)).toEqual([
      {
        packageName: "@jive-sh/skill-sync",
        version: "0.4.8",
        distTag: "latest",
        downloads: [
          { platform: "darwin-arm64", seconds: 116 },
          { platform: "linux-x64", seconds: 427 },
        ],
      },
    ]);
  });

  test("leaves out a release that logged no download time", () => {
    expect(parseReleaseDownloadTimes(["Publishing demo", "  - base: 1.0.0 (tag latest)", "Publishing base package"])).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("maintainer platform-download-times", () => {
  const MAINTAINER_CLI = join(import.meta.dir, "../../commands/maintainer/main.ts");
  const run = (id: number) => ({
    databaseId: id,
    createdAt: `2026-12-0${id}T10:00:00Z`,
    status: "completed",
    url: `https://github.com/me/uses/actions/runs/${id}`,
  });
  const log = (version: string, linuxSeconds: number) =>
    [
      "Publishing uses",
      `  - base: ${version} (tag latest)`,
      "  - darwin-arm64 downloads after 10s: https://r.example/a.tgz",
      `  - linux-x64 downloads after ${linuxSeconds}s: https://r.example/b.tgz`,
    ]
      .map((message) => `Deploy\tDeploy\t2026-12-01T10:00:00Z ${message}\r\n`)
      .join("") + "a line gh adds\n";
  const DEPLOYED = JSON.stringify({ jobs: [{ databaseId: 7, name: "Deploy", steps: [{ name: "Deploy", conclusion: "success" }] }] });

  /** What a signed-in `gh` prints for each call, by its arguments; a call it has no answer for exits 1 with `refusal`. */
  const ANSWERS = {
    "api user": '{"login":"me"}',
    "api user/orgs": "[]",
    "repo list me --no-archived --limit 1000 --json nameWithOwner":
      '[{"nameWithOwner":"me/uses"},{"nameWithOwner":"me/other"},{"nameWithOwner":"me/odd"},{"nameWithOwner":"me/none"}]',
    "api repos/me/uses/contents/package.json -H Accept: application/vnd.github.raw+json": '{"devDependencies":{"jive-abstract-library":"1"}}',
    "api repos/me/other/contents/package.json -H Accept: application/vnd.github.raw+json": '{"name":"other"}',
    "api repos/me/odd/contents/package.json -H Accept: application/vnd.github.raw+json": "{ not json",
    "run list -R me/uses --event push --limit 1000 --json databaseId,createdAt,status,url": JSON.stringify([run(2), run(1)]),
    "run view 1 -R me/uses --json jobs": DEPLOYED,
    "run view 2 -R me/uses --json jobs": DEPLOYED,
    "run view 1 -R me/uses --log --job 7": log("1.0.0", 20),
    "run view 2 -R me/uses --log --job 7": log("1.0.1", 40),
  };

  function report(refusal: string) {
    const folder = mkdtempSync(join(scratch, "gh-"));
    for (const [args, answer] of Object.entries(ANSWERS)) {
      const file = join(folder, "answers", args.replaceAll("/", "_"));
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, answer);
    }
    writeFileSync(join(folder, "gh"), `#!/bin/sh\ncat "${folder}/answers/$(echo "$*" | tr / _)" 2>/dev/null || { echo "${refusal}" >&2; exit 1; }\n`);
    chmodSync(join(folder, "gh"), 0o755);
    const { exitCode, stdout, stderr } = Bun.spawnSync({
      cmd: [process.execPath, MAINTAINER_CLI, "platform-download-times"],
      env: { ...currentEnvironment(), PATH: `${folder}:/usr/bin:/bin` },
    });
    return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
  }

  test("prints every release's times, oldest first, and each platform's spread, for the repositories that use the library", () => {
    const { exitCode, stdout, stderr } = report("gh: Not Found (HTTP 404)");
    expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
    expect(stdout).toContain(
      [
        "| Run started (UTC) | Repository | Release | darwin-arm64 | linux-x64 |",
        "| --- | --- | --- | --- | --- |",
        "| 2026-12-01 10:00 | me/uses | [uses@1.0.0](https://github.com/me/uses/actions/runs/1) | 10s | 20s |",
        "| 2026-12-02 10:00 | me/uses | [uses@1.0.1](https://github.com/me/uses/actions/runs/2) | 10s | 40s |",
      ].join("\n"),
    );
    expect(stdout).toContain("| darwin-arm64 | 2 | 10s | 10s | 10s | 10, 10 |\n| linux-x64 | 2 | 20s | 30s | 40s | 20, 40 |");
    expect(stderr).toContain("Repositories that build with jive-abstract-library: me/uses\n");
    expect(stderr).toContain("Leaving out me/odd, whose package.json can't be read: ");
  }, 60_000);

  test("fails when GitHub doesn't say whether a repository uses the library, rather than leaving it out", () => {
    const { exitCode, stdout, stderr } = report("gh: API rate limit exceeded (HTTP 403)");
    expect({ exitCode, stdout }).toEqual({ exitCode: 1, stdout: "" });
    expect(stderr).toContain("contents/package.json");
    expect(stderr).toContain("API rate limit exceeded (HTTP 403)");
  }, 60_000);
});
