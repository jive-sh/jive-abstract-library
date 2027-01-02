import { Array as Arr, Data, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { posix, relative, resolve, sep } from "node:path";
import * as ts from "typescript";
import { ifPresent } from "../os-platform/if-present";
import { readTsconfig } from "../typescript/tsconfig";
import { libraryModules, type LibraryModules } from "../index";
import { barePackageName, expandTypePackageNames } from "./dependency-diff";
import { ChangeImpact, TestSelection } from "./interface";
import { TEST_FILE } from "./test-files";

/** The files TypeScript can read imports from. */
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** A string literal names a path only if it has more than dots and slashes: `"."` and `"/"` name every file. */
const PATH_LIKE = /[^./]/;

/** Which files in the package are affected by a change, or why every file must be treated as affected. */
export type AffectedFiles = Data.TaggedEnum<{
  /** A global config/manifest/lockfile/toolchain input changed or an unfollowable import prevented safe scoping. */
  Everything: { readonly reason: string };
  /** Exact dirty files/packages and their reverse-dependency closures for runtime and type-aware graphs. */
  Scoped: {
    readonly dirtyFiles: ReadonlyArray<string>;
    readonly dirtyPackages: ReadonlyArray<string>;
    /** Runtime reverse-dependency closure (excludes erased local `import type` edges). */
    readonly runtimeAffectedFiles: ReadonlyArray<string>;
    /** Full reverse-dependency closure including local `import type` / `export type` edges for type-aware checks. */
    readonly affectedFiles: ReadonlyArray<string>;
    readonly notes: ReadonlyArray<string>;
  };
}>;
export const AffectedFiles = Data.taggedEnum<AffectedFiles>();

interface FileReferences {
  readonly specifiers: ReadonlyArray<string>;
  readonly typeOnlySpecifiers: ReadonlyArray<string>;
  readonly literals: ReadonlyArray<string>;
  readonly computedImports: ReadonlyArray<string>;
}

/** Package dependency graph capturing both runtime edges and type-only edges, plus package importers and unfollowable imports. */
export interface PackageDependencyGraph {
  readonly trackedFiles: ReadonlyArray<string>;
  readonly runtimeDependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly typeAwareDependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly packageImporters: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unfollowableImports: ReadonlyArray<{ readonly file: string; readonly importText: string }>;
}

/**
 * Resolves the package's non-ignored files (tracked + untracked working tree, excluding deleted files), builds the
 * runtime and type-aware reverse dependency graph once, and computes affected files from `impact`.
 */
export function* resolveAffectedFiles(input: {
  readonly trackedFiles: ReadonlyArray<string>;
  readonly impact: ChangeImpact;
}): EffectGen<
  { readonly affected: AffectedFiles; readonly maybeGraph: Option.Option<PackageDependencyGraph> },
  string,
  LibraryModules.OSPlatform | FileSystem.FileSystem
> {
  const { trackedFiles, impact } = input;
  if (impact._tag === "Everything") {
    return { affected: AffectedFiles.Everything({ reason: impact.reason }), maybeGraph: Option.none() };
  }
  if (impact.dirtyFiles.length === 0 && impact.dirtyPackages.length === 0) {
    return {
      affected: AffectedFiles.Scoped({
        dirtyFiles: [],
        dirtyPackages: [],
        runtimeAffectedFiles: [],
        affectedFiles: [],
        notes: impact.notes,
      }),
      maybeGraph: Option.none(),
    };
  }

  const graph = yield* buildPackageDependencyGraph(trackedFiles);
  const dirtyFileSet = new Set<string>(impact.dirtyFiles);
  for (const pkg of impact.dirtyPackages) {
    for (const lookupName of expandTypePackageNames(pkg)) {
      const maybeImporters = Option.fromUndefinedOr(graph.packageImporters.get(lookupName));
      if (Option.isSome(maybeImporters)) {
        for (const importer of maybeImporters.value) dirtyFileSet.add(importer);
      }
    }
  }

  const dirtySeeds = [...dirtyFileSet];
  const runtimeReached = dependentsOf({ dependents: graph.runtimeDependents, changedFiles: dirtySeeds });
  const typeAwareReached = dependentsOf({ dependents: graph.typeAwareDependents, changedFiles: dirtySeeds });

  const trackedSet = new Set(trackedFiles);
  const runtimeAffectedFiles = [...runtimeReached].filter((path) => trackedSet.has(path)).sort();
  const affectedFiles = [...typeAwareReached].filter((path) => trackedSet.has(path)).sort();

  return {
    affected: AffectedFiles.Scoped({
      dirtyFiles: impact.dirtyFiles,
      dirtyPackages: impact.dirtyPackages,
      runtimeAffectedFiles,
      affectedFiles,
      notes: impact.notes,
    }),
    maybeGraph: Option.some(graph),
  };
}

/**
 * Selects which `candidateFiles` are affected by `affected` using `maybeGraph`, applying the exact same
 * unfollowable-import safety fallback as `TestSelectionImpl`.
 */
export function selectCandidatesFromGraph(input: {
  readonly affected: AffectedFiles;
  readonly maybeGraph: Option.Option<PackageDependencyGraph>;
  readonly candidateFiles: ReadonlyArray<string>;
}): TestSelection {
  const { affected, maybeGraph, candidateFiles } = input;
  if (affected._tag === "Everything") {
    return TestSelection.Everything({ reason: affected.reason });
  }
  if (candidateFiles.length === 0) {
    return TestSelection.Affected({ testFiles: [], total: 0 });
  }
  if (affected.dirtyFiles.length === 0 && affected.dirtyPackages.length === 0) {
    return TestSelection.Affected({ testFiles: [], total: candidateFiles.length });
  }

  if (Option.isSome(maybeGraph)) {
    const graph = maybeGraph.value;
    for (const { file, importText } of graph.unfollowableImports) {
      const reached = dependentsOf({ dependents: graph.runtimeDependents, changedFiles: [file] });
      const maybeCandidate = Arr.findFirst(candidateFiles, (candidate) => reached.has(candidate));
      if (Option.isSome(maybeCandidate)) {
        const candidate = maybeCandidate.value;
        const unfollowable = `the import graph can't follow ${file}'s ${importText}`;
        return TestSelection.Everything({ reason: candidate === file ? unfollowable : `${unfollowable}, which ${candidate} depends on` });
      }
    }
  }

  const runtimeSet = new Set(affected.runtimeAffectedFiles);
  return TestSelection.Affected({
    testFiles: candidateFiles.filter((file) => runtimeSet.has(file)),
    total: candidateFiles.length,
  });
}

/** Lists non-ignored package files that currently exist on disk (`/`-separated paths from `rootDir`). */
export function* listExistingPackageFiles(): EffectGen<ReadonlyArray<string>, string, LibraryModules.Git | LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const files = yield* (yield* libraryModules.Git).listFiles();
  const existing: Array<string> = [];
  for (const file of files) {
    const present = yield* pipe(
      fs.exists(resolve(rootDir, file)),
      Effect.mapError((e) => `Cannot check ${file}: ${e.message}`),
    );
    if (present) existing.push(file);
  }
  return existing;
}

