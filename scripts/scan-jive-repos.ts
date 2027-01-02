import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { OSPlatformImpl } from "../src/internal/modules/os-platform/impl";
import { findTsconfigs } from "../src/internal/modules/source-checks/package-files";
import type { Finding } from "../src/internal/modules/source-checks/typed-rule";
import { findTaggedEnumProblems } from "../src/internal/modules/source-checks/typed-rules";

const REPOS: ReadonlyArray<string> = [
  ".github",
  "app",
  "docs",
  "edge",
  "human-readable-fingerprint",
  "jive",
  "jive-abstract-abstraction",
  "jive-abstract-agentic-workflow",
  "jive-abstract-app-cloudflare-pages",
  "jive-abstract-app-expo",
  "jive-abstract-app-github-pages",
  "jive-abstract-backend-cloudflare",
  "jive-abstract-backend-convex",
  "jive-abstract-connector",
  "jive-abstract-library",
  "jive-abstract-organization",
  "jive-abstract-resource-provider",
  "jive-agentic-workflow-command-doc-maintenance",
  "jive-agentic-workflow-comment-answering",
  "jive-agentic-workflow-compute-check",
  "jive-agentic-workflow-dependency-updates",
  "jive-agentic-workflow-skill-refinement",
  "jive-connector-cloudflare",
  "jive-connector-convex",
  "jive-connector-digitalocean",
  "jive-connector-github",
  "jive-connector-jira",
  "jive-connector-maple",
  "jive-connector-npm",
  "jive-connector-typesafe",
  "jive-connector-workpool-convex",
  "jive-resource-provider-agentic",
  "jive-resource-provider-backend-host",
  "jive-resource-provider-classifier",
  "jive-resource-provider-compute",
  "jive-resource-provider-domain-host",
  "jive-resource-provider-git-host",
  "jive-resource-provider-object-store",
  "jive-resource-provider-observability",
  "jive-resource-provider-package-registry",
  "jive-resource-provider-skill-files",
  "jive-resource-provider-static-site-host",
  "jive-resource-provider-task-board",
  "jive-resource-provider-workpool",
  "organization",
  "package-index",
  "server",
  "skill-sync",
  "skill-sync-service",
  "workflow-platform",
];

const TS_FILE = /\.(?:[cm]?ts|tsx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const GENERATED_CONVEX = /(?:^|\/)_generated\/(?:api|component|dataModel|server)\./;
const NODE_MODULES = /(?:^|\/)node_modules\//;

interface RepoScanResult {
  readonly repo: string;
  readonly status: string;
  readonly tsFiles: number;
  readonly skippedNoTsconfig: number;
  readonly findings: ReadonlyArray<Finding>;
  readonly error: string;
}

const ScanLayer = Layer.merge(BunFileSystem.layer, OSPlatformImpl.Layer);
const repoRoot = resolve(import.meta.dir, "..");
const workDir = join(tmpdir(), `jive-tagged-enum-scan-${Bun.randomUUIDv7()}`);

function runSync(cmd: ReadonlyArray<string>, cwd: string): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const proc = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString(), stderr: proc.stderr.toString() };
}

