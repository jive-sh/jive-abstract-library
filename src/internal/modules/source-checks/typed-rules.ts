import { Effect, type FileSystem, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { convexQueries } from "./convex-scans";
import { noInferredNullish } from "./inferred-nullish";
import { noNullableObject } from "./nullable-objects";
import { maybePrefix } from "./option-names";
import type { PackageFiles } from "./package-files";
import { type CheckedFile, withCheckedFiles } from "./type-checker";
import type { Finding, TypedRule } from "./typed-rule";
import { noFloatingEffect, returnYieldStar, yieldStar } from "./unrun-effects";

/** The rules `bun lint` can't express, because they read more of a type than Bun gives a rule of ours. */
const TYPED_RULES: ReadonlyArray<TypedRule> = [noInferredNullish, noNullableObject, maybePrefix, noFloatingEffect, yieldStar, returnYieldStar];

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
    Effect.forEach(rules, (rule) => rule.check(file), { concurrency: "unbounded" }),
    (perRule) => perRule.flat(),
  );

/**
 * Everything the type-aware rules find in `files`, and the Convex query rules too when `withConvex` asks for them. Both read
 * the one program: on a TypeScript 5.9 program of their own, the Convex rules took longer than the others together.
 */
export function* findTypedProblems(
  input: PackageFiles & { readonly withConvex: boolean },
): EffectGen<TypedProblems, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const { rootDir, files, withConvex } = input;
  if (files.length === 0) return { typed: [], maybeConvex: withConvex ? Option.some([]) : Option.none() };
  const perFile = yield* withCheckedFiles({ rootDir, files }, (file) =>
    Effect.all({ typed: runAll(TYPED_RULES)(file), convex: withConvex ? runAll([convexQueries])(file) : Effect.succeed([]) }, { concurrency: "unbounded" }),
  );
  return {
    typed: byPlace(perFile.flatMap(({ typed }) => typed)),
    maybeConvex: withConvex ? Option.some(byPlace(perFile.flatMap(({ convex }) => convex))) : Option.none(),
  };
}

/** Every Convex query problem in `files`: the Convex query rules alone, as jive-abstract-organization runs them on its generated code. */
export function* findConvexProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const perFile = yield* withCheckedFiles(input, runAll([convexQueries]));
  return byPlace(perFile.flat());
}
