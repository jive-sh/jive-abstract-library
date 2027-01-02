import { Effect, type FileSystem, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { ConvexQueries } from "./convex-scans";
import { NoInferredNullish } from "./inferred-nullish";
import { NoNullableObject } from "./nullable-objects";
import { MaybePrefix } from "./option-names";
import type { PackageFiles } from "./package-files";
import { TaggedEnumContracts } from "./tagged-enum-contracts";
import { type CheckedFile, withCheckedFiles } from "./type-checker";
import type { Finding, TypedRule } from "./typed-rule";
import { NoFloatingEffect, ReturnYieldStar, YieldStar } from "./unrun-effects";

/** The rules `bun lint` can't express, because they read more of a type than Bun gives a rule of ours. */
const TYPED_RULES: ReadonlyArray<TypedRule> = [
  new NoInferredNullish(),
  new NoNullableObject(),
  new MaybePrefix(),
  new NoFloatingEffect(),
  new YieldStar(),
  new ReturnYieldStar(),
];

/**
 * Shared-contract tagged-enum check (opt-in via `JIVE_CHECK_TAGGED_ENUMS=1` until existing public contracts such as
 * `CiStepOutcome` are approved and migrated without breaking consumers).
 */
const TAGGED_ENUM_RULES: ReadonlyArray<TypedRule> = [new TaggedEnumContracts()];

/** The Convex query rules, for a package that declares convex. */
const CONVEX_RULES: ReadonlyArray<TypedRule> = [new ConvexQueries()];

/** What the rules that read types find in one package, from one TypeScript 7.1 program. */
export interface TypedProblems {
  /** What the type-aware rules find. */
  readonly typed: ReadonlyArray<Finding>;
  /** What the Convex query rules find, when they were asked for. */
  readonly maybeConvex: Option.Option<ReadonlyArray<Finding>>;
}

const byPlace = (findings: ReadonlyArray<Finding>): ReadonlyArray<Finding> =>
  findings.toSorted((a, b) => (a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1));

const runAll = (rules: ReadonlyArray<TypedRule>) => (file: CheckedFile) =>
  Effect.map(
    Effect.forEach(rules, (rule) => Effect.gen(() => rule.check(file)), { concurrency: "unbounded" }),
    (perRule) => perRule.flat(),
  );

/**
 * Everything the type-aware rules find in `files`, and the Convex query rules too when `withConvex` asks for them. Both read
 * the one program: on a TypeScript 5.9 program of their own, the Convex rules took longer than the others together.
 */
export function* findTypedProblems(
  input: PackageFiles & { readonly withConvex: boolean; readonly withTaggedEnums: boolean },
): EffectGen<TypedProblems, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const { rootDir, files, withConvex, withTaggedEnums } = input;
  if (files.length === 0) return { typed: [], maybeConvex: withConvex ? Option.some([]) : Option.none() };
  const activeTypedRules = withTaggedEnums ? [...TYPED_RULES, ...TAGGED_ENUM_RULES] : TYPED_RULES;
  const perFile = yield* withCheckedFiles({ rootDir, files }, (file) =>
    Effect.all({ typed: runAll(activeTypedRules)(file), convex: withConvex ? runAll(CONVEX_RULES)(file) : Effect.succeed([]) }, { concurrency: "unbounded" }),
  );
  return {
    typed: byPlace(perFile.flatMap(({ typed }) => typed)),
    maybeConvex: withConvex ? Option.some(byPlace(perFile.flatMap(({ convex }) => convex))) : Option.none(),
  };
}

/** Every Convex query problem in `files`: the Convex query rules alone, as jive-abstract-organization runs them on its generated code. */
export function* findConvexProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const perFile = yield* withCheckedFiles(input, runAll(CONVEX_RULES));
  return byPlace(perFile.flat());
}

/** Every exported shared-contract tagged-enum problem in `files`. */
export function* findTaggedEnumProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  if (input.files.length === 0) return [];
  const perFile = yield* withCheckedFiles(input, runAll(TAGGED_ENUM_RULES));
  return byPlace(perFile.flat());
}
