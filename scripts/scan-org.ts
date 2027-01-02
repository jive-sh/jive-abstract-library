import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, pipe } from "effect";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as ts from "typescript";
import { findUntypedFolders } from "../src/internal/modules/source-checks/nested-packages";
import { findTsconfigs } from "../src/internal/modules/source-checks/package-files";
import { TSCONFIG_FILE, TYPESCRIPT_FILE, filesReadBy, packageConfigsOf, readTsconfig } from "../src/internal/modules/typescript/tsconfig";

const DECLARATION_FILE = /\.d\.(?:[^./]+\.)?[cm]?ts$/;

interface RepoInfo {
  readonly name: string;
  readonly archived: boolean;
  readonly private: boolean;
  readonly default_branch: string;
}

interface TsconfigStatus {
  readonly path: string;
  readonly extendsRaw: unknown;
  readonly packageExtends: ReadonlyArray<string>;
  readonly errors: ReadonlyArray<string>;
  readonly extendsOwnPackage: boolean;
}

interface UntypedDetail {
  readonly folder: string;
  readonly files: ReadonlyArray<string>;
  readonly total: number;
  readonly reason: string;
}

interface RepoReport {
  readonly repo: string;
  readonly rootPackageName: string;
  readonly trackedTsTotal: number;
  readonly rootTsconfigExists: boolean;
  readonly rootTsconfigError: string;
  readonly rootReadCount: number;
  readonly rootUnreadCount: number;
  readonly noTsconfigFiles: ReadonlyArray<string>;
  readonly nestedPackageJsons: ReadonlyArray<string>;
  readonly nestedTsconfigs: ReadonlyArray<TsconfigStatus>;
  readonly rootTsconfigStatus: TsconfigStatus | null;
  readonly bunInstallExit: number;
  readonly untypedTsFolders: ReadonlyArray<UntypedDetail>;
  readonly skippedTypecheckCount: number;
  readonly skippedByExtendsCount: number;
  readonly skippedByImportsCount: number;
  readonly failedConfigCount: number;
  readonly nestedDetails: ReadonlyArray<string>;
}

async function listPublicActiveRepos(): Promise<ReadonlyArray<RepoInfo>> {
  const repos: Array<RepoInfo> = [];
  const token = process.env["GITHUB_TOKEN"] ?? "";
  let page = 1;
  while (true) {
    const res = await fetch(`https://api.github.com/orgs/jive-sh/repos?type=public&per_page=100&page=${page}`, {
      headers: {
        Accept: "application/vnd.github+json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "User-Agent": "jive-typecheck-scan",
      },
    });
    if (!res.ok) throw new Error(`GitHub API ${res.status}: ${await res.text()}`);
    const batch = (await res.json()) as Array<RepoInfo>;
    if (batch.length === 0) break;
    repos.push(...batch);
    if (batch.length < 100) break;
    page += 1;
  }
  return repos.filter((r) => !r.archived && !r.private).sort((a, b) => a.name.localeCompare(b.name));
}

function inspectTsconfig(repoDir: string, relPath: string, rootPackageName: string): TsconfigStatus {
  const absPath = resolve(repoDir, relPath);
  let extendsRaw: unknown = null;
  try {
    const rawText = readFileSync(absPath, "utf8");
    const parsedJson = ts.parseConfigFileTextToJson(absPath, rawText).config as Record<string, unknown> | undefined;
    extendsRaw = parsedJson?.["extends"] ?? null;
  } catch {
    extendsRaw = "<read-error>";
  }
  const pkgConfigs = packageConfigsOf(absPath).map(({ specifier }) => specifier);
  const errors: Array<string> = [];
  const configHost: ts.ParseConfigFileHost = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      errors.push(`TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(absPath, {}, configHost);
  if (parsed) {
    for (const d of parsed.errors) {
      if (d.code !== 18003) {
        errors.push(`TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
      }
    }
  }
  const extendsOwnPackage =
    rootPackageName.length > 0 &&
    pkgConfigs.some((spec) => spec === rootPackageName || spec.startsWith(`${rootPackageName}/`));
  return {
    path: relPath,
    extendsRaw,
    packageExtends: pkgConfigs,
    errors,
    extendsOwnPackage,
  };
}

