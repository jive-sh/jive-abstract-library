import { Option, Schema, pipe } from "effect";

/**
 * Reads the named groups of a pattern out of a text, decoded with `groups`; none when the text doesn't match. The pattern
 * and the schema are written together, so a match the schema refuses is a mistake in this code, and throws.
 */
export const namedGroups =
  <S extends Schema.ConstraintDecoder<unknown>>(pattern: RegExp, groups: S) =>
  (text: string): Option.Option<S["Type"]> =>
    pipe(
      Option.fromNullOr(pattern.exec(text)),
      Option.map((match) => Schema.decodeUnknownSync(groups)(Option.getOrElse(Option.fromUndefinedOr(match.groups), () => ({})))),
    );
