import { Array as Arr, Effect, Option, Schema, pipe, type FileSystem } from "effect";
import type { EffectGen } from "effective-modules";
import { dirname, isAbsolute, join, resolve } from "node:path";
import * as ts from "typescript";
import type { LibraryModules } from "..";
import { NODE_MODULES_DIR, PACKAGE_JSON_FILE } from "../../common/constants";
import { findPackage } from "../installed-package/find-package";
import { readManifestFile } from "../package/manifest-file";
import { isInstalledIsolated, shippedPackageDir } from "../installed-package/shipped-package";

export const TSCONFIG_FILE = "tsconfig.json";

/** The files TypeScript checks, declarations included. Plain JavaScript declares no types to check. */
export const TYPESCRIPT_FILE = /\.(?:[cm]?ts|tsx)$/;

const TypeScriptManifest = Schema.Struct({ bin: Schema.Struct({ tsc: Schema.String }) });

/**
 * The folder of the TypeScript the package itself installs, which the build emits with and the audit type-checks with, so
 * both report what the package's own `tsc` reports. A package that gets this library through another abstract may not depend
 * on TypeScript, and then uses the one installed for this library, whose peer dependency it is.
 */
export function* typeScriptDir(rootDir: string): EffectGen<string, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const maybePackageDir = yield* findPackage({ name: "typescript", folders: [rootDir, yield* shippedPackageDir()] });
  return Option.isSome(maybePackageDir)
    ? maybePackageDir.value
    : yield* Effect.fail("TypeScript is not installed: add typescript to the package's devDependencies");
}

/** The program that runs that TypeScript's `tsc`, as a command and its first arguments. */
export function* typeScriptCompiler(
  rootDir: string,
): EffectGen<{ readonly command: string; readonly args: ReadonlyArray<string> }, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const packageDir = yield* typeScriptDir(rootDir);
  const manifestPath = join(packageDir, PACKAGE_JSON_FILE);
  const { bin } = yield* pipe(
    Schema.decodeUnknownEffect(TypeScriptManifest)(yield* readManifestFile(manifestPath)),
    Effect.mapError((e) => `${manifestPath} names no tsc command: ${e.message}`),
  );
  // Through node, as the command's own first line asks, so it runs whether or not an install marked the file executable.
  return { command: "node", args: [resolve(packageDir, bin.tsc)] };
}

/** What a package's tsconfig.json says, with what it extends; none when the package has none. Fails on one TypeScript can't read. */
export function* readTsconfig(rootDir: string): EffectGen<Option.Option<ts.ParsedCommandLine>, string> {
  const path = resolve(rootDir, TSCONFIG_FILE);
  return ts.sys.fileExists(path) ? Option.some(yield* parseTsconfig({ path, extendedConfigCache: new Map() })) : Option.none();
}

/**
 * What the tsconfig.json at `path` says, with what it extends. Fails on one TypeScript can't read. TypeScript fills
 * `extendedConfigCache` with every config it extends, itself or through another.
 */
export function* parseTsconfig(input: {
  readonly path: string;
  readonly extendedConfigCache: Map<string, ts.ExtendedConfigCacheEntry>;
}): EffectGen<ts.ParsedCommandLine, string> {
  const { path, extendedConfigCache } = input;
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
      extendedConfigCache,
    ),
  );
  return Option.isSome(maybeParsed) ? maybeParsed.value : yield* Effect.fail(`Cannot read ${path}: ${problems.join("\n")}`);
}

const WrittenOptions = Schema.Struct({ compilerOptions: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)) });

/** One config of those a tsconfig.json is made of, with the compiler options written in it. */
export interface ChainedConfig {
  readonly path: string;
  readonly writtenOptions: Readonly<Record<string, unknown>>;
}

/** What a tsconfig.json says after every extends, and the configs that made it: itself first, then each it extends. */
export interface TsconfigChain {
  readonly options: ts.CompilerOptions;
  readonly configs: ReadonlyArray<ChainedConfig>;
}

export function* readTsconfigChain(path: string): EffectGen<TsconfigChain, string> {
  const extendedConfigCache = new Map<string, ts.ExtendedConfigCacheEntry>();
  const { options } = yield* parseTsconfig({ path, extendedConfigCache });
  const paths = [path, ...Array.from(extendedConfigCache.values(), ({ extendedResult }) => extendedResult.fileName)];
  const configs = paths.map((each) => ({
    path: each,
    writtenOptions: pipe(
      Option.fromUndefinedOr(ts.sys.readFile(each)),
      Option.flatMap((text) => Schema.decodeUnknownOption(WrittenOptions)(ts.parseConfigFileTextToJson(each, text).config)),
      Option.flatMap(({ compilerOptions }) => compilerOptions),
      Option.getOrElse(() => ({})),
    ),
  }));
  return { options, configs };
}

const Extending = Schema.Struct({ extends: Schema.OptionFromOptionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])) });

/** A config named by a package, such as `jive-abstract-library/tsconfig.json`, and the folder of the config that extends it. */
export interface PackageConfig {
  readonly specifier: string;
  readonly from: string;
}

/**
 * The configs of packages that a tsconfig.json extends, itself or through one it extends by path. One by a path that isn't
 * there adds none: that is a mistake, and TypeScript fails on it.
 */
export function packageConfigsOf(tsconfigPath: string): ReadonlyArray<PackageConfig> {
  const found: Array<PackageConfig> = [];
  const reached = new Set([tsconfigPath]);
  // A Set visits what is added while it is walked.
  for (const path of reached) {
    const from = dirname(path);
    const maybeExtending = pipe(
      Option.fromUndefinedOr(ts.sys.readFile(path)),
      Option.flatMap((text) => Schema.decodeUnknownOption(Extending)(ts.parseConfigFileTextToJson(path, text).config)),
      Option.flatMap((config) => config.extends),
    );
    for (const specifier of Option.match(maybeExtending, { onNone: () => [], onSome: Arr.ensure })) {
      if (specifier.startsWith(".") || isAbsolute(specifier)) reached.add(resolve(from, specifier.endsWith(".json") ? specifier : `${specifier}.json`));
      else found.push({ specifier, from });
    }
  }
  return found;
}

/**
 * The files a config leads `tsc` to, by absolute path: those it names and those they import, as `tsc --listFilesOnly` lists
 * them, less what is installed. That leaves out most of what `tsc` loads, so this takes a fraction of its time.
 */
export function* filesReadBy(tsconfigPath: string): EffectGen<ReadonlySet<string>, string> {
  const { fileNames, options } = yield* parseTsconfig({ path: tsconfigPath, extendedConfigCache: new Map() });
  return yield* Effect.sync(() => {
    const own: ts.CompilerOptions = { ...options, noLib: true, types: [] };
    const host = ts.createCompilerHost(own);
    const program = ts.createProgram(fileNames, own, {
      ...host,
      fileExists: (path) => !path.includes(`/${NODE_MODULES_DIR}/`) && host.fileExists(path),
    });
    return new Set(program.getSourceFiles().map(({ fileName }) => resolve(fileName)));
  });
}

/**
 * Whether TypeScript can't find the types a dependency itself depends on: Bun's isolated install links each dependency to a
 * store, where only following the link leads to them, and the package's tsconfig.json keeps TypeScript from following.
 */
export function* cannotFollowLinks(rootDir: string): EffectGen<boolean, string, LibraryModules.OSPlatform | FileSystem.FileSystem> {
  const maybePreserved = Option.flatMapNullishOr(yield* readTsconfig(rootDir), ({ options }) => options.preserveSymlinks);
  return Option.contains(maybePreserved, true) && (yield* isInstalledIsolated());
}
