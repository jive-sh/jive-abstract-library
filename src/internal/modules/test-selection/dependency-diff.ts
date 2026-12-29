import { Array as Arr, Data, Option, Schema } from "effect";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

/**
 * Pure package metadata fields in `package.json` whose modification cannot alter runtime code,
 * type-checking, dependency resolution, or test behavior. Changes limited to these fields mark
 * zero files dirty.
 */
export const PACKAGE_JSON_METADATA_FIELDS: ReadonlySet<string> = new Set([
  "version",
  "description",
  "keywords",
  "homepage",
  "bugs",
  "repository",
  "author",
  "contributors",
  "license",
  "funding",
  "private",
  "publishConfig",
]);

/** Dependency sections in `package.json` whose changed keys map to dirty package names. */
export const PACKAGE_JSON_DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const;

const PACKAGE_JSON_DEPENDENCY_FIELD_SET: ReadonlySet<string> = new Set(PACKAGE_JSON_DEPENDENCY_FIELDS);

/**
 * Packages that act as compilers, runtimes, global ambient type providers, test runners, bundlers,
 * or linters/formatters rather than explicitly imported libraries. Upgrading any of these can alter
 * every file's compilation or execution without an explicit `import`, so they safely trigger all tests.
 */
export const GLOBAL_TOOLCHAIN_PACKAGES: ReadonlySet<string> = new Set([
  "typescript",
  "bun",
  "bun-types",
  "@types/bun",
  "@types/node",
  "esbuild",
  "vite",
  "vitest",
  "jest",
  "ts-jest",
  "tsx",
  "ts-node",
  "babel-jest",
  "@babel/core",
  "swc",
  "@swc/core",
  "eslint",
  "oxlint",
  "biome",
  "@biomejs/biome",
  "prettier",
]);

/** Jive abstracts supply build/audit hooks, schemas and shared tsconfigs across a package. */
const JIVE_ABSTRACT_PACKAGE = /^(?:@jive-sh\/)?jive-abstract-/;

/** Top-level fields in `bun.lock` whose changes are analyzed structurally; any other change falls back to all tests. */
const LOCKFILE_ANALYZED_TOP_FIELDS: ReadonlySet<string> = new Set(["workspaces", "packages"]);

/** Workspace entry fields in `bun.lock` that carry only package metadata (no dependency graph impact). */
const LOCKFILE_WORKSPACE_METADATA_FIELDS: ReadonlySet<string> = new Set(["name", "version"]);

/** Workspace entry dependency maps in `bun.lock`. */
const LOCKFILE_WORKSPACE_DEPENDENCY_FIELDS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "optionalPeers",
]);

/** Package metadata dependency maps inside a `bun.lock` `packages` tuple. */
const LOCKFILE_PACKAGE_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/** Result of structurally diffing a `package.json` or `bun.lock` file between base and current commits. */
export type DependencyDiffResult = Data.TaggedEnum<{
  /** Only metadata or formatting changed — marks zero files and zero packages dirty. */
  NoImpact: { readonly reason: string };
  /** Only dependency specs or resolved dependency entries changed — marks files importing these packages dirty. */
  PackagesChanged: { readonly packages: ReadonlyArray<string>; readonly reason: string };
  /** A global/build-affecting field changed or a file was missing/unparseable — safely fall back to every test. */
  FallbackAll: { readonly reason: string };
}>;
export const DependencyDiffResult = Data.taggedEnum<DependencyDiffResult>();

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const UnknownArray = Schema.Array(Schema.Unknown);
const StringArray = Schema.Array(Schema.String);
const JsonRecord = Schema.fromJsonString(UnknownRecord);

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return Option.exists(Option.fromNullishOr(value), (nonNull) => !Array.isArray(nonNull) && Schema.is(UnknownRecord)(nonNull));
}

/** Structural JSON value equality without relying on reference identity or key order. */
export function jsonDeepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Schema.is(UnknownArray)(left) && Schema.is(UnknownArray)(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) =>
      jsonDeepEqual(
        item,
        Option.getOrElse(Arr.get(right, index), () => Option.none()),
      ),
    );
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && jsonDeepEqual(left[key], right[key]));
  }
  return false;
}

