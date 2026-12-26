import { Option } from "effect";
import { LATEST_ENVIRONMENT, LOCAL_ENVIRONMENT, PREVIEW_ENVIRONMENT, isEnvironment } from "../../public/manifest";

/**
 * Versions a build once per environment. The build always stamps `local`, so a release recomputes
 * every version from the base version alone rather than editing the strings it finds.
 */

export const PREVIEW_SHA_LENGTH = 8;

/**
 * The `X.Y.Z` a build's folders were stamped from, recovered from the base package's local version; none for a version no
 * build stamped.
 */
export function baseVersionOf(localVersion: string): Option.Option<string> {
  const suffix = `-${LOCAL_ENVIRONMENT}`;
  return localVersion.endsWith(suffix) ? Option.some(localVersion.slice(0, -suffix.length)) : Option.none();
}

/**
 * The prerelease identifier every package in a release shares. `latest` is the one environment with
 * none on the base package; `preview` pins to the commit so each run publishes a distinct version.
 */
export function prereleaseOf(environment: string, sourceCommitSha: string): Option.Option<string> {
  if (isEnvironment(environment, LATEST_ENVIRONMENT)) return Option.none();
  if (isEnvironment(environment, PREVIEW_ENVIRONMENT)) {
    return Option.some(`${PREVIEW_ENVIRONMENT}-${sourceCommitSha.slice(0, PREVIEW_SHA_LENGTH)}`);
  }
  return Option.some(environment);
}

export const baseVersion = (version: string, maybePrerelease: Option.Option<string>): string =>
  Option.match(maybePrerelease, { onNone: () => version, onSome: (identifier) => `${version}-${identifier}` });

/** npm dist-tag a package is published under, which always mirrors its own prerelease. */
export const baseDistTag = (maybePrerelease: Option.Option<string>): string => Option.getOrElse(maybePrerelease, () => LATEST_ENVIRONMENT);

export const platformVersion = (version: string, maybePrerelease: Option.Option<string>, platform: string): string =>
  `${version}-${platformDistTag(maybePrerelease, platform)}`;

export const platformDistTag = (maybePrerelease: Option.Option<string>, platform: string): string => `${baseDistTag(maybePrerelease)}-${platform}`;
