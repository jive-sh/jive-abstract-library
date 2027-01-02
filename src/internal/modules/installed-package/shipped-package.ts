import { Effect, FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { libraryModules, type LibraryModules } from "..";
import { BUNFIG_FILE, NODE_MODULES_DIR } from "../../common/constants";

/** Where Bun's isolated installs keep every package, each beside links to only what it depends on. */
const ISOLATED_STORE = join(NODE_MODULES_DIR, ".bun");

/**
 * The package of the jive-library that is running: a compiled `jive-library` command is in its `bin`, a compiled
 * downstream abstract binary finds `jive-abstract-library` in its `node_modules`, and from source this file is in `src`.
 */
export function* shippedPackageDir(): EffectGen<string, never, LibraryModules.OSPlatform> {
  const osPlatform = yield* libraryModules.OSPlatform;
  const executable = yield* osPlatform.getExecutablePath();
  if (!Bun.isStandaloneExecutable) return resolve(import.meta.dir, "../../../..");
  const ownDir = resolve(dirname(executable), "..");
  if (existsSync(join(ownDir, BUNFIG_FILE))) return ownDir;
  const cwd = yield* osPlatform.getCurrentDirectory();
  for (const start of [dirname(executable), cwd]) {
    for (let current = resolve(start); ; current = dirname(current)) {
      const candidate = join(current, NODE_MODULES_DIR, PACKAGE_NAME);
      if (existsSync(join(candidate, BUNFIG_FILE))) return candidate;
      if (current === dirname(current)) break;
    }
  }
  return ownDir;
}

/** Whether Bun installed this library the isolated way, its default in a workspace, and with it the package that uses it. */
export function* isInstalledIsolated(): EffectGen<boolean, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const packageDir = yield* pipe(
    (yield* FileSystem.FileSystem).realPath(yield* shippedPackageDir()),
    Effect.mapError((e) => e.message),
  );
  return packageDir.includes(`${sep}${ISOLATED_STORE}${sep}`);
}