/**
 * Normalizes a module specifier to its bare npm package name, or `None` for relative paths, absolute paths,
 * Node subpath imports (`#...`), protocol specifiers (`node:`, `bun:`, etc.), or non-scoped `@/...` aliases.
 *
 * Examples:
 *   `"effect"` -> `Some("effect")`
 *   `"effect/Schema"` -> `Some("effect")`
 *   `"@jive-sh/server-client/foo"` -> `Some("@jive-sh/server-client")`
 *   `"./local"` -> `None`
 *   `"node:fs"` -> `None`
 *   `"@/b"` -> `None`
 */
export function barePackageName(specifier: string): Option.Option<string> {
  if (specifier.length === 0 || specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#")) {
    return Option.none();
  }
  const slashIndex = specifier.indexOf("/");
  const colonIndex = specifier.indexOf(":");
  if (colonIndex !== -1 && (slashIndex === -1 || colonIndex < slashIndex)) {
    return Option.none();
  }
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    const maybeScope = Arr.get(parts, 0);
    const maybeName = Arr.get(parts, 1);
    if (Option.isNone(maybeScope) || Option.isNone(maybeName)) return Option.none();
    if (maybeScope.value.length <= 1 || maybeName.value.length === 0) return Option.none();
    return Option.some(`${maybeScope.value}/${maybeName.value}`);
  }
  return Option.some(slashIndex === -1 ? specifier : specifier.slice(0, slashIndex));
}

/**
 * Maps a changed package name to the package names whose importers should be marked dirty.
 * For DefinitelyTyped packages (`@types/foo`, `@types/scope__foo`), includes both the `@types/*` package
 * itself and its corresponding runtime package (`foo`, `@scope/foo`).
 */
export function expandTypePackageNames(packageName: string): ReadonlyArray<string> {
  if (!packageName.startsWith("@types/")) return [packageName];
  const suffix = packageName.slice("@types/".length);
  if (suffix.length === 0) return [packageName];
  const doubleUnderscore = suffix.indexOf("__");
  if (doubleUnderscore > 0 && doubleUnderscore < suffix.length - 2) {
    const scope = suffix.slice(0, doubleUnderscore);
    const name = suffix.slice(doubleUnderscore + 2);
    return [packageName, `@${scope}/${name}`];
  }
  return [packageName, suffix];
}

/** Whether upgrading `packageName` can affect compilation, types, or test execution globally without an explicit import. */
export function isGlobalToolchainPackage(packageName: string, extraGlobals: ReadonlySet<string>): boolean {
  return GLOBAL_TOOLCHAIN_PACKAGES.has(packageName) || extraGlobals.has(packageName) || JIVE_ABSTRACT_PACKAGE.test(packageName);
}

/** Parses `text` as a JSON object, returning `None` on invalid JSON or non-object top-level values. */
function parseJsonObject(text: string): Option.Option<Readonly<Record<string, unknown>>> {
  return Schema.decodeUnknownOption(JsonRecord)(text);
}

function parseJsoncValue(text: string, errors: ParseError[]): unknown {
  return parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
}

/** Parses `text` as a JSONC object (allowing comments and trailing commas), returning `None` on syntax error or non-object. */
function parseJsoncObject(text: string): Option.Option<Readonly<Record<string, unknown>>> {
  const errors: ParseError[] = [];
  const parsed = parseJsoncValue(text, errors);
  if (errors.length > 0) return Option.none();
  return isPlainRecord(parsed) ? Option.some(parsed) : Option.none();
}

/**
 * Structurally diffs a `package.json` between base and current commits.
 * - Pure metadata changes (`version`, `description`, `keywords`, etc.) -> `NoImpact` (0 files dirty).
 * - Dependency section changes (`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`) -> `PackagesChanged`.
 * - Any global/build-affecting or unknown field, missing file, or unparseable JSON -> `FallbackAll` with explicit reason.
 */
