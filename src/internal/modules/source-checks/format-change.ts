import { Effect, FileSystem, Option, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { dirname, join } from "node:path";
import { libraryModules, type LibraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import { named, runBunTool } from "./shipped-bun";

/** What `git diff` exits with when the files differ. */
const DIFFERENT = 1;

/** The folders of the scratch copy, by name: `git diff --no-prefix` makes them the patch's own `a/` and `b/`. */
const BEFORE = "a";
const AFTER = "b";

const fsOp = <A, R>(effect: Effect.Effect<A, { readonly message: string }, R>): Effect.Effect<A, string, R> =>
  pipe(
    effect,
    Effect.mapError((e) => e.message),
  );

/**
 * The change `bun fmt` with `args` wants in `files` of the package in `rootDir`, as a patch that `git apply` takes in the
 * package's folder. Its paths start from the top of the git working tree, as `git apply` reads them there, so it changes the
 * package's files whether the package is the whole repository or a folder in one.
 *
 * The package's files are only read: copies of them are formatted in a temporary folder, which is removed however this ends,
 * interrupted included. Fails, saying why, when the change can't be made out, or when formatting a copy changes nothing.
 */
export function* formatChange(input: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  readonly args: ReadonlyArray<string>;
}): EffectGen<string, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const { rootDir, files, args } = input;
  const osPlatform = yield* libraryModules.OSPlatform;
  const fs = yield* FileSystem.FileSystem;
  const git = (cwd: string, gitArgs: ReadonlyArray<string>) =>
    osPlatform.spawnProcess({ ...SPAWN_PROCESS_DEFAULTS, command: "git", args: gitArgs, maybeCwd: Option.some(cwd) });

  const fromTop = yield* git(rootDir, ["rev-parse", "--show-prefix"]);
  if (fromTop.exitCode !== 0) return yield* Effect.fail(`git rev-parse --show-prefix exited ${fromTop.exitCode}: ${fromTop.stderr.trim()}`);
  // Empty at the top of the working tree, and else the package's folder from there, ending in `/`.
  const prefix = fromTop.stdout.replace(/\n$/, "");

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const scratch = yield* fsOp(fs.makeTempDirectoryScoped({ prefix: "jive-fmt-" }));
      const before = join(scratch, BEFORE, prefix);
      const after = join(scratch, AFTER, prefix);
      for (const file of files) {
        for (const copy of [join(before, file), join(after, file)]) {
          yield* fsOp(fs.makeDirectory(dirname(copy), { recursive: true }));
          yield* fsOp(fs.copyFile(join(rootDir, file), copy));
        }
      }

      // In the copy, by the shipped settings alone: --ignore-path replaces every ignore file, which the package's own run applied already.
      const formatted = yield* runBunTool({
        tool: "fmt",
        args: [...args, "--ignore-path=/dev/null", ...named(files)],
        stdout: "ignore",
        // What it says of formatting the copy would read as if the package had been formatted, so it is only told on a failure.
        stderr: "pipe",
        maybeCwd: Option.some(after),
      });
      if (formatted.exitCode !== 0) return yield* Effect.fail(`bun fmt exited ${formatted.exitCode} formatting a copy of them: ${formatted.stderr.trim()}`);
      const unchanged = yield* Effect.filter(files, (file) =>
        Effect.map(fsOp(Effect.all([fs.readFile(join(before, file)), fs.readFile(join(after, file))])), ([was, is]) => Bun.deepEquals(was, is)),
      );
      if (unchanged.length > 0) return yield* Effect.fail(`formatting a copy of ${unchanged.join(", ")} changed nothing`);

      // Off: what of git's settings would make it no patch for git apply, color, an external diff tool and text conversion.
      const diff = yield* git(scratch, ["diff", "--no-index", "--no-prefix", "--no-color", "--no-ext-diff", "--no-textconv", "--", BEFORE, AFTER]);
      if (diff.exitCode !== DIFFERENT) return yield* Effect.fail(`git diff --no-index exited ${diff.exitCode}: ${diff.stderr.trim()}`);
      return diff.stdout;
    }),
  );
}
