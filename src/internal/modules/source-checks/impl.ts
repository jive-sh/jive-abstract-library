import { Array as Arr, Effect, FileSystem, Option, Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { dirname, resolve } from "node:path";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { BUNFIG_FILE, PACKAGE_JSON_FILE } from "../../common/constants";
import { errorMessage } from "../package/json";
import { readManifestFile } from "../package/manifest-file";
import { runEvery } from "../../public/run-every";
import { withCiStepTiming } from "../../public/ci-step-timing";
import { libraryModules, type LibraryModules } from "../index";
import { LINT_CHECKS, SOURCE_CHECKS, type SourceCheck, rememberTypedProblems } from "./checks";
import type { ISourceChecks, LintInput } from "./interface";
import { ESLINT_FILES, isSettingsFile, settingsInBunfig, settingsInPackageJson } from "./package-settings";
import { findCatchAllFolders, refuseCatchAllFolders } from "./catch-all-folders";
import { findPageScripts, refusePageScripts } from "./page-scripts";
import type { PackageFiles } from "./package-files";
import { findSecondPackages } from "./nested-packages";
import { ensureLintingBun, lintCommand, listedPaths, runBunTool, shippedSettingsPath, type BunToolInput } from "./shipped-bun";
import { findUntypedFiles } from "./untyped-files";

/** The files `bun lint` and `bun fmt` check. */
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;

const PatchedDependencies = Schema.Struct({ patchedDependencies: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.Unknown)) });

const refuse = (refusals: ReadonlyArray<string>): Effect.Effect<void, string> =>
  refusals.length === 0
    ? Effect.void
    : Effect.fail(`Every package is linted and formatted with ${PACKAGE_NAME}'s settings alone, so the audit refuses:\n  ${refusals.join("\n  ")}`);

const refuseSecondPackages = (manifests: ReadonlyArray<string>): Effect.Effect<void, string> =>
  manifests.length === 0
    ? Effect.void
    : Effect.fail(
        "A repository holds one package, and only an abstract's src/template, a test fixture (in a folder named fixture or fixtures) or a GitHub Action in .github/actions may be another, so the audit refuses:" +
          manifests.map((manifest) => `\n  ${manifest}: give this package a repository of its own, or make its code a module of this one`).join(""),
      );

/** What one command checks: which checks, on which paths (every file, when there is none), and whether `bun lint` fixes. */
interface Asked extends LintInput {
  readonly checks: ReadonlyArray<SourceCheck>;
  /** What to say after a failure of a check that lints. */
  readonly afterLintFailure: string;
  /**
   * Whether to check how the repository is laid out (a second package in it, a folder named utils, common, shared or
   * helpers), which the audit does and linting while you work doesn't.
   */
  readonly checksLayout: boolean;
}

