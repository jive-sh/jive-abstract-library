import { Array as Arr, Effect, Option, Result } from "effect";
import { listChoices } from "./choices";
import { HELP_FLAGS, REMOVE_COMPLETION_FLAG, SET_UP_COMPLETION_FLAG, VERSION_FLAG } from "./parse";
import { GROUP_DESCRIPTION, isChoice, isCommand, subcommandsOf, type Cli, type Command, type FlagSet, type Group, type Node } from "./tree";

/**
 * The help for the place in the tree reading stopped at. A choice's help lists its values, so it runs the
 * choice's `choices`; what that needs is in `R` of the CLI already.
 */
export function renderHelp<E, R>(cli: Cli<E, R>, node: Node<E, R>, path: ReadonlyArray<string>): Effect.Effect<string, never, R> {
  const isRoot = node === cli.commands;
  if (isCommand(node)) return Effect.succeed(commandHelp(node, path));
  if (isChoice(node)) {
    return Effect.map(listChoices(node.choices), (listed) =>
      sections([
        `Usage: ${[...path, "<choice>"].join(" ")}`,
        node.description,
        Result.isSuccess(listed)
          ? listed.success.length === 0
            ? "Choices: none right now."
            : `Choices:\n${table([...listed.success].sort().map((name) => ({ name, maybeDescription: Option.none() })))}`
          : `Choices: could not be listed: ${listed.failure}`,
      ]),
    );
  }
  return Effect.succeed(groupHelp(node, path, isRoot ? rootFlags(cli.name) : []));
}

/** One line of a help table: a name, and what it is when something says. */
interface HelpRow {
  readonly name: string;
  readonly maybeDescription: Option.Option<string>;
}

const describedRow = (name: string, description: string): HelpRow => ({ name, maybeDescription: Option.some(description) });

const HELP_ROW = describedRow(HELP_FLAGS.join(", "), "Show this help");

/** The flags only a CLI's root takes, with what each does. */
const rootFlags = (cliName: string): ReadonlyArray<HelpRow> => [
  describedRow(VERSION_FLAG, "Print the version"),
  describedRow(SET_UP_COMPLETION_FLAG, `Turn on Tab completion for ${cliName} in your shell`),
  describedRow(REMOVE_COMPLETION_FLAG, `Turn off Tab completion for ${cliName} in your shell`),
];

function groupHelp(group: Group, path: ReadonlyArray<string>, ownFlags: ReadonlyArray<HelpRow>): string {
  const commands = subcommandsOf(group).map(({ name, node }) => ({ name, maybeDescription: nodeDescription(node) }));
  return sections([
    `Usage: ${[...path, "<command>"].join(" ")}`,
    commands.length === 0 ? "Commands: none." : `Commands:\n${table(commands)}`,
    `Flags:\n${table([HELP_ROW, ...ownFlags])}`,
  ]);
}

function commandHelp(command: Command<FlagSet, unknown, unknown>, path: ReadonlyArray<string>): string {
  if (command.passesWordsThrough) {
    return sections([
      `Usage: ${[...path, "[<arguments>…]"].join(" ")}`,
      command.description,
      `Every word after '${path.join(" ")}' goes to the program it runs, flags included; only ${HELP_FLAGS.join(" or ")} as the first word shows this help.`,
    ]);
  }
  const declared = Object.entries(command.flags).map(([name, flag]) =>
    describedRow(flag._tag === "BooleanFlag" ? `--${name}` : `--${name} <value>`, flag.description),
  );
  return sections([`Usage: ${[...path, "[flags]"].join(" ")}`, command.description, `Flags:\n${table([...declared, HELP_ROW])}`]);
}

/** Group help and shell completion share one row per command. The command's own help keeps the full text. */
export function nodeDescription(node: Node): Option.Option<string> {
  const maybeText = isCommand(node) || isChoice(node)
    ? Option.some(node.description)
    : GROUP_DESCRIPTION in node && typeof node[GROUP_DESCRIPTION] === "string"
      ? Option.some(node[GROUP_DESCRIPTION])
      : Option.none<string>();
  return Option.flatMap(maybeText, (text) => Arr.head(text.split(/\r?\n/, 1)));
}

function sections(parts: ReadonlyArray<string>): string {
  return `${parts.join("\n\n")}\n`;
}

/** Names, then their descriptions lined up. */
function table(rows: ReadonlyArray<HelpRow>): string {
  const width = Math.max(...rows.map(({ name }) => name.length));
  return rows
    .map(({ name, maybeDescription }) =>
      Option.match(maybeDescription, {
        onNone: () => `  ${name}`,
        onSome: (description) => `  ${name.padEnd(width)}   ${description}`,
      }),
    )
    .join("\n");
}
