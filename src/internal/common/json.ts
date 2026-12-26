import { Effect, Formatter } from "effect";

/** What went wrong, from whatever a JavaScript API threw. */
export const errorMessage = (thrown: unknown): string => (thrown instanceof Error ? thrown.message : String(thrown));

/** Parses JSON text; `subject` is what a failure says isn't valid JSON, with the parser's own message. */
export const parseJson = (input: { readonly subject: string; readonly text: string }): Effect.Effect<unknown, string> =>
  Effect.try({
    try: (): unknown => JSON.parse(input.text),
    catch: (thrown) => `${input.subject} is not valid JSON: ${errorMessage(thrown)}`,
  });

/** A value as a JSON file holds it: indented by two spaces, ending in a newline. */
export const jsonFileText = (value: unknown): string => `${Formatter.formatJson(value, { space: 2 })}\n`;
