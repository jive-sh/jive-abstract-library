import { Array as Arr, Data, Option, Record, String as Str } from "effect";
import { SHELLS, type Shell } from "../../modules/shell-completion/interface";
import { isChoice, isCommand, type Choice, type Cli, type Command, type FlagSet, type Group, type Node } from "./tree";

/**
 * Reading what was typed after the CLI's name into the one thing to do about it. Pure: a choice's `next` is
 * called to find the rest of the tree, but its `choices` never is, so a value is accepted whether or not it
 * would have been listed (the list is a suggestion for Tab, and may be slow or offline).
 */

export const HELP_FLAG = "--help";
export const HELP_FLAGS: ReadonlyArray<string> = [HELP_FLAG, "-h"];
export const VERSION_FLAG = "--version";
export const SET_UP_COMPLETION_FLAG = "--setup-completion";
export const REMOVE_COMPLETION_FLAG = "--remove-completion";

/*
 * Hidden flags, never offered by Tab or listed by --help: what shells, launchers and builds call a CLI with.
 * Together they are the completion protocol, versioned by COMPLETION_PROTOCOL.
 */
/** What a shell's Tab completion calls the CLI with, followed by the words typed so far. */
export const COMPGEN_FLAG = "--compgen";
/** Followed by a shell's name: prints the script that registers Tab completion, which the startup line evaluates. */
export const COMPLETION_SCRIPT_FLAG = "--completion";
/** Prints COMPLETION_PROTOCOL: how a build, or another copy of the CLI, learns this one speaks it. */
export const COMPLETION_PROTOCOL_FLAG = "--completion-protocol";
/** What the launcher runs after an install or upgrade: set up Tab completion if the user's shell lacks it. */
export const SET_UP_MISSING_COMPLETION_FLAG = "--setup-completion-if-missing";
/**
 * Changes whenever a flag above changes meaning. A launcher's build checks the command prints exactly this, since
 * the launcher comes from the jive-abstract-library that builds the package and the command from the one it
 * depends on, and the two can differ.
 */
export const COMPLETION_PROTOCOL = "1";
/**
 * The word being completed, as PowerShell's script sends it when empty: Windows PowerShell, and PowerShell calling
 * a `.cmd` file, drop an empty argument.
 */
const EMPTY_WORD_FROM_POWERSHELL = '""';
const END_OF_FLAGS = "--";

/** The root's own flags that take nothing after them. */
const ROOT_ACTION_FLAGS: ReadonlyArray<string> = [
  VERSION_FLAG,
  SET_UP_COMPLETION_FLAG,
  REMOVE_COMPLETION_FLAG,
  COMPLETION_PROTOCOL_FLAG,
  SET_UP_MISSING_COMPLETION_FLAG,
];

export type FlagValue = boolean | Option.Option<string>;

/** The one thing the typed words ask of a CLI whose commands can fail with `E` and need the services `R`. */
export type Invocation<E, R> = Data.TaggedEnum<{
  Execute: {
    readonly command: Command<FlagSet<R>, E, R>;
    readonly path: ReadonlyArray<string>;
    readonly flags: Readonly<Record<string, FlagValue>>;
    readonly args: ReadonlyArray<string>;
  };
  /** `--help` was given, or the words stopped before reaching a command. */
  Help: { readonly node: Node<E, R>; readonly path: ReadonlyArray<string> };
  Version: {};
  /** Tab was pressed; `words` are those typed after the CLI's name, the last being the one being completed. */
  Complete: { readonly words: ReadonlyArray<string> };
  SetUpCompletion: {};
  RemoveCompletion: {};
  /** The launcher asks for completion to be set up only if the user's shell lacks it. */
  SetUpMissingCompletion: {};
  CompletionScript: { readonly shell: Shell };
  CompletionProtocol: {};
  /** The words cannot be run; `node` and `path` are where reading stopped, whose help is shown with the message. */
  UsageError: { readonly message: string; readonly node: Node<E, R>; readonly path: ReadonlyArray<string> };
  /** The CLI's own definition is wrong, which no input can fix. */
  InvalidDefinition: { readonly message: string };
}>;
interface InvocationOf extends Data.TaggedEnum.WithGenerics<2> {
  readonly taggedEnum: Invocation<this["A"], this["B"]>;
}
export const Invocation = Data.taggedEnum<InvocationOf>();