export class SourceChecksImpl
  extends implementing(libraryModules.SourceChecks).uses(libraryModules.OSPlatform, libraryModules.Git, FileSystem.FileSystem)
  implements ISourceChecks
{
  *checkSource(): EffectGen<void, string> {
    const afterLintFailure = `\n    Lint again, without the rest of the audit: ${yield* this.provided(lintCommand())}`;
    yield* this.check({ checks: SOURCE_CHECKS, paths: [], fix: false, afterLintFailure, checksLayout: true });
  }

  *lintSource(input: LintInput): EffectGen<void, string> {
    yield* this.check({ ...input, checks: LINT_CHECKS, afterLintFailure: "", checksLayout: false });
  }

  private *check(asked: Asked): EffectGen<void, string> {
    yield* this.provided(ensureLintingBun());
    const settingsPath = yield* this.provided(shippedSettingsPath());
    if (!(yield* this.fsOp(this.getDependency(FileSystem.FileSystem).exists(settingsPath)))) {
      return yield* Effect.fail(`${settingsPath}, the lint and format settings, is missing: reinstall ${PACKAGE_NAME}`);
    }

    const rootDir = yield* this.dependencies.OSPlatform.getCurrentDirectory();
    const trackedFiles = yield* this.dependencies.Git.listTrackedFiles();
    const secondPackages = Effect.flatMap(this.provided(findSecondPackages({ rootDir, trackedFiles })), refuseSecondPackages);
    // The settings come first: `bun lint` can read them and fail on them, and what it then says makes sense only after this.
    yield* runEvery([
      Effect.flatMap(this.provided(this.findOwnSettings({ rootDir, settingsPath, trackedFiles })), refuse),
      Effect.flatMap(this.provided(findPageScripts({ rootDir, trackedFiles })), refusePageScripts),
      ...(asked.checksLayout ? [secondPackages, refuseCatchAllFolders(findCatchAllFolders(trackedFiles))] : []),
      this.provided(this.checkFiles({ ...asked, rootDir, settingsPath, trackedFiles })),
    ]);
  }

  /** Runs the checks on the files `bun lint` reads, and fails on those it wrongly leaves out of the whole package. */
  private *checkFiles(
    input: Asked & {
      readonly rootDir: string;
      readonly settingsPath: string;
      readonly trackedFiles: ReadonlyArray<string>;
    },
  ): EffectGen<void, string> {
    const { rootDir, settingsPath, trackedFiles, paths, fix } = input;
    const everyFile = yield* this.listFiles({ rootDir, tool: "lint", args: ["--no-error-on-unmatched-pattern"] });
    const partial = paths.length > 0;
    const files = partial ? yield* this.listAt({ rootDir, paths }) : everyFile;
    const refuseHidden = Effect.flatMap(this.provided(this.findHiddenFiles({ rootDir, trackedFiles, files: everyFile })), refuse);
    if (files.length === 0) {
      yield* Effect.log("Nothing to lint or format: the package has no JavaScript or TypeScript file");
      return yield* refuseHidden;
    }

    yield* Effect.log(`Checking ${files.length} files with the settings in ${settingsPath}`);
    // The whole package tells which types can't be known, whatever part of it is asked for.
    const leftOut = (yield* this.provided(findUntypedFiles({ rootDir, files: everyFile }))).filter((each) => each.files.some((file) => files.includes(file)));
    for (const { description } of leftOut) yield* Effect.log(`The rules that need types leave out ${description}`);
    const untyped = Arr.dedupe(leftOut.flatMap((each) => each.files)).filter((file) => files.includes(file));
    const typedProblems = yield* rememberTypedProblems({ rootDir, files, untyped });
    const checks = input.checks.map((check) =>
      withCiStepTiming(
        check.timingStep,
        pipe(
          Effect.log(`Running ${check.name}`),
          Effect.andThen(this.provided(check.run({ rootDir, files, untyped, partial, fix, typedProblems }))),
          Effect.mapError((reason) => `${check.name} failed: ${reason}${LINT_CHECKS.includes(check) ? input.afterLintFailure : ""}`),
        ),
      ),
    );
    yield* runEvery([refuseHidden, ...checks]);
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
      args: ["--no-error-on-unmatched-pattern", "--no-config", "--ignore-path=/dev/null", "--with-node-modules", ...skipped.map((file) => `./${file}`)],
    });
    return covered.map((file) => `${file}: git tracks it but bun lint skips it, so move or rename it, or take it out of .gitignore`);
  }

  /** The files `bun lint` reads at the paths a person gave. It refuses one that isn't there, and this one with nothing to lint. */
  private *listAt(input: { readonly rootDir: string; readonly paths: ReadonlyArray<string> }): EffectGen<ReadonlyArray<string>, string> {
    const { rootDir, paths } = input;
    const perPath = yield* Effect.forEach(paths, (path) => Effect.gen(() => this.lintedAt({ rootDir, path })));
    return Arr.dedupe(perPath.flat());
  }

  private *lintedAt({ rootDir, path }: { readonly rootDir: string; readonly path: string }): EffectGen<ReadonlyArray<string>, string> {
    // As a path, whatever character it begins with.
    const files = yield* this.listFiles({ rootDir, tool: "lint", args: [path.startsWith("-") ? `./${path}` : path] });
    if (files.length === 0) return yield* Effect.fail(`${path} holds no file to lint`);
    return files;
  }

  /** The files a tool would check, by `/`-separated path from the package root. */
  private *listFiles(input: { readonly rootDir: string } & Pick<BunToolInput, "tool" | "args">): EffectGen<ReadonlyArray<string>, string> {
    const { rootDir, tool, args } = input;
    const listed = yield* this.provided(runBunTool({ tool, args: ["--list-files", ...args], stdout: "pipe", stderr: "inherit", maybeCwd: Option.none() }));
    if (listed.exitCode !== 0) return yield* Effect.fail(`bun ${tool} --list-files exited ${listed.exitCode}`);
    return listedPaths({ rootDir, stdout: listed.stdout });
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
