import { Option, Record } from "effect";

/** This process's environment as it is now: the variables that are set. */
export const currentEnvironment = (): Record<string, string> => Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));

/**
 * What a check the audit runs gets: this process's environment as it is now, without the token the pipeline gives the audit
 * to read its run history.
 */
export const checkEnvironment = (): Record<string, string> => Record.remove(currentEnvironment(), "GITHUB_TOKEN");

/** One variable of this process's environment as it is now; an empty one counts as unset. */
export const environmentVariable = (name: string): Option.Option<string> =>
  Option.filter(Option.fromUndefinedOr(process.env[name]), (value) => value !== "");
