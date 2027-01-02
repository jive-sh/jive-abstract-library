import { Array as Arr, Effect, FileSystem, Option, Order, Result, Schema, SchemaAST, type SchemaIssue, pipe } from "effect";
import { resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../package.json";
import { PACKAGE_JSON_FILE } from "../common/constants";
import { parseJson } from "../modules/package/json";

/** Settings earlier versions had, which nothing reads any more: a package still setting one deletes it. */
const OBSOLETE_KEYS: ReadonlyArray<string> = ["daemons", "provisionWithJive"];

/**
 * The block jive-abstract-abstraction's template step reads from this library's own package.json. This library is built with
 * that step, and can't use that abstract's schema for it, since the two are built one release behind each other: its own
 * build (commands/cicd/library-template.ts) decodes the block instead. So in this library's own package.json alone the block is known.
 */
const OWN_TEMPLATE_BLOCK = "abstract";

/** A key of the `jive` block that the abstract's schema doesn't know, by its path from `jive`, and the keys known beside it. */
interface UnknownKey {
  readonly path: ReadonlyArray<string>;
  readonly known: ReadonlyArray<string>;
}

/** Every unexpected key in an issue, with the path that leads to it and the keys the object it was found in knows. */
function unexpectedKeys(issue: SchemaIssue.Issue, path: ReadonlyArray<string>): ReadonlyArray<UnknownKey> {
  switch (issue._tag) {
    case "Pointer":
      return unexpectedKeys(issue.issue, [...path, ...issue.path.map(String)]);
    case "Composite":
    case "AnyOf":
      return issue.issues.flatMap((each) => unexpectedKeys(each, path));
    case "Filter":
    case "Encoding":
      return unexpectedKeys(issue.issue, path);
    case "UnexpectedKey":
      return [{ path, known: SchemaAST.isObjects(issue.ast) ? issue.ast.propertySignatures.map(({ name }) => String(name)) : [] }];
    case "InvalidType":
    case "InvalidValue":
    case "MissingKey":
    case "Forbidden":
    case "OneOf":
      return [];
  }
}

/** How many single-character edits turn one word into the other, case aside. */
function editDistance(input: { readonly from: string; readonly to: string }): number {
  const from = input.from.toLowerCase();
  const to = input.to.toLowerCase();
  let previous = Array.from({ length: to.length + 1 }, (_, index) => index);
  for (const [row, letter] of [...from].entries()) {
    const current = [row + 1];
    for (const [column, other] of [...to].entries()) {
      const above = Option.getOrElse(Arr.get(previous, column + 1), () => 0);
      const diagonal = Option.getOrElse(Arr.get(previous, column), () => 0);
      const left = Option.getOrElse(Arr.get(current, column), () => 0);
      current.push(Math.min(above + 1, left + 1, diagonal + (letter === other ? 0 : 1)));
    }
    previous = current;
  }
  return Option.getOrElse(Arr.last(previous), () => 0);
}

/** The known key closest to `key`, when one is near enough to be what was meant: at most a third of its letters differ. */
function closestKey(input: { readonly key: string; readonly known: ReadonlyArray<string> }): Option.Option<string> {
  const { key, known } = input;
  const scored = known.map((candidate) => ({ candidate, distance: editDistance({ from: key, to: candidate }) }));
  return pipe(
    Arr.sortWith(scored, ({ distance }) => distance, Order.Number),
    Arr.head,
    Option.filter(({ distance }) => distance <= Math.max(1, Math.floor(key.length / 3))),
    Option.map(({ candidate }) => candidate),
  );
}

function describe({ path, known }: UnknownKey): string {
  const shown = path.join(".");
  const key = Option.getOrElse(Arr.last(path), () => "");
  if (OBSOLETE_KEYS.includes(key)) return `${PACKAGE_JSON_FILE}'s ${shown} is no longer a setting, and nothing reads it: delete it`;
  const maybeClosest = closestKey({ key, known });
  const hint = Option.match(maybeClosest, {
    onNone: () => (known.length === 0 ? "" : `: the settings there are ${known.join(", ")}`),
    onSome: (closest) => `: did you mean ${[...shown.split(".").slice(0, -1), closest].join(".")}?`,
  });
  return `${PACKAGE_JSON_FILE}'s ${shown} is not a setting${hint}`;
}

const Named = Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String) });

/**
 * Each key of the package's `jive` block that `schema`, the abstract's, doesn't know, as the build and the audit say it. A
 * key outside `jive` is left alone, since a package.json holds what npm and other tools read.
 */
export function findUnknownJiveKeys<A, I>(input: {
  readonly rootDir: string;
  readonly schema: Schema.Codec<A, I, never, never>;
}): Effect.Effect<ReadonlyArray<string>, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const manifestPath = resolve(input.rootDir, PACKAGE_JSON_FILE);
    const text = yield* pipe(
      (yield* FileSystem.FileSystem).readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${PACKAGE_JSON_FILE}: ${e.message}`),
    );
    const parsed = yield* parseJson({ subject: PACKAGE_JSON_FILE, text });
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(input.schema, { onExcessProperty: "error", errors: "all" })(parsed));
    if (Result.isSuccess(decoded)) return [];
    const isOwn = Option.exists(
      Option.flatMap(Schema.decodeUnknownOption(Named)(parsed), ({ name }) => name),
      (name) => name === PACKAGE_NAME,
    );
    const unknown = unexpectedKeys(decoded.failure.issue, []).filter(
      ({ path }) => path.length > 1 && Option.contains(Arr.get(path, 0), "jive") && !(isOwn && Option.contains(Arr.get(path, 1), OWN_TEMPLATE_BLOCK)),
    );
    return Arr.dedupe(unknown.map(describe));
  });
}

/** Fails naming each key of the `jive` block that `schema` doesn't know, as `findUnknownJiveKeys` says it. */
export function refuseUnknownJiveKeys<A, I>(input: {
  readonly rootDir: string;
  readonly schema: Schema.Codec<A, I, never, never>;
}): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.flatMap(findUnknownJiveKeys(input), (unknown) => (unknown.length === 0 ? Effect.void : Effect.fail(unknown.join("\n✗ "))));
}
