import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import * as ts from "typescript";
import { findNestedPackages } from "./nested-packages";
import { foldersOf } from "./package-files";
import { type Finding, byPlace } from "./typed-rule";

/**
 * Checks that every package imports each Effect module specifier (`"effect"` or `"effect/*"`) consistently as either a
 * namespace (`import * as e from "effect"`) or named bindings (`import { Effect } from "effect"`). Either style is
 * accepted when used throughout the package; mixing both styles for the same Effect specifier in one package is
 * reported on the minority style (or both on a tie). Nested packages with their own `package.json` (templates, fixtures,
 * GitHub Actions) are checked independently.
 */

const RULE = "consistent-effect-imports";
const EFFECT_SPECIFIER_HINT = /["']effect(?:\/|["'])/;

type ImportStyle = "namespace" | "named";

interface EffectImport {
  readonly packageDir: string;
  readonly specifier: string;
  readonly style: ImportStyle;
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly lineText: string;
}

const isEffectSpecifier = (specifier: string): boolean => specifier === "effect" || specifier.startsWith("effect/");

const owningPackage = (input: { readonly rootDir: string; readonly file: string; readonly nested: ReadonlySet<string> }): string =>
  Option.getOrElse(
    Arr.findFirst(foldersOf({ rootDir: input.rootDir, file: input.file }), (folder) => input.nested.has(folder)),
    () => input.rootDir,
  );

function effectImportsIn(input: { readonly packageDir: string; readonly path: string; readonly text: string }): ReadonlyArray<EffectImport> {
  const { packageDir, path, text } = input;
  if (!EFFECT_SPECIFIER_HINT.test(text)) return [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: Array<EffectImport> = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!isEffectSpecifier(specifier)) continue;
    const maybeBindings = Option.flatMap(Option.fromUndefinedOr(statement.importClause), (clause) => Option.fromUndefinedOr(clause.namedBindings));
    if (Option.isNone(maybeBindings)) continue;
    const bindings = maybeBindings.value;
    const maybeStyle: Option.Option<ImportStyle> = ts.isNamespaceImport(bindings)
      ? Option.some("namespace")
      : ts.isNamedImports(bindings) && bindings.elements.length > 0
        ? Option.some("named")
        : Option.none();
    if (Option.isNone(maybeStyle)) continue;
    const start = statement.getStart(source);
    const { line, character } = source.getLineAndCharacterOfPosition(start);
    const lineText = source.text.slice(start - character).replace(/[\r\n\u2028\u2029][^]*$/, "");
    found.push({ packageDir, specifier, style: maybeStyle.value, path, line: line + 1, column: character + 1, lineText });
  }
  return found;
}

const fileCountLabel = (count: number): string => (count === 1 ? "1 file uses" : `${count} files use`);

/**
 * Finds mixed namespace and named imports of any Effect module specifier across `files`, grouped by owning package
 * (nearest ancestor folder containing `package.json`), returning findings for `reportedFiles`.
 */
export function* findMixedEffectImports(input: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  readonly reportedFiles: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem> {
  const { rootDir, files, reportedFiles } = input;
  if (files.length === 0 || reportedFiles.length === 0) return [];
  const fs = yield* FileSystem.FileSystem;
  const nested = new Set(yield* findNestedPackages({ rootDir, files }));
  const perFile = yield* Effect.forEach(
    files,
    (path) =>
      pipe(
        fs.readFileString(resolve(rootDir, path)),
        Effect.mapError((e) => e.message),
        Effect.map((text) => effectImportsIn({ packageDir: owningPackage({ rootDir, file: path, nested }), path, text })),
      ),
    { concurrency: "unbounded" },
  );

  const grouped = Arr.groupBy(perFile.flat(), ({ packageDir, specifier }) => `${packageDir}\0${specifier}`);
  const reportedSet = new Set(reportedFiles);
  const findings: Array<Finding> = [];

  for (const group of Object.values(grouped)) {
    const namespace = group.filter(({ style }) => style === "namespace");
    const named = group.filter(({ style }) => style === "named");
    if (namespace.length === 0 || named.length === 0) continue;
    const maybeFirst = Arr.head(group);
    if (Option.isNone(maybeFirst)) continue;
    const { specifier } = maybeFirst.value;
    const namespaceFiles = new Set(namespace.map(({ path }) => path)).size;
    const namedFiles = new Set(named.map(({ path }) => path)).size;
    const counts = `${fileCountLabel(namespaceFiles)} namespace, ${fileCountLabel(namedFiles)} named`;
    const reported = namespaceFiles < namedFiles ? namespace : namedFiles < namespaceFiles ? named : [...namespace, ...named];
    const guidance =
      namespaceFiles < namedFiles
        ? "use named imports to match the package, or switch every file to one style."
        : namedFiles < namespaceFiles
          ? "use a namespace import to match the package, or switch every file to one style."
          : "pick one import style across the package.";
    const message = `This package mixes namespace and named imports of "${specifier}" (${counts}): ${guidance}`;
    for (const entry of reported) {
      if (reportedSet.has(entry.path)) {
        findings.push({ rule: RULE, path: entry.path, line: entry.line, column: entry.column, lineText: entry.lineText, message });
      }
    }
  }

  return byPlace(findings);
}