export function diffPackageJson(input: {
  readonly path: string;
  readonly maybeBaseText: Option.Option<string>;
  readonly maybeCurrentText: Option.Option<string>;
}): DependencyDiffResult {
  const { path, maybeBaseText, maybeCurrentText } = input;
  if (Option.isNone(maybeBaseText)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} was added (no base ${path} to diff)` });
  }
  if (Option.isNone(maybeCurrentText)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} was removed` });
  }
  const maybeBase = parseJsonObject(maybeBaseText.value);
  if (Option.isNone(maybeBase)) {
    return DependencyDiffResult.FallbackAll({ reason: `base ${path} could not be parsed as a JSON object` });
  }
  const maybeCurrent = parseJsonObject(maybeCurrentText.value);
  if (Option.isNone(maybeCurrent)) {
    return DependencyDiffResult.FallbackAll({ reason: `current ${path} could not be parsed as a JSON object` });
  }

  const base = maybeBase.value;
  const current = maybeCurrent.value;
  const allKeys = [...new Set([...Object.keys(base), ...Object.keys(current)])].sort();

  const changedGlobalFields: Array<string> = [];
  const changedMetadataFields: Array<string> = [];
  const changedPackages = new Set<string>();

  for (const key of allKeys) {
    const inBase = Object.prototype.hasOwnProperty.call(base, key);
    const inCurrent = Object.prototype.hasOwnProperty.call(current, key);
    const baseVal = inBase ? base[key] : Option.none();
    const currentVal = inCurrent ? current[key] : Option.none();
    if (inBase === inCurrent && jsonDeepEqual(baseVal, currentVal)) continue;

    if (PACKAGE_JSON_METADATA_FIELDS.has(key)) {
      changedMetadataFields.push(key);
      continue;
    }

    if (PACKAGE_JSON_DEPENDENCY_FIELD_SET.has(key)) {
      const baseDeps = inBase ? base[key] : {};
      const currentDeps = inCurrent ? current[key] : {};
      if (!isPlainRecord(baseDeps) || !isPlainRecord(currentDeps)) {
        changedGlobalFields.push(key);
        continue;
      }
      const depNames = new Set([...Object.keys(baseDeps), ...Object.keys(currentDeps)]);
      for (const depName of depNames) {
        const depInBase = Object.prototype.hasOwnProperty.call(baseDeps, depName);
        const depInCurrent = Object.prototype.hasOwnProperty.call(currentDeps, depName);
        if (depInBase !== depInCurrent || !jsonDeepEqual(baseDeps[depName], currentDeps[depName])) {
          changedPackages.add(depName);
        }
      }
      continue;
    }

    changedGlobalFields.push(key);
  }

  if (changedGlobalFields.length > 0) {
    return DependencyDiffResult.FallbackAll({
      reason: `${path} changed global field(s): ${changedGlobalFields.join(", ")}`,
    });
  }

  const packages = [...changedPackages].sort();
  if (packages.length > 0) {
    return DependencyDiffResult.PackagesChanged({
      packages,
      reason: `${path} changed dependency spec(s): ${packages.join(", ")}`,
    });
  }

  if (changedMetadataFields.length > 0) {
    return DependencyDiffResult.NoImpact({
      reason: `${path} changed only metadata field(s): ${changedMetadataFields.join(", ")}`,
    });
  }

  return DependencyDiffResult.NoImpact({
    reason: `${path} had no semantic JSON changes`,
  });
}

/** Splits a Bun lockfile `packages` key (such as `"@scope/a/@other/b"` or `"a/b"`) into npm package-name segments. */
function splitLockfilePackageKey(key: string): ReadonlyArray<string> {
  const parts = key.split("/");
  const segments: Array<string> = [];
  let index = 0;
  while (index < parts.length) {
    const maybePart = Arr.get(parts, index);
    if (Option.isNone(maybePart)) break;
    const part = maybePart.value;
    if (part.startsWith("@")) {
      const maybeNext = Arr.get(parts, index + 1);
      if (Option.isSome(maybeNext)) {
        segments.push(`${part}/${maybeNext.value}`);
        index += 2;
        continue;
      }
    }
    segments.push(part);
    index += 1;
  }
  return segments;
}

/** Resolves a dependency `depName` declared by `parentKey` against Bun's hoisted/nested `packages` map. */
function resolveLockfilePackageKey(input: {
  readonly parentKey: string;
  readonly depName: string;
  readonly packages: Readonly<Record<string, unknown>>;
}): Option.Option<string> {
  const segments = splitLockfilePackageKey(input.parentKey);
  for (let len = segments.length; len >= 1; len -= 1) {
    const candidate = `${segments.slice(0, len).join("/")}/${input.depName}`;
    if (Object.prototype.hasOwnProperty.call(input.packages, candidate)) {
      return Option.some(candidate);
    }
  }
  if (Object.prototype.hasOwnProperty.call(input.packages, input.depName)) {
    return Option.some(input.depName);
  }
  return Option.none();
}

