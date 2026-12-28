import { Effect, type FileSystem, Option } from "effect";
import type { EffectGen } from "effective-modules";
import { TYPESCRIPT_FILE } from "../../common/typescript";
import { libraryModules, type LibraryModules } from "../index";
import type { PackageFiles } from "./package-files";
import { bunToolCommand, runBunTool } from "./shipped-bun";
import type { Finding } from "./typed-rule";
import { findTypedProblems } from "./typed-rules";

/** The files `bun lint` reads in a package. */
export interface CheckedPackage extends PackageFiles {
  /** Those among them whose types can't be known, which the rules that need types leave out. */
  readonly untyped: ReadonlyArray<string>;
  /** Whether `files` is only part of what `bun lint` reads in the package, so that it has to be told which. */
  readonly partial: boolean;
  /** Whether `bun lint` writes the fixes it knows. */
  readonly fix: boolean;
}

/** One check of a package's source. */
export interface SourceCheck {
  readonly name: string;
  /** Step name recorded in CI timing telemetry when `JIVE_CI_STEP_TIMINGS_FILE` is set. */
  readonly timingStep: string;
  /** Prints what the check finds, and fails with what to do about it when it finds something. */
  readonly run: (input: CheckedPackage) => EffectGen<void, string, LibraryModules.OSPlatform | FileSystem.FileSystem>;
}

/** The exit code `bun lint` and `bun fmt` give findings; a higher one means the tool could not finish. */
const FOUND_SOMETHING = 1;

/** `--no-config` and `--no-editorconfig` leave out Prettier's, oxfmt's and .editorconfig's settings, in the folders above the package too. */
const FORMAT_ARGS = ["--no-config", "--no-editorconfig"] as const;

/**
 * Bun's own rules say what is wrong and not always what to write: the no-unsafe ones, which find what the ban on null and
 * undefined can't see, only that a value is `any`.
 */
const FIX_LINT_FINDINGS =
  "fix each finding above: it names the file, the line, the rule and what is wrong, and for a banned form what to use instead." +
  " For a no-unsafe rule, the value is any: decode it with Effect's Schema, or declare its type where it comes from." +
  " Where the type can't be resolved, nothing declares it: install the package that does, or add its library, such as DOM, to lib in tsconfig.json";
const FIX_TYPED_FINDINGS = "fix each finding above: it names the file, the line, the rule and what to use instead";

/** As arguments that are paths, whatever character they begin with. */
const named = (files: ReadonlyArray<string>): ReadonlyArray<string> => files.map((file) => `./${file}`);

const lint: SourceCheck = {
  name: "bun lint",
  timingStep: "audit:lint",
  *run({ files, untyped, partial, fix }) {
    // Without --all, more than 50 findings of one kind are printed as a count.
    const args = ["--format=pretty", "--all", ...(fix ? ["--fix"] : [])];
    const typed = files.filter((file) => !untyped.includes(file));
    const runs = [
      ...(typed.length === 0 ? [] : [[...args, ...(untyped.length === 0 && !partial ? [] : named(typed))]]),
      ...(untyped.length === 0 ? [] : [[...args, "--no-type-aware", ...named(untyped)]]),
    ];
    const exitCodes: Array<number> = [];
    for (const each of runs) exitCodes.push((yield* runBunTool({ tool: "lint", args: each, stdout: "inherit" })).exitCode);
    const exitCode = Math.max(...exitCodes);
    if (exitCode !== 0) return yield* Effect.fail(exitCode === FOUND_SOMETHING ? FIX_LINT_FINDINGS : `it exited ${exitCode} before finishing`);
  },
};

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
  timingStep: "audit:type-aware-lint",
  *run({ rootDir, files, untyped }) {
    const typed = files.filter((file) => TYPESCRIPT_FILE.test(file) && !untyped.includes(file));
    if (typed.length === 0) {
      yield* Effect.log("Nothing for these rules to check: no TypeScript file whose types are known");
      return;
    }
    const findings = yield* findTypedProblems({ rootDir, files: typed });
    const annotated = Option.isSome(yield* (yield* libraryModules.OSPlatform).readEnv("GITHUB_ACTIONS"));
    for (const finding of findings) yield* Effect.log(printFinding(finding, { annotated }));
    yield* Effect.log(`${findings.length} problem(s) in ${typed.length} files`);
    if (findings.length > 0) return yield* Effect.fail(FIX_TYPED_FINDINGS);
  },
};

const format: SourceCheck = {
  name: "bun fmt",
  timingStep: "audit:fmt",
  *run() {
    // --list-different is --check without its closing advice to run a plain `bun fmt`, which would use other settings.
    const { exitCode } = yield* runBunTool({ tool: "fmt", args: [...FORMAT_ARGS, "--list-different"], stdout: "inherit" });
    if (exitCode === 0) return;
    return yield* Effect.fail(
      exitCode === FOUND_SOMETHING
        ? `the files listed above aren't formatted. Format them with:\n    ${yield* bunToolCommand({ tool: "fmt", args: FORMAT_ARGS })}`
        : `it exited ${exitCode} before finishing`,
    );
  },
};

/** The checks that lint. `bun lint` alone isn't enough: it says nothing of what the type-aware rules would find. */
export const LINT_CHECKS: ReadonlyArray<SourceCheck> = [lint, typedRules];

/** Every check the audit runs on a package's source, in order. */
export const SOURCE_CHECKS: ReadonlyArray<SourceCheck> = [...LINT_CHECKS, format];
