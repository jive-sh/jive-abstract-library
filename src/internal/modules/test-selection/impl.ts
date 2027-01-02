import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { posix, relative, resolve, sep } from "node:path";
import * as ts from "typescript";
import { BUNFIG_FILE, PACKAGE_JSON_FILE } from "../../common/constants";
import { ifPresent } from "../os-platform/if-present";
import { TSCONFIG_FILE, packageConfigsOf, readTsconfig } from "../typescript/tsconfig";
import { libraryModules } from "../index";
import { barePackageName, diffBunLock, diffPackageJson, expandTypePackageNames, isGlobalToolchainPackage } from "./dependency-diff";
import { ChangeImpact, TestSelection, type ITestSelection } from "./interface";
import { TEST_FILE } from "./test-files";

/** The files TypeScript can read imports from. */
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/**
 * Files that decide how every test is installed, compiled or run, by filename alone.
 * `package.json` and `bun.lock` are intentionally excluded: they are structurally diffed against the base commit
 * so metadata-only bumps mark zero files dirty and dependency upgrades dirty only files importing affected packages.
 */
export const EVERY_TEST_INPUT = /^(?:bun\.lockb|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bunfig\.toml|tsconfig(?:\..+)?\.json)$/;
const BUN_LOCK_FILE = "bun.lock";
/** A string literal names a path only if it has more than dots and slashes: `"."` and `"/"` name every file. */
const PATH_LIKE = /[^./]/;

/** What one file's source refers to, read from its syntax tree. */
interface FileReferences {
  /** The runtime modules it imports, exports from, `import()`s or `require()`s, as written. */
  readonly specifiers: ReadonlyArray<string>;
  /** Type-only module specifiers (`import type`, `export type`, `import("pkg").Type`), used to match upgraded packages. */
  readonly typeOnlySpecifiers: ReadonlyArray<string>;
  /** Every string literal and template literal part, each possibly a path it reads or runs. */
  readonly literals: ReadonlyArray<string>;
  /** Each `import(...)` or `require(...)` whose argument is computed, as written. */
  readonly computedImports: ReadonlyArray<string>;
}

/** Package files, folders included, mapped to the files that depend on them, bare package importers, and unfollowable imports. */
interface DependencyGraph {
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly packageImporters: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unfollowableImports: ReadonlyArray<{ readonly file: string; readonly importText: string }>;
}

/** Toolchain/preload packages and local preload files configured by `tsconfig.json` and `bunfig.toml`. */
interface GlobalToolingConfig {
  readonly packages: ReadonlySet<string>;
  readonly localPreloadFiles: ReadonlySet<string>;
}

const PreloadValue = Schema.Union([Schema.String, Schema.Array(Schema.String)]);
const BunfigPreload = Schema.Struct({
  preload: Schema.OptionFromOptionalKey(PreloadValue),
  test: Schema.OptionFromOptionalKey(
    Schema.Struct({
      preload: Schema.OptionFromOptionalKey(PreloadValue),
    }),
  ),
});
const TsconfigPlugin = Schema.Struct({ name: Schema.String });