/** Extracts all dependency names declared by a single `bun.lock` `packages[key]` tuple. */
function extractLockfilePackageDeps(entry: unknown): ReadonlyArray<string> {
  if (!Schema.is(UnknownArray)(entry)) return [];
  const deps = new Set<string>();
  for (const element of entry) {
    if (!isPlainRecord(element)) continue;
    for (const field of LOCKFILE_PACKAGE_DEPENDENCY_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(element, field)) continue;
      const map = element[field];
      if (!isPlainRecord(map)) continue;
      for (const depName of Object.keys(map)) deps.add(depName);
    }
  }
  return [...deps];
}

/** Extracts direct dependency names declared by a `bun.lock` `workspaces[wsPath]` entry. */
function extractWorkspaceDirectDeps(wsEntry: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
  const deps = new Set<string>();
  for (const field of LOCKFILE_WORKSPACE_DEPENDENCY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(wsEntry, field)) continue;
    const map = wsEntry[field];
    if (isPlainRecord(map)) {
      for (const depName of Object.keys(map)) deps.add(depName);
    }
  }
  return [...deps];
}

interface LockfileGraph {
  /** Reverse dependency edges: resolved package key -> set of parent package keys that depend on it. */
  readonly reverseEdges: Map<string, Set<string>>;
  /** Resolved package key -> set of direct workspace dependency names that map to that key. */
  readonly directDepByKey: Map<string, Set<string>>;
}

function addToMapSet(map: Map<string, Set<string>>, key: string, value: string): void {
  Option.match(Option.fromUndefinedOr(map.get(key)), {
    onNone: () => {
      map.set(key, new Set([value]));
    },
    onSome: (existing) => {
      existing.add(value);
    },
  });
}

function indexLockfileGraph(input: {
  readonly graph: LockfileGraph;
  readonly workspaces: Readonly<Record<string, unknown>>;
  readonly packages: Readonly<Record<string, unknown>>;
}): void {
  const { graph, workspaces, packages } = input;

  for (const [pkgKey, entry] of Object.entries(packages)) {
    const segments = splitLockfilePackageKey(pkgKey);
    if (segments.length > 1) {
      const parentKey = segments.slice(0, segments.length - 1).join("/");
      if (Object.prototype.hasOwnProperty.call(packages, parentKey)) {
        addToMapSet(graph.reverseEdges, pkgKey, parentKey);
      }
    }
    for (const depName of extractLockfilePackageDeps(entry)) {
      const maybeResolved = resolveLockfilePackageKey({ parentKey: pkgKey, depName, packages });
      if (Option.isSome(maybeResolved) && maybeResolved.value !== pkgKey) {
        addToMapSet(graph.reverseEdges, maybeResolved.value, pkgKey);
      }
    }
  }

  for (const [wsPath, wsValue] of Object.entries(workspaces)) {
    if (!isPlainRecord(wsValue)) continue;
    const maybeWsName =
      Object.prototype.hasOwnProperty.call(wsValue, "name") && typeof wsValue["name"] === "string" ? Option.some(wsValue["name"]) : Option.none<string>();
    const maybeWsPkgKey = Option.filter(maybeWsName, (wsName) => Object.prototype.hasOwnProperty.call(packages, wsName));

    for (const depName of extractWorkspaceDirectDeps(wsValue)) {
      // A workspace's direct dependency resolves either nested under the workspace path/name or hoisted at top level.
      const candidates = [
        ...(wsPath.length > 0 ? [`${wsPath}/${depName}`] : []),
        ...(Option.isSome(maybeWsName) ? [`${maybeWsName.value}/${depName}`] : []),
        depName,
      ];
      const maybeKey = Arr.findFirst(candidates, (candidate) => Object.prototype.hasOwnProperty.call(packages, candidate));
      if (Option.isSome(maybeKey)) {
        addToMapSet(graph.directDepByKey, maybeKey.value, depName);
        if (Option.isSome(maybeWsPkgKey) && maybeWsPkgKey.value !== maybeKey.value) {
          addToMapSet(graph.reverseEdges, maybeKey.value, maybeWsPkgKey.value);
        }
      }
    }
  }
}

/**
 * Structurally diffs a Bun JSONC lockfile (`bun.lock`) between base and current commits, tracing any
 * added, removed, or modified transitive package entries back through the lockfile's dependency graph
 * to the direct workspace dependencies that depend on them.
 */
