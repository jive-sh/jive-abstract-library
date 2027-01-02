import type { EffectGen } from "effective-modules";
import type { PlanInput, SelectionPlan } from "./plan-types";

export interface ISelectionPlan {
  /**
   * Compares the baseline and the candidate with TypeScript 7.1, declaration by declaration, and decides for each unit
   * whether it can reach a change, and why. It never fails: when the analysis can't bound what a change reaches (TypeScript
   * 7.1 or git fails, a changed code file is in no program, a changed file that isn't code is named nowhere) every unit runs,
   * and the plan says why.
   */
  plan(input: PlanInput): EffectGen<SelectionPlan>;
}