/** Selects affected test files (`TEST_FILE`) from `trackedFiles` using the precomputed graph. */
export function selectTestsFromGraph(input: {
  readonly affected: AffectedFiles;
  readonly maybeGraph: Option.Option<PackageDependencyGraph>;
  readonly trackedFiles: ReadonlyArray<string>;
}): TestSelection {
  const candidateFiles = input.trackedFiles.filter((file) => TEST_FILE.test(file));
  return selectCandidatesFromGraph({ affected: input.affected, maybeGraph: input.maybeGraph, candidateFiles });
}

function* buildPackageDependencyGraph(
  trackedFiles: ReadonlyArray<string>,
): EffectGen<PackageDependencyGraph, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* (yield* libraryModules.OSPlatform).getCurrentDirectory();
  const tracked = new Set(trackedFiles);
  const folders = new Set(trackedFiles.flatMap(ancestorFolders));
  const isTracked = (path: string) => tracked.has(path) || folders.has(path);
  const realRootDir = realPath(rootDir);

  const compilerOptions = yield* readCompilerOptions(rootDir);
  const resolutionCache = ts.createModuleResolutionCache(rootDir, (fileName) => fileName, compilerOptions);
  const runtimeDependents = new Map<string, Set<string>>();
  const typeAwareDependents = new Map<string, Set<string>>();
  const packageImporters = new Map<string, Set<string>>();

  const addEdge = (map: Map<string, Set<string>>, input: { readonly file: string; readonly dependency: string }) => {
    if (input.dependency === input.file) return;
    Option.match(Option.fromUndefinedOr(map.get(input.dependency)), {
      onNone: () => {
        map.set(input.dependency, new Set([input.file]));
      },
      onSome: (files) => {
        files.add(input.file);
      },
    });
  };
  const addRuntimeDependency = (input: { readonly file: string; readonly dependency: string }) => {
    addEdge(runtimeDependents, input);
    addEdge(typeAwareDependents, input);
  };
  const addPackageImporter = (input: { readonly file: string; readonly packageName: string }) => {
    Option.match(Option.fromUndefinedOr(packageImporters.get(input.packageName)), {
      onNone: () => {
        packageImporters.set(input.packageName, new Set([input.file]));
      },
      onSome: (files) => {
        files.add(input.file);
      },
    });
  };
  const unfollowableImports: Array<{ readonly file: string; readonly importText: string }> = [];

  for (const file of trackedFiles.filter((path) => MODULE_FILE.test(path))) {
    const absolutePath = resolve(rootDir, file);
    const maybeText = yield* pipe(
      ifPresent(fs.readFileString(absolutePath)),
      Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
    );
    if (Option.isNone(maybeText)) continue;
    const references = readReferences({ fileName: absolutePath, text: maybeText.value });
    for (const importText of references.computedImports) unfollowableImports.push({ file, importText });

    for (const specifier of references.specifiers) {
      const maybePackage = barePackageName(specifier);
      const maybeResolved = Option.fromUndefinedOr(ts.resolveModuleName(specifier, absolutePath, compilerOptions, ts.sys, resolutionCache).resolvedModule);
      if (Option.isSome(maybeResolved)) {
        const dependency = relative(realRootDir, realPath(maybeResolved.value.resolvedFileName)).split(sep).join("/");
        if (tracked.has(dependency)) addRuntimeDependency({ file, dependency });
        const isExternal = Option.contains(Option.fromUndefinedOr(maybeResolved.value.isExternalLibraryImport), true);
        if (Option.isSome(maybePackage) && (isExternal || !tracked.has(dependency))) {
          addPackageImporter({ file, packageName: maybePackage.value });
        } else if (Option.isSome(maybePackage) && maybeResolved.value.resolvedFileName.includes(`${sep}node_modules${sep}`)) {
          addPackageImporter({ file, packageName: maybePackage.value });
        }
      } else if (/^\.{0,2}\//.test(specifier) || specifier === "." || specifier === "..") {
        const exists = yield* pipe(
          fs.exists(resolve(absolutePath, "..", specifier)),
          Effect.mapError((e) => e.message),
        );
        if (!exists) unfollowableImports.push({ file, importText: `import of "${specifier}"` });
      } else if (Option.isSome(maybePackage)) {
        addPackageImporter({ file, packageName: maybePackage.value });
      }
    }

    for (const specifier of references.typeOnlySpecifiers) {
      const maybePackage = barePackageName(specifier);
      if (Option.isSome(maybePackage)) {
        addPackageImporter({ file, packageName: maybePackage.value });
      }
      const maybeResolved = Option.fromUndefinedOr(ts.resolveModuleName(specifier, absolutePath, compilerOptions, ts.sys, resolutionCache).resolvedModule);
      if (Option.isSome(maybeResolved)) {
        const dependency = relative(realRootDir, realPath(maybeResolved.value.resolvedFileName)).split(sep).join("/");
        if (tracked.has(dependency)) addEdge(typeAwareDependents, { file, dependency });
      }
    }

    for (const literal of references.literals) {
      if (!PATH_LIKE.test(literal)) continue;
      for (const candidate of [posix.join(posix.dirname(file), literal), posix.normalize(literal)]) {
        if (isTracked(candidate)) addRuntimeDependency({ file, dependency: candidate });
      }
    }
  }

  return { trackedFiles, runtimeDependents, typeAwareDependents, packageImporters, unfollowableImports };
}

