import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option, Record, Result, Schema, pipe } from "effect";
import { GENERATED_PACKAGE_JSON_FIELDS } from "../src/internal/public/manifest";
import { findGeneratedPackageJsonFields, refuseGeneratedPackageJsonFieldsIn } from "../src/internal/public/package-json";

interface RepoSpec {
  readonly fullName: string;
  readonly cloneUrl: string;
  readonly isSelf: boolean;
}

interface RepoScanResult {
  readonly repo: string;
  readonly hasPackageJson: boolean;
  readonly jivePackage: boolean;
  readonly abstraction: string;
  readonly files: boolean;
  readonly exportsField: boolean;
  readonly repository: boolean;
  readonly findingsCount: number;
  readonly templateFindings: ReadonlyArray<string>;
  readonly details: ReadonlyArray<string>;
  readonly status: string;
}

const GithubRepoItem = Schema.Struct({
  full_name: Schema.String,
  clone_url: Schema.String,
  archived: Schema.Boolean,
  private: Schema.Boolean,
});
const GithubRepoList = Schema.Array(GithubRepoItem);

const JsonRecord = Schema.Record(Schema.String, Schema.Unknown);

function runSync(input: { readonly cmd: ReadonlyArray<string>; readonly cwd: string }): { readonly exitCode: number; readonly stdout: string; readonly stderr: string } {
  const result = Bun.spawnSync([...input.cmd], { cwd: input.cwd, stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

async function listPublicActiveRepos(): Promise<ReadonlyArray<RepoSpec>> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json", "User-Agent": "jive-manifest-fields-63-scan" };
  const maybeToken = Option.filter(Option.fromUndefinedOr(process.env["GITHUB_TOKEN"]), (value) => value.length > 0);
  if (Option.isSome(maybeToken)) headers["Authorization"] = `Bearer ${maybeToken.value}`;
  const repos: Array<RepoSpec> = [];
  for (let page = 1; page <= 5; page += 1) {
    const response = await fetch(`https://api.github.com/orgs/jive-sh/repos?per_page=100&type=public&page=${page}`, { headers });
    if (!response.ok) throw new Error(`GitHub API error ${response.status}: ${await response.text()}`);
    const batch = Schema.decodeUnknownSync(GithubRepoList)(await response.json());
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
  return repos;
}

function detectAbstraction(record: Readonly<Record<string, unknown>>): { readonly jivePackage: boolean; readonly abstraction: string } {
  const maybeScripts = Option.flatMap(Record.get(record, "scripts"), Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String)));
  const hasJiveScripts = Option.exists(maybeScripts, (scripts) => Object.keys(scripts).some((key) => key.startsWith("jive:cicd:")));
  const maybeJive = Option.flatMap(Record.get(record, "jive"), Schema.decodeUnknownOption(JsonRecord));
  const maybeSchema = Option.flatMap(Record.get(record, "$schema"), Schema.decodeUnknownOption(Schema.String));
  const jivePackage = hasJiveScripts || Option.isSome(maybeJive) || Option.contains(maybeSchema, "./package.schema.json");

  const maybeDeps = Option.flatMap(Record.get(record, "devDependencies"), Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String)));
  const maybeRuntimeDeps = Option.flatMap(Record.get(record, "dependencies"), Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.String)));
  const allDepNames = [
    ...Object.keys(Option.getOrElse(maybeDeps, () => ({}))),
    ...Object.keys(Option.getOrElse(maybeRuntimeDeps, () => ({}))),
  ];
  const abstracts = [...new Set(allDepNames.filter((name) => name.startsWith("jive-abstract-")))].sort();
  const abstraction = abstracts.length > 0 ? abstracts.join(", ") : jivePackage ? "jive (direct/self)" : "non-jive";
  return { jivePackage, abstraction };
}