async function scanRepo(repo: string): Promise<RepoScanResult> {
  const dir = repo === "jive-abstract-library" ? repoRoot : join(workDir, repo);
  if (repo !== "jive-abstract-library") {
    const cloned = runSync(["git", "clone", "--depth", "1", "--quiet", `https://github.com/jive-sh/${repo}.git`, dir], workDir);
    if (cloned.exitCode !== 0) {
      return { repo, status: "clone-failed", tsFiles: 0, skippedNoTsconfig: 0, findings: [], error: cloned.stderr.trim() };
    }
  }

  const listed = runSync(["git", "ls-files"], dir);
  if (listed.exitCode !== 0) {
    return { repo, status: "ls-files-failed", tsFiles: 0, skippedNoTsconfig: 0, findings: [], error: listed.stderr.trim() };
  }

  const allTs = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (file) =>
        file.length > 0 &&
        file !== "scripts/scan-jive-repos.ts" &&
        TS_FILE.test(file) &&
        !DECLARATION_FILE.test(file) &&
        !GENERATED_CONVEX.test(file) &&
        !NODE_MODULES.test(file),
    );

  if (allTs.length === 0) {
    return { repo, status: "no-ts", tsFiles: 0, skippedNoTsconfig: 0, findings: [], error: "" };
  }

  let installNote = "ok";
  if (repo !== "jive-abstract-library" && existsSync(join(dir, "package.json"))) {
    const installed = runSync(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], dir);
    if (installed.exitCode !== 0) {
      const fallback = runSync(["bun", "install", "--ignore-scripts"], dir);
      if (fallback.exitCode !== 0) {
        installNote = "ok-no-install";
      }
    }
  }

  const tsconfigMappings = await Effect.runPromise(
    pipe(
      Effect.gen(() => findTsconfigs({ rootDir: dir, files: allTs })),
      Effect.provide(ScanLayer),
    ),
  );
  const checkable = tsconfigMappings.filter(({ maybeTsconfig }) => Option.isSome(maybeTsconfig)).map(({ file }) => file);
  const skippedNoTsconfig = allTs.length - checkable.length;

  if (checkable.length === 0) {
    return { repo, status: "no-tsconfig", tsFiles: 0, skippedNoTsconfig, findings: [], error: "" };
  }

  const outcome = await Effect.runPromise(
    pipe(
      Effect.result(Effect.gen(() => findTaggedEnumProblems({ rootDir: dir, files: checkable }))),
      Effect.provide(ScanLayer),
    ),
  );

  if (Result.isFailure(outcome)) {
    return { repo, status: "check-failed", tsFiles: checkable.length, skippedNoTsconfig, findings: [], error: outcome.failure };
  }

  return { repo, status: installNote, tsFiles: checkable.length, skippedNoTsconfig, findings: outcome.success, error: "" };
}

async function main(): Promise<void> {
  mkdirSync(workDir, { recursive: true });
  try {
    const results = await Effect.runPromise(
      Effect.forEach(
        REPOS,
        (repo) =>
          Effect.promise(async () => {
            const result = await scanRepo(repo);
            process.stdout.write(`[${result.repo}] status=${result.status} tsFiles=${result.tsFiles} findings=${result.findings.length}\n`);
            return result;
          }),
        { concurrency: 4 },
      ),
    );

    const sorted = [...results].sort((a, b) => a.repo.localeCompare(b.repo));
    const totalFindings = sorted.reduce((sum, item) => sum + item.findings.length, 0);
    const totalFiles = sorted.reduce((sum, item) => sum + item.tsFiles, 0);

    process.stdout.write("\n=== PER-REPO SUMMARY TABLE ===\n");
    process.stdout.write("| Repository | TS Files | Skipped (No tsconfig) | Findings | Status |\n");
    process.stdout.write("| --- | ---: | ---: | ---: | --- |\n");
    for (const item of sorted) {
      process.stdout.write(`| ${item.repo} | ${item.tsFiles} | ${item.skippedNoTsconfig} | ${item.findings.length} | ${item.status} |\n`);
    }
    process.stdout.write(
      `| **Total (${sorted.length} repos)** | **${totalFiles}** | **${sorted.reduce((sum, item) => sum + item.skippedNoTsconfig, 0)}** | **${totalFindings}** | |\n`,
    );

    process.stdout.write("\n=== DETAILED FINDINGS ===\n");
    for (const item of sorted) {
      if (item.error.length > 0) {
        process.stdout.write(`\n## ${item.repo} (ERROR: ${item.error})\n`);
        continue;
      }
      if (item.findings.length === 0) continue;
      process.stdout.write(`\n## ${item.repo} (${item.findings.length})\n`);
      for (const finding of item.findings) {
        process.stdout.write(`- ${finding.path}:${finding.line}:${finding.column} | ${finding.message}\n`);
        process.stdout.write(`    ${finding.lineText.trim()}\n`);
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
