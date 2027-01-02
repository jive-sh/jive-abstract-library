import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, pipe } from "effect";
import { OSPlatformImpl } from "../src/internal/modules/os-platform/impl";
import { findTsconfigs } from "../src/internal/modules/source-checks/package-files";
import type { Finding } from "../src/internal/modules/source-checks/typed-rule";
import { findNamedFieldsProblems } from "../src/internal/modules/source-checks/typed-rules";
import { findUntypedFiles } from "../src/internal/modules/source-checks/untyped-files";

const TS_FILE = /\.[cm]?tsx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const GENERATED_FILE = /(?:^|\/)_generated\/(?:api|component|dataModel|server)\./;

interface RepoSpec {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly isSelf: boolean;
}

interface RepoSummary {
  readonly repo: string;
  readonly trackedTs: number;
  readonly checkedTs: number;
  readonly skippedUntyped: number;
  readonly skippedNoTsconfig: number;
  readonly totalFindings: number;
  readonly positionalFindings: number;
  readonly tupleFindings: number;
  readonly status: string;
}

interface ScanFinding extends Finding {
  readonly repo: string;
}

function runSync(input: { readonly cmd: ReadonlyArray<string>; readonly cwd: string }): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync([...input.cmd], { cwd: input.cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

async function listPublicActiveRepos(): Promise<ReadonlyArray<RepoSpec>> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "jive-named-fields-scan" };
  const token = process.env["GITHUB_TOKEN"];
  if (typeof token === "string" && token.length > 0) headers["Authorization"] = `Bearer ${token}`;
  const repos: Array<RepoSpec> = [];
  for (let page = 1; page <= 5; page += 1) {
    const response = await fetch(`https://api.github.com/orgs/jive-sh/repos?per_page=100&type=public&page=${page}`, { headers });
    if (!response.ok) throw new Error(`GitHub API error ${response.status}: ${await response.text()}`);
    const batch = (await response.json()) as ReadonlyArray<{
      readonly full_name: string;
      readonly clone_url: string;
      readonly archived: boolean;
      readonly private: boolean;
    }>;
    if (batch.length === 0) break;
    for (const item of batch) {
      if (item.archived || item.private) continue;
      repos.push({
        fullName: item.full_name,
        cloneUrl: item.clone_url,
        isSelf: item.full_name === "jive-sh/jive-abstract-library",
      });
    }
    if (batch.length < 100) break;
  }
  repos.sort((a, b) => a.fullName.localeCompare(b.fullName));
  repos.push({
    fullName: "ozyman42/effective-modules",
    cloneUrl: "https://github.com/ozyman42/effective-modules.git",
    isSelf: false,
  });
  return repos;
}