export function parseInvocation<E, R>(cli: Cli<E, R>, words: ReadonlyArray<string>): Invocation<E, R> {
  const rootPath = [cli.name];
  if (!Arr.isReadonlyArrayNonEmpty(words)) return Invocation.Help({ node: cli.commands, path: rootPath });
  const [first, ...rest] = words;
  if (first === COMPGEN_FLAG) {
    const last = rest.length - 1;
    return Invocation.Complete({ words: rest.map((word, i) => (i === last && word === EMPTY_WORD_FROM_POWERSHELL ? "" : word)) });
  }

  if (first === COMPLETION_SCRIPT_FLAG) {
    const maybeOnlyWord = rest.length === 1 ? Arr.head(rest) : Option.none();
    const maybeShell = Option.flatMap(maybeOnlyWord, (word) => Arr.findFirst(SHELLS, (shell) => shell === word));
    return Option.isSome(maybeShell)
      ? Invocation.CompletionScript({ shell: maybeShell.value })
      : Invocation.UsageError({ message: `${first} takes one shell: ${SHELLS.join(", ")}.`, node: cli.commands, path: rootPath });
  }
  if (ROOT_ACTION_FLAGS.includes(first)) {
    if (rest.length > 0) {
      return Invocation.UsageError({ message: `${first} takes nothing after it.`, node: cli.commands, path: rootPath });
    }
    return first === VERSION_FLAG
      ? Invocation.Version()
      : first === SET_UP_COMPLETION_FLAG
        ? Invocation.SetUpCompletion()
        : first === REMOVE_COMPLETION_FLAG
          ? Invocation.RemoveCompletion()
          : first === COMPLETION_PROTOCOL_FLAG
            ? Invocation.CompletionProtocol()
            : Invocation.SetUpMissingCompletion();
  }

  let node: Node<E, R> = cli.commands;
  const path = [...rootPath];
  let remaining: ReadonlyArray<string> = words;
  while (!isCommand(node)) {
    if (!Arr.isReadonlyArrayNonEmpty(remaining)) return Invocation.Help({ node, path });
    const [word, ...after] = remaining;
    if (HELP_FLAGS.includes(word)) return Invocation.Help({ node, path });
    if (word.startsWith("-")) {
      const message = isChoice(node)
        ? `Expected a value after '${path.join(" ")}', got the flag '${word}'. Flags go after the command.`
        : `Unknown flag '${word}' for '${path.join(" ")}'. Flags go after the command.`;
      return Invocation.UsageError({ message, node, path });
    }
    const maybeChild: Option.Option<Node<E, R>> = descend(node, word);
    if (Option.isNone(maybeChild)) {
      return Invocation.UsageError({ message: `Unknown command '${word}' for '${path.join(" ")}'.`, node, path });
    }
    node = maybeChild.value;
    path.push(word);
    remaining = after;
  }

  const command = node;
  if (command.passesWordsThrough) {
    return Option.exists(Arr.head(remaining), (word) => HELP_FLAGS.includes(word))
      ? Invocation.Help({ node: command, path })
      : Invocation.Execute({ command, path, flags: {}, args: remaining });
  }
  const maybeInvalid = invalidFlagNames(command);
  if (Option.isSome(maybeInvalid)) return Invocation.InvalidDefinition({ message: maybeInvalid.value });

  const given = new Map<string, FlagValue>();
  const args: Array<string> = [];
  while (Arr.isReadonlyArrayNonEmpty(remaining)) {
    const [word, ...after] = remaining;
    remaining = after;
    if (word === END_OF_FLAGS) {
      args.push(...after);
      break;
    }
    if (HELP_FLAGS.includes(word)) return Invocation.Help({ node: command, path });
    if (!word.startsWith("-") || word === "-") {
      args.push(word);
      continue;
    }

    const usageError = (message: string) => Invocation.UsageError({ message, node: command, path });
    if (!word.startsWith("--")) return usageError(`Unknown flag '${word}' for '${path.join(" ")}'.`);
    const { name, maybeInlineValue } = splitFlag(word);
    const maybeFlag = Record.get(command.flags, name);
    if (Option.isNone(maybeFlag)) return usageError(`Unknown flag '--${name}' for '${path.join(" ")}'.`);
    if (given.has(name)) return usageError(`--${name} was given more than once.`);

    if (maybeFlag.value._tag === "BooleanFlag") {
      if (Option.isSome(maybeInlineValue)) return usageError(`--${name} takes no value.`);
      given.set(name, true);
      continue;
    }
    if (Option.isSome(maybeInlineValue)) {
      given.set(name, maybeInlineValue);
      continue;
    }
    const maybeValue = Option.filter(Arr.head(after), (value) => !value.startsWith("-"));
    if (Option.isNone(maybeValue)) {
      return usageError(`--${name} needs a value: --${name} <value> or --${name}=<value>.`);
    }
    given.set(name, maybeValue);
    remaining = after.slice(1);
  }

  const notGiven = Record.map(command.flags, (flag): FlagValue => (flag._tag === "BooleanFlag" ? false : Option.none()));
  return Invocation.Execute({ command, path, flags: { ...notGiven, ...Object.fromEntries(given) }, args });
}

/** A word starting with `--`, as the flag's name and the value given with it, as in `--branch=main`. */
export const splitFlag = (word: string): { readonly name: string; readonly maybeInlineValue: Option.Option<string> } =>
  Option.match(Str.indexOf("=")(word), {
    onNone: () => ({ name: word.slice(2), maybeInlineValue: Option.none() }),
    onSome: (equals) => ({ name: word.slice(2, equals), maybeInlineValue: Option.some(word.slice(equals + 1)) }),
  });

/** The node one word leads to from a group or a choice. */
export function descend<E, R>(node: Group<E, R> | Choice<E, R>, word: string): Option.Option<Node<E, R>> {
  // Own keys only: a plain object inherits `constructor`, `toString` and the rest, none of them commands.
  return isChoice(node) ? Option.some(node.next(word)) : Record.get<string, Node<E, R>>(node, word);
}

/** A flag name that could never be typed, or that `--help` would shadow, is a mistake in the CLI itself. */
function invalidFlagNames(command: Command<FlagSet, unknown, unknown>): Option.Option<string> {
  const invalid = Object.keys(command.flags).filter((name) => name === "help" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name));
  return invalid.length === 0
    ? Option.none()
    : Option.some(`Invalid flag names: ${invalid.join(", ")}. A flag name is letters, digits, '-' and '_', and 'help' is reserved.`);
}
