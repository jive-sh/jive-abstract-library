import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import { resolve } from "node:path";
import { PACKAGE_JSON_FILE } from "../common/constants";
import { parseJson } from "../modules/package/json";

const SHELL_DELIMITERS: ReadonlySet<string> = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "(", ")", "<", ">", "`"]);
const CURRENT_DIR_SEGMENTS: ReadonlySet<string> = new Set([".", "$PWD", "${PWD}", "%CD%"]);
const WEB_URL_SCHEME = /^https?:\/\//i;
const FILE_URL_PREFIX = /^file:(?:\/\/)?/i;

const ManifestWithScripts = Schema.Struct({
  scripts: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

/** A `package.json` script whose command references a parent directory outside the package folder. */
export interface ParentTraversalScriptFinding {
  readonly scriptName: string;
  readonly command: string;
  readonly references: ReadonlyArray<string>;
}

interface ShellToken {
  readonly value: string;
  readonly quotedContents: ReadonlyArray<string>;
}

function tokenizeShellScript(input: string): ReadonlyArray<ShellToken> {
  const tokens: Array<ShellToken> = [];
  let index = 0;

  while (index < input.length) {
    while (index < input.length && SHELL_DELIMITERS.has(input.charAt(index))) {
      index += 1;
    }
    if (index >= input.length) break;

    let current = "";
    const quotedContents: Array<string> = [];

    while (index < input.length) {
      const ch = input.charAt(index);
      if (SHELL_DELIMITERS.has(ch)) break;

      if (ch === "'") {
        index += 1;
        let inner = "";
        while (index < input.length && input.charAt(index) !== "'") {
          inner += input.charAt(index);
          index += 1;
        }
        if (index < input.length && input.charAt(index) === "'") {
          index += 1;
        }
        current += inner;
        if (inner.length > 0) quotedContents.push(inner);
        continue;
      }

      if (ch === '"') {
        index += 1;
        let inner = "";
        while (index < input.length) {
          const innerChar = input.charAt(index);
          if (innerChar === "\\" && index + 1 < input.length) {
            const nextChar = input.charAt(index + 1);
            if (nextChar === '"') {
              inner += '"';
            } else if (nextChar === "\\") {
              inner += "\\\\";
            } else {
              inner += `\\${nextChar}`;
            }
            index += 2;
            continue;
          }
          if (innerChar === '"') {
            index += 1;
            break;
          }
          inner += innerChar;
          index += 1;
        }
        current += inner;
        if (inner.length > 0) quotedContents.push(inner);
        continue;
      }

      current += ch;
      index += 1;
    }

    if (current.length > 0 || quotedContents.length > 0) {
      tokens.push({ value: current, quotedContents });
    }
  }

  return tokens;
}

function escapesPackageFolder(candidate: string): boolean {
  if (candidate.length === 0 || WEB_URL_SCHEME.test(candidate)) return false;
  const normalized = candidate.replace(FILE_URL_PREFIX, "");
  if (normalized.length === 0) return false;

  const segments = normalized.split(/[/\\]+/).filter((segment) => segment.length > 0);
  let depth = 0;
  for (const segment of segments) {
    if (CURRENT_DIR_SEGMENTS.has(segment)) continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return true;
      continue;
    }
    depth += 1;
  }
  return false;
}

function extractOffendingPaths(value: string): ReadonlyArray<string> {
  if (value.length === 0 || WEB_URL_SCHEME.test(value)) return [];
  if (FILE_URL_PREFIX.test(value)) {
    return escapesPackageFolder(value) ? [value] : [];
  }

  const colonParts = value.includes(":") ? value.split(":") : [value];
  const commaParts = colonParts.flatMap((part) => (part.includes(",") ? part.split(",") : [part]));
  const matches = commaParts.filter(escapesPackageFolder);
  if (matches.length > 0) return matches;

  return escapesPackageFolder(value) ? [value] : [];
}

function findTokenTraversals(token: ShellToken, sourceLength: number): ReadonlyArray<string> {
  const direct = extractOffendingPaths(token.value);
  if (direct.length > 0) return direct;

  const eqIndex = token.value.indexOf("=");
  if (eqIndex >= 0) {
    const rhsMatches = extractOffendingPaths(token.value.slice(eqIndex + 1));
    if (rhsMatches.length > 0) return rhsMatches;
  }

  const nested: Array<string> = [];
  for (const inner of token.quotedContents) {
    if (inner.length < sourceLength) {
      nested.push(...findParentTraversalReferences(inner));
    }
  }
  return nested;
}

/**
 * Returns every parent-directory traversal reference (`..`, `../...`, `..\\...`, etc.) found in a single
 * `package.json` script command string, deduplicated in order of appearance.
 */
export function findParentTraversalReferences(command: string): ReadonlyArray<string> {
  const tokens = tokenizeShellScript(command);
  const found = tokens.flatMap((token) => findTokenTraversals(token, command.length));
  return Arr.dedupe(found);
}

/**
 * Inspects a parsed `package.json` object's `"scripts"` field and returns every script whose command
 * references a parent directory outside the package folder.
 */
export function findParentTraversalScripts(parsed: unknown): ReadonlyArray<ParentTraversalScriptFinding> {
  const maybeManifest = Schema.decodeUnknownOption(ManifestWithScripts)(parsed);
  const maybeScripts = Option.flatMap(maybeManifest, (manifest) => manifest.scripts);
  return Option.match(maybeScripts, {
    onNone: () => [],
    onSome: (scripts) => {
      const findings: Array<ParentTraversalScriptFinding> = [];
      for (const [scriptName, value] of Object.entries(scripts)) {
        if (typeof value !== "string") continue;
        const references = findParentTraversalReferences(value);
        if (references.length > 0) {
          findings.push({ scriptName, command: value, references });
        }
      }
      return findings;
    },
  });
}

/** Formats parent-traversal script findings for audit failure output. */
export function formatParentTraversalScriptsFailure(findings: ReadonlyArray<ParentTraversalScriptFinding>): string {
  return findings
    .map(({ scriptName, references }) => {
      const refs = references.map((ref) => JSON.stringify(ref)).join(", ");
      return (
        `${PACKAGE_JSON_FILE} script ${JSON.stringify(scriptName)} references a parent directory (${refs}): ` +
        "package scripts must stay inside the package folder — invoke an installed binary or workspace dependency instead"
      );
    })
    .join("\n✗ ");
}

/**
 * Checks `package.json` in `rootDir` (when present) for `"scripts"` entries that traverse outside the package
 * folder via parent directory paths (`..`, `../`, `..\\`) and fails naming each offending script.
 */
export function refuseParentTraversalScriptsIn(rootDir: string): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const manifestPath = resolve(rootDir, PACKAGE_JSON_FILE);
    const exists = yield* pipe(
      fs.exists(manifestPath),
      Effect.mapError((e) => `Cannot check ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    if (!exists) return;
    const text = yield* pipe(
      fs.readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    const parsed = yield* parseJson({ subject: PACKAGE_JSON_FILE, text });
    const findings = findParentTraversalScripts(parsed);
    if (findings.length > 0) {
      return yield* Effect.fail(formatParentTraversalScriptsFailure(findings));
    }
  });
}