async function scanRepo(input: { readonly spec: RepoSpec; readonly workRoot: string; readonly selfRoot: string }): Promise<{
  readonly summary: RepoSummary;
  readonly findings: ReadonlyArray<ScanFinding>;
}> {
  const { spec, workRoot, selfRoot } = input;
  const repoDir = spec.isSelf ? selfRoot : join(workRoot, spec.fullName.replace("/", "__"));
  if (!spec.isSelf) {
    const cloned = runSync({ cmd: ["git", "clone", "--depth", "1", "--quiet", spec.cloneUrl, repoDir], cwd: workRoot });
    if (cloned.exitCode !== 0) {
      return {
        summary: {
          repo: spec.fullName,
          trackedTs: 0,
          checkedTs: 0,
          skippedUntyped: 0,
          skippedNoTsconfig: 0,
          totalFindings: 0,
          positionalFindings: 0,
          tupleFindings: 0,
          status: `clone failed: ${cloned.stderr.trim().slice(0, 120)}`,
        },
        findings: [],
      };
    }
  }

  const listed = runSync({ cmd: ["git", "ls-files"], cwd: repoDir });
  if (listed.exitCode !== 0) {
    return {
      summary: {
        repo: spec.fullName,
        trackedTs: 0,
        checkedTs: 0,
        skippedUntyped: 0,
        skippedNoTsconfig: 0,
        totalFindings: 0,
        positionalFindings: 0,
        tupleFindings: 0,
        status: `git ls-files failed`,
      },
      findings: [],
    };
  }

  const trackedTs = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (file) =>
        file.length > 0 &&
        TS_FILE.test(file) &&
        !DECLARATION_FILE.test(file) &&
        !GENERATED_FILE.test(file) &&
        !file.includes("node_modules/") &&
        !(spec.isSelf && file === "scripts/scan-repos.ts"),
    );

  if (trackedTs.length === 0) {
    return {
      summary: {
        repo: spec.fullName,
        trackedTs: 0,
        checkedTs: 0,
        skippedUntyped: 0,
        skippedNoTsconfig: 0,
        totalFindings: 0,
        positionalFindings: 0,
        tupleFindings: 0,
        status: "no TypeScript files",
      },
      findings: [],
    };
  }

  let installNote = "ok";
  if (!spec.isSelf && existsSync(join(repoDir, "package.json"))) {
    const installed = runSync({ cmd: ["bun", "install", "--ignore-scripts"], cwd: repoDir });
    if (installed.exitCode !== 0) {
      installNote = `bun install exited ${installed.exitCode}`;
    }
  }

  const runEffect = <A>(effect: Effect.Effect<A, string, never>): Promise<A> => Effect.runPromise(effect);
  const withLayer = <A>(gen: () => Generator<never, A, never>) =>
    pipe(
      Effect.gen(gen),
      Effect.provide(BunFileSystem.layer),
      Effect.provide(OSPlatformImpl.Layer),
    );

  try {
    const tsconfigs = await Effect.runPromise(
      pipe(
        Effect.gen(() => findTsconfigs({ rootDir: repoDir, files: trackedTs })),
        Effect.provide(BunFileSystem.layer),
      ),
    );
    const withTsconfig = tsconfigs.filter(({ maybeTsconfig }) => Option.isSome(maybeTsconfig)).map(({ file }) => file);
    const skippedNoTsconfig = trackedTs.length - withTsconfig.length;

    const untypedGroups = await Effect.runPromise(
      pipe(
        Effect.gen(() => findUntypedFiles({ rootDir: repoDir, files: withTsconfig })),
        Effect.provide(BunFileSystem.layer),
        Effect.provide(OSPlatformImpl.Layer),
      ),
    );
    const untypedSet = new Set(untypedGroups.flatMap((group) => group.files));
    const checkedFiles = withTsconfig.filter((file) => !untypedSet.has(file));
    const skippedUntyped = untypedSet.size;

    if (checkedFiles.length === 0) {
      return {
        summary: {
          repo: spec.fullName,
          trackedTs: trackedTs.length,
          checkedTs: 0,
          skippedUntyped,
          skippedNoTsconfig,
          totalFindings: 0,
          positionalFindings: 0,
          tupleFindings: 0,
          status: installNote === "ok" ? "no typed TS files" : `no typed TS files (${installNote})`,
        },
        findings: [],
      };
    }

    const rawFindings = await Effect.runPromise(
      pipe(
        Effect.gen(() => findNamedFieldsProblems({ rootDir: repoDir, files: checkedFiles })),
        Effect.provide(BunFileSystem.layer),
        Effect.provide(OSPlatformImpl.Layer),
      ),
    );

    const findings: ReadonlyArray<ScanFinding> = rawFindings.map((finding) => ({ ...finding, repo: spec.fullName }));
    const positionalFindings = findings.filter(({ message }) => message.includes("passed positionally")).length;
    const tupleFindings = findings.filter(({ message }) => message.includes("passed as a tuple")).length;
    return {
      summary: {
        repo: spec.fullName,
        trackedTs: trackedTs.length,
        checkedTs: checkedFiles.length,
        skippedUntyped,
        skippedNoTsconfig,
        totalFindings: findings.length,
        positionalFindings,
        tupleFindings,
        status: installNote,
      },
      findings,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    void runEffect;
    void withLayer;
    return {
      summary: {
        repo: spec.fullName,
        trackedTs: trackedTs.length,
        checkedTs: 0,
        skippedUntyped: 0,
        skippedNoTsconfig: 0,
        totalFindings: 0,
        positionalFindings: 0,
        tupleFindings: 0,
        status: `error: ${message.slice(0, 140)}`,
      },
      findings: [],
    };
  }
}

