import { Effect, type FileSystem } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { noInferredNullish } from "./inferred-nullish";
import { noNullableObject } from "./nullable-objects";
import { maybePrefix } from "./option-names";
import type { PackageFiles } from "./package-files";
import { withCheckedFiles } from "./type-checker";
import type { Finding, TypedRule } from "./typed-rule";
import { noFloatingEffect, returnYieldStar, yieldStar } from "./unrun-effects";

/** The rules `bun lint` can't express, because they read more of a type than Bun gives a rule of ours. */
const TYPED_RULES: ReadonlyArray<TypedRule> = [noInferredNullish, noNullableObject, maybePrefix, noFloatingEffect, yieldStar, returnYieldStar];

/** Everything the rules find in `files`, file by file. */
export function* findTypedProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem | LibraryModules.OSPlatform> {
  const perFile = yield* withCheckedFiles(input, (file) => Effect.forEach(TYPED_RULES, (rule) => rule.check(file), { concurrency: "unbounded" }));
  return perFile.flat(2).toSorted((a, b) => (a.path === b.path ? a.line - b.line || a.column - b.column : a.path < b.path ? -1 : 1));
}
