import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { relative, resolve, sep } from "node:path";
import * as ts from "typescript";
import {
  MULTI_CALL_BINARY,
  OUTDIR,
  PACKAGE_JSON_FILE,
  POSTINSTALL_SCRIPT,
  SOURCE_DIR,
  WINDOWS_EXECUTABLE_SUFFIX,
} from "../../common/constants";
import { ifPresent } from "../../common/if-present";
import { jsonFileText } from "../../common/json";
import { TSCONFIG_FILE } from "../../common/typescript";
import type { CopyEntry } from "../../public/copy";
import type { PackageJson } from "../../public/manifest";
import { PACKAGE_JSON_METADATA_FIELDS } from "../test-selection/dependency-diff";
import { BASE_PACKAGE_DIR, type Platform } from "./interface";

/** Stored directly under `dist/` (never inside `dist/base` or `dist/<platform>`, so never packed or published). */
export const BUILD_MANIFEST_FILE = ".jive-build-manifest.json";

const TEST_FILE = /\.test\.(?:[cm]?[jt]s|[jt]sx)(?:\.map)?$/;
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const BUN_LOCK_FILE = "bun.lock";

export const BuildManifestSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  compileHash: Schema.String,
  packageHash: Schema.String,
  completionCommands: Schema.Array(Schema.String),
  copiedPaths: Schema.Array(Schema.String),
  platforms: Schema.Array(Schema.String),
  hasSourceEntrypoint: Schema.Boolean,
});
export type BuildManifest = Schema.Schema.Type<typeof BuildManifestSchema>;

export interface BuildFingerprint {
  readonly compileHash: string;
  readonly packageHash: string;
}

const BuildManifestJson = Schema.fromJsonString(BuildManifestSchema);

function binaryName(platform: Platform): string {
  return platform.os === "win32" ? `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}` : MULTI_CALL_BINARY;
}

/** Collects every file under `dir` recursively, sorted by `/`-separated path relative to `baseDir`. */
function* collectFilesSorted(input: {
  readonly baseDir: string;
  readonly dir: string;
  readonly excludeTests: boolean;
}): EffectGen<ReadonlyArray<{ readonly relPath: string; readonly absPath: string }>, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* pipe(
    fs.exists(input.dir),
    Effect.mapError((e) => e.message),
  );
  if (!exists) return [];

  const found: Array<{ readonly relPath: string; readonly absPath: string }> = [];
  const walk = function* (currentDir: string): EffectGen<void, string, FileSystem.FileSystem> {
    const entries = (yield* pipe(
      fs.readDirectory(currentDir),
      Effect.mapError((e) => e.message),
    )).toSorted();
    for (const entry of entries) {
      const absPath = resolve(currentDir, entry);
      const stat = yield* pipe(
        fs.stat(absPath),
        Effect.mapError((e) => e.message),
      );
      if (stat.type === "Directory") {
        yield* walk(absPath);
      } else if (!input.excludeTests || !TEST_FILE.test(entry)) {
        const relPath = relative(input.baseDir, absPath).split(sep).join("/");
        found.push({ relPath, absPath });
      }
    }
  };
  yield* walk(input.dir);
  return found.toSorted((a, b) => a.relPath.localeCompare(b.relPath));
}

/** Checks via TypeScript AST whether a module imports, exports from, or requires `package.json`. */
function moduleImportsPackageJson(fileName: string, text: string): boolean {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest);
  let found = false;
  const isPackageJsonSpecifier = (specifier: string): boolean => specifier === PACKAGE_JSON_FILE || specifier.endsWith(`/${PACKAGE_JSON_FILE}`);

  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const maybeSpecifier = Option.filter(Option.fromUndefinedOr(node.moduleSpecifier), ts.isStringLiteral);
      if (Option.exists(maybeSpecifier, ({ text: spec }) => isPackageJsonSpecifier(spec))) {
        found = true;
        return;
      }
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression) && isPackageJsonSpecifier(node.expression.text)) {
      found = true;
      return;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const maybeArg = Option.fromUndefinedOr(node.arguments[0]);
      if (Option.exists(maybeArg, (arg) => ts.isStringLiteralLike(arg) && isPackageJsonSpecifier(arg.text))) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const JsonRecord = Schema.fromJsonString(UnknownRecord);

/** Produces a canonical JSON string of `package.json` with pure metadata fields removed when not imported by source. */
function canonicalBuildManifestJson(packageJson: PackageJson, includeMetadata: boolean): string {
  const raw = JSON.stringify(packageJson);
  if (includeMetadata) return raw;
  const maybeRecord = Schema.decodeUnknownOption(JsonRecord)(raw);
  if (Option.isNone(maybeRecord)) return raw;
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(maybeRecord.value)) {
    if (!PACKAGE_JSON_METADATA_FIELDS.has(key)) filtered[key] = value;
  }
  return JSON.stringify(filtered);
}

/**
 * Computes two deterministic SHA-256 fingerprints for a build:
 * - `compileHash`: changes whenever emitted JS or compiled platform binaries could change.
 *   If no non-test `src/` file imports `package.json`, pure metadata bumps (e.g. `version`) leave `compileHash` unchanged.
 * - `packageHash`: covers `compileHash` plus all manifest metadata, repository URL, and `jive.library.copy` file contents.
 */