export class TestSelectionImpl
  extends implementing(libraryModules.TestSelection).uses(libraryModules.Git, libraryModules.OSPlatform, FileSystem.FileSystem)
  implements ITestSelection
{
  *analyzeChanges(input: { readonly changedFiles: ReadonlyArray<string>; readonly maybeBaseCommit: Option.Option<string> }): EffectGen<ChangeImpact, string> {
    const { changedFiles, maybeBaseCommit } = input;
    const maybeEveryTestInput = Arr.findFirst(changedFiles, (file) => EVERY_TEST_INPUT.test(posix.basename(file)));
    if (Option.isSome(maybeEveryTestInput)) {
      return ChangeImpact.Everything({ reason: `${maybeEveryTestInput.value} changed` });
    }

    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const fs = this.getDependency(FileSystem.FileSystem);
    const dirtyFiles: Array<string> = [];
    const dirtyPackages = new Set<string>();
    const notes: Array<string> = [];

    for (const file of changedFiles) {
      const baseName = posix.basename(file);
      if (baseName !== PACKAGE_JSON_FILE && baseName !== BUN_LOCK_FILE) {
        dirtyFiles.push(file);
        continue;
      }

      if (Option.isNone(maybeBaseCommit)) {
        return ChangeImpact.Everything({ reason: `${file} changed (no base commit available to diff)` });
      }

      const maybeBaseText = yield* this.dependencies.Git.readFileAtCommit({ commit: maybeBaseCommit.value, path: file });
      const maybeCurrentText = yield* pipe(
        ifPresent(fs.readFileString(resolve(rootDir, file))),
        Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
      );
      const diff =
        baseName === PACKAGE_JSON_FILE
          ? diffPackageJson({ path: file, maybeBaseText, maybeCurrentText })
          : diffBunLock({ path: file, maybeBaseText, maybeCurrentText });

      if (diff._tag === "FallbackAll") {
        return ChangeImpact.Everything({ reason: diff.reason });
      }
      if (diff._tag === "NoImpact") {
        notes.push(`${diff.reason} — 0 files marked dirty`);
        continue;
      }
      notes.push(diff.reason);
      for (const pkg of diff.packages) dirtyPackages.add(pkg);
      // A nested package.json (e.g. a template or fixture manifest) with dependency changes may also be read directly
      // by tests referencing its folder, whereas the root package.json is tracked strictly via its changed packages.
      if (baseName === PACKAGE_JSON_FILE && file !== PACKAGE_JSON_FILE) {
        dirtyFiles.push(file);
      }
    }

    const tooling = yield* this.readGlobalToolingConfig(rootDir);
    const maybeChangedPreload = Arr.findFirst(dirtyFiles, (file) => tooling.localPreloadFiles.has(file));
    if (Option.isSome(maybeChangedPreload)) {
      return ChangeImpact.Everything({ reason: `bunfig.toml preload file ${maybeChangedPreload.value} changed` });
    }

    const sortedDirtyPackages = [...dirtyPackages].sort();
    const maybeGlobalPackage = Arr.findFirst(sortedDirtyPackages, (pkg) => isGlobalToolchainPackage(pkg, tooling.packages));
    if (Option.isSome(maybeGlobalPackage)) {
      return ChangeImpact.Everything({ reason: `global/toolchain package "${maybeGlobalPackage.value}" changed` });
    }

    return ChangeImpact.Scoped({ dirtyFiles, dirtyPackages: sortedDirtyPackages, notes });
  }

  *selectTestsAffectedBy(changedFiles: ReadonlyArray<string>, maybeBaseCommit: Option.Option<string> = Option.none()): EffectGen<TestSelection, string> {
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    const candidateFiles = trackedFiles.filter((file) => TEST_FILE.test(file));
    return yield* this.selectAmong({ trackedFiles, changedFiles, candidateFiles, maybeBaseCommit });
  }

  *selectFilesAffectedBy(
    input:
      | { readonly changedFiles: ReadonlyArray<string>; readonly candidateFiles: ReadonlyArray<string> }
      | { readonly changedFiles: ReadonlyArray<string>; readonly candidateFiles: ReadonlyArray<string>; readonly maybeBaseCommit: Option.Option<string> },
  ): EffectGen<TestSelection, string> {
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    const maybeBaseCommit = "maybeBaseCommit" in input ? input.maybeBaseCommit : Option.none();
    return yield* this.selectAmong({ trackedFiles, changedFiles: input.changedFiles, candidateFiles: input.candidateFiles, maybeBaseCommit });
  }

  private *selectAmong(input: {
    readonly trackedFiles: ReadonlyArray<string>;
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
    readonly maybeBaseCommit: Option.Option<string>;
  }): EffectGen<TestSelection, string> {
    const { trackedFiles, changedFiles, candidateFiles, maybeBaseCommit } = input;
    const impact = yield* this.analyzeChanges({ changedFiles, maybeBaseCommit });
    if (impact._tag === "Everything") {
      return TestSelection.Everything({ reason: impact.reason });
    }
    for (const note of impact.notes) yield* Effect.log(note);

    if ((impact.dirtyFiles.length === 0 && impact.dirtyPackages.length === 0) || candidateFiles.length === 0) {
      return TestSelection.Affected({ testFiles: [], total: candidateFiles.length });
    }

    const graph = yield* this.readDependencyGraph(trackedFiles);
    for (const { file, importText } of graph.unfollowableImports) {
      const reached = dependentsOf({ dependents: graph.dependents, changedFiles: [file] });
      const maybeTest = Arr.findFirst(candidateFiles, (testFile) => reached.has(testFile));
      if (Option.isSome(maybeTest)) {
        const test = maybeTest.value;
        const unfollowable = `the import graph can't follow ${file}'s ${importText}`;
        return TestSelection.Everything({ reason: test === file ? unfollowable : `${unfollowable}, which ${test} depends on` });
      }
    }

    const dirtyFileSet = new Set<string>(impact.dirtyFiles);
    const packageDirtiedFiles = new Set<string>();
    for (const pkg of impact.dirtyPackages) {
      for (const lookupName of expandTypePackageNames(pkg)) {
        const maybeImporters = Option.fromUndefinedOr(graph.packageImporters.get(lookupName));
        if (Option.isSome(maybeImporters)) {
          for (const importer of maybeImporters.value) {
            dirtyFileSet.add(importer);
            packageDirtiedFiles.add(importer);
          }
        }
      }
    }

    if (impact.dirtyPackages.length > 0) {
      const sortedImporters = [...packageDirtiedFiles].sort();
      yield* Effect.log(
        sortedImporters.length === 0
          ? `Changed package(s) (${impact.dirtyPackages.join(", ")}) are not imported by any tracked file — 0 files marked dirty`
          : `Changed package(s) (${impact.dirtyPackages.join(", ")}) marked ${sortedImporters.length} importing file(s) dirty:\n  ${sortedImporters.join("\n  ")}`,
      );
    }

    if (dirtyFileSet.size === 0) {
      return TestSelection.Affected({ testFiles: [], total: candidateFiles.length });
    }

    const affected = dependentsOf({ dependents: graph.dependents, changedFiles: [...dirtyFileSet] });
    return TestSelection.Affected({ testFiles: candidateFiles.filter((file) => affected.has(file)), total: candidateFiles.length });
  }

  /**
   * Discovers packages and local files that `tsconfig.json` (`extends`, `types`, `jsxImportSource`, `plugins`)
   * or `bunfig.toml` (`preload`, `[test].preload`) inject globally without explicit file imports.
   */
  private *readGlobalToolingConfig(rootDir: string): EffectGen<GlobalToolingConfig, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const packages = new Set<string>();
    const localPreloadFiles = new Set<string>();

    const tsconfigPath = resolve(rootDir, TSCONFIG_FILE);
    for (const { specifier } of packageConfigsOf(tsconfigPath)) {
      const maybePkg = barePackageName(specifier);
      if (Option.isSome(maybePkg)) packages.add(maybePkg.value);
    }

    const maybeTsconfig = yield* readTsconfig(rootDir);
    if (Option.isSome(maybeTsconfig)) {
      const { options } = maybeTsconfig.value;
      const maybeTypes = Option.fromUndefinedOr(options.types);
      if (Option.isSome(maybeTypes)) {
        for (const entry of maybeTypes.value) {
          const maybeBare = barePackageName(entry);
          if (Option.isSome(maybeBare)) {
            packages.add(maybeBare.value);
            if (!maybeBare.value.startsWith("@types/")) packages.add(`@types/${maybeBare.value}`);
          }
        }
      }
      const maybeJsxImportSource = Option.fromUndefinedOr(options.jsxImportSource);
      if (Option.isSome(maybeJsxImportSource)) {
        const maybePkg = barePackageName(maybeJsxImportSource.value);
        if (Option.isSome(maybePkg)) packages.add(maybePkg.value);
      }
      const maybePlugins = Option.flatMap(Option.fromNullishOr(options["plugins"]), Schema.decodeUnknownOption(Schema.Array(TsconfigPlugin)));
      if (Option.isSome(maybePlugins)) {
        for (const plugin of maybePlugins.value) {
          const maybePkg = barePackageName(plugin.name);
          if (Option.isSome(maybePkg)) packages.add(maybePkg.value);
        }
      }
    }

    const bunfigPath = resolve(rootDir, BUNFIG_FILE);
    const maybeBunfigText = yield* pipe(
      ifPresent(fs.readFileString(bunfigPath)),
      Effect.mapError((e) => `Cannot read ${BUNFIG_FILE}: ${e.message}`),
    );
    if (Option.isSome(maybeBunfigText)) {
      const parsed = yield* Effect.result(Effect.try((): unknown => Bun.TOML.parse(maybeBunfigText.value)));
      if (parsed._tag === "Success") {
        const maybeDecoded = Schema.decodeUnknownOption(BunfigPreload)(parsed.success);
        if (Option.isSome(maybeDecoded)) {
          const preloadEntries = [
            ...Option.match(maybeDecoded.value.preload, { onNone: () => [], onSome: Arr.ensure }),
            ...Option.match(
              Option.flatMap(maybeDecoded.value.test, ({ preload }) => preload),
              { onNone: () => [], onSome: Arr.ensure },
            ),
          ];
          for (const entry of preloadEntries) {
            const maybePkg = barePackageName(entry);
            if (Option.isSome(maybePkg)) {
              packages.add(maybePkg.value);
            } else {
              localPreloadFiles.add(posix.normalize(entry));
            }
          }
        }
      }
    }

    return { packages, localPreloadFiles };
  }

  private *readDependencyGraph(trackedFiles: ReadonlyArray<string>): EffectGen<DependencyGraph, string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const tracked = new Set(trackedFiles);
    const folders = new Set(trackedFiles.flatMap(ancestorFolders));
    const isTracked = (path: string) => tracked.has(path) || folders.has(path);
    // Resolved modules are real paths, so the package's own folder is compared as one too (macOS's /var is a link).
    const realRootDir = realPath(rootDir);

    const compilerOptions = yield* readCompilerOptions(rootDir);
    const resolutionCache = ts.createModuleResolutionCache(rootDir, (fileName) => fileName, compilerOptions);
    const dependents = new Map<string, Set<string>>();
    const packageImporters = new Map<string, Set<string>>();
    const addDependency = (input: { readonly file: string; readonly dependency: string }) => {
      if (input.dependency === input.file) return;
      Option.match(Option.fromUndefinedOr(dependents.get(input.dependency)), {
        onNone: () => {
          dependents.set(input.dependency, new Set([input.file]));
        },
        onSome: (files) => {
          files.add(input.file);
        },
      });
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
      const text = yield* pipe(
        fs.readFileString(absolutePath),
        Effect.mapError((e) => `Cannot read ${file}: ${e.message}`),
      );
      const references = readReferences({ fileName: absolutePath, text });
      for (const importText of references.computedImports) unfollowableImports.push({ file, importText });

      for (const specifier of references.specifiers) {
        const maybePackage = barePackageName(specifier);
        const maybeResolved = Option.fromUndefinedOr(ts.resolveModuleName(specifier, absolutePath, compilerOptions, ts.sys, resolutionCache).resolvedModule);
        if (Option.isSome(maybeResolved)) {
          // A workspace package resolves through its node_modules link; its real path is in the package.
          const dependency = relative(realRootDir, realPath(maybeResolved.value.resolvedFileName)).split(sep).join("/");
          if (tracked.has(dependency)) addDependency({ file, dependency });
          const isExternal = Option.contains(Option.fromUndefinedOr(maybeResolved.value.isExternalLibraryImport), true);
          if (Option.isSome(maybePackage) && (isExternal || !tracked.has(dependency))) {
            addPackageImporter({ file, packageName: maybePackage.value });
          } else if (Option.isSome(maybePackage) && maybeResolved.value.resolvedFileName.includes(`${sep}node_modules${sep}`)) {
            addPackageImporter({ file, packageName: maybePackage.value });
          }
        } else if (/^\.{0,2}\//.test(specifier) || specifier === "." || specifier === "..") {
          // A path TypeScript doesn't resolve (`./query.sql`) is followed as a literal below, if it is there at all.
          const exists = yield* pipe(
            fs.exists(resolve(absolutePath, "..", specifier)),
            Effect.mapError((e) => e.message),
          );
          if (!exists) unfollowableImports.push({ file, importText: `import of "${specifier}"` });
        } else if (Option.isSome(maybePackage)) {
          // Record bare package specifiers even when unresolved (e.g. a dependency removed from package.json).
          addPackageImporter({ file, packageName: maybePackage.value });
        }
      }

      for (const specifier of references.typeOnlySpecifiers) {
        const maybePackage = barePackageName(specifier);
        if (Option.isSome(maybePackage)) {
          addPackageImporter({ file, packageName: maybePackage.value });
        }
      }

      for (const literal of references.literals) {
        if (!PATH_LIKE.test(literal)) continue;
        for (const candidate of [posix.join(posix.dirname(file), literal), posix.normalize(literal)]) {
          if (isTracked(candidate)) addDependency({ file, dependency: candidate });
        }
      }
    }
    return { dependents, packageImporters, unfollowableImports };
  }
}

