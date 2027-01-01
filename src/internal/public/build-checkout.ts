import { Effect, FileSystem, Result, pipe } from "effect";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { LOCK_RETRY_BUDGET, retryWhileBrieflyLocked } from "../common/briefly-locked";
import { acquireUseCleanUp } from "../common/clean-up";
import { NODE_MODULES_DIR } from "../common/constants";

/** What a folder moved out of reach is renamed to, beside where it was, so a run killed before it moves it back says where it went. */
export const OUT_OF_REACH_SUFFIX = ".out-of-reach-for-jive-audit";

/** A folder moved out of reach, and where it went. */
interface MovedFolder {
  readonly path: string;
  readonly movedTo: string;
}

/** The folders a command run by `withBuildCheckoutOutOfReach` cannot reach. */
export interface BuildCheckoutOutOfReach {
  /** The checkout, as given and with its links followed, then every node_modules folder above it or above the commands' folder. */
  readonly paths: ReadonlyArray<string>;
}

/**
 * Runs `use` while `checkout`, and every node_modules folder in or above `commandDir` or above `checkout`, are renamed
 * away, so a command started from `commandDir` reaches none of them, as on a machine that never had the checkout. Each
 * folder is moved back when `use` ends, also when it fails or is interrupted (a SIGINT or SIGTERM to the audit
 * interrupts it); only a process killed outright leaves them at `<name>.out-of-reach-for-jive-audit`, beside where
 * they were. A move another process blocks is tried again for `LOCK_RETRY_BUDGET`; a folder that still can't be moved
 * back fails the audit, naming it and where it is, after the failure of `use` when that failed too.
 *
 * Renaming needs no permission or tool a runner may lack, and works on Linux and macOS. Windows refuses to rename a
 * folder that is any process's working directory, and the checkout is that of the shell and `bun run` that started
 * the audit, so the audit does not call this on Windows. Nor does it outside GitHub Actions, where other programs may
 * be using these folders.
 */
export function withBuildCheckoutOutOfReach<A, R>(
  input: { readonly checkout: string; readonly commandDir: string },
  use: (outOfReach: BuildCheckoutOutOfReach) => Effect.Effect<A, string, R>,
): Effect.Effect<A, string, R | FileSystem.FileSystem> {
  return acquireUseCleanUp(
    moveOutOfReach(input),
    ({ moved, checkoutAsGiven }) => use({ paths: [...new Set([checkoutAsGiven, ...moved.map(({ path }) => path)])] }),
    ({ moved }) => moveBack(moved),
  );
}

function moveOutOfReach(input: {
  readonly checkout: string;
  readonly commandDir: string;
}): Effect.Effect<{ readonly moved: ReadonlyArray<MovedFolder>; readonly checkoutAsGiven: string }, string, FileSystem.FileSystem> {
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

    const moved: Array<MovedFolder> = [];
    for (const path of folders) {
      const movedTo = join(dirname(path), `${basename(path)}${OUT_OF_REACH_SUFFIX}`);
      const moving = yield* Effect.result(moveFolder({ path, movedTo }));
      if (Result.isFailure(moving)) {
        const movedBack = yield* Effect.result(moveBack(moved));
        return yield* Effect.fail(Result.isFailure(movedBack) ? `${moving.failure}\n✗ ${movedBack.failure}` : moving.failure);
      }
      moved.push({ path, movedTo });
    }
    yield* Effect.log(`Moved ${folders.join(", ")} out of reach while the compiled commands run, as on a machine that never had the checkout`);
    return { moved, checkoutAsGiven: input.checkout };
  });
}

function moveFolder(folder: MovedFolder): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cannotMove = (reason: string) => `Cannot move ${folder.path} out of the compiled commands' reach: ${reason}`;
    const isTaken = yield* pipe(
      fs.exists(folder.movedTo),
      Effect.mapError((e) => cannotMove(e.message)),
    );
    if (isTaken) {
      return yield* Effect.fail(
        cannotMove(
          `${folder.movedTo} is already there, left by an audit killed before it could move it back. Move it back to ${folder.path},` +
            ` or delete it if ${folder.path} is there again, and run the audit again.`,
        ),
      );
    }
    yield* retryWhileBrieflyLocked({ operation: fs.rename(folder.path, folder.movedTo), describe: cannotMove, budget: LOCK_RETRY_BUDGET });
  });
}

/** Moves each folder back, the last moved first, and tries every one even when one fails. */
function moveBack(moved: ReadonlyArray<MovedFolder>): Effect.Effect<void, string, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    if (moved.length === 0) return;
    const fs = yield* FileSystem.FileSystem;
    const failures: Array<string> = [];
    for (const folder of [...moved].reverse()) {
      const result = yield* Effect.result(
        retryWhileBrieflyLocked({
          operation: fs.rename(folder.movedTo, folder.path),
          describe: (reason) => `Cannot move ${folder.movedTo} back to ${folder.path}: ${reason}. Move it back before anything else uses it.`,
          budget: LOCK_RETRY_BUDGET,
        }),
      );
      if (Result.isFailure(result)) failures.push(result.failure);
    }
    // The command prints the first `✗` itself.
    if (failures.length > 0) return yield* Effect.fail(failures.join("\n✗ "));
    yield* Effect.log(`Moved ${moved.map(({ path }) => path).join(", ")} back`);
  });
}

/** Every folder above `folder`, the nearest first, up to the root. */
function foldersAbove(folder: string): ReadonlyArray<string> {
  const parent = dirname(folder);
  return parent === folder ? [] : [parent, ...foldersAbove(parent)];
}

function isInside(input: { readonly folder: string; readonly container: string }): boolean {
  const path = relative(input.container, input.folder);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}
