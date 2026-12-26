import { Effect, type FileSystem, Option } from "effect";
import type { EffectGen } from "effective-modules";
import { libraryModules, type LibraryModules } from "../index";
import type { PackageFiles } from "./package-files";
import { bunToolCommand, runBunTool } from "./shipped-bun";
import type { Finding } from "./typed-rule";
import { findTypedProblems } from "./typed-rules";

/** The files `bun lint` reads in a package. */
export interface CheckedPackage extends PackageFiles {
  /** Those among them whose types can't be known, which the rules that need types leave out. */
  readonly untyped: ReadonlyArray<string>;
}

/** One check of a package's source. */
export interface SourceCheck {
  readonly name: string;
  /** Prints what the check finds, and returns what to do about it, or none when it finds nothing. */
  readonly run: (input: CheckedPackage) => EffectGen<Option.Option<string>, string, LibraryModules.OSPlatform | FileSystem.FileSystem>;
}

/** The exit code `bun lint` and `bun fmt` give findings; a higher one means the tool could not finish. */
const FOUND_SOMETHING = 1;

/** `--no-config` and `--no-editorconfig` leave out Prettier's, oxfmt's and .editorconfig's settings, in the folders above the package too. */
const FORMAT_ARGS = ["--no-config", "--no-editorconfig"] as const;

const FIX_EACH_FINDING = "fix each finding above: it names the file, the line, the rule and what to use instead";

/** As arguments that are paths, whatever character they begin with. */
const named = (files: ReadonlyArray<string>): ReadonlyArray<string> => files.map((file) => `./${file}`);

const lint: SourceCheck = {
  name: "bun lint",
  *run({ files, untyped }) {
    // Without --all, more than 50 findings of one kind are printed as a count.
    const args = ["--format=pretty", "--all"];
    const typed = files.filter((file) => !untyped.includes(file));
    const runs =
      untyped.length === 0
        ? [args]
        : [
            [...args, ...named(typed)],
            [...args, "--no-type-aware", ...named(untyped)],
          ];
    const exitCodes: Array<number> = [];
    for (const each of runs) exitCodes.push((yield* runBunTool({ tool: "lint", args: each, stdout: "inherit" })).exitCode);
    const exitCode = Math.max(...exitCodes);
    if (exitCode === 0) return Option.none();
    return Option.some(exitCode === FOUND_SOMETHING ? FIX_EACH_FINDING : `it exited ${exitCode} before finishing`);
  },
};

/** The files TypeScript checks. Plain JavaScript declares no types to check. */
const TYPED_FILE = /\.(?:[cm]?ts|tsx)$/;

/** As `bun lint --format=pretty` prints one: `annotated` adds what makes GitHub Actions show it on the changed line. */
export function printFinding({ rule, path, line, column, lineText, message }: Finding, { annotated }: { readonly annotated: boolean }): string {
  const gutter = `${line} | `;
  return [
    `${gutter}${lineText}`,
    `${" ".repeat(gutter.length + column - 1)}^`,
    `error: ${message}  ${rule}`,
    `    at ${path}:${line}:${column}`,
    ...(annotated ? [`::error file=${path},line=${line},col=${column},title=${rule}::${message}`] : []),
    "",
  ].join("\n");
}

const typedRules: SourceCheck = {
  name: "type-aware rules",
  *run({ rootDir, files, untyped }) {
    const typed = files.filter((file) => TYPED_FILE.test(file) && !untyped.includes(file));
    const findings = yield* findTypedProblems({ rootDir, files: typed });
    const annotated = Option.isSome(yield* (yield* libraryModules.OSPlatform).readEnv("GITHUB_ACTIONS"));
    for (const finding of findings) yield* Effect.log(printFinding(finding, { annotated }));
    yield* Effect.log(`${findings.length} problem(s) in ${typed.length} files`);
    return findings.length === 0 ? Option.none() : Option.some(FIX_EACH_FINDING);
  },
};

const format: SourceCheck = {
  name: "bun fmt",
  *run() {
    // --list-different is --check without its closing advice to run a plain `bun fmt`, which would use other settings.
    const { exitCode } = yield* runBunTool({ tool: "fmt", args: [...FORMAT_ARGS, "--list-different"], stdout: "inherit" });
    if (exitCode === 0) return Option.none();
    return Option.some(
      exitCode === FOUND_SOMETHING
        ? `the files listed above aren't formatted. Format them with:\n    ${yield* bunToolCommand({ tool: "fmt", args: FORMAT_ARGS })}`
        : `it exited ${exitCode} before finishing`,
    );
  },
};

/** Every check the audit runs on a package's source, in order. */
export const SOURCE_CHECKS: ReadonlyArray<SourceCheck> = [lint, typedRules, format];
