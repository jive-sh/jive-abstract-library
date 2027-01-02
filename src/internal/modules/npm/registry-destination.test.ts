import { describe, expect, test } from "bun:test";
import { Effect, Option, Result } from "effect";
import {
  isLoopbackRegistryUrl,
  normalizeRegistryUrl,
  registryAuthPrefix,
  resolvePublishDestination,
  verifyStandInRegistryDestination,
} from "./registry-destination";

describe("normalizeRegistryUrl and isLoopbackRegistryUrl", () => {
  test("normalizes trailing slashes and accepts loopback stand-in URLs", () => {
    expect(normalizeRegistryUrl("http://127.0.0.1:41234")).toEqual(Option.some("http://127.0.0.1:41234/"));
    expect(normalizeRegistryUrl("http://127.0.0.1:41234/")).toEqual(Option.some("http://127.0.0.1:41234/"));
    expect(normalizeRegistryUrl("http://localhost:41234/registry")).toEqual(Option.some("http://localhost:41234/registry/"));
    expect(isLoopbackRegistryUrl("http://127.0.0.1:41234/")).toBe(true);
    expect(isLoopbackRegistryUrl("http://localhost:41234/")).toBe(true);
    expect(isLoopbackRegistryUrl("http://[::1]:41234/")).toBe(true);
  });

  test("rejects non-loopback registries and malformed URLs", () => {
    expect(isLoopbackRegistryUrl("https://registry.npmjs.org/")).toBe(false);
    expect(isLoopbackRegistryUrl("https://registry.example/")).toBe(false);
    expect(normalizeRegistryUrl("")).toEqual(Option.none());
    expect(normalizeRegistryUrl("not-a-url")).toEqual(Option.none());
    expect(normalizeRegistryUrl("ftp://127.0.0.1:41234/")).toEqual(Option.none());
    expect(normalizeRegistryUrl("http://user:pass@127.0.0.1:41234/")).toEqual(Option.none());
    expect(normalizeRegistryUrl("http://127.0.0.1:41234/?token=1")).toEqual(Option.none());
  });

  test("derives npmrc auth prefixes from normalized registry URLs", () => {
    expect(registryAuthPrefix("http://127.0.0.1:41234")).toEqual(Option.some("//127.0.0.1:41234/"));
    expect(registryAuthPrefix("https://registry.npmjs.org/")).toEqual(Option.some("//registry.npmjs.org/"));
    expect(registryAuthPrefix("http://127.0.0.1:41234/npm")).toEqual(Option.some("//127.0.0.1:41234/npm/"));
  });
});

describe("resolvePublishDestination", () => {
  test("prefers package publishConfig.registry over npm_config_registry and reports missing when neither is set", () => {
    expect(
      resolvePublishDestination({
        maybeManifestRegistry: Option.some("http://127.0.0.1:4000/"),
        maybeConfiguredRegistry: Option.some("http://127.0.0.1:5000/"),
      }),
    ).toEqual({ maybeRegistry: Option.some("http://127.0.0.1:4000/"), source: "package publishConfig.registry" });

    expect(
      resolvePublishDestination({
        maybeManifestRegistry: Option.none(),
        maybeConfiguredRegistry: Option.some("http://127.0.0.1:5000/"),
      }),
    ).toEqual({ maybeRegistry: Option.some("http://127.0.0.1:5000/"), source: "npm_config_registry" });

    expect(
      resolvePublishDestination({
        maybeManifestRegistry: Option.none(),
        maybeConfiguredRegistry: Option.none(),
      }),
    ).toEqual({ maybeRegistry: Option.none(), source: "publishConfig.registry / npm_config_registry" });
  });
});

describe("verifyStandInRegistryDestination", () => {
  const verify = (input: Parameters<typeof verifyStandInRegistryDestination>[0]) => Effect.runSync(Effect.result(verifyStandInRegistryDestination(input)));

  test("succeeds when the resolved destination matches the loopback stand-in registry", () => {
    expect(
      verify({
        expectedRegistry: "http://127.0.0.1:41234/",
        maybeResolvedRegistry: Option.some("http://127.0.0.1:41234"),
        source: "package publishConfig.registry",
      }),
    ).toEqual(Result.succeed("http://127.0.0.1:41234/"));
  });

  test("refuses missing destinations before any write", () => {
    expect(
      verify({
        expectedRegistry: "http://127.0.0.1:41234/",
        maybeResolvedRegistry: Option.none(),
        source: "package publishConfig.registry",
      }),
    ).toEqual(
      Result.fail(
        "Refusing to write: resolved registry destination from package publishConfig.registry is missing (expected stand-in test registry http://127.0.0.1:41234/)",
      ),
    );
  });

  test("refuses mismatched destinations before any write", () => {
    expect(
      verify({
        expectedRegistry: "http://127.0.0.1:41234/",
        maybeResolvedRegistry: Option.some("https://registry.npmjs.org/"),
        source: "package publishConfig.registry",
      }),
    ).toEqual(
      Result.fail(
        "Refusing to write: resolved registry destination https://registry.npmjs.org/ from package publishConfig.registry does not match stand-in test registry http://127.0.0.1:41234/",
      ),
    );

    expect(
      verify({
        expectedRegistry: "http://127.0.0.1:41234/",
        maybeResolvedRegistry: Option.some("http://127.0.0.1:49999/"),
        source: "npm_config_registry",
      }),
    ).toEqual(
      Result.fail(
        "Refusing to write: resolved registry destination http://127.0.0.1:49999/ from npm_config_registry does not match stand-in test registry http://127.0.0.1:41234/",
      ),
    );
  });

  test("refuses a non-loopback expected registry so the guard can never authorize a real registry", () => {
    expect(
      verify({
        expectedRegistry: "https://registry.npmjs.org/",
        maybeResolvedRegistry: Option.some("https://registry.npmjs.org/"),
        source: "package publishConfig.registry",
      }),
    ).toEqual(Result.fail('Refusing to write: expected stand-in test registry "https://registry.npmjs.org/" is not a valid loopback URL'));
  });
});
