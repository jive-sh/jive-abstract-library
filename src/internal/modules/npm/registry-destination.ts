import { Effect, Option } from "effect";
import { environmentVariable } from "../os-platform/environment";

/**
 * When set, publishing verifies that the resolved registry destination belongs to this loopback stand-in test
 * registry before any write occurs, failing immediately when the destination is missing or points elsewhere.
 */
export const EXPECTED_PUBLISH_REGISTRY_ENV = "JIVE_EXPECTED_PUBLISH_REGISTRY";

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Normalizes an HTTP(S) registry URL to `<origin><pathname>/`, rejecting credentials, query strings and fragments. */
export function normalizeRegistryUrl(raw: string): Option.Option<string> {
  const trimmed = raw.trim();
  if (trimmed === "") return Option.none();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return Option.none();
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") return Option.none();
    const pathname = parsed.pathname.endsWith("/") ? parsed.pathname : `${parsed.pathname}/`;
    return Option.some(`${parsed.origin}${pathname}`);
  } catch {
    return Option.none();
  }
}

/** Whether `raw` is a valid HTTP(S) URL targeting a loopback stand-in registry (`127.0.0.1`, `localhost`, or `[::1]`). */
export function isLoopbackRegistryUrl(raw: string): boolean {
  const maybeNormalized = normalizeRegistryUrl(raw);
  if (Option.isNone(maybeNormalized)) return false;
  const hostname = new URL(maybeNormalized.value).hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(hostname);
}

/** The npmrc auth key prefix for `registryUrl` (for example `//127.0.0.1:45678/` or `//registry.npmjs.org/`). */
export function registryAuthPrefix(registryUrl: string): Option.Option<string> {
  return Option.map(normalizeRegistryUrl(registryUrl), (normalized) => {
    const parsed = new URL(normalized);
    return `//${parsed.host}${parsed.pathname}`;
  });
}

/** The npm registry configured through environment variables, when set. */
export function configuredNpmRegistry(): Option.Option<string> {
  return Option.orElse(environmentVariable("npm_config_registry"), () => environmentVariable("NPM_CONFIG_REGISTRY"));
}

export interface ResolvedPublishDestination {
  readonly maybeRegistry: Option.Option<string>;
  readonly source: string;
}

/** Resolves the effective publish registry from package `publishConfig.registry` first, then `npm_config_registry`. */
export function resolvePublishDestination(input: {
  readonly maybeManifestRegistry: Option.Option<string>;
  readonly maybeConfiguredRegistry: Option.Option<string>;
}): ResolvedPublishDestination {
  if (Option.isSome(input.maybeManifestRegistry)) {
    return { maybeRegistry: input.maybeManifestRegistry, source: "package publishConfig.registry" };
  }
  if (Option.isSome(input.maybeConfiguredRegistry)) {
    return { maybeRegistry: input.maybeConfiguredRegistry, source: "npm_config_registry" };
  }
  return { maybeRegistry: Option.none(), source: "publishConfig.registry / npm_config_registry" };
}

export interface VerifyStandInRegistryInput {
  readonly expectedRegistry: string;
  readonly maybeResolvedRegistry: Option.Option<string>;
  readonly source: string;
}

/**
 * Proves before the first write that a resolved publish destination is present, valid, and matches the expected
 * loopback stand-in test registry. Missing, invalid, non-loopback, or mismatched destinations fail before any write.
 */
export function verifyStandInRegistryDestination(input: VerifyStandInRegistryInput): Effect.Effect<string, string> {
  const maybeNormalizedExpected = normalizeRegistryUrl(input.expectedRegistry);
  if (Option.isNone(maybeNormalizedExpected) || !isLoopbackRegistryUrl(maybeNormalizedExpected.value)) {
    return Effect.fail(`Refusing to write: expected stand-in test registry "${input.expectedRegistry}" is not a valid loopback URL`);
  }
  const expected = maybeNormalizedExpected.value;

  if (Option.isNone(input.maybeResolvedRegistry)) {
    return Effect.fail(`Refusing to write: resolved registry destination from ${input.source} is missing (expected stand-in test registry ${expected})`);
  }

  const maybeNormalizedResolved = normalizeRegistryUrl(input.maybeResolvedRegistry.value);
  if (Option.isNone(maybeNormalizedResolved)) {
    return Effect.fail(
      `Refusing to write: resolved registry destination "${input.maybeResolvedRegistry.value}" from ${input.source} is not a valid registry URL (expected ${expected})`,
    );
  }
  const resolved = maybeNormalizedResolved.value;

  if (resolved !== expected) {
    return Effect.fail(
      `Refusing to write: resolved registry destination ${resolved} from ${input.source} does not match stand-in test registry ${expected}`,
    );
  }

  return Effect.succeed(resolved);
}
