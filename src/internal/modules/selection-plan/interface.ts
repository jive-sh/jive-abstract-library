import type { EffectGen } from "effective-modules";
import type { PlanInput, PlanResult } from "./plan-types";

export interface ISelectionPlan {
  /**
   * Compares the baseline and the candidate with TypeScript 7.1, declaration by declaration, and decides for each
   * registered unit across every target whether it can reach a change, and why. Fails when a registered unit names a
   * missing target or entry point; when the analysis itself cannot bound what a change reaches (TypeScript 7.1 or git
   * fails, a changed code file is in no program, or a changed non-code file is read by no running unit), every unit
   * runs with `SelectionReason.FullRun`.
   */
  plan(input: PlanInput): EffectGen<PlanResult, string>;
}
