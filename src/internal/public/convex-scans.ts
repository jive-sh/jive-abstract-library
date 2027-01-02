/**
 * The Convex query rules the audit runs on a package that declares `convex`, exported for an abstract whose Convex code is
 * generated and so never linted, as jive-abstract-organization's is: it runs them on the generated files itself and prints
 * each finding as the audit does.
 */
import { Effect, type FileSystem, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import type { PackageFiles } from "../modules/source-checks/package-files";
import type { Finding } from "../modules/source-checks/typed-rule";
import { findConvexProblems } from "../modules/source-checks/typed-rules";

export { printFinding } from "../modules/source-checks/checks";
export type { Finding } from "../modules/source-checks/typed-rule";

/**
 * Every full-table scan and unbounded read in `files`, each file type-checked by TypeScript 7.1 with the options of the
 * tsconfig.json nearest to it. A test file is left out: it reads a whole table of its test database on purpose.
 */
export function* findConvexScanProblems(input: PackageFiles): EffectGen<ReadonlyArray<Finding>, string, FileSystem.FileSystem> {
  return yield* pipe(
    Effect.gen(() => findConvexProblems(input)),
    Effect.provide(OSPlatformImpl.Layer),
  );
}