/** A path with its links followed, where TypeScript's host can follow them. */
const realPath = (path: string): string => Option.match(Option.fromUndefinedOr(ts.sys.realpath), { onNone: () => path, onSome: (follow) => follow(path) });

/** Every folder a package path is in, nearest first, the package root left out. */
function ancestorFolders(path: string): ReadonlyArray<string> {
  const folders: string[] = [];
  for (let folder = posix.dirname(path); folder !== "." && folder !== "/"; folder = posix.dirname(folder)) folders.push(folder);
  return folders;
}

/**
 * The changed paths and everything that depends on them, directly or through other files. A folder changes with every
 * file in it, so whatever names the folder depends on each of them.
 */
function dependentsOf(input: {
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly changedFiles: ReadonlyArray<string>;
}): ReadonlySet<string> {
  const reached = new Set<string>();
  const reach = (path: string) => [path, ...ancestorFolders(path)].forEach((changed) => reached.add(changed));
  input.changedFiles.forEach(reach);
  // Going through a set also visits what is added on the way, so this ends once nothing new is reached.
  for (const path of reached) {
    const maybeDependents = Option.fromUndefinedOr(input.dependents.get(path));
    if (Option.isSome(maybeDependents)) maybeDependents.value.forEach(reach);
  }
  return reached;
}

/**
 * The package's own compiler options, so imports resolve as its type-check resolves them, with JavaScript and JSON
 * modules resolved too since a test runs those whether or not they are type-checked. A package with no tsconfig.json gets
 * the bundler's resolution; one whose tsconfig.json TypeScript can't read fails.
 */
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
    // Type-only imports/exports are erased before a test runs (so they don't link local files),
    // but bare package specifiers in them still track external dependency upgrades.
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

/**
 * `import type ...`, `export type ... from` and `import x = require(...)` under `type`. An `import { type A }` is not:
 * under `verbatimModuleSyntax` it still loads its module.
 */
function isTypeOnly(node: ts.Node): boolean {
  return (
    (ts.isImportDeclaration(node) && Option.exists(Option.fromUndefinedOr(node.importClause), ({ isTypeOnly }) => isTypeOnly)) ||
    (ts.isExportDeclaration(node) && node.isTypeOnly) ||
    (ts.isImportEqualsDeclaration(node) && node.isTypeOnly)
  );
}

/** `import(...)` or `require(...)`. */
function isImportCall(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require");
}
