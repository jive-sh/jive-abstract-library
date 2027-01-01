import { Effect, Option } from "effect";

/**
 * What a CLI is made of: groups of named subcommands, choices whose values are listed at run time, and the
 * commands that run. A CLI author builds the tree with the constructors here; the parser, help and Tab
 * completion all walk the same tree, so what Tab offers is always what the parser accepts.
 *
 * Every piece an author writes that does work (a command's `run`, a choice's or a flag's `choices`) is a
 * generator function in Effect's own shape, the one `Effect.gen` takes, so the errors and services it needs are
 * inferred from what it yields and carried up the tree to `Cli.run`'s type.
 */

/** What a pass-through command's `complete` is given: the words typed after the command, and the one the cursor is on. */
export interface PassThroughWords {
  /** The words before the cursor's, each exactly as typed. */
  readonly typed: ReadonlyArray<string>;
  /** The word the cursor is on, "" right after a space. */
  readonly current: string;
}

/** Any effect a generator may yield. */
type AnyEffect = Effect.Effect<unknown, unknown, unknown>;

type ErrorOf<Eff> = [Eff] extends [never] ? never : [Eff] extends [Effect.Effect<infer _A, infer E, infer _R>] ? E : never;
type ServicesOf<Eff> = [Eff] extends [never] ? never : [Eff] extends [Effect.Effect<infer _A, infer _E, infer R>] ? R : never;

/**
 * Lists the values Tab offers at one position. Runs on every Tab press, and for a choice also in its help, which both
 * report a failure instead of failing, so what it fails with is not tracked.
 */
export type ListChoices<R> = Effect.Effect<ReadonlyArray<string>, unknown, R>;

export class BooleanFlag {
  readonly _tag = "BooleanFlag";
  declare readonly _Value: boolean;
  declare readonly _R: never;
  constructor(readonly description: string) {}
}

export class StringFlag<R> {
  readonly _tag = "StringFlag";
  declare readonly _Value: Option.Option<string>;
  declare readonly _R: R;
  constructor(
    readonly description: string,
    readonly maybeChoices: Option.Option<ListChoices<R>>,
  ) {}
}

export type Flag<R = unknown> = BooleanFlag | StringFlag<R>;
export type FlagSet<R = unknown> = { readonly [name: string]: Flag<R> };
/** The flags of a command that declares none. */
export type NoFlags = Record<never, never>;

/** The parsed value of each declared flag: whether a boolean flag was given, and a string flag's value if it was. */
export type FlagValues<Flags extends FlagSet> = {
  readonly [K in keyof Flags]: Flags[K]["_Value"];
};

type FlagServices<Flags extends FlagSet> = Flags[keyof Flags]["_R"];

/** What a command's `run` receives. */
export interface CommandInput<Flags extends FlagSet> {
  readonly flags: FlagValues<Flags>;
  /** The words after the command that are not flags, including everything after `--`. Never checked. */
  readonly args: ReadonlyArray<string>;
}

/** What a command does with what was typed after it. */
interface Program<Flags extends FlagSet, E, R> {
  run(input: CommandInput<Flags>): Effect.fn.Return<void, E, R>;
}

/**
 * A command that runs. `E` is what its `run` can fail with; `R` is the services its `run` and its flags'
 * `choices` need. `passesWordsThrough` is true for a `passThroughCommand`.
 */
export class Command<Flags extends FlagSet, E, R> {
  readonly _tag = "Command";
  declare readonly _E: E;
  declare readonly _R: R;
  constructor(
    readonly description: string,
    readonly flags: Flags,
    private readonly program: Program<Flags, E, R>,
    readonly passesWordsThrough: boolean,
    /** What Tab offers after a `passThroughCommand`, when it says. */
    readonly maybeCompleteWords: Option.Option<(words: PassThroughWords) => ListChoices<R>>,
  ) {}

  *run(input: CommandInput<Flags>): Effect.fn.Return<void, E, R> {
    yield* this.program.run(input);
  }
}

/**
 * One word whose possible values are listed at run time, followed by whatever `next` builds for the value
 * given. `E` and `R` are those of the subtree after it, plus the services its `choices` needs; a failing
 * `choices` never fails the CLI (help and Tab report it instead), so its errors are not part of `E`.
 */
