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

/** Programs that never run the package's code, whatever their arguments. */
const OUTSIDE_TOOLS: ReadonlySet<string> = new Set([
  "git",
  "gh",
  "tar",
  "unzip",
  "zip",
  "gzip",
  "chmod",
  "chown",
  "cp",
  "mv",
  "rm",
  "mkdir",
  "ln",
  "ls",
  "cat",
  "echo",
  "true",
  "false",
  "which",
  "where",
  "whoami",
  "id",
  "uname",
  "sw_vers",
  "ssh-keygen",
  "codesign",
  "xattr",
  "security",
  "defaults",
  "launchctl",
  "systemctl",
  "loginctl",
  "schtasks",
  "reg",
  "taskkill",
  "tasklist",
  "ps",
  "pgrep",
  "kill",
  "lsof",
  "open",
  "xdg-open",
  "sleep",
]);

/** Programs that run the script named by their first argument that isn't a flag. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["bun", "node", "deno", "tsx", "ts-node"]);

const MODULE_PATH = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** Whether the path a read names is written out, so that the literals of the code say which file it is. */
export const isResolvedRead = (words: ReadonlyArray<Option.Option<string>>): boolean => Option.exists(Arr.head(words), Option.isSome);

/**
 * Whether the code the process runs is known from the source: an outside program, or a runtime given a script by a literal
 * path, which the test's literals then name. A package's own command, `bun run`, `bunx` or a computed word is not.
 */
export function isResolvedCommand(words: ReadonlyArray<Option.Option<string>>): boolean {
  const maybeProgram = Option.flatten(Arr.head(words));
  if (Option.isNone(maybeProgram)) return false;
  const maybeName = Option.fromUndefinedOr(maybeProgram.value.replaceAll("\\", "/").split("/").pop());
  if (Option.exists(maybeName, (name) => OUTSIDE_TOOLS.has(name))) return true;
  if (!Option.exists(maybeName, (name) => SCRIPT_RUNNERS.has(name))) return false;
  const maybeScript = Arr.findFirst(words.slice(1), (maybeWord) => !Option.exists(maybeWord, (text) => text.startsWith("-")));
  return Option.exists(Option.flatten(maybeScript), (script) => MODULE_PATH.test(script));
}
