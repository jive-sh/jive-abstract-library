import { Layer, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { BuilderImpl } from "./builder/impl";
import { DaemonImpl } from "./daemon/impl";
import { DeployerImpl } from "./deployer/impl";
import { GitImpl } from "./git/impl";
import { InstalledPackageImpl } from "./installed-package/impl";
import { JsonSchemaImpl } from "./json-schema/impl";
import { NpmImpl } from "./npm/impl";
import { OSPlatformImpl } from "./os-platform/impl";
import { PackageImpl } from "./package/impl";
import { ShellCompletionImpl } from "./shell-completion/impl";
import { GitHubActionsPipelineHistoryImpl } from "./pipeline-history/impl";
import { TestSelectionImpl } from "./test-selection/impl";
import { SourceChecksImpl } from "./source-checks/impl";
import { SelectionPlanImpl } from "./selection-plan/impl";

/**
 * Every module this package owns, composed most-dependent first. Commands and daemons are small enough
 * that splitting the graph per entrypoint would only make the wiring harder to follow than it is useful.
 */
export const layerLive = pipe(
  DeployerImpl.Layer,
  Layer.provideMerge(SourceChecksImpl.Layer),
  Layer.provideMerge(SelectionPlanImpl.Layer),
  Layer.provideMerge(TestSelectionImpl.Layer),
  Layer.provideMerge(GitHubActionsPipelineHistoryImpl.Layer),
  Layer.provideMerge(BuilderImpl.Layer),
  Layer.provideMerge(ShellCompletionImpl.Layer),
  Layer.provideMerge(DaemonImpl.Layer),
  Layer.provideMerge(InstalledPackageImpl.Layer),
  Layer.provideMerge(NpmImpl.Layer),
  Layer.provideMerge(JsonSchemaImpl.Layer),
  Layer.provideMerge(PackageImpl.Layer),
  Layer.provideMerge(GitImpl.Layer),
  Layer.provideMerge(OSPlatformImpl.Layer),
  Layer.provideMerge(BunFileSystem.layer),
  Layer.provideMerge(FetchHttpClient.layer),
) satisfies Layer.Layer<never, unknown, never>;
