import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Array as Arr, Effect, Layer, Option, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { OSPlatformImpl } from "../src/internal/modules/os-platform/impl";
import { findMixedEffectImports } from "../src/internal/modules/source-checks/effect-imports";
import { NoEffectPipeMethod } from "../src/internal/modules/source-checks/effect-pipe";
import { findTsconfigs } from "../src/internal/modules/source-checks/package-files";
import { listedPaths } from "../src/internal/modules/source-checks/shipped-bun";
import { withCheckedFiles } from "../src/internal/modules/source-checks/type-checker";
import { type Finding, byPlace } from "../src/internal/modules/source-checks/typed-rule";
import { findUntypedFiles } from "../src/internal/modules/source-checks/untyped-files";
import { TYPESCRIPT_FILE } from "../src/internal/modules/typescript/tsconfig";

const LIB_ROOT = resolve(import.meta.dir, "..");
const BUNFIG = join(LIB_ROOT, "bunfig.toml");
const WORK_DIR = "/tmp/effect-pipe-62-org-scan";

const REPOS: ReadonlyArray<string> = [
  "jive-sh/.github",
  "jive-sh/app",
  "jive-sh/docs",
  "jive-sh/edge",
  "jive-sh/human-readable-fingerprint",
  "jive-sh/jive",
  "jive-sh/jive-abstract-abstraction",
  "jive-sh/jive-abstract-agentic-workflow",
  "jive-sh/jive-abstract-app-cloudflare-pages",
  "jive-sh/jive-abstract-app-expo",
  "jive-sh/jive-abstract-app-github-pages",
  "jive-sh/jive-abstract-backend-cloudflare",
  "jive-sh/jive-abstract-backend-convex",
  "jive-sh/jive-abstract-connector",
  "jive-sh/jive-abstract-library",
  "jive-sh/jive-abstract-organization",
  "jive-sh/jive-abstract-resource-provider",
  "jive-sh/jive-agentic-workflow-command-doc-maintenance",
  "jive-sh/jive-agentic-workflow-comment-answering",
  "jive-sh/jive-agentic-workflow-compute-check",
  "jive-sh/jive-agentic-workflow-dependency-updates",
  "jive-sh/jive-agentic-workflow-skill-refinement",
  "jive-sh/jive-connector-cloudflare",
  "jive-sh/jive-connector-convex",
  "jive-sh/jive-connector-digitalocean",
  "jive-sh/jive-connector-github",
  "jive-sh/jive-connector-jira",
  "jive-sh/jive-connector-maple",
  "jive-sh/jive-connector-npm",
  "jive-sh/jive-connector-typesafe",
  "jive-sh/jive-connector-workpool-convex",
  "jive-sh/jive-resource-provider-agentic",
  "jive-sh/jive-resource-provider-backend-host",
  "jive-sh/jive-resource-provider-classifier",
  "jive-sh/jive-resource-provider-compute",
  "jive-sh/jive-resource-provider-domain-host",
  "jive-sh/jive-resource-provider-git-host",
  "jive-sh/jive-resource-provider-object-store",
  "jive-sh/jive-resource-provider-observability",
  "jive-sh/jive-resource-provider-package-registry",
  "jive-sh/jive-resource-provider-skill-files",
  "jive-sh/jive-resource-provider-static-site-host",
  "jive-sh/jive-resource-provider-task-board",
  "jive-sh/jive-resource-provider-workpool",
  "jive-sh/organization",
  "jive-sh/package-index",
  "jive-sh/server",
  "jive-sh/skill-sync",
  "jive-sh/skill-sync-service",
  "jive-sh/workflow-platform",
  "ozyman42/effective-modules",
];

interface RepoResult {
  readonly repo: string;
  readonly sha: string;
  readonly totalFiles: number;
  readonly typedFiles: number;
  readonly pipeFindings: ReadonlyArray<Finding>;
  readonly importFindings: ReadonlyArray<Finding>;
  readonly notes: ReadonlyArray<string>;
}

const layer = Layer.provideMerge(OSPlatformImpl.Layer, BunFileSystem.layer);
const pipeRule = new NoEffectPipeMethod();