export class Choice<E, R> {
  readonly _tag = "Choice";
  declare readonly _E: E;
  declare readonly _R: R;
  constructor(
    readonly description: string,
    readonly choices: ListChoices<R>,
    readonly next: (value: string) => Node<E, R>,
  ) {}
}

/** A symbol leaves every possible command name available to the parser. */
export const GROUP_DESCRIPTION = Symbol("CLI group description");

/** A plain object naming its subcommands. */
export interface Group<E = unknown, R = unknown> {
  readonly [name: string]: Node<E, R>;
}

/** Give a group a summary in its parent's help and Tab completion. Plain groups still work without a description. */
export const group = <const Commands extends Group>(description: string, commands: Commands) => ({ ...commands, [GROUP_DESCRIPTION]: description });

/** Keep old spellings callable by name without advertising them in help or Tab completion. */
export function withAliases<const Commands extends Group, const Aliases extends Group>(commands: Commands, aliases: Aliases): Commands & Aliases {
  const result = { ...commands, ...aliases };
  for (const name of Object.keys(aliases)) {
    if (Object.hasOwn(commands, name)) throw new Error(`The alias '${name}' conflicts with a command`);
    // The parser looks up own keys. Help and completion enumerate the public ones.
    Object.defineProperty(result, name, { enumerable: false });
  }
  return result;
}

/** Anything a CLI's tree holds: `E` is what running what is under it can fail with, `R` the services that needs. */
export type Node<E = unknown, R = unknown> = Command<FlagSet<R>, E, R> | Choice<E, R> | Group<E, R>;

// Read through the phantom fields rather than with `infer`, which infers `unknown` from a field typed `never`. A `Group<E, R>`
// holds groups like itself, which can add nothing to the commands and choices beside them, so the walk leaves them out.
export type NodeErrors<N> = N extends Command<FlagSet, unknown, unknown> | Choice<unknown, unknown>
  ? N["_E"]
  : N extends Group
    ? NodeErrors<Exclude<N[keyof N], N>>
    : never;

export type NodeServices<N> = N extends Command<FlagSet, unknown, unknown> | Choice<unknown, unknown>
  ? N["_R"]
  : N extends Group
    ? NodeServices<Exclude<N[keyof N], N>>
    : never;

/** A whole CLI: the name it is invoked by and its top-level commands. */
export class Cli<E, R> {
  declare readonly _E: E;
  declare readonly _R: R;
  constructor(
    readonly name: string,
    readonly commands: Group<E, R>,
  ) {}
}

export function make<const Commands extends Group>(
  name: string,
  commands: Group<NodeErrors<Commands>, NodeServices<Commands>> & Commands,
): Cli<NodeErrors<Commands>, NodeServices<Commands>> {
  return new Cli<NodeErrors<Commands>, NodeServices<Commands>>(name, commands);
}

/** What an author says of each command, choice and flag, for help and Tab to show. */
interface Described {
  readonly description: string;
}

interface ListsChoices<Eff extends AnyEffect> {
  choices(): Generator<Eff, ReadonlyArray<string>, never>;
}

interface LeadsTo<Next extends Node> {
  next(value: string): Next;
}

/** `next` is given twice: once to infer what it leads to, and once as the node of errors and services that is. */
type ChooseOptions<Eff extends AnyEffect, Next extends Node> = Described &
  ListsChoices<Eff> &
  LeadsTo<Node<NodeErrors<Next>, NodeServices<Next>>> &
  LeadsTo<Next>;

export function choose<Eff extends AnyEffect, Next extends Node>(
  options: ChooseOptions<Eff, Next>,
): NoInfer<Choice<NodeErrors<Next>, ServicesOf<Eff> | NodeServices<Next>>> {
  return choiceOf<NodeErrors<Next>, NodeServices<Next>, ServicesOf<Eff>>({
    description: options.description,
    choices: Effect.gen(() => options.choices()),
    next: (value) => options.next(value),
  });
}

/** A choice needs what listing its values needs (`Listing`) and what the subtree after it does (`R`). */
const choiceOf = <E, R, Listing>(input: {
  readonly description: string;
  readonly choices: ListChoices<Listing>;
  readonly next: (value: string) => Node<E, R>;
}): Choice<E, Listing | R> => new Choice<E, Listing | R>(input.description, input.choices, input.next);

