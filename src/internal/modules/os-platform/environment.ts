import { Option, Record, pipe } from "effect";
import { CI_STEP_TIMINGS_ENV } from "../../public/ci-step-timing";
import { CI_TELEMETRY_ACTIVE_ENV, CI_TELEMETRY_DISABLED_ENV, CI_TELEMETRY_SPOOL_FILE_ENV, DELEGATED_AUDIT_ENV } from "../../common/constants";

/** This process's environment as it is now: the variables that are set. */
export const currentEnvironment = (): Record<string, string> => Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));

/**
 * What a check the audit runs gets: this process's environment as it is now, without the tokens the pipeline gives
 * the audit or the hook's telemetry/delegation session variables, and with CI telemetry disabled so nested hooks
 * invoked by tests never emit telemetry or write telemetry lines to stderr.
 */
export const checkEnvironment = (): Record<string, string> => ({
  ...pipe(
    currentEnvironment(),
    Record.remove("GITHUB_TOKEN"),
    Record.remove("ACTIONS_ID_TOKEN_REQUEST_URL"),
    Record.remove("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    Record.remove(CI_STEP_TIMINGS_ENV),
    Record.remove(CI_TELEMETRY_ACTIVE_ENV),
    Record.remove(CI_TELEMETRY_SPOOL_FILE_ENV),
    Record.remove(DELEGATED_AUDIT_ENV),
  ),
  [CI_TELEMETRY_DISABLED_ENV]: "1",
});

/** One variable of this process's environment as it is now; an empty one counts as unset. */
export const environmentVariable = (name: string): Option.Option<string> => Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value !== "");
