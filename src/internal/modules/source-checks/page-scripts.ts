import { Array as Arr, Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import * as ts from "typescript";
import { PAGE_FILE } from "./code-files";

/** What the audit says of script code in a page, after its file and line. */
const MOVE_IT =
  "script code in a page, which the lint can't read: move it into a .ts file, which the page imports, as in " +
  '<script>import "./showcase";</script>. A <script> element, an Astro frontmatter and an MDX file\'s imports and exports hold only imports';

/** A `<script>` element's type whose body is data, not code, such as JSON-LD or an import map. */
const DATA_SCRIPT = /\btype\s*=\s*["']?(?:application\/(?:ld\+)?json|importmap)\b/i;

/** A part of a page that holds script code, the line of the page it starts on, and whether it is an Astro frontmatter. */
interface ScriptPart {
  readonly text: string;
  readonly line: number;
  readonly isFrontmatter: boolean;
}

const group = (match: RegExpMatchArray, index: number): string => Option.getOrElse(Option.fromUndefinedOr(match[index]), () => "");

const lineAt = (input: { readonly text: string; readonly index: number }): number => input.text.slice(0, input.index).split("\n").length;

/** The bodies of a page's `<script>` elements, but those that hold data. */
function scriptElements(text: string): ReadonlyArray<ScriptPart> {
  return Array.from(text.matchAll(/(<script\b([^>]*)>)([^]*?)<\/script>/gi))
    .filter((match) => !DATA_SCRIPT.test(group(match, 2)))
    .map((match) => {
      const start = Option.getOrElse(Option.fromUndefinedOr(match.index), () => 0) + group(match, 1).length;
      return { text: group(match, 3), line: lineAt({ text, index: start }), isFrontmatter: false };
    });
}

/** An Astro page's frontmatter: what the `---` lines at its start enclose. */
function frontmatter(text: string): ReadonlyArray<ScriptPart> {
  return pipe(
    Option.fromNullishOr(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/.exec(text)),
    Option.map((match) => ({ text: group(match, 1), line: 2, isFrontmatter: true })),
    Option.toArray,
  );
}

/** An MDX file's ECMAScript: each paragraph whose first line starts with import or export. */
function mdxStatements(text: string): ReadonlyArray<ScriptPart> {
  const lines = text.split("\n");
  const starts = lines.flatMap((line, index) => {
    const isStart = /^(?:import|export)\b/.test(line) && (index === 0 || Option.exists(Arr.get(lines, index - 1), (above) => above.trim() === ""));
    return isStart ? [index] : [];
  });
  return starts.map((start) => {
    const rest = lines.slice(start);
    const end = Option.getOrElse(
      Arr.findFirstIndex(rest, (line) => line.trim() === ""),
      () => rest.length,
    );
    return { text: rest.slice(0, end).join("\n"), line: start + 1, isFrontmatter: false };
  });
}

function scriptParts(input: { readonly path: string; readonly text: string }): ReadonlyArray<ScriptPart> {
  const { path, text } = input;
  return [...(path.endsWith(".astro") ? frontmatter(text) : []), ...scriptElements(text), ...(path.endsWith(".mdx") ? mdxStatements(text) : [])];
}

/** Whether a statement is `const { ... } = Astro.props;`, the one statement besides imports an Astro frontmatter may hold. */
function isPropsRead(statement: ts.Statement): boolean {
  if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) return false;
  const { declarations } = statement.declarationList;
  return (
    declarations.length === 1 &&
    Option.exists(
      Arr.head(declarations),
      (declaration) =>
        ts.isObjectBindingPattern(declaration.name) &&
        Option.exists(
          Option.fromUndefinedOr(declaration.initializer),
          (initializer) =>
            ts.isPropertyAccessExpression(initializer) &&
            ts.isIdentifier(initializer.expression) &&
            initializer.expression.text === "Astro" &&
            initializer.name.text === "props",
        ),
    )
  );
}

/** The line, in the page, of the first statement of a part that is more than imports; none when it holds imports alone. */
function firstCodeLine(input: { readonly path: string; readonly part: ScriptPart }): ReadonlyArray<number> {
  const { path, part } = input;
  const source = ts.createSourceFile(`${path}.ts`, part.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const code = source.statements.filter((statement) => !ts.isImportDeclaration(statement) && !(part.isFrontmatter && isPropsRead(statement)));
  return code.slice(0, 1).map((statement) => part.line + source.getLineAndCharacterOfPosition(statement.getStart(source)).line);
}

/**
 * Each tracked page whose script is more than imports, as `path:line: what to do`, one for each part of it that holds script.
 * The lint reads `.ts` files, so the code lives there and the page imports it.
 */
export function* findPageScripts(input: {
  readonly rootDir: string;
  readonly trackedFiles: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  const { rootDir, trackedFiles } = input;
  const fs = yield* FileSystem.FileSystem;
  const pages = yield* pipe(
    Effect.filter(
      trackedFiles.filter((file) => PAGE_FILE.test(file)),
      (file) => fs.exists(resolve(rootDir, file)),
    ),
    Effect.mapError((e) => e.message),
  );
  const found = yield* Effect.forEach(pages, (path) =>
    pipe(
      fs.readFileString(resolve(rootDir, path)),
      Effect.mapError((e) => e.message),
      Effect.map((text) => scriptParts({ path, text }).flatMap((part) => firstCodeLine({ path, part }).map((line) => `${path}:${line}: ${MOVE_IT}`))),
    ),
  );
  return found.flat();
}

/** Fails naming each page `findPageScripts` found. */
export const refusePageScripts = (found: ReadonlyArray<string>): Effect.Effect<void, string> =>
  found.length === 0 ? Effect.void : Effect.fail(`Every script the audit checks is in a file the lint reads, so it refuses:\n  ${found.join("\n  ")}`);
