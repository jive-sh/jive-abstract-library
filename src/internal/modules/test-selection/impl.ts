import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { posix, relative, resolve, sep } from "node:path";
import * as ts from "typescript";
import { readTsconfig } from "../../common/typescript";
import { libraryModules } from "../index";
import { TestSelection, type ITestSelection } from "./interface";
import { TEST_FILE } from "./test-files";

/** The files TypeScript can read imports from. */
const MODULE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Files that decide how every test is installed, compiled or run, by name. */
export const EVERY_TEST_INPUT = /^(?:package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bunfig\.toml|tsconfig(?:\..+)?\.json)$/;
/** A string literal names a path only if it has more than dots and slashes: `"."` and `"/"` name every file. */
const PATH_LIKE = /[^./]/;

/** What one file's source refers to, read from its syntax tree. */
interface FileReferences {
  /** The modules it imports, exports from or requires, as written. */
  readonly specifiers: ReadonlyArray<string>;
  /** Every string literal and template literal part, each possibly a path it reads or runs. */
  readonly literals: ReadonlyArray<string>;
  /** Each `import(...)` or `require(...)` whose argument is computed, as written. */
  readonly computedImports: ReadonlyArray<string>;
}

/** Package files, folders included, mapped to the files that depend on them, and every import nothing can follow. */
interface DependencyGraph {
  readonly dependents: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unfollowableImports: ReadonlyArray<{ readonly file: string; readonly importText: string }>;
}

export class TestSelectionImpl
  extends implementing(libraryModules.TestSelection).uses(libraryModules.Git, libraryModules.OSPlatform, FileSystem.FileSystem)
  implements ITestSelection
{
  *selectTestsAffectedBy(changedFiles: ReadonlyArray<string>): EffectGen<TestSelection, string> {
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    const candidateFiles = trackedFiles.filter((file) => TEST_FILE.test(file));
    return yield* this.selectAmong({ trackedFiles, changedFiles, candidateFiles });
  }

  *selectFilesAffectedBy(input: {
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
  }): EffectGen<TestSelection, string> {
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    return yield* this.selectAmong({ trackedFiles, changedFiles: input.changedFiles, candidateFiles: input.candidateFiles });
  }

  private *selectAmong(input: {
    readonly trackedFiles: ReadonlyArray<string>;
    readonly changedFiles: ReadonlyArray<string>;
    readonly candidateFiles: ReadonlyArray<string>;
  }): EffectGen<TestSelection, string> {
    const { trackedFiles, changedFiles, candidateFiles } = input;
    const maybeEveryTestInput = Arr.findFirst(changedFiles, (file) => EVERY_TEST_INPUT.test(posix.basename(file)));
    if (Option.isSome(maybeEveryTestInput)) return TestSelection.Everything({ reason: `${maybeEveryTestInput.value} changed` });

    if (changedFiles.length === 0 || candidateFiles.length === 0) {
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
    const affected = dependentsOf({ dependents: graph.dependents, changedFiles });
    return TestSelection.Affected({ testFiles: candidateFiles.filter((file) => affected.has(file)), total: candidateFiles.length });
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
        const maybeResolved = Option.fromUndefinedOr(ts.resolveModuleName(specifier, absolutePath, compilerOptions, ts.sys, resolutionCache).resolvedModule);
        if (Option.isSome(maybeResolved)) {
          // A workspace package resolves through its node_modules link; its real path is in the package.
          const dependency = relative(realRootDir, realPath(maybeResolved.value.resolvedFileName)).split(sep).join("/");
          if (tracked.has(dependency)) addDependency({ file, dependency });
        } else if (/^\.{0,2}\//.test(specifier) || specifier === "." || specifier === "..") {
          // A path TypeScript doesn't resolve (`./query.sql`) is followed as a literal below, if it is there at all.
          const exists = yield* pipe(
            fs.exists(resolve(absolutePath, "..", specifier)),
            Effect.mapError((e) => e.message),
          );
          if (!exists) unfollowableImports.push({ file, importText: `import of "${specifier}"` });
        }
      }

      for (const literal of references.literals) {
        if (!PATH_LIKE.test(literal)) continue;
        for (const candidate of [posix.join(posix.dirname(file), literal), posix.normalize(literal)]) {
          if (isTracked(candidate)) addDependency({ file, dependency: candidate });
        }
      }
    }
    return { dependents, unfollowableImports };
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
  const literals: string[] = [];
  const computedImports: string[] = [];
  const visit = (node: ts.Node): void => {
    // Types, `import type` and `export type` are erased before a test runs, so nothing in them is loaded or read.
    if (ts.isTypeNode(node) || isTypeOnly(node)) return;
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
  return { specifiers, literals, computedImports };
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
