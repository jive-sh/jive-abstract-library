import { build } from "./build";
import { buildPlan } from "./build-plan";
import { deploy } from "./deploy";
import { deployPlan } from "./deploy-plan";
import { flushTelemetry } from "./flush-telemetry";
import { getConfig } from "./get-config";
import { libraryAudit } from "./library-audit";
import { uploadArtifacts } from "./upload-artifacts";

/** The hooks invoked by Jive's reusable CI/CD pipeline, by the names `CICD_API.md` gives them. */
export const cicd = {
  "build-plan": buildPlan,
  "get-config": getConfig,
  build,
  audit: libraryAudit,
  "deploy-plan": deployPlan,
  "upload-artifacts": uploadArtifacts,
  deploy,
  "flush-telemetry": flushTelemetry,
};
