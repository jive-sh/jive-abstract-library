import { Effect, FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { LOCK_RETRY_BUDGET, retryWhileBrieflyLocked } from "../modules/os-platform/briefly-locked";
import { acquireUseCleanUp } from "../modules/os-platform/clean-up";
import { NODE_MODULES_DIR } from "../common/constants";
import { runEvery } from "./run-every";

/** Beside the checkout so even a killed audit leaves the original files on the same volume, at a predictable path. */
export const OUT_OF_REACH_SUFFIX = ".out-of-reach-for-jive-audit";

interface CheckoutEntry {
  readonly path: string;
  readonly movedTo: string;
}

interface CheckoutMoves {
  readonly restore: Array<Effect.Effect<void, string>>;
  readonly paths: Array<string>;
}

export interface BuildCheckoutOutOfReach {
  /** The checkout, as given and with its links followed, then every node_modules folder above it or above the commands' folder. */
  readonly paths: ReadonlyArray<string>;
}

/**
 * Only on GitHub Actions. Linux and macOS let us rename the whole checkout. Windows keeps the shell's working
 * directory and the running audit executable in place, so move their contents and siblings instead. Register each
 * undo before the next move, so even a lock halfway through setup restores everything already moved.
 */
export function withBuildCheckoutOutOfReach<A, R>(
  input: { readonly checkout: string; readonly commandDir: string },
  use: (outOfReach: BuildCheckoutOutOfReach) => Effect.Effect<A, string, R>,
): Effect.Effect<A, string, R | FileSystem.FileSystem> {
  return acquireUseCleanUp(
    Effect.sync((): CheckoutMoves => ({ restore: [], paths: [] })),
    (moves) =>
      Effect.gen(function* () {
        yield* Effect.uninterruptible(moveOutOfReach({ ...input, moves }));
        return yield* use({ paths: [...new Set([input.checkout, ...moves.paths])] });
      }),
    (moves) =>
      Effect.gen(function* () {
        yield* runEvery(moves.restore.reverse());
        if (moves.paths.length > 0) yield* Effect.log(`Moved ${moves.paths.join(", ")} back`);
      }),
  );
}

function moveOutOfReach(input: {
  readonly checkout: string;
  readonly commandDir: string;
  readonly moves: CheckoutMoves;
}): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const realPathOf = (path: string) =>
      pipe(
        fs.realPath(path),
        Effect.mapError((e) => `Cannot find where ${path} is: ${e.message}`),
      );
    const checkout = yield* realPathOf(input.checkout);
    const commandDir = yield* realPathOf(input.commandDir);
    if (isInside({ folder: commandDir, container: checkout })) {
      return yield* Effect.fail(
        `The compiled commands must run from outside ${checkout}, which is moved out of their reach, but the temporary folder ${commandDir}` +
          ` is inside it. Set TMPDIR to a folder outside the checkout.`,
      );
    }
    const candidates = [...new Set([...foldersAbove(checkout), commandDir, ...foldersAbove(commandDir)].map((folder) => join(folder, NODE_MODULES_DIR)))];
    const folders: Array<string> = [checkout];
    for (const candidate of candidates) {
      const isThere = yield* pipe(
        fs.exists(candidate),
        Effect.mapError((e) => `Cannot tell whether ${candidate} exists: ${e.message}`),
      );
      if (isThere) folders.push(candidate);
    }

    const executable = process.platform === "win32" ? yield* realPathOf(process.execPath) : process.execPath;
    function* move(entry: CheckoutEntry): EffectGen<void, string> {
      const { path, movedTo } = entry;
      const cannotMove = (reason: string) => `Cannot move ${path} out of the compiled commands' reach: ${reason}`;
      if (process.platform === "win32" && (path === checkout || isInside({ folder: executable, container: path }))) {
        if (relative(path, executable) === "") return;
        yield* pipe(
          fs.makeDirectory(movedTo),
          Effect.mapError((e) => cannotMove(`Cannot create ${movedTo}: ${e.message}. Check for files left by an earlier audit before retrying.`)),
        );
        // Never remove a backup recursively: failed restores must leave the originals available for recovery.
        input.moves.restore.push(
          retryWhileBrieflyLocked({
            operation: fs.remove(movedTo),
            describe: (reason) => `Cannot remove ${movedTo}: ${reason}. Check for files to restore to ${path}.`,
            budget: LOCK_RETRY_BUDGET,
          }),
        );
        const names = yield* pipe(
          fs.readDirectory(path),
          Effect.mapError((e) => cannotMove(e.message)),
        );
        for (const name of [...names].sort()) yield* move({ path: join(path, name), movedTo: join(movedTo, name) });
        return;
      }

      const isTaken = yield* pipe(
        fs.exists(movedTo),
        Effect.mapError((e) => cannotMove(e.message)),
      );
      if (isTaken) return yield* Effect.fail(cannotMove(`${movedTo} already exists. Check for files to restore to ${path} before retrying.`));
      yield* retryWhileBrieflyLocked({ operation: fs.rename(path, movedTo), describe: cannotMove, budget: LOCK_RETRY_BUDGET });
      input.moves.restore.push(
        Effect.gen(function* () {
          const occupied = yield* pipe(
            fs.exists(path),
            Effect.mapError((e) => `Cannot check ${path} before restoring ${movedTo}: ${e.message}`),
          );
          if (occupied) return yield* Effect.fail(`Cannot restore ${movedTo} over a new ${path}. Move the new entry aside and restore the original.`);
          yield* retryWhileBrieflyLocked({
            operation: fs.rename(movedTo, path),
            describe: (reason) => `Cannot move ${movedTo} back to ${path}: ${reason}. Move it back before anything else uses it.`,
            budget: LOCK_RETRY_BUDGET,
          });
        }),
      );
    }

    for (const path of folders) {
      yield* move({ path, movedTo: `${path}${OUT_OF_REACH_SUFFIX}` });
      input.moves.paths.push(path);
    }
    yield* Effect.log(`Moved ${folders.join(", ")} out of reach while the compiled commands run, as on a machine that never had the checkout`);
  });
}

/** Every folder above `folder`, the nearest first, up to the root. */
function foldersAbove(folder: string): ReadonlyArray<string> {
  const parent = dirname(folder);
  return parent === folder ? [] : [parent, ...foldersAbove(parent)];
}

function isInside(input: { readonly folder: string; readonly container: string }): boolean {
  const path = relative(input.container, input.folder);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}