export function diffBunLock(input: {
  readonly path: string;
  readonly maybeBaseText: Option.Option<string>;
  readonly maybeCurrentText: Option.Option<string>;
}): DependencyDiffResult {
  const { path, maybeBaseText, maybeCurrentText } = input;
  if (Option.isNone(maybeBaseText)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} was added (no base ${path} to diff)` });
  }
  if (Option.isNone(maybeCurrentText)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} was removed` });
  }
  const maybeBase = parseJsoncObject(maybeBaseText.value);
  if (Option.isNone(maybeBase)) {
    return DependencyDiffResult.FallbackAll({ reason: `base ${path} could not be parsed as JSONC` });
  }
  const maybeCurrent = parseJsoncObject(maybeCurrentText.value);
  if (Option.isNone(maybeCurrent)) {
    return DependencyDiffResult.FallbackAll({ reason: `current ${path} could not be parsed as JSONC` });
  }

  const base = maybeBase.value;
  const current = maybeCurrent.value;

  const changedTopFields: Array<string> = [];
  for (const key of new Set([...Object.keys(base), ...Object.keys(current)])) {
    if (LOCKFILE_ANALYZED_TOP_FIELDS.has(key)) continue;
    const inBase = Object.prototype.hasOwnProperty.call(base, key);
    const inCurrent = Object.prototype.hasOwnProperty.call(current, key);
    if (inBase !== inCurrent || !jsonDeepEqual(base[key], current[key])) {
      changedTopFields.push(key);
    }
  }
  if (changedTopFields.length > 0) {
    return DependencyDiffResult.FallbackAll({
      reason: `${path} changed global lockfile field(s): ${changedTopFields.sort().join(", ")}`,
    });
  }

  const baseWorkspaces = Object.prototype.hasOwnProperty.call(base, "workspaces") ? base["workspaces"] : Option.none();
  const currentWorkspaces = Object.prototype.hasOwnProperty.call(current, "workspaces") ? current["workspaces"] : Option.none();
  const basePackages = Object.prototype.hasOwnProperty.call(base, "packages") ? base["packages"] : {};
  const currentPackages = Object.prototype.hasOwnProperty.call(current, "packages") ? current["packages"] : {};

  if (!isPlainRecord(baseWorkspaces) || !isPlainRecord(currentWorkspaces)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} is missing a valid "workspaces" section` });
  }
  if (!isPlainRecord(basePackages) || !isPlainRecord(currentPackages)) {
    return DependencyDiffResult.FallbackAll({ reason: `${path} is missing a valid "packages" section` });
  }

  const changedDirectDeps = new Set<string>();
  const changedWsMetadata: Array<string> = [];

  const allWsPaths = new Set([...Object.keys(baseWorkspaces), ...Object.keys(currentWorkspaces)]);
  for (const wsPath of allWsPaths) {
    const inBase = Object.prototype.hasOwnProperty.call(baseWorkspaces, wsPath);
    const inCurrent = Object.prototype.hasOwnProperty.call(currentWorkspaces, wsPath);
    if (inBase !== inCurrent) {
      return DependencyDiffResult.FallbackAll({
        reason: `${path} added or removed workspace "${wsPath}"`,
      });
    }
    const baseWs = baseWorkspaces[wsPath];
    const currentWs = currentWorkspaces[wsPath];
    if (!isPlainRecord(baseWs) || !isPlainRecord(currentWs)) {
      return DependencyDiffResult.FallbackAll({
        reason: `${path} workspace "${wsPath}" is not an object`,
      });
    }
    for (const field of new Set([...Object.keys(baseWs), ...Object.keys(currentWs)])) {
      const fInBase = Object.prototype.hasOwnProperty.call(baseWs, field);
      const fInCurrent = Object.prototype.hasOwnProperty.call(currentWs, field);
      if (fInBase === fInCurrent && jsonDeepEqual(baseWs[field], currentWs[field])) continue;

      if (LOCKFILE_WORKSPACE_METADATA_FIELDS.has(field)) {
        changedWsMetadata.push(field);
        continue;
      }
      if (LOCKFILE_WORKSPACE_DEPENDENCY_FIELDS.has(field)) {
        const baseMap = fInBase ? baseWs[field] : {};
        const currentMap = fInCurrent ? currentWs[field] : {};
        if (Schema.is(StringArray)(baseMap) && Schema.is(StringArray)(currentMap)) {
          // optionalPeers can be an array of strings
          for (const item of [...baseMap, ...currentMap]) {
            if (baseMap.includes(item) !== currentMap.includes(item)) {
              changedDirectDeps.add(item);
            }
          }
          continue;
        }
        if (!isPlainRecord(baseMap) || !isPlainRecord(currentMap)) {
          return DependencyDiffResult.FallbackAll({
            reason: `${path} workspace "${wsPath}" field "${field}" has an unsupported shape`,
          });
        }
        for (const depName of new Set([...Object.keys(baseMap), ...Object.keys(currentMap)])) {
          const dInBase = Object.prototype.hasOwnProperty.call(baseMap, depName);
          const dInCurrent = Object.prototype.hasOwnProperty.call(currentMap, depName);
          if (dInBase !== dInCurrent || !jsonDeepEqual(baseMap[depName], currentMap[depName])) {
            changedDirectDeps.add(depName);
          }
        }
        continue;
      }
      return DependencyDiffResult.FallbackAll({
        reason: `${path} workspace "${wsPath}" changed structural field "${field}"`,
      });
    }
  }

  const changedPkgKeys: Array<string> = [];
  for (const pkgKey of new Set([...Object.keys(basePackages), ...Object.keys(currentPackages)])) {
    const inBase = Object.prototype.hasOwnProperty.call(basePackages, pkgKey);
    const inCurrent = Object.prototype.hasOwnProperty.call(currentPackages, pkgKey);
    if (inBase !== inCurrent || !jsonDeepEqual(basePackages[pkgKey], currentPackages[pkgKey])) {
      changedPkgKeys.push(pkgKey);
    }
  }

  if (changedPkgKeys.length > 0) {
    const graph: LockfileGraph = { reverseEdges: new Map(), directDepByKey: new Map() };
    indexLockfileGraph({ graph, workspaces: baseWorkspaces, packages: basePackages });
    indexLockfileGraph({ graph, workspaces: currentWorkspaces, packages: currentPackages });

    const visited = new Set<string>(changedPkgKeys);
    for (const pkgKey of visited) {
      const maybeDirect = Option.fromUndefinedOr(graph.directDepByKey.get(pkgKey));
      if (Option.isSome(maybeDirect)) {
        for (const directName of maybeDirect.value) changedDirectDeps.add(directName);
      }
      const maybeParents = Option.fromUndefinedOr(graph.reverseEdges.get(pkgKey));
      if (Option.isSome(maybeParents)) {
        for (const parentKey of maybeParents.value) visited.add(parentKey);
      }
    }

    // If a changed package key is not reachable from any declared workspace dependency, include its
    // bare package name as a safety net so any direct import of it is still marked dirty.
    for (const pkgKey of changedPkgKeys) {
      const segments = splitLockfilePackageKey(pkgKey);
      const maybeLast = Arr.last(segments);
      const reachedDirect = reachesAnyDirectDep({ startKey: pkgKey, graph });
      if (!reachedDirect && Option.isSome(maybeLast)) {
        changedDirectDeps.add(maybeLast.value);
      }
    }
  }

  const packages = [...changedDirectDeps].sort();
  if (packages.length > 0) {
    return DependencyDiffResult.PackagesChanged({
      packages,
      reason: `${path} changed resolved dependencies affecting direct package(s): ${packages.join(", ")}`,
    });
  }

  if (changedWsMetadata.length > 0) {
    return DependencyDiffResult.NoImpact({
      reason: `${path} changed only workspace metadata field(s): ${[...new Set(changedWsMetadata)].sort().join(", ")}`,
    });
  }

  return DependencyDiffResult.NoImpact({
    reason: `${path} had no semantic lockfile changes`,
  });
}

function reachesAnyDirectDep(input: { readonly startKey: string; readonly graph: LockfileGraph }): boolean {
  const visited = new Set<string>([input.startKey]);
  for (const key of visited) {
    if (input.graph.directDepByKey.has(key)) return true;
    const maybeParents = Option.fromUndefinedOr(input.graph.reverseEdges.get(key));
    if (Option.isSome(maybeParents)) {
      for (const parentKey of maybeParents.value) visited.add(parentKey);
    }
  }
  return false;
}