interface CommandOptions<Flags extends FlagSet, Eff extends AnyEffect> extends Described {
  /** The command's flags by name, `{}` when it takes none. */
  readonly flags: Flags;
  run(input: CommandInput<Flags>): Generator<Eff, void, never>;
}

// The return types of `choose`, `command` and `flag.stringWithChoices` wrap their type parameters in NoInfer: inside `make`,
// the expected type of each subcommand is `Node`, whose `unknown`s would otherwise be inferred, erasing them.
export function command<const Flags extends FlagSet, Eff extends AnyEffect = never>(
  options: CommandOptions<Flags, Eff>,
): Command<NoInfer<Flags>, ErrorOf<NoInfer<Eff>>, ServicesOf<NoInfer<Eff>> | FlagServices<NoInfer<Flags>>> {
  return new Command(
    options.description,
    options.flags,
    {
      *run(input: CommandInput<Flags>) {
        yield* Effect.gen(() => options.run(input));
      },
    },
    false,
    Option.none(),
  );
}

interface PassThroughOptions<Eff extends AnyEffect, CompleteEff extends AnyEffect> extends Described {
  run(input: { readonly args: ReadonlyArray<string> }): Generator<Eff, void, never>;
  /** Lists what the word being typed may be, and Tab offers those that start with it; with none, Tab offers nothing. */
  readonly maybeComplete: Option.Option<(words: PassThroughWords) => Generator<CompleteEff, ReadonlyArray<string>, never>>;
}

/**
 * A command that runs another program with the words typed after it, exactly as typed: `-p 2222`, `--` and any other
 * flag are the program's, so it declares no flags of its own. Only `--help` or `-h` as the first word shows the
 * command's own help; anywhere after that it goes to the program too.
 */
export function passThroughCommand<Eff extends AnyEffect = never, CompleteEff extends AnyEffect = never>(
  options: PassThroughOptions<Eff, CompleteEff>,
): Command<NoFlags, ErrorOf<NoInfer<Eff>>, ServicesOf<NoInfer<Eff>> | ServicesOf<NoInfer<CompleteEff>>> {
  return new Command<NoFlags, ErrorOf<Eff>, ServicesOf<Eff> | ServicesOf<CompleteEff>>(
    options.description,
    {},
    {
      *run({ args }) {
        yield* Effect.gen(() => options.run({ args }));
      },
    },
    true,
    Option.map(options.maybeComplete, (complete) => (words) => Effect.gen(() => complete(words))),
  );
}

export const flag = {
  /** A flag given alone, `--shallow`. Its value is whether it was given. */
  boolean: (options: Described): BooleanFlag => new BooleanFlag(options.description),
  /** A flag with a value, `--branch main` or `--branch=main`. Its value is `Option.none()` when not given. */
  string: (options: Described): StringFlag<never> => new StringFlag(options.description, Option.none()),
  /** A `string` flag after which Tab offers what `choices` lists. */
  stringWithChoices: <Eff extends AnyEffect = never>(options: Described & ListsChoices<Eff>): StringFlag<ServicesOf<NoInfer<Eff>>> =>
    new StringFlag(options.description, Option.some(Effect.gen(() => options.choices()))),
};

export function isCommand<E, R>(node: Node<E, R>): node is Command<FlagSet<R>, E, R> {
  return node instanceof Command;
}

export function isChoice<E, R>(node: Node<E, R>): node is Choice<E, R> {
  return node instanceof Choice;
}

/** A group's subcommands by name, in the order help and Tab list them. */
export const subcommandsOf = <E, R>(group: Group<E, R>): ReadonlyArray<{ readonly name: string; readonly node: Node<E, R> }> =>
  Object.entries(group)
    .map(([name, node]) => ({ name, node }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));

/** What running a CLI can fail with, from its commands' `run`. */
export type Errors<C> = C extends Cli<unknown, unknown> ? C["_E"] : never;
/** The services a CLI's commands and choices need. */
export type Services<C> = C extends Cli<unknown, unknown> ? C["_R"] : never;
