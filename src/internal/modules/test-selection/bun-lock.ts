import { Array as Arr, Option, Predicate, Schema } from "effect";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

/*
 * Reading Bun's text lockfile, bun.lock: JSONC whose `packages` object has one entry per installed copy of a package, keyed
 * by the path it is installed at (`effect`, or `some-package/effect` for a copy nested under `some-package`), and whose
 * `workspaces` object has one entry per package of the repository, keyed by its folder ("" for the root), with the
 * dependencies it declares. Test selection owns it, since it read bun.lock first: it diffs two of them (dependency-diff.ts).
 * The audit checks the copies one holds with it too (commands/cicd/single-copy-packages.ts).
 */

const UnknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const UnknownArray = Schema.Array(Schema.Unknown);

const isPlainRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Option.exists(Option.fromNullishOr(value), (nonNull) => !Array.isArray(nonNull) && Schema.is(UnknownRecord)(nonNull));

/** The two parts of a bun.lock the library reads. */
export interface BunLock {
  readonly workspaces: Readonly<Record<string, unknown>>;
  readonly packages: Readonly<Record<string, unknown>>;
}

/** Parses a bun.lock, or none when it isn't JSONC, or its `workspaces` or `packages` isn't an object. Either may be missing. */
export function parseBunLock(text: string): Option.Option<BunLock> {
  const errors: Array<ParseError> = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !isPlainRecord(parsed)) return Option.none();
  const part = (key: string): Option.Option<Readonly<Record<string, unknown>>> => {
    if (!Object.hasOwn(parsed, key)) return Option.some({});
    const value = parsed[key];
    return isPlainRecord(value) ? Option.some(value) : Option.none();
  };
  return Option.all({ workspaces: part("workspaces"), packages: part("packages") });
}

/** Splits a Bun lockfile `packages` key (such as `"@scope/a/@other/b"` or `"a/b"`) into npm package-name segments. */
export function splitLockfilePackageKey(key: string): ReadonlyArray<string> {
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
export function resolveLockfilePackageKey(input: {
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

/** Package metadata dependency maps inside a `bun.lock` `packages` tuple. */
const LOCKFILE_PACKAGE_DEPENDENCY_FIELDS = ["dependencies", "optionalDependencies", "peerDependencies"] as const;

/** Extracts all dependency names declared by a single `bun.lock` `packages[key]` tuple. */
export function extractLockfilePackageDeps(entry: unknown): ReadonlyArray<string> {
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

/** Workspace entry dependency maps in `bun.lock`. */
export const LOCKFILE_WORKSPACE_DEPENDENCY_FIELDS: ReadonlySet<string> = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "optionalPeers",
]);

/** Extracts direct dependency names declared by a `bun.lock` `workspaces[wsPath]` entry. */
export function extractWorkspaceDirectDeps(wsEntry: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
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

/** A workspace entry's `name`, when it has one. */
export const workspaceName = (wsEntry: Readonly<Record<string, unknown>>): Option.Option<string> =>
  Object.prototype.hasOwnProperty.call(wsEntry, "name") && Predicate.isString(wsEntry["name"]) ? Option.some(wsEntry["name"]) : Option.none();

/**
 * The `packages` key a workspace's direct dependency resolves to: nested under the workspace's folder or name, or hoisted
 * to the top.
 */
export function resolveWorkspaceDependency(input: {
  readonly wsPath: string;
  readonly maybeWsName: Option.Option<string>;
  readonly depName: string;
  readonly packages: Readonly<Record<string, unknown>>;
}): Option.Option<string> {
  const { wsPath, maybeWsName, depName, packages } = input;
  const candidates = [
    ...(wsPath.length > 0 ? [`${wsPath}/${depName}`] : []),
    ...(Option.isSome(maybeWsName) ? [`${maybeWsName.value}/${depName}`] : []),
    depName,
  ];
  return Arr.findFirst(candidates, (candidate) => Object.prototype.hasOwnProperty.call(packages, candidate));
}

/** One installed copy of a package, as a `packages` entry records it. */
export interface InstalledCopy {
  /** The entry's key: the path the copy is installed at, as `effect` or `some-package/effect`. */
  readonly path: string;
  /** The packages it is nested under, outermost first: none for a copy at the top. */
  readonly parents: ReadonlyArray<string>;
  /** The name it is installed under, which differs from `packageName` for an alias such as `effect-v3`. */
  readonly installName: string;
  /** The package it is, from its resolution: `effect@4.2.2` is `effect`. */
  readonly packageName: string;
  /** Its version, from its resolution; all of the resolution when that isn't `name@version`. */
  readonly version: string;
  /** Whether it is installed only on some platforms, as a native binary is: its metadata names `os` or `cpu`. */
  readonly platformSpecific: boolean;
}

/** The name and version a resolution such as `effect@4.2.2` or `@scope/a@1.0.0` names, or `fallbackName` and all of it. */
function parseResolution(resolution: string, fallbackName: string): { readonly name: string; readonly version: string } {
  const atIndex = resolution.indexOf("@", resolution.startsWith("@") ? 1 : 0);
  if (atIndex <= 0 || atIndex === resolution.length - 1) return { name: fallbackName, version: resolution };
  return { name: resolution.slice(0, atIndex), version: resolution.slice(atIndex + 1) };
}

const isPlatformSpecific = (entry: ReadonlyArray<unknown>): boolean =>
  entry.slice(1).some((element) => isPlainRecord(element) && (Object.hasOwn(element, "os") || Object.hasOwn(element, "cpu")));

/** Every copy a bun.lock installs, in its order. */
export function installedCopies(lock: BunLock): ReadonlyArray<InstalledCopy> {
  return Object.entries(lock.packages).flatMap(([path, entry]) => {
    const segments = splitLockfilePackageKey(path);
    const maybeInstallName = Arr.last(segments);
    if (Option.isNone(maybeInstallName)) return [];
    const installName = maybeInstallName.value;
    const fields = Schema.is(UnknownArray)(entry) ? entry : [];
    const resolution = Option.getOrElse(Option.filter(Arr.get(fields, 0), Predicate.isString), () => installName);
    const { name, version } = parseResolution(resolution, installName);
    return [{ path, parents: segments.slice(0, -1), installName, packageName: name, version, platformSpecific: isPlatformSpecific(fields) }];
  });
}

/**
 * What brings a copy in: the packages whose dependency on it resolves to it, by the paths they are installed at, and the
 * workspaces that declare it, by their names (or their folders when they have none).
 */
export function dependentsOf(input: { readonly lock: BunLock; readonly path: string }): ReadonlyArray<string> {
  const { lock, path } = input;
  const dependsOnIt = (key: string): boolean =>
    extractLockfilePackageDeps(lock.packages[key]).some((depName) =>
      Option.contains(resolveLockfilePackageKey({ parentKey: key, depName, packages: lock.packages }), path),
    );
  const packages = Object.keys(lock.packages).filter(dependsOnIt);
  const workspaces = Object.entries(lock.workspaces).flatMap(([wsPath, wsEntry]) => {
    if (!isPlainRecord(wsEntry)) return [];
    const maybeWsName = workspaceName(wsEntry);
    const declares = extractWorkspaceDirectDeps(wsEntry).some((depName) =>
      Option.contains(resolveWorkspaceDependency({ wsPath, maybeWsName, depName, packages: lock.packages }), path),
    );
    return declares ? [Option.getOrElse(maybeWsName, () => (wsPath.length > 0 ? wsPath : "."))] : [];
  });
  return [...workspaces, ...packages];
}