async function main(): Promise<void> {
  const selfRoot = resolve(import.meta.dir, "..");
  const workRoot = "/tmp/named-fields-scan";
  const reportDir = join(selfRoot, "scan-report");
  mkdirSync(workRoot, { recursive: true });
  mkdirSync(reportDir, { recursive: true });

  const specs = await listPublicActiveRepos();
  console.log(`Discovered ${specs.length} repositories to scan.`);

  const summaries: Array<RepoSummary> = [];
  const allFindings: Array<ScanFinding> = [];

  for (const spec of specs) {
    console.log(`\n=== Scanning ${spec.fullName} ===`);
    const result = await scanRepo({ spec, workRoot, selfRoot });
    summaries.push(result.summary);
    allFindings.push(...result.findings);
    console.log(
      `Result: ${result.summary.totalFindings} finding(s) (${result.summary.positionalFindings} positional, ${result.summary.tupleFindings} tuple) across ${result.summary.checkedTs}/${result.summary.trackedTs} TS files [${result.summary.status}]`,
    );
    for (const sample of result.findings.slice(0, 60)) {
      const kind = sample.message.includes("passed as a tuple") ? "TUPLE" : "POS";
      console.log(`  [${kind}] ${sample.path}:${sample.line}:${sample.column} | ${sample.lineText.trim()}`);
      console.log(`        -> ${sample.message}`);
    }
    if (result.findings.length > 60) {
      console.log(`  ... and ${result.findings.length - 60} more finding(s)`);
    }
  }

  const totalChecked = summaries.reduce((acc, s) => acc + s.checkedTs, 0);
  const totalFindings = summaries.reduce((acc, s) => acc + s.totalFindings, 0);
  const totalPositional = summaries.reduce((acc, s) => acc + s.positionalFindings, 0);
  const totalTuple = summaries.reduce((acc, s) => acc + s.tupleFindings, 0);

  const lines: Array<string> = [
    "# Named-Fields Cross-Repository Scan Counts",
    "",
    "| Repository | Tracked TS | Checked TS | Skipped (untyped) | Skipped (no tsconfig) | Findings | Positional | Tuple | Status |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
    ...summaries.map(
      (s) =>
        `| ${s.repo} | ${s.trackedTs} | ${s.checkedTs} | ${s.skippedUntyped} | ${s.skippedNoTsconfig} | ${s.totalFindings} | ${s.positionalFindings} | ${s.tupleFindings} | ${s.status} |`,
    ),
    `| **Total** | **${summaries.reduce((a, s) => a + s.trackedTs, 0)}** | **${totalChecked}** | **${summaries.reduce((a, s) => a + s.skippedUntyped, 0)}** | **${summaries.reduce((a, s) => a + s.skippedNoTsconfig, 0)}** | **${totalFindings}** | **${totalPositional}** | **${totalTuple}** | |`,
    "",
  ];

  const markdown = lines.join("\n");
  writeFileSync(join(reportDir, "counts.md"), markdown);
  writeFileSync(join(reportDir, "findings.json"), JSON.stringify({ summaries, findings: allFindings }, null, 2));

  const allTupleFindings = allFindings.filter(({ message }) => message.includes("passed as a tuple"));
  console.log(`\n=== ALL TUPLE FINDINGS (${allTupleFindings.length}) ===`);
  for (const finding of allTupleFindings) {
    console.log(`  [TUPLE] ${finding.repo} ${finding.path}:${finding.line}:${finding.column} | ${finding.lineText.trim()}`);
    console.log(`          -> ${finding.message}`);
  }

  console.log("\n" + markdown);
}

await main();
