import { Array as Arr, Data, Option } from "effect";

/*
 * Which calls read files or start processes, told apart by the file that declares what is called and its name, so that an
 * alias or a re-export can't hide one. A call whose path or command the code computes could read or run anything, so a test
 * that reaches one runs for every change it could see.
 */

/** What a call does outside the program, as far as choosing tests goes. */
export type CallEffect = Data.TaggedEnum<{
  /** Reads a file or lists a folder. */
  Reads: {};
  /** Starts a process, which may run any of the package's code. */
  Starts: {};
  Neither: {};
}>;
export const CallEffect = Data.taggedEnum<CallEffect>();

/** What a spawned process runs, as far as its command words alone say. */
export type CommandKind = Data.TaggedEnum<{
  /** A file-blind system program that neither runs package code nor reads working files or repository state. */
  OutsideTool: {};
  /** A script runner given a module path as its script. */
  Script: { readonly script: string };
  /** `bun -e <code>` or `bun --eval <code>` with a constant code string to parse as a module. */
  BunEval: { readonly code: string };
  /** Anything else: a tool that may read files or repo state (such as `git`), `bun run`, `bunx`, or computed words. */
  Computed: {};
}>;
export const CommandKind = Data.taggedEnum<CommandKind>();

/** Node's and Bun's `fs` calls that read: names that start with these words. */
const NODE_FS_READ = /^(?:read|exists|stat|lstat|access|opendir|open|createReadStream|watch|glob|cp|copyFile|realpath)/;
/** Effect's FileSystem methods that read. */
const EFFECT_FS_READ = /^(?:read|exists|stat|access|open|copy|watch|stream|realPath)/;

interface Classifier {
  /** The declaring file, as a lower-case path with `/` separators. */
  readonly declaredIn: RegExp;
  readonly effectOf: (name: string) => CallEffect;
}

const CLASSIFIERS: ReadonlyArray<Classifier> = [
  {
    declaredIn: /\/(?:@types\/node|bun-types)\/(?:fs|fs\/promises)\.d\.ts$/,
    effectOf: (name) => (NODE_FS_READ.test(name) ? CallEffect.Reads() : CallEffect.Neither()),
  },
  { declaredIn: /\/(?:@types\/node|bun-types)\/child_process\.d\.ts$/, effectOf: () => CallEffect.Starts() },
  {
    declaredIn: /\/bun-types\//,
    effectOf: (name) => {
      if (["file", "Glob", "scan", "scanSync", "build"].includes(name)) return CallEffect.Reads();
      if (["spawn", "spawnSync", "$"].includes(name)) return CallEffect.Starts();
      return CallEffect.Neither();
    },
  },
  {
    declaredIn: /\/(?:effect|@effect\/platform[^/]*)\/(?:.*\/)?filesystem\.(?:d\.)?ts$/,
    effectOf: (name) => (EFFECT_FS_READ.test(name) ? CallEffect.Reads() : CallEffect.Neither()),
  },
  { declaredIn: /\/(?:effect|@effect\/platform[^/]*)\/(?:.*\/)?(?:childprocess|command|commandexecutor)\.(?:d\.)?ts$/, effectOf: () => CallEffect.Starts() },
  {
    // jive-abstract-library's own process module, in the library and in every package that uses it.
    declaredIn: /(?:^|\/)os-platform\/(?:interface|impl)\.(?:d\.)?ts$/,
    effectOf: (name) => {
      if (["spawnProcess", "runDetached", "startDetached"].includes(name)) return CallEffect.Starts();
      if (name === "compileExecutable") return CallEffect.Reads();
      return CallEffect.Neither();
    },
  },
];

export function classifyCall(input: { readonly declaredIn: string; readonly name: string }): CallEffect {
  const path = input.declaredIn.replaceAll("\\", "/").toLowerCase();
  return Option.match(
    Arr.findFirst(CLASSIFIERS, ({ declaredIn }) => declaredIn.test(path)),
    { onNone: () => CallEffect.Neither(), onSome: ({ effectOf }) => effectOf(input.name) },
  );
}

