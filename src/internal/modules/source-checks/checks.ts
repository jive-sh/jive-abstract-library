import { Effect, type FileSystem, Option, Result } from "effect";
import type { EffectGen } from "effective-modules";
import { TYPESCRIPT_FILE } from "../typescript/tsconfig";
import { libraryModules, type LibraryModules } from "../index";
import { declaresConvex } from "./convex-scans";
import type { PackageFiles } from "./package-files";
import { formatChange } from "./format-change";
import { bunToolCommand, listedPaths, named, runBunTool } from "./shipped-bun";
import type { Finding } from "./typed-rule";
import { type TypedProblems, findTypedProblems } from "./typed-rules";

/** The files the rules that read types check: the TypeScript files among `files` whose types are known. */
const typedFilesOf = ({ files, untyped }: { readonly files: ReadonlyArray<string>; readonly untyped: ReadonlyArray<string> }): ReadonlyArray<string> =>
  files.filter((file) => TYPESCRIPT_FILE.test(file) && !untyped.includes(file));

type TypedProblemsOnce = Effect.Effect<TypedProblems, string, LibraryModules.OSPlatform | FileSystem.FileSystem>;

/** The files `bun lint` reads in a package. */
export interface CheckedPackage extends PackageFiles {
  /** Those among them whose types can't be known, which the rules that need types leave out. */
  readonly untyped: ReadonlyArray<string>;
  /** Whether `files` is only part of what `bun lint` reads in the package, so that it has to be told which. */
  readonly partial: boolean;
  /** Whether `bun lint` writes the fixes it knows. */
  readonly fix: boolean;
  /** What the type-aware rules and the Convex query rules find: the first check to ask runs both, on one program. */
  readonly typedProblems: TypedProblemsOnce;
}

/** Comma-separated staged type-aware rule names (or `1` / `*` for all) opted in during rollout measurement. */
export const STAGED_TYPED_RULES_ENV = "JIVE_STAGED_TYPED_RULES";

const parseStagedRules = (maybeValue: Option.Option<string>): ReadonlyArray<string> =>
  Option.match(maybeValue, {
    onNone: () => [],
    onSome: (raw) => {
      const trimmed = raw.trim();
      if (trimmed === "" || trimmed === "0" || trimmed === "false") return [];
      if (trimmed === "1" || trimmed === "true" || trimmed === "*") return ["*"];
      return trimmed
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part !== "");
    },
  });

/**
 * What the type-aware rules find in the package's typed files, with the Convex query rules when package.json declares convex,
 * worked out the first time it is asked for and then remembered.
 */
export const rememberTypedProblems = (input: {
  readonly rootDir: string;
  readonly files: ReadonlyArray<string>;
  readonly untyped: ReadonlyArray<string>;
}): Effect.Effect<TypedProblemsOnce> =>
  Effect.cached(
    Effect.gen(function* () {
      const withConvex = yield* declaresConvex(input.rootDir);
      const stagedRules = parseStagedRules(yield* (yield* libraryModules.OSPlatform).readEnv(STAGED_TYPED_RULES_ENV));
      return yield* findTypedProblems({ rootDir: input.rootDir, files: typedFilesOf(input), withConvex, stagedRules });
    }),
  );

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
const FIX_CONVEX_FINDINGS =
  "fix each finding above: it names the file, the line, the rule and what to use instead. A query that has to read many documents" +
  " reads them a page at a time, with .paginate(...) over an index";

/** The line above the patch of a failed format check. */
export const CHANGE_HEADER = "The change bun fmt wants, as a patch: save it from the next line on as a file, and run git apply <file> in the package's folder";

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
    for (const each of runs) {
      const ran = yield* runBunTool({ tool: "lint", args: each, stdout: "inherit", stderr: "inherit", maybeCwd: Option.none() });
      exitCodes.push(ran.exitCode);
    }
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
  *run({ files, untyped, typedProblems }) {
    const typed = typedFilesOf({ files, untyped });
    if (typed.length === 0) {
      yield* Effect.log("Nothing for these rules to check: no TypeScript file whose types are known");
      return;
    }
    const findings = (yield* typedProblems).typed;
    const annotated = Option.isSome(yield* (yield* libraryModules.OSPlatform).readEnv("GITHUB_ACTIONS"));
    for (const finding of findings) yield* Effect.log(printFinding(finding, { annotated }));
    yield* Effect.log(`${findings.length} problem(s) in ${typed.length} files`);
    if (findings.length > 0) return yield* Effect.fail(FIX_TYPED_FINDINGS);
  },
};

const convexScans: SourceCheck = {
  name: "Convex query rules",
  timingStep: "audit:lint-scans",
  *run({ files, untyped, typedProblems }) {
    const { maybeConvex } = yield* typedProblems;
    if (Option.isNone(maybeConvex)) {
      yield* Effect.log("Nothing for the Convex query rules to check: package.json declares no convex");
      return;
    }
    const typed = typedFilesOf({ files, untyped });
    const findings = maybeConvex.value;
    const annotated = Option.isSome(yield* (yield* libraryModules.OSPlatform).readEnv("GITHUB_ACTIONS"));
    for (const finding of findings) yield* Effect.log(printFinding(finding, { annotated }));
    yield* Effect.log(`${findings.length} Convex query problem(s) in ${typed.length} files`);
    if (findings.length > 0) return yield* Effect.fail(FIX_CONVEX_FINDINGS);
  },
};

const format: SourceCheck = {
  name: "bun fmt",
  timingStep: "audit:fmt",
  *run({ rootDir }) {
    // --list-different is --check without its closing advice to run a plain `bun fmt`, which would use other settings.
    const listed = yield* runBunTool({ tool: "fmt", args: [...FORMAT_ARGS, "--list-different"], stdout: "pipe", stderr: "inherit", maybeCwd: Option.none() });
    const files = listedPaths({ rootDir, stdout: listed.stdout });
    if (files.length > 0) yield* Effect.log(files.join("\n"));
    if (listed.exitCode === 0) return;
    if (listed.exitCode !== FOUND_SOMETHING) return yield* Effect.fail(`it exited ${listed.exitCode} before finishing`);
    if (files.length === 0) return yield* Effect.fail(`it exited ${listed.exitCode} without naming a file`);

    const formatCommand = yield* bunToolCommand({ tool: "fmt", args: FORMAT_ARGS });
    const changed = yield* Effect.result(Effect.gen(() => formatChange({ rootDir, files, args: FORMAT_ARGS })));
    if (Result.isFailure(changed)) {
      return yield* Effect.fail(
        `the files listed above aren't formatted, and the change bun fmt wants can't be shown: ${changed.failure}. Format them with:\n    ${formatCommand}`,
      );
    }
    // Whole, however long, as the CI log is the one place an author can read it: a patch cut short no longer applies, and
    // a package formatted in parts would take a run for each part.
    yield* Effect.log(`${CHANGE_HEADER}\n${changed.success.replace(/\n$/, "")}`);
    return yield* Effect.fail(`the files listed above aren't formatted: apply the patch above, or format them with:\n    ${formatCommand}`);
  },
};

/** The checks that lint. `bun lint` alone isn't enough: it says nothing of what the type-aware rules would find. */
export const LINT_CHECKS: ReadonlyArray<SourceCheck> = [lint, typedRules, convexScans];

/** Every check the audit runs on a package's source, in order. */
export const SOURCE_CHECKS: ReadonlyArray<SourceCheck> = [...LINT_CHECKS, format];
