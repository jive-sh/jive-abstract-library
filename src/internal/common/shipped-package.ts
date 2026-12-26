import { Effect, FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { dirname, join, resolve, sep } from "node:path";
import { libraryModules, type LibraryModules } from "../modules";
import { NODE_MODULES_DIR } from "./constants";

/** Where Bun's isolated installs keep every package, each beside links to only what it depends on. */
const ISOLATED_STORE = join(NODE_MODULES_DIR, ".bun");

/**
 * The package of the jive-library that is running: a compiled command is in its `bin`, and from source this file is in its
 * `src`.
 */
export function* shippedPackageDir(): EffectGen<string, never, LibraryModules.OSPlatform> {
  const executable = yield* (yield* libraryModules.OSPlatform).getExecutablePath();
  return Bun.isStandaloneExecutable ? resolve(dirname(executable), "..") : resolve(import.meta.dir, "../../..");
}

/** Whether Bun installed this library the isolated way, its default in a workspace, and with it the package that uses it. */
export function* isInstalledIsolated(): EffectGen<boolean, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const packageDir = yield* pipe(
    (yield* FileSystem.FileSystem).realPath(yield* shippedPackageDir()),
    Effect.mapError((e) => e.message),
  );
  return packageDir.includes(`${sep}${ISOLATED_STORE}${sep}`);
}
