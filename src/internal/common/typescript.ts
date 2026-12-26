import { Effect, Option, Schema, pipe, type FileSystem } from "effect";
import type { EffectGen } from "effective-modules";
import { join, resolve } from "node:path";
import * as ts from "typescript";
import type { LibraryModules } from "../modules";
import { PACKAGE_JSON_FILE } from "./constants";
import { findPackage } from "./find-package";
import { readManifestFile } from "./manifest-file";
import { isInstalledIsolated, shippedPackageDir } from "./shipped-package";

export const TSCONFIG_FILE = "tsconfig.json";

/** The files TypeScript checks, declarations included. Plain JavaScript declares no types to check. */
export const TYPESCRIPT_FILE = /\.(?:[cm]?ts|tsx)$/;

const TypeScriptManifest = Schema.Struct({ bin: Schema.Struct({ tsc: Schema.String }) });

/**
 * The program that runs `tsc`, as a command and its first arguments: the TypeScript the package itself installs, which the
 * build emits with and the audit type-checks with, so both report what the package's own `tsc` reports. A package that
 * gets this library through another abstract may not depend on TypeScript, and then uses the one installed for this
 * library, whose peer dependency it is.
 */
export function* typeScriptCompiler(
  rootDir: string,
): EffectGen<{ readonly command: string; readonly args: ReadonlyArray<string> }, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const maybePackageDir = yield* findPackage({ name: "typescript", folders: [rootDir, yield* shippedPackageDir()] });
  if (Option.isNone(maybePackageDir)) {
    return yield* Effect.fail("TypeScript is not installed: add typescript to the package's devDependencies");
  }
  const manifestPath = join(maybePackageDir.value, PACKAGE_JSON_FILE);
  const { bin } = yield* pipe(
    Schema.decodeUnknownEffect(TypeScriptManifest)(yield* readManifestFile(manifestPath)),
    Effect.mapError((e) => `${manifestPath} names no tsc command: ${e.message}`),
  );
  // Through node, as the command's own first line asks, so it runs whether or not an install marked the file executable.
  return { command: "node", args: [resolve(maybePackageDir.value, bin.tsc)] };
}

/** What a package's tsconfig.json says, with what it extends; none when the package has none. Fails on one TypeScript can't read. */
export function* readTsconfig(rootDir: string): EffectGen<Option.Option<ts.ParsedCommandLine>, string> {
  const path = resolve(rootDir, TSCONFIG_FILE);
  if (!ts.sys.fileExists(path)) return Option.none();
  const problems: Array<string> = [];
  const maybeParsed = Option.fromUndefinedOr(
    ts.getParsedCommandLineOfConfigFile(
      path,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: ({ messageText }) => {
          problems.push(ts.flattenDiagnosticMessageText(messageText, "\n"));
        },
      },
    ),
  );
  return Option.isSome(maybeParsed) ? maybeParsed : yield* Effect.fail(`Cannot read ${path}: ${problems.join("\n")}`);
}

/**
 * Whether TypeScript can't find the types a dependency itself depends on: Bun's isolated install links each dependency to a
 * store, where only following the link leads to them, and the package's tsconfig.json keeps TypeScript from following.
 */
export function* cannotFollowLinks(rootDir: string): EffectGen<boolean, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const maybePreserved = Option.flatMapNullishOr(yield* readTsconfig(rootDir), ({ options }) => options.preserveSymlinks);
  return Option.contains(maybePreserved, true) && (yield* isInstalledIsolated());
}
