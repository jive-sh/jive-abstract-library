import { interfaces } from "effective-modules";
import type { IOSPlatform } from "./os-platform/interface";
import type { IGit } from "./git/interface";
import type { IPackage } from "./package/interface";
import type { IJsonSchema } from "./json-schema/interface";
import type { IBuilder } from "./builder/interface";
import type { INpm } from "./npm/interface";
import type { IDeployer } from "./deployer/interface";
import type { IDaemon } from "./daemon/interface";
import type { IInstalledPackage } from "./installed-package/interface";
import type { IShellCompletion } from "./shell-completion/interface";
import type { IPipelineHistory } from "./pipeline-history/interface";
import type { ITestSelection } from "./test-selection/interface";
import type { ISourceChecks } from "./source-checks/interface";
import type { ISelectionPlan } from "./selection-plan/interface";

export enum LibraryModules {
  OSPlatform = "OSPlatform",
  Git = "Git",
  Package = "Package",
  JsonSchema = "JsonSchema",
  Builder = "Builder",
  Npm = "Npm",
  Deployer = "Deployer",
  Daemon = "Daemon",
  InstalledPackage = "InstalledPackage",
  ShellCompletion = "ShellCompletion",
  PipelineHistory = "PipelineHistory",
  TestSelection = "TestSelection",
  SourceChecks = "SourceChecks",
  SelectionPlan = "SelectionPlan",
}

export const libraryModules = interfaces<
  LibraryModules,
  {
    OSPlatform: IOSPlatform;
    Git: IGit;
    Package: IPackage;
    JsonSchema: IJsonSchema;
    Builder: IBuilder;
    Npm: INpm;
    Deployer: IDeployer;
    Daemon: IDaemon;
    InstalledPackage: IInstalledPackage;
    ShellCompletion: IShellCompletion;
    PipelineHistory: IPipelineHistory;
    TestSelection: ITestSelection;
    SourceChecks: ISourceChecks;
    SelectionPlan: ISelectionPlan;
  }
>(LibraryModules);