async function scanRepo(workRoot: string, info: RepoInfo): Promise<RepoReport> {
  const repoDir = join(workRoot, info.name);
  const clone = Bun.spawnSync(["git", "clone", "--quiet", "--depth=1", `https://github.com/jive-sh/${info.name}.git`, repoDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (clone.exitCode !== 0) {
    throw new Error(`clone ${info.name} failed: ${clone.stderr.toString()}`);
  }

  let rootPackageName = "";
  const rootPkgPath = join(repoDir, "package.json");
  if (existsSync(rootPkgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(rootPkgPath, "utf8")) as { name?: string };
      rootPackageName = parsed.name ?? "";
    } catch {
      rootPackageName = "<parse-error>";
    }
  }

  const ls = Bun.spawnSync(["git", "ls-files"], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
  const tracked = ls.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && existsSync(join(repoDir, line)));

  const trackedTs = tracked.filter((f) => TYPESCRIPT_FILE.test(f) && !DECLARATION_FILE.test(f));
  const nestedPackageJsons = tracked.filter((f) => f !== "package.json" && f.endsWith("/package.json"));
  const allTsconfigs = tracked.filter((f) => f === TSCONFIG_FILE || f.endsWith(`/${TSCONFIG_FILE}`));
  const nestedTsconfigPaths = allTsconfigs.filter((f) => f !== TSCONFIG_FILE);

  let bunInstallExit = -1;
  if (existsSync(rootPkgPath) && trackedTs.length > 0) {
    const install = Bun.spawnSync(["bun", "install", "--ignore-scripts"], {
      cwd: repoDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    bunInstallExit = install.exitCode;
  }

  const rootTsconfigExists = existsSync(join(repoDir, TSCONFIG_FILE));
  let rootTsconfigError = "";
  let rootReadCount = 0;
  let rootUnreadCount = trackedTs.length;
  let unreadTs: ReadonlyArray<string> = trackedTs;

  if (rootTsconfigExists && trackedTs.length > 0) {
    const readRes = await Effect.runPromise(
      pipe(
        Effect.gen(function* () {
          const maybe = yield* readTsconfig(repoDir);
          if (Option.isNone(maybe)) return new Set<string>();
          return yield* filesReadBy(resolve(repoDir, TSCONFIG_FILE));
        }),
        Effect.result,
      ),
    );
    if (readRes._tag === "Failure") {
      rootTsconfigError = readRes.failure;
    } else {
      const readSet = readRes.success;
      unreadTs = trackedTs.filter((f) => !readSet.has(resolve(repoDir, f)));
      rootReadCount = trackedTs.length - unreadTs.length;
      rootUnreadCount = unreadTs.length;
    }
  }

  const tsconfigsForFiles =
    trackedTs.length > 0
      ? await Effect.runPromise(
          pipe(
            Effect.gen(() => findTsconfigs({ rootDir: repoDir, files: trackedTs })),
            Effect.provide(BunFileSystem.layer),
          ),
        )
      : [];

  const noTsconfigFiles = tsconfigsForFiles.filter(({ maybeTsconfig }) => Option.isNone(maybeTsconfig)).map(({ file }) => file);

  const untypedRes =
    trackedTs.length > 0
      ? await Effect.runPromise(
          pipe(
            Effect.gen(() => findUntypedFolders({ rootDir: repoDir, files: trackedTs })),
            Effect.provide(BunFileSystem.layer),
            Effect.result,
          ),
        )
      : ({ _tag: "Success", success: [] } as const);

  const untypedTsFolders: ReadonlyArray<UntypedDetail> =
    untypedRes._tag === "Success"
      ? untypedRes.success
      : [{ folder: "<error>", files: [], total: 0, reason: untypedRes.failure }];

  const skippedFolders = [...new Set(untypedTsFolders.map(({ folder }) => folder))].filter((folder) =>
    unreadTs.some((file) => file.startsWith(`${folder}/`)),
  );
  const skippedTypecheckFiles = unreadTs.filter((file) => skippedFolders.some((folder) => file.startsWith(`${folder}/`)));

  const skippedByExtendsFiles = new Set<string>();
  const skippedByImportsFiles = new Set<string>();
  for (const u of untypedTsFolders) {
    for (const f of u.files) {
      if (!unreadTs.includes(f)) continue;
      if (u.reason.includes("extends")) skippedByExtendsFiles.add(f);
      else skippedByImportsFiles.add(f);
    }
  }

  const rootTsconfigStatus = rootTsconfigExists ? inspectTsconfig(repoDir, TSCONFIG_FILE, rootPackageName) : null;
  const nestedTsconfigs = nestedTsconfigPaths.map((p) => inspectTsconfig(repoDir, p, rootPackageName));
  const failedConfigCount =
    (rootTsconfigStatus && rootTsconfigStatus.errors.length > 0 ? 1 : 0) +
    nestedTsconfigs.filter((t) => t.errors.length > 0).length;

  const nestedDetails: Array<string> = [];
  for (const np of nestedPackageJsons) {
    const folder = dirname(np);
    const tsInFolder = trackedTs.filter((f) => f.startsWith(`${folder}/`));
    const unreadInFolder = unreadTs.filter((f) => f.startsWith(`${folder}/`));
    let depsSummary = "";
    try {
      const pkg = JSON.parse(readFileSync(join(repoDir, np), "utf8")) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
      depsSummary = Object.entries(allDeps)
        .map(([k, v]) => `${k}:${v}`)
        .join(", ");
    } catch {
      depsSummary = "<parse-error>";
    }
    nestedDetails.push(
      `nestedPkg ${folder}: ts=${tsInFolder.length} (unread=${unreadInFolder.length}), deps=[${depsSummary}], files=[${tsInFolder.join(", ")}]`,
    );
  }

  rmSync(repoDir, { recursive: true, force: true });

  return {
    repo: info.name,
    rootPackageName,
    trackedTsTotal: trackedTs.length,
    rootTsconfigExists,
    rootTsconfigError,
    rootReadCount,
    rootUnreadCount,
    noTsconfigFiles,
    nestedPackageJsons,
    nestedTsconfigs,
    rootTsconfigStatus,
    bunInstallExit,
    untypedTsFolders,
    skippedTypecheckCount: skippedTypecheckFiles.length,
    skippedByExtendsCount: skippedByExtendsFiles.size,
    skippedByImportsCount: skippedByImportsFiles.size,
    failedConfigCount,
    nestedDetails,
  };
}

async function main(): Promise<void> {
  const repos = await listPublicActiveRepos();
  console.log(`Found ${repos.length} active public repositories in jive-sh`);
  const workRoot = join(tmpdir(), `jive-scan-${Date.now()}`);
  mkdirSync(workRoot, { recursive: true });

  const reports: Array<RepoReport> = [];
  const concurrency = 4;
  let index = 0;

  async function worker(): Promise<void> {
    while (index < repos.length) {
      const current = repos[index];
      index += 1;
      if (!current) break;
      try {
        const report = await scanRepo(workRoot, current);
        reports.push(report);
        console.log(
          `[done ${reports.length}/${repos.length}] ${report.repo}: ts=${report.trackedTsTotal}, unread=${report.rootUnreadCount}, skipped=${report.skippedTypecheckCount} (extends=${report.skippedByExtendsCount}, imports=${report.skippedByImportsCount}), failedConfigs=${report.failedConfigCount}, nestedPkg=${report.nestedPackageJsons.length}`,
        );
      } catch (err) {
        console.error(`[error] ${current.name}: ${String(err)}`);
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  rmSync(workRoot, { recursive: true, force: true });

  reports.sort((a, b) => a.repo.localeCompare(b.repo));

  console.log("\n=== SUMMARY TABLE ===");
  console.log(
    "| Repo | Tracked TS | Root Read | Root Unread | Skipped Typecheck | Skipped (extends) | Skipped (imports) | Failed Tsconfigs | Nested package.json |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
  for (const r of reports) {
    console.log(
      `| ${r.repo} | ${r.trackedTsTotal} | ${r.rootReadCount} | ${r.rootUnreadCount} | ${r.skippedTypecheckCount} | ${r.skippedByExtendsCount} | ${r.skippedByImportsCount} | ${r.failedConfigCount} | ${r.nestedPackageJsons.join(", ") || "-"} |`,
    );
  }

  console.log("\n=== DETAILED FINDINGS (REPOS WITH SKIPPED / FAILED CONFIGS / NESTED PACKAGES / NO TSCONFIG) ===");
  for (const r of reports) {
    if (
      r.skippedTypecheckCount > 0 ||
      r.failedConfigCount > 0 ||
      r.nestedPackageJsons.length > 0 ||
      r.nestedTsconfigs.length > 0 ||
      r.noTsconfigFiles.length > 0 ||
      r.rootTsconfigError.length > 0 ||
      r.untypedTsFolders.length > 0
    ) {
      console.log(`\n--- ${r.repo} (pkg=${r.rootPackageName}, bunInstall=${r.bunInstallExit}) ---`);
      if (r.rootTsconfigError) console.log(`  rootTsconfigError: ${r.rootTsconfigError}`);
      if (r.rootTsconfigStatus && r.rootTsconfigStatus.errors.length > 0) {
        console.log(`  rootTsconfig errors: ${JSON.stringify(r.rootTsconfigStatus)}`);
      }
      if (r.noTsconfigFiles.length > 0) {
        console.log(`  noTsconfigFiles (${r.noTsconfigFiles.length}): ${r.noTsconfigFiles.join(", ")}`);
      }
      for (const nd of r.nestedDetails) {
        console.log(`  ${nd}`);
      }
      for (const nt of r.nestedTsconfigs) {
        console.log(`  nestedTsconfig ${nt.path}: extends=${JSON.stringify(nt.extendsRaw)} ownPkg=${nt.extendsOwnPackage} errors=${JSON.stringify(nt.errors)}`);
      }
      for (const u of r.untypedTsFolders) {
        console.log(`  untypedFolder ${u.folder} (${u.files.length}/${u.total}): ${u.reason}`);
        console.log(`    files: ${u.files.join(", ")}`);
      }
    }
  }

  const totalTs = reports.reduce((s, r) => s + r.trackedTsTotal, 0);
  const totalUnread = reports.reduce((s, r) => s + r.rootUnreadCount, 0);
  const totalSkipped = reports.reduce((s, r) => s + r.skippedTypecheckCount, 0);
  const totalSkippedExtends = reports.reduce((s, r) => s + r.skippedByExtendsCount, 0);
  const totalSkippedImports = reports.reduce((s, r) => s + r.skippedByImportsCount, 0);
  const totalFailedConfigs = reports.reduce((s, r) => s + r.failedConfigCount, 0);
  const reposWithSkipped = reports.filter((r) => r.skippedTypecheckCount > 0).length;
  const reposWithFailedConfigs = reports.filter((r) => r.failedConfigCount > 0).length;
  const reposWithUntyped = reports.filter((r) => r.untypedTsFolders.length > 0).length;
  console.log("\n=== TOTALS ===");
  console.log(
    JSON.stringify(
      {
        reposScanned: reports.length,
        totalTs,
        totalUnread,
        totalSkipped,
        totalSkippedExtends,
        totalSkippedImports,
        totalFailedConfigs,
        reposWithSkipped,
        reposWithFailedConfigs,
        reposWithUntyped,
      },
      null,
      2,
    ),
  );
}

await main();
