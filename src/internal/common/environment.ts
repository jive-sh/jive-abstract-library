import { Option, Record, pipe } from "effect";
import { CI_STEP_TIMINGS_ENV } from "../public/ci-step-timing";

/** This process's environment as it is now: the variables that are set. */
export const currentEnvironment = (): Record<string, string> => Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));

/**
 * What a check the audit runs gets: this process's environment as it is now, without the tokens the pipeline gives
 * the audit or the hook's step-timings file path.
 */
export const checkEnvironment = (): Record<string, string> =>
  pipe(
    currentEnvironment(),
    Record.remove("GITHUB_TOKEN"),
    Record.remove("ACTIONS_ID_TOKEN_REQUEST_URL"),
    Record.remove("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    Record.remove(CI_STEP_TIMINGS_ENV),
  );

/** One variable of this process's environment as it is now; an empty one counts as unset. */
export const environmentVariable = (name: string): Option.Option<string> => Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value !== "");