const realPath = (path: string): string => Option.match(Option.fromUndefinedOr(ts.sys.realpath), { onNone: () => path, onSome: (follow) => follow(path) });

function ancestorFolders(path: string): ReadonlyArray<string> {
  const folders: string[] = [];
  for (let folder = posix.dirname(path); folder !== "." && folder !== "/"; folder = posix.dirname(folder)) folders.push(folder);
  return folders;
}

function dependentsOf(input: {
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly changedFiles: ReadonlyArray<string>;
}): ReadonlySet<string> {
  const reached = new Set<string>();
  const reach = (path: string) => [path, ...ancestorFolders(path)].forEach((changed) => reached.add(changed));
  input.changedFiles.forEach(reach);
  for (const path of reached) {
    const maybeDependents = Option.fromUndefinedOr(input.dependents.get(path));
    if (Option.isSome(maybeDependents)) maybeDependents.value.forEach(reach);
  }
  return reached;
}

function* readCompilerOptions(rootDir: string): EffectGen<ts.CompilerOptions, string> {
  const maybeTsconfig = yield* readTsconfig(rootDir);
  const options = Option.match(maybeTsconfig, {
    onNone: () => ({ module: ts.ModuleKind.Preserve, moduleResolution: ts.ModuleResolutionKind.Bundler, allowImportingTsExtensions: true }),
    onSome: (tsconfig): ts.CompilerOptions => tsconfig.options,
  });
  return { ...options, allowJs: true, resolveJsonModule: true };
}