async function scanRepo(input: { readonly spec: RepoSpec; readonly workRoot: string; readonly selfRoot: string }): Promise<RepoScanResult> {
  const { spec, workRoot, selfRoot } = input;
  const repoDir = spec.isSelf ? selfRoot : join(workRoot, spec.fullName.replace("/", "__"));
  if (!spec.isSelf) {
    const cloned = runSync({ cmd: ["git", "clone", "--depth", "1", "--quiet", spec.cloneUrl, repoDir], cwd: workRoot });
    if (cloned.exitCode !== 0) {
      return {
        repo: spec.fullName,
        hasPackageJson: false,
        jivePackage: false,
        abstraction: "unknown",
        files: false,
        exportsField: false,
        repository: false,
        findingsCount: 0,
        templateFindings: [],
        details: [],
        status: `clone failed: ${cloned.stderr.trim().slice(0, 120)}`,
      };
    }
  }

  const manifestPath = join(repoDir, "package.json");
  if (!existsSync(manifestPath)) {
    return {
      repo: spec.fullName,
      hasPackageJson: false,
      jivePackage: false,
      abstraction: "none",
      files: false,
      exportsField: false,
      repository: false,
      findingsCount: 0,
      templateFindings: [],
      details: [],
      status: "no package.json",
    };
  }

  const rawText = readFileSync(manifestPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return {
      repo: spec.fullName,
      hasPackageJson: true,
      jivePackage: false,
      abstraction: "unknown",
      files: false,
      exportsField: false,
      repository: false,
      findingsCount: 0,
      templateFindings: [],
      details: [],
      status: `invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const maybeRecord = Schema.decodeUnknownOption(JsonRecord)(parsed);
  if (Option.isNone(maybeRecord)) {
    return {
      repo: spec.fullName,
      hasPackageJson: true,
      jivePackage: false,
      abstraction: "unknown",
      files: false,
      exportsField: false,
      repository: false,
      findingsCount: 0,
      templateFindings: [],
      details: [],
      status: "package.json is not an object",
    };
  }

  const record = maybeRecord.value;
  const { jivePackage, abstraction } = detectAbstraction(record);
  const found = findGeneratedPackageJsonFields(parsed);
  const refusal = await Effect.runPromise(pipe(refuseGeneratedPackageJsonFieldsIn(repoDir), Effect.result, Effect.provide(BunFileSystem.layer)));
  if ((found.length > 0) !== Result.isFailure(refusal)) {
    throw new Error(`Disagreement between findGeneratedPackageJsonFields and refuseGeneratedPackageJsonFieldsIn for ${spec.fullName}`);
  }

  const details: Array<string> = [];
  for (const field of found) {
    const maybeValue = Record.get(record, field);
    details.push(`${field}=${JSON.stringify(Option.getOrElse(maybeValue, () => "<missing>"))}`);
  }

  const templateFindings: Array<string> = [];
  const templateManifest = join(repoDir, "src", "template", "package.json");
  if (existsSync(templateManifest)) {
    try {
      const templateParsed: unknown = JSON.parse(readFileSync(templateManifest, "utf8"));
      for (const field of findGeneratedPackageJsonFields(templateParsed)) {
        templateFindings.push(field);
      }
    } catch {
      templateFindings.push("parse-error");
    }
  }

  return {
    repo: spec.fullName,
    hasPackageJson: true,
    jivePackage,
    abstraction,
    files: found.includes("files"),
    exportsField: found.includes("exports"),
    repository: found.includes("repository"),
    findingsCount: found.length,
    templateFindings,
    details,
    status: "ok",
  };
}

async function main(): Promise<void> {
  const selfRoot = resolve(import.meta.dir, "..");
  const workRoot = "/tmp/manifest-fields-scan";
  mkdirSync(workRoot, { recursive: true });

  const specs = await listPublicActiveRepos();
  process.stdout.write(`Discovered ${specs.length} active public jive-sh repositories to scan.\n`);
  process.stdout.write(`Checked fields: ${GENERATED_PACKAGE_JSON_FIELDS.join(", ")}\n\n`);

  const results: Array<RepoScanResult> = [];
  for (const spec of specs) {
    const result = await scanRepo({ spec, workRoot, selfRoot });
    results.push(result);
    if (result.findingsCount > 0 || result.templateFindings.length > 0 || result.status !== "ok") {
      process.stdout.write(
        `[SCAN] ${result.repo} | jive=${String(result.jivePackage)} | abstract=${result.abstraction} | findings=${result.findingsCount} | status=${result.status}\n`,
      );
      for (const detail of result.details) {
        process.stdout.write(`       root package.json -> ${detail}\n`);
      }
      if (result.templateFindings.length > 0) {
        process.stdout.write(`       src/template/package.json -> ${result.templateFindings.join(", ")}\n`);
      }
    }
  }

  const totalFiles = results.filter((r) => r.files).length;
  const totalExports = results.filter((r) => r.exportsField).length;
  const totalRepository = results.filter((r) => r.repository).length;
  const totalFindings = results.reduce((acc, r) => acc + r.findingsCount, 0);
  const reposWithFindings = results.filter((r) => r.findingsCount > 0).length;

  const lines: Array<string> = [
    "",
    "# Generated Manifest Fields Cross-Repository Scan (Issue #63)",
    "",
    "| Repository | package.json | Jive Pkg | Abstraction | files | exports | repository | Total | src/template | Status |",
    "| --- | :---: | :---: | --- | :---: | :---: | :---: | ---: | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.repo} | ${r.hasPackageJson ? "yes" : "no"} | ${r.jivePackage ? "yes" : "no"} | ${r.abstraction} | ${r.files ? "1" : "0"} | ${r.exportsField ? "1" : "0"} | ${r.repository ? "1" : "0"} | ${r.findingsCount} | ${r.templateFindings.length > 0 ? r.templateFindings.join(", ") : "-"} | ${r.status} |`,
    ),
    `| **Total (${results.length} repos, ${reposWithFindings} with findings)** | | | | **${totalFiles}** | **${totalExports}** | **${totalRepository}** | **${totalFindings}** | | |`,
    "",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

await main();