function spawn(cmd: ReadonlyArray<string>, cwd: string) {
  const result = Bun.spawnSync([...cmd], { cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function scanRepo(repo: string): Effect.Effect<RepoResult> {
  return Effect.gen(function* () {
    const slug = repo.replace("/", "__");
    const repoDir = join(WORK_DIR, slug);
    const notes: Array<string> = [];

    rmSync(repoDir, { recursive: true, force: true });
    const cloned = spawn(["git", "clone", "--depth", "1", "--quiet", `https://github.com/${repo}.git`, repoDir], WORK_DIR);
    if (cloned.exitCode !== 0) {
      return { repo, sha: "clone-failed", totalFiles: 0, typedFiles: 0, pipeFindings: [], importFindings: [], notes: [`clone failed: ${cloned.stderr.trim()}`] };
    }
    const sha = spawn(["git", "rev-parse", "--short", "HEAD"], repoDir).stdout.trim();

    const listed = spawn(
      ["bun", `--config=${BUNFIG}`, "lint", "--no-script", "--list-files", "--no-error-on-unmatched-pattern"],
      repoDir,
    );
    if (listed.exitCode !== 0) {
      return { repo, sha, totalFiles: 0, typedFiles: 0, pipeFindings: [], importFindings: [], notes: [`list-files failed: ${listed.stderr.trim()}`] };
    }
    const everyFile = listedPaths({ rootDir: repoDir, stdout: listed.stdout });
    if (everyFile.length === 0) {
      return { repo, sha, totalFiles: 0, typedFiles: 0, pipeFindings: [], importFindings: [], notes: ["no JS/TS files"] };
    }

    if (existsSync(join(repoDir, "package.json"))) {
      const frozen = spawn(["bun", "install", "--frozen-lockfile", "--ignore-scripts"], repoDir);
      if (frozen.exitCode !== 0) {
        const relaxed = spawn(["bun", "install", "--ignore-scripts"], repoDir);
        if (relaxed.exitCode !== 0) {
          notes.push(`bun install failed (${relaxed.exitCode}): ${relaxed.stderr.trim().slice(0, 160)}`);
        } else {
          notes.push("installed without --frozen-lockfile");
        }
      }
    } else {
      notes.push("no package.json");
    }

    const importResult = yield* pipe(
      Effect.gen(() => findMixedEffectImports({ rootDir: repoDir, files: everyFile, reportedFiles: everyFile })),
      Effect.result,
      Effect.provide(layer),
    );
    const importFindings = Result.isSuccess(importResult) ? importResult.success : [];
    if (Result.isFailure(importResult)) notes.push(`import check error: ${importResult.failure}`);

    const untypedResult = yield* pipe(
      Effect.gen(() => findUntypedFiles({ rootDir: repoDir, files: everyFile })),
      Effect.result,
      Effect.provide(layer),
    );
    const untypedSet = new Set(
      Result.isSuccess(untypedResult) ? Arr.dedupe(untypedResult.success.flatMap((each) => each.files)) : [],
    );
    if (Result.isFailure(untypedResult)) notes.push(`untyped check error: ${untypedResult.failure}`);

    const tsFiles = everyFile.filter((file) => TYPESCRIPT_FILE.test(file) && !untypedSet.has(file));
    const tsconfigResult = yield* pipe(
      Effect.gen(() => findTsconfigs({ rootDir: repoDir, files: tsFiles })),
      Effect.result,
      Effect.provide(layer),
    );
    const typedFiles = Result.isSuccess(tsconfigResult)
      ? tsconfigResult.success.filter(({ maybeTsconfig }) => Option.isSome(maybeTsconfig)).map(({ file }) => file)
      : tsFiles;
    const withoutTsconfig = tsFiles.length - typedFiles.length;
    if (withoutTsconfig > 0) notes.push(`${withoutTsconfig} TS file(s) without tsconfig.json`);

    let pipeFindings: ReadonlyArray<Finding> = [];
    if (typedFiles.length > 0) {
      const pipeResult = yield* pipe(
        Effect.gen(() => withCheckedFiles({ rootDir: repoDir, files: typedFiles }, (file) => Effect.gen(() => pipeRule.check(file)))),
        Effect.map((perFile) => byPlace(perFile.flat())),
        Effect.result,
        Effect.provide(layer),
      );
      if (Result.isSuccess(pipeResult)) {
        pipeFindings = pipeResult.success;
      } else {
        notes.push(`pipe check error: ${pipeResult.failure}`);
      }
    }

    rmSync(repoDir, { recursive: true, force: true });
    return { repo, sha, totalFiles: everyFile.length, typedFiles: typedFiles.length, pipeFindings, importFindings, notes };
  });
}

mkdirSync(WORK_DIR, { recursive: true });
const results = await Effect.runPromise(Effect.forEach(REPOS, scanRepo, { concurrency: 4 }));
writeFileSync(join(LIB_ROOT, "scan-results.json"), JSON.stringify(results, undefined, 2));

const lines: Array<string> = [
  "# Cross-Repository Scan Summary (Issue #62)",
  "",
  "| Repository | SHA | Files | Typed | `no-effect-pipe-method` | `consistent-effect-imports` | Notes |",
  "| --- | --- | ---: | ---: | ---: | ---: | --- |",
];
let totalPipe = 0;
let totalImports = 0;
for (const r of results) {
  totalPipe += r.pipeFindings.length;
  totalImports += r.importFindings.length;
  lines.push(`| ${r.repo} | ${r.sha} | ${r.totalFiles} | ${r.typedFiles} | ${r.pipeFindings.length} | ${r.importFindings.length} | ${r.notes.join("; ")} |`);
}
lines.push(`| **Total (${results.length} repos)** | | | | **${totalPipe}** | **${totalImports}** | |`);
lines.push("");
lines.push("## Detailed Findings");
for (const r of results) {
  if (r.pipeFindings.length === 0 && r.importFindings.length === 0) continue;
  lines.push("");
  lines.push(`### ${r.repo} (${r.sha})`);
  for (const f of [...r.pipeFindings, ...r.importFindings]) {
    lines.push(`- [${f.rule}] ${f.path}:${f.line}:${f.column} | ${f.lineText.trim()} | ${f.message}`);
  }
}
process.stdout.write(`${lines.join("\n")}\n`);