function readReferences(input: { readonly fileName: string; readonly text: string }): FileReferences {
  const source = ts.createSourceFile(input.fileName, input.text, ts.ScriptTarget.Latest);
  const specifiers: string[] = [];
  const typeOnlySpecifiers: string[] = [];
  const literals: string[] = [];
  const computedImports: string[] = [];
  const visitTypeOnly = (node: ts.Node): void => {
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      typeOnlySpecifiers.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visitTypeOnly);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) {
      visitTypeOnly(node);
      return;
    }
    if (isTypeOnly(node)) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const maybeSpecifier = Option.filter(Option.fromUndefinedOr(node.moduleSpecifier), ts.isStringLiteral);
        if (Option.isSome(maybeSpecifier)) typeOnlySpecifiers.push(maybeSpecifier.value.text);
      } else if (
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)
      ) {
        typeOnlySpecifiers.push(node.moduleReference.expression.text);
      }
      return;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      literals.push(node.text);
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const maybeSpecifier = Option.filter(Option.fromUndefinedOr(node.moduleSpecifier), ts.isStringLiteral);
      if (Option.isSome(maybeSpecifier)) specifiers.push(maybeSpecifier.value.text);
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      specifiers.push(node.expression.text);
    } else if (ts.isCallExpression(node) && isImportCall(node)) {
      Option.match(Option.filter(Arr.head(node.arguments), ts.isStringLiteralLike), {
        onNone: () => {
          computedImports.push(node.getText(source));
        },
        onSome: ({ text }) => {
          specifiers.push(text);
        },
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { specifiers, typeOnlySpecifiers, literals, computedImports };
}

function isTypeOnly(node: ts.Node): boolean {
  return (
    (ts.isImportDeclaration(node) && Option.exists(Option.fromUndefinedOr(node.importClause), ({ isTypeOnly }) => isTypeOnly)) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly) ||
    (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)
  );
}

function isImportCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
}
