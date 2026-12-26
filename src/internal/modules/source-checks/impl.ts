import { Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { dirname, relative, resolve, sep } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { BUNFIG_FILE, PACKAGE_JSON_FILE } from "../../common/constants";
import { errorMessage } from "../../common/json";
import { readManifestFile } from "../../common/manifest-file";
import { libraryModules, type LibraryModules } from "../index";
import { SOURCE_CHECKS } from "./checks";
import type { ISourceChecks } from "./interface";
import { ESLINT_FILES, isSettingsFile, settingsInBunfig, settingsInPackageJson } from "./package-settings";
import { findUntypedFolders } from "./nested-packages";
import type { PackageFiles } from "./package-files";
import { requireLintingBun, runBunTool, shippedSettingsPath, type BunToolInput } from "./shipped-bun";

/** The files `bun lint` and `bun fmt` check. */
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const PatchedDependencies = Schema.Struct({ patchedDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)) });

export class SourceChecksImpl
  extends implementing(libraryModules.SourceChecks).uses(libraryModules.OSPlatform, libraryModules.Git, FileSystem.FileSystem)
  implements ISourceChecks
{
  *checkSource(): EffectGen<void, string> {
    yield* requireLintingBun(Bun.version);
    const settingsPath = yield* this.provided(shippedSettingsPath());
    if (!(yield* this.fsOp(this.getDependency(FileSystem.FileSystem).exists(settingsPath)))) {
      return yield* Effect.fail(`${settingsPath}, the lint and format settings, is missing: reinstall ${PACKAGE_NAME}`);
    }

    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    yield* this.refuse(yield* this.findOwnSettings({ rootDir, settingsPath, trackedFiles }));
    // Only now: this runs `bun lint`, which would read those settings and can fail on them first.
    const files = yield* this.listFiles({ rootDir, tool: "lint", args: [] });
    yield* this.refuse(yield* this.findHiddenFiles({ rootDir, trackedFiles, files }));

    yield* Effect.log(`Checking ${files.length} files with the settings in ${settingsPath}`);
    const untypedFolders = yield* this.provided(findUntypedFolders({ rootDir, files }));
    for (const { folder, files: untyped, total, missing } of untypedFolders) {
      yield* Effect.log(
        `The rules that need types leave out ${untyped.length} of the ${total} files in ${folder}: they import what isn't there (${missing.join(", ")})`,
      );
    }
    const untyped = untypedFolders.flatMap((each) => each.files);
    const failures: Array<string> = [];
    for (const check of SOURCE_CHECKS) {
      yield* Effect.log(`Running ${check.name}`);
      const maybeFailure = yield* pipe(
        this.provided(check.run({ rootDir, files, untyped })),
        // A check that can't run fails the audit as one that finds something does, and the others still run.
        Effect.catch((reason: string) => Effect.succeed(Option.some(reason))),
      );
      if (Option.isSome(maybeFailure)) failures.push(`${check.name} failed: ${maybeFailure.value}`);
    }
    if (failures.length > 0) return yield* Effect.fail(failures.join("\n✗ "));
  }

  private *refuse(refusals: ReadonlyArray<string>): EffectGen<void, string> {
    if (refusals.length === 0) return;
    return yield* Effect.fail(`Every package is linted and formatted with ${PACKAGE_NAME}'s settings alone, so the audit refuses:\n  ${refusals.join("\n  ")}`);
  }

  /** Each file or manifest key of the package that sets up linting or formatting, with what to do about it. */
  private *findOwnSettings(input: {
    readonly rootDir: string;
    readonly settingsPath: string;
    readonly trackedFiles: ReadonlyArray<string>;
  }): EffectGen<ReadonlyArray<string>, string> {
    const { rootDir, settingsPath, trackedFiles } = input;
    const fs = this.getDependency(FileSystem.FileSystem);
    // Git misses a file nothing has added yet, and the package's own folder is where every kind of settings file counts.
    const inPackage = new Set([...(yield* this.fsOp(fs.readDirectory(rootDir))), ...trackedFiles].filter(isSettingsFile));
    const refusals = [...inPackage].map((file) => `${file}: delete it`);

    for (let folder = dirname(rootDir); folder !== dirname(folder); folder = dirname(folder)) {
      // By name, as Bun looks for them: a folder this user can't list can still hold one that Bun opens.
      for (const path of ESLINT_FILES.map((file) => resolve(folder, file))) {
        const exists = yield* pipe(
          fs.exists(path),
          Effect.mapError((e) => {
            const reason = pipe(e.reason.cause, Option.fromNullishOr, Option.match({ onNone: () => e.message, onSome: String }));
            return `Can't tell whether ${path} is there, which bun lint would read: ${reason}`;
          }),
        );
        if (exists) refusals.push(`${path}: bun lint reads it from a folder above the package, so delete it`);
      }
    }

    const manifestPath = resolve(rootDir, PACKAGE_JSON_FILE);
    if (yield* this.fsOp(fs.exists(manifestPath))) {
      const manifest = yield* Effect.provideService(readManifestFile(manifestPath), FileSystem.FileSystem, fs);
      refusals.push(...settingsInPackageJson(Object.keys(manifest)).map((key) => `${PACKAGE_JSON_FILE}'s "${key}": delete it`));
      const { patchedDependencies } = yield* pipe(
        Schema.decodeUnknownEffect(PatchedDependencies)(manifest),
        Effect.mapError((e) => `${manifestPath}'s "patchedDependencies" can't be read: ${e.message}`),
      );
      const patched = Object.keys(Option.getOrElse(patchedDependencies, () => ({}))).filter(
        (name) => name === PACKAGE_NAME || name.startsWith(`${PACKAGE_NAME}@`),
      );
      refusals.push(...patched.map((name) => `${PACKAGE_JSON_FILE}'s patch of ${name}: remove it from "patchedDependencies"`));
    }

    const bunfigPath = resolve(rootDir, BUNFIG_FILE);
    if (yield* this.fsOp(fs.exists(bunfigPath))) {
      const text = yield* this.fsOp(fs.readFileString(bunfigPath));
      // The shipped settings themselves, which this library's own bunfig.toml is, change nothing.
      if (text === (yield* this.fsOp(fs.readFileString(settingsPath)))) return refusals;
      const bunfig = yield* Effect.try({ try: () => Bun.TOML.parse(text), catch: (e) => `${BUNFIG_FILE} is not valid TOML: ${errorMessage(e)}` });
      refusals.push(...settingsInBunfig(Object.keys(bunfig)).map((key) => `${BUNFIG_FILE}'s [${key}]: delete the section`));
    }
    return refusals;
  }

  /**
   * The source files git tracks that the shipped settings cover and `bun lint` skips, because of the package's .gitignore, a
   * node_modules folder or a .min.js name.
   */
  private *findHiddenFiles(input: PackageFiles & { readonly trackedFiles: ReadonlyArray<string> }): EffectGen<ReadonlyArray<string>, string> {
    const { rootDir, trackedFiles } = input;
    const linted = new Set(input.files);
    const skipped = trackedFiles.filter((file) => SOURCE_FILE.test(file) && !linted.has(file));
    if (skipped.length === 0) return [];
    // `bun fmt` can read a file list by the shipped settings alone: --ignore-path replaces every ignore file.
    const covered = yield* this.listFiles({
      rootDir,
      tool: "fmt",
      args: ["--no-config", "--ignore-path=/dev/null", "--with-node-modules", ...skipped.map((file) => `./${file}`)],
    });
    return covered.map((file) => `${file}: git tracks it but bun lint skips it, so move or rename it, or take it out of .gitignore`);
  }

  /** The files a tool would check, by `/`-separated path from the package root. A path that isn't there is left out. */
  private *listFiles(input: { readonly rootDir: string } & Pick<BunToolInput, "tool" | "args">): EffectGen<ReadonlyArray<string>, string> {
    const { rootDir, tool, args } = input;
    const listed = yield* this.provided(runBunTool({ tool, args: ["--list-files", "--no-error-on-unmatched-pattern", ...args], stdout: "pipe" }));
    if (listed.exitCode !== 0) return yield* Effect.fail(`bun ${tool} --list-files exited ${listed.exitCode}`);
    return listed.stdout
      .split("\n")
      .filter((line) => line.length > 0)
      .map((path) => relative(rootDir, resolve(rootDir, path)).split(sep).join("/"));
  }

  /** Runs a step with the modules this one has. */
  private provided<A>(step: EffectGen<A, string, LibraryModules.OSPlatform | FileSystem.FileSystem>): Effect.Effect<A, string> {
    return pipe(
      Effect.gen(() => step),
      Effect.provideService(libraryModules.OSPlatform, this.dependencies.OSPlatform),
      Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)),
    );
  }

  private fsOp<A>(effect: Effect.Effect<A, { readonly message: string }>): Effect.Effect<A, string> {
    return pipe(
      effect,
      Effect.mapError((e) => e.message),
    );
  }
}
