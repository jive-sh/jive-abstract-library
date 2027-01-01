import { Layer, Option } from "effect";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { AuditBuildTargetMode, BaseAuditMode, defineAuditCommand } from "../../public/audit";
import { libraryManifest } from "./library-manifest";

export const libraryAudit = defineAuditCommand({
  abstraction: PACKAGE_NAME,
  description:
    "validate package.json and package.schema.json, type-check every TypeScript file git tracks, run the test files that depend on a file changed since the branch's last passed pipeline run (or local base branch), lint it, check its formatting and validate renovate.json (or verify and smoke-test the compiled platform binary on platform JIVE_BUILD_TARGET legs)",
  layer: Layer.empty,
  maybeManifest: Option.some(libraryManifest),
  globalInputMatchers: [],
  lintExtensions: [],
  phases: [],
  buildTargetMode: AuditBuildTargetMode.LibraryDefault(),
  baseAuditMode: BaseAuditMode.InProcess(),
});
