import { Array as Arr, Effect, Option, Record, Result } from "effect";
import { listChoices } from "./choices";
import { nodeDescription } from "./help";
import { HELP_FLAG, HELP_FLAGS, REMOVE_COMPLETION_FLAG, SET_UP_COMPLETION_FLAG, VERSION_FLAG, descend, splitFlag } from "./parse";
import { isChoice, isCommand, subcommandsOf, type Cli, type Command, type Flag, type FlagSet, type ListChoices, type Node, type StringFlag } from "./tree";

/**
 * What Tab offers, given the words typed after the CLI's name up to the cursor, the last one being the word
 * being completed ("" right after a space). It walks the tree the way the parser does, so it offers only what
 * the parser would accept there: a group's subcommands, a choice's listed values, a command's flags once a
 * `-` is typed, and a string flag's listed values right after the flag.
 *
 * Offers are filtered to those starting with the word being completed, so every shell gets the same list.
 */

export interface Candidate {
  readonly value: string;
  readonly description: Option.Option<string>;
}

export interface Completion {
  readonly candidates: ReadonlyArray<Candidate>;
  /** Why a listing failed, for the shell to show; the candidates are then whatever else applied. */
  readonly failure: Option.Option<string>;
}

const NOTHING: Completion = { candidates: [], failure: Option.none() };

export function complete<E, R>(cli: Cli<E, R>, words: ReadonlyArray<string>): Effect.Effect<Completion, never, R> {
  const current = Option.getOrElse(Arr.last(words), () => "");

  let node: Node<E, R> = cli.commands;
  let typed: ReadonlyArray<string> = words.slice(0, -1);
  while (!isCommand(node) && Arr.isReadonlyArrayNonEmpty(typed)) {
    const [word, ...after] = typed;
    if (word.startsWith("-")) return Effect.succeed(NOTHING);
    const maybeChild: Option.Option<Node<E, R>> = descend(node, word);
    if (Option.isNone(maybeChild)) return Effect.succeed(NOTHING);
    node = maybeChild.value;
    typed = after;
  }

  const filtered = (completion: Completion): Completion => ({
    ...completion,
    candidates: completion.candidates.filter((candidate) => candidate.value.startsWith(current)),
  });

  if (isCommand(node)) return Effect.map(completeCommand(node, typed, current), filtered);
  if (isChoice(node)) return Effect.map(fromChoices(node.choices), filtered);

  const subcommands = subcommandsOf(node).map((child) => ({ value: child.name, description: nodeDescription(child.node) }));
  const flags = current.startsWith("-")
    ? [...HELP_FLAGS, ...(node === cli.commands ? [VERSION_FLAG, SET_UP_COMPLETION_FLAG, REMOVE_COMPLETION_FLAG] : [])].map((value) => ({
        value,
        description: Option.none<string>(),
      }))
    : [];
  return Effect.succeed(filtered({ candidates: [...subcommands, ...flags], failure: Option.none() }));
}

const takesValue = <R>(flag: Flag<R>): flag is StringFlag<R> => flag._tag === "StringFlag";

function completeCommand<E, R>(command: Command<FlagSet<R>, E, R>, typed: ReadonlyArray<string>, current: string): Effect.Effect<Completion, never, R> {
  // What the words mean is up to the program it runs, so only the command can say what they may be.
  if (command.passesWordsThrough) {
    return offers(Option.map(command.maybeCompleteWords, (completeWords) => completeWords({ typed, current })));
  }
  const given = new Set<string>();
  let remaining = typed;
  while (Arr.isReadonlyArrayNonEmpty(remaining)) {
    const [word, ...after] = remaining;
    remaining = after;
    if (word === "--") return Effect.succeed(NOTHING);
    if (!word.startsWith("--")) continue;
    const { name, maybeInlineValue } = splitFlag(word);
    given.add(name);
    const maybeFlag = Option.filter(Record.get(command.flags, name), takesValue);
    if (Option.isNone(maybeFlag) || Option.isSome(maybeInlineValue)) continue;
    // The word being completed is this flag's value.
    if (after.length === 0) return offers(maybeFlag.value.maybeChoices);
    remaining = after.slice(1);
  }

  // A value typed as --flag=value is not completed, and neither is anything else that is not a flag.
  if (!current.startsWith("-") || current.includes("=")) return Effect.succeed(NOTHING);
  const unused = Object.entries(command.flags)
    .filter(([name]) => !given.has(name))
    .map(([name, flag]) => ({ value: `--${name}`, description: Option.some(flag.description) }));
  return Effect.succeed({
    candidates: [...unused, { value: HELP_FLAG, description: Option.some("Show this help") }],
    failure: Option.none(),
  });
}

/** What a listing offers; nothing where the CLI declares none. */
const offers = <R>(maybeChoices: Option.Option<ListChoices<R>>): Effect.Effect<Completion, never, R> =>
  Option.match(maybeChoices, { onNone: () => Effect.succeed(NOTHING), onSome: fromChoices });

function fromChoices<R>(choices: ListChoices<R>): Effect.Effect<Completion, never, R> {
  return Effect.map(listChoices(choices), (listed) =>
    Result.isSuccess(listed)
      ? { candidates: listed.success.map((value) => ({ value, description: Option.none<string>() })), failure: Option.none() }
      : { candidates: [], failure: Option.some(listed.failure) },
  );
}

/**
 * The reply to the shell: one candidate per line, a tab before its description. The scripts the shells
 * load (see `shell-completion/scripts.ts`) read exactly this; anything else on stdout would be offered as a
 * candidate too.
 */
export function formatCompletion(candidates: ReadonlyArray<Candidate>): string {
  return candidates
    .map(({ value, description }) =>
      Option.match(description, {
        onNone: () => value,
        onSome: (text) => `${value}\t${text.replace(/\s+/g, " ")}`,
      }),
    )
    .map((line) => `${line}\n`)
    .join("");
}