/**
 * Programs that are strictly file-blind: they never execute package code and never read package working files,
 * directory listings, or repository state regardless of their arguments or working directory. Tools that inspect
 * a checkout or read files by path (`git`, `gh`, `tar`, `zip`, `unzip`, `gzip`, `cp`, `mv`, `ln`, `ls`, `cat`,
 * `ssh-keygen`, `codesign`, `xattr`, `open`, `xdg-open`, etc.) are deliberately excluded.
 */
const OUTSIDE_TOOLS: ReadonlySet<string> = new Set([
  "echo",
  "true",
  "false",
  "sleep",
  "whoami",
  "id",
  "uname",
  "sw_vers",
  "ps",
  "pgrep",
  "kill",
  "taskkill",
  "tasklist",
]);

/** Programs that run the script named by their first argument that isn't a flag. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "deno", "tsx", "ts-node"]);

/**
 * Runner flags that load extra modules, evaluate code, or change the working directory before the script runs.
 * Seeing any of these before the script means the process can reach code beyond the script argument alone.
 */
const UNSAFE_RUNNER_FLAGS: ReadonlySet<string> = new Set([
  "-r",
  "--require",
  "--import",
  "--preload",
  "--loader",
  "--cwd",
  "-C",
  "--config",
  "-c",
  "--env-file",
  "-p",
  "--print",
  "--eval",
  "-e",
]);

const MODULE_PATH = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const programNameOf = (program: string): Option.Option<string> =>
  Option.map(Option.fromUndefinedOr(program.replaceAll("\\", "/").split("/").pop()), (name) => name.replace(/\.exe$/i, ""));

/** Whether the path a read names is written out, so that the literals of the code say which file it is. */
export const isResolvedRead = (words: ReadonlyArray<Option.Option<string>>): boolean => Option.exists(Arr.head(words), Option.isSome);

/**
 * Classifies a spawned process from its evaluated command words: a file-blind outside tool, a script runner given
 * a module path, `bun -e <code>` with a constant code string, or a computed/opaque command.
 */
export function classifyCommand(words: ReadonlyArray<Option.Option<string>>): CommandKind {
  const maybeProgram = Option.flatten(Arr.head(words));
  if (Option.isNone(maybeProgram)) return CommandKind.Computed();
  const maybeName = programNameOf(maybeProgram.value);
  if (Option.isNone(maybeName)) return CommandKind.Computed();
  const name = maybeName.value;
  if (OUTSIDE_TOOLS.has(name)) return CommandKind.OutsideTool();
  if (!SCRIPT_RUNNERS.has(name)) return CommandKind.Computed();

  const rest = words.slice(1);
  for (let index = 0; index < rest.length; index += 1) {
    const maybeWord = Option.flatten(Arr.get(rest, index));
    if (Option.isNone(maybeWord)) return CommandKind.Computed();
    const word = maybeWord.value;
    if (name === "bun" && (word === "-e" || word === "--eval")) {
      const maybeCode = Option.flatten(Arr.get(rest, index + 1));
      return Option.match(maybeCode, {
        onNone: () => CommandKind.Computed(),
        onSome: (code) => CommandKind.BunEval({ code }),
      });
    }
    if (word.startsWith("-")) {
      const flagName = Option.getOrElse(Arr.head(word.split("=")), () => word);
      if (UNSAFE_RUNNER_FLAGS.has(flagName)) return CommandKind.Computed();
      continue;
    }
    return MODULE_PATH.test(word) ? CommandKind.Script({ script: word }) : CommandKind.Computed();
  }
  return CommandKind.Computed();
}

/**
 * Whether the code the process runs is known from the command words alone: a file-blind outside program, or a runtime
 * given a script by a literal path. `bun -e` requires parsing its code and verifying `cwd`, so it is classified separately.
 */
export function isResolvedCommand(words: ReadonlyArray<Option.Option<string>>): boolean {
  const kind = classifyCommand(words);
  return kind._tag === "OutsideTool" || kind._tag === "Script";
}