export function* computeBuildFingerprint(input: {
  readonly rootDir: string;
  readonly packageJson: PackageJson;
  readonly repositoryUrl: Option.Option<string>;
  readonly copyEntries: ReadonlyArray<CopyEntry>;
  readonly commandNames: ReadonlyArray<string>;
  readonly daemons: ReadonlyArray<string>;
  readonly hasSourceEntrypoint: boolean;
  readonly platforms: ReadonlyArray<Platform>;
  readonly localOnly: boolean;
}): EffectGen<BuildFingerprint, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const sourceDir = resolve(input.rootDir, SOURCE_DIR);
  const sourceFiles = yield* collectFilesSorted({ baseDir: input.rootDir, dir: sourceDir, excludeTests: true });

  const compileHasher = new Bun.CryptoHasher("sha256");
  compileHasher.update("jive-build-v1\0");
  compileHasher.update(`bun:${Bun.version}\0`);
  compileHasher.update(`host:${process.platform}-${process.arch}\0`);
  compileHasher.update(`localOnly:${String(input.localOnly)}\0`);
  compileHasher.update(`hasSourceEntrypoint:${String(input.hasSourceEntrypoint)}\0`);
  compileHasher.update(`platforms:${input.platforms.map((p) => p.id).join(",")}\0`);
  compileHasher.update(`commands:${input.commandNames.join(",")}\0`);
  compileHasher.update(`daemons:${input.daemons.join(",")}\0`);

  let importsPackageJson = false;
  for (const { relPath, absPath } of sourceFiles) {
    const bytes = yield* pipe(
      fs.readFile(absPath),
      Effect.mapError((e) => e.message),
    );
    compileHasher.update(`src:${relPath}\0`);
    compileHasher.update(bytes);
    compileHasher.update("\0");
    if (!importsPackageJson && MODULE_FILE.test(relPath)) {
      const text = new TextDecoder().decode(bytes);
      if (moduleImportsPackageJson(absPath, text)) importsPackageJson = true;
    }
  }

  for (const configFile of [TSCONFIG_FILE, BUN_LOCK_FILE]) {
    const maybeBytes = yield* pipe(
      ifPresent(fs.readFile(resolve(input.rootDir, configFile))),
      Effect.mapError((e) => e.message),
    );
    compileHasher.update(`cfg:${configFile}:${Option.isSome(maybeBytes) ? "present" : "absent"}\0`);
    if (Option.isSome(maybeBytes)) {
      compileHasher.update(maybeBytes.value);
      compileHasher.update("\0");
    }
  }

  compileHasher.update(`manifest:${canonicalBuildManifestJson(input.packageJson, importsPackageJson)}\0`);
  const compileHash = compileHasher.digest("hex");

  const packageHasher = new Bun.CryptoHasher("sha256");
  packageHasher.update(`compile:${compileHash}\0`);
  packageHasher.update(`fullManifest:${JSON.stringify(input.packageJson)}\0`);
  packageHasher.update(`repo:${Option.getOrElse(input.repositoryUrl, () => "")}\0`);

  for (const entry of [...input.copyEntries].toSorted((a, b) => a.path.localeCompare(b.path))) {
    packageHasher.update(`copyEntry:${entry.kind}:${entry.path}\0`);
    const absEntry = resolve(input.rootDir, entry.path);
    if (entry.kind === "folder") {
      const files = yield* collectFilesSorted({ baseDir: input.rootDir, dir: absEntry, excludeTests: false });
      for (const { relPath, absPath } of files) {
        const bytes = yield* pipe(
          fs.readFile(absPath),
          Effect.mapError((e) => e.message),
        );
        packageHasher.update(`copyFile:${relPath}\0`);
        packageHasher.update(bytes);
        packageHasher.update("\0");
      }
    } else {
      const bytes = yield* pipe(
        fs.readFile(absEntry),
        Effect.mapError((e) => e.message),
      );
      packageHasher.update(bytes);
      packageHasher.update("\0");
    }
  }

  return { compileHash, packageHash: packageHasher.digest("hex") };
}

/** Reads `dist/.jive-build-manifest.json` if present and valid; returns `None` if missing or corrupted. */
export function* readBuildManifest(outDir: string): EffectGen<Option.Option<BuildManifest>, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const maybeText = yield* pipe(
    ifPresent(fs.readFileString(resolve(outDir, BUILD_MANIFEST_FILE))),
    Effect.mapError((e) => e.message),
  );
  return Option.flatMap(maybeText, (text) => Schema.decodeUnknownOption(BuildManifestJson)(text));
}

export function* writeBuildManifest(outDir: string, manifest: BuildManifest): EffectGen<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  yield* pipe(
    fs.writeFileString(resolve(outDir, BUILD_MANIFEST_FILE), jsonFileText(manifest)),
    Effect.mapError((e) => e.message),
  );
}

/** Verifies every compiled artifact referenced by a cached build still exists on disk under `dist/`. */
export function* compiledArtifactsPresent(input: {
  readonly outDir: string;
  readonly hasSourceEntrypoint: boolean;
  readonly hasCommands: boolean;
  readonly platforms: ReadonlyArray<Platform>;
}): EffectGen<boolean, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const requiredPaths: Array<string> = [resolve(input.outDir, BASE_PACKAGE_DIR, PACKAGE_JSON_FILE)];
  if (input.hasSourceEntrypoint) {
    requiredPaths.push(resolve(input.outDir, BASE_PACKAGE_DIR, OUTDIR, "index.js"));
    requiredPaths.push(resolve(input.outDir, BASE_PACKAGE_DIR, SOURCE_DIR, "index.ts"));
  }
  if (input.hasCommands) {
    requiredPaths.push(resolve(input.outDir, BASE_PACKAGE_DIR, POSTINSTALL_SCRIPT));
  }
  for (const platform of input.platforms) {
    requiredPaths.push(resolve(input.outDir, platform.id, PACKAGE_JSON_FILE));
    requiredPaths.push(resolve(input.outDir, platform.id, binaryName(platform)));
  }
  for (const path of requiredPaths) {
    const present = yield* pipe(
      fs.exists(path),
      Effect.mapError((e) => e.message),
    );
    if (!present) return false;
  }
  return true;
}
