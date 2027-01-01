/**
 * The Convex query rules the audit runs on a package that declares `convex`, exported for an abstract whose Convex code is
 * generated and so never linted, as jive-abstract-organization's is: it runs them on the generated files itself and prints
 * each finding as the audit does.
 */
export { printFinding } from "../modules/source-checks/checks";
export { findConvexScanProblems } from "../modules/source-checks/convex-scans";
export type { Finding } from "../modules/source-checks/typed-rule";
