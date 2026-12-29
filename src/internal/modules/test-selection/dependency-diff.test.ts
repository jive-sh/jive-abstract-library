import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import {
  DependencyDiffResult,
  barePackageName,
  diffBunLock,
  diffPackageJson,
  expandTypePackageNames,
  isGlobalToolchainPackage,
} from "./dependency-diff";

describe("barePackageName", () => {
  test.each([
    { specifier: "effect", expected: Option.some("effect") },
    { specifier: "effect/Schema", expected: Option.some("effect") },
    { specifier: "@jive-sh/server-client", expected: Option.some("@jive-sh/server-client") },
    { specifier: "@jive-sh/server-client/foo/bar", expected: Option.some("@jive-sh/server-client") },
    { specifier: "./local", expected: Option.none() },
    { specifier: "../parent", expected: Option.none() },
    { specifier: "/abs/path", expected: Option.none() },
    { specifier: "node:fs", expected: Option.none() },
    { specifier: "bun:test", expected: Option.none() },
    { specifier: "#internal/subpath", expected: Option.none() },
    { specifier: "@/b", expected: Option.none() },
    { specifier: "", expected: Option.none() },
  ])("normalizes $specifier", ({ specifier, expected }) => {
    expect(barePackageName(specifier)).toEqual(expected);
  });
});

describe("expandTypePackageNames", () => {
  test("maps @types packages to themselves plus their runtime package", () => {
    expect(expandTypePackageNames("lodash")).toEqual(["lodash"]);
    expect(expandTypePackageNames("@types/lodash")).toEqual(["@types/lodash", "lodash"]);
    expect(expandTypePackageNames("@types/babel__core")).toEqual(["@types/babel__core", "@babel/core"]);
  });
});

describe("isGlobalToolchainPackage", () => {
  test("identifies built-in toolchain packages, Jive abstracts, and extra configured globals", () => {
    const extra = new Set(["my-preload", "@types/custom"]);
    expect(isGlobalToolchainPackage("typescript", extra)).toBe(true);
    expect(isGlobalToolchainPackage("@types/bun", extra)).toBe(true);
    expect(isGlobalToolchainPackage("@types/node", extra)).toBe(true);
    expect(isGlobalToolchainPackage("jive-abstract-library", extra)).toBe(true);
    expect(isGlobalToolchainPackage("@jive-sh/jive-abstract-app-expo", extra)).toBe(true);
    expect(isGlobalToolchainPackage("my-preload", extra)).toBe(true);
    expect(isGlobalToolchainPackage("@types/custom", extra)).toBe(true);
    expect(isGlobalToolchainPackage("effect", extra)).toBe(false);
    expect(isGlobalToolchainPackage("@jive-sh/server-client", extra)).toBe(false);
  });
});

describe("diffPackageJson", () => {
  const baseManifest = {
    name: "@acme/widget",
    version: "1.0.0",
    description: "Initial",
    keywords: ["a"],
    license: "MIT",
    type: "module",
    scripts: { test: "bun test" },
    dependencies: {
      effect: "^4.0.0",
      "@jive-sh/server-client": "1.0.0",
    },
    devDependencies: {
      lodash: "^4.17.21",
    },
  };

  test("version-only bump marks zero files dirty", () => {
    const result = diffPackageJson({
      path: "package.json",
      maybeBaseText: Option.some(JSON.stringify(baseManifest)),
      maybeCurrentText: Option.some(JSON.stringify({ ...baseManifest, version: "1.1.0" })),
    });
    expect(result).toEqual(DependencyDiffResult.NoImpact({ reason: "package.json changed only metadata field(s): version" }));
  });

  test("metadata-only bump across multiple metadata fields marks zero files dirty", () => {
    const result = diffPackageJson({
      path: "package.json",
      maybeBaseText: Option.some(JSON.stringify(baseManifest)),
      maybeCurrentText: Option.some(
        JSON.stringify({
          ...baseManifest,
          version: "1.0.1",
          description: "Updated",
          keywords: ["a", "b"],
          homepage: "https://example.com",
          bugs: "https://example.com/issues",
          repository: "https://github.com/acme/widget",
          author: "Alex",
          contributors: ["Alex"],
          license: "Apache-2.0",
          funding: "https://example.com/sponsor",
          private: true,
          publishConfig: { access: "public" },
        }),
      ),
    });
    expect(result._tag).toBe("NoImpact");
  });

  test("formatting-only or key-reorder change has no impact", () => {
    const reordered = {
      dependencies: baseManifest.dependencies,
      devDependencies: baseManifest.devDependencies,
      scripts: baseManifest.scripts,
      type: baseManifest.type,
      license: baseManifest.license,
      keywords: baseManifest.keywords,
      description: baseManifest.description,
      version: baseManifest.version,
      name: baseManifest.name,
    };
    const result = diffPackageJson({
      path: "package.json",
      maybeBaseText: Option.some(JSON.stringify(baseManifest)),
      maybeCurrentText: Option.some(`  ${JSON.stringify(reordered)}  \n`),
    });
    expect(result).toEqual(DependencyDiffResult.NoImpact({ reason: "package.json had no semantic JSON changes" }));
  });

  test("dependency section changes return exact added, removed, and version-spec-changed packages", () => {
    const result = diffPackageJson({
      path: "package.json",
      maybeBaseText: Option.some(JSON.stringify(baseManifest)),
      maybeCurrentText: Option.some(
        JSON.stringify({
          ...baseManifest,
          version: "1.1.0",
          dependencies: {
            effect: "^4.2.2",
            zod: "^3.24.0",
          },
          peerDependencies: {
            react: "^19.0.0",
          },
        }),
      ),
    });
    expect(result).toEqual(
      DependencyDiffResult.PackagesChanged({
        packages: ["@jive-sh/server-client", "effect", "react", "zod"],
        reason: "package.json changed dependency spec(s): @jive-sh/server-client, effect, react, zod",
      }),
    );
  });

  test.each([
    { field: "scripts", value: { test: "bun test --bail" } },
    { field: "type", value: "commonjs" },
    { field: "exports", value: { ".": "./dist/index.js" } },
    { field: "overrides", value: { ws: "8.23.4" } },
    { field: "main", value: "./dist/index.js" },
    { field: "workspaces", value: ["packages/*"] },
    { field: "jive", value: { library: { copy: ["README.md"] } } },
    { field: "customUnknownField", value: true },
  ])("falls back safely to all tests when global field $field changes", ({ field, value }) => {
    const result = diffPackageJson({
      path: "package.json",
      maybeBaseText: Option.some(JSON.stringify(baseManifest)),
      maybeCurrentText: Option.some(JSON.stringify({ ...baseManifest, [field]: value })),
    });
    expect(result).toEqual(
      DependencyDiffResult.FallbackAll({
        reason: `package.json changed global field(s): ${field}`,
      }),
    );
  });

  test("falls back safely when base/current is missing or unparseable JSON", () => {
    expect(diffPackageJson({ path: "package.json", maybeBaseText: Option.none(), maybeCurrentText: Option.some("{}") })._tag).toBe("FallbackAll");
    expect(diffPackageJson({ path: "package.json", maybeBaseText: Option.some("{}"), maybeCurrentText: Option.none() })._tag).toBe("FallbackAll");
    expect(diffPackageJson({ path: "package.json", maybeBaseText: Option.some("not json"), maybeCurrentText: Option.some("{}") })._tag).toBe("FallbackAll");
    expect(diffPackageJson({ path: "package.json", maybeBaseText: Option.some("{}"), maybeCurrentText: Option.some("[1,2]") })._tag).toBe("FallbackAll");
  });
});

describe("diffBunLock", () => {
  const makeLockfile = (input: {
    readonly maybeWsVersion: Option.Option<string>;
    readonly effectVersion: string;
    readonly wsDepVersion: string;
    readonly maybeExtraTop: Option.Option<string>;
  }) => `{
  // Bun JSONC lockfile with trailing commas
  "lockfileVersion": 1,
  "configVersion": 1,
  ${Option.match(input.maybeExtraTop, { onNone: () => "", onSome: (extra) => `${extra},` })}
  "workspaces": {
    "": {
      "name": "acme-app",
      ${Option.match(input.maybeWsVersion, { onNone: () => "", onSome: (v) => `"version": "${v}",` })}
      "dependencies": {
        "@effect/platform-bun": "^4.0.0",
        "effect": "^4.0.0",
        "jsonc-parser": "^3.3.1",
      },
    },
  },
  "packages": {
    "@effect/platform-bun": ["@effect/platform-bun@4.2.2", "", { "dependencies": { "@effect/platform-node-shared": "4.2.2" } }, "sha512-pb"],
    "@effect/platform-node-shared": ["@effect/platform-node-shared@4.2.2", "", { "dependencies": { "ws": "^8.23.1" } }, "sha512-pns"],
    "effect": ["effect@${input.effectVersion}", "", {}, "sha512-eff-${input.effectVersion}"],
    "jsonc-parser": ["jsonc-parser@3.3.1", "", {}, "sha512-jp"],
    "ws": ["ws@${input.wsDepVersion}", "", {}, "sha512-ws-${input.wsDepVersion}"],
  },
}
`;

  test("workspace metadata-only version bump in bun.lock has no impact", () => {
    const base = makeLockfile({ maybeWsVersion: Option.some("1.0.0"), effectVersion: "4.2.2", wsDepVersion: "8.23.1", maybeExtraTop: Option.none() });
    const current = makeLockfile({ maybeWsVersion: Option.some("1.1.0"), effectVersion: "4.2.2", wsDepVersion: "8.23.1", maybeExtraTop: Option.none() });
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some(base), maybeCurrentText: Option.some(current) })).toEqual(
      DependencyDiffResult.NoImpact({ reason: "bun.lock changed only workspace metadata field(s): version" }),
    );
  });

  test("transitive dependency upgrade traces back to the direct workspace dependency", () => {
    const base = makeLockfile({ maybeWsVersion: Option.none(), effectVersion: "4.2.2", wsDepVersion: "8.23.1", maybeExtraTop: Option.none() });
    const current = makeLockfile({ maybeWsVersion: Option.none(), effectVersion: "4.2.2", wsDepVersion: "8.23.4", maybeExtraTop: Option.none() });
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some(base), maybeCurrentText: Option.some(current) })).toEqual(
      DependencyDiffResult.PackagesChanged({
        packages: ["@effect/platform-bun"],
        reason: "bun.lock changed resolved dependencies affecting direct package(s): @effect/platform-bun",
      }),
    );
  });

  test("multiple direct and transitive upgrades produce their union", () => {
    const base = makeLockfile({ maybeWsVersion: Option.none(), effectVersion: "4.2.1", wsDepVersion: "8.23.1", maybeExtraTop: Option.none() });
    const current = makeLockfile({ maybeWsVersion: Option.none(), effectVersion: "4.2.2", wsDepVersion: "8.23.4", maybeExtraTop: Option.none() });
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some(base), maybeCurrentText: Option.some(current) })).toEqual(
      DependencyDiffResult.PackagesChanged({
        packages: ["@effect/platform-bun", "effect"],
        reason: "bun.lock changed resolved dependencies affecting direct package(s): @effect/platform-bun, effect",
      }),
    );
  });

  test("nested package keys trace through their parent key to the direct dependency", () => {
    const base = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app", "dependencies": { "@scope/a": "^1.0.0", "other": "^1.0.0" } } },
  "packages": {
    "@scope/a": ["@scope/a@1.0.0", "", { "dependencies": { "sub": "^1.0.0" } }, "sha512-a"],
    "@scope/a/sub": ["sub@1.0.0", "", {}, "sha512-sub1"],
    "other": ["other@1.0.0", "", {}, "sha512-other"],
  }
}`;
    const current = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app", "dependencies": { "@scope/a": "^1.0.0", "other": "^1.0.0" } } },
  "packages": {
    "@scope/a": ["@scope/a@1.0.0", "", { "dependencies": { "sub": "^1.0.0" } }, "sha512-a"],
    "@scope/a/sub": ["sub@1.0.1", "", {}, "sha512-sub2"],
    "other": ["other@1.0.0", "", {}, "sha512-other"],
  }
}`;
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some(base), maybeCurrentText: Option.some(current) })).toEqual(
      DependencyDiffResult.PackagesChanged({
        packages: ["@scope/a"],
        reason: "bun.lock changed resolved dependencies affecting direct package(s): @scope/a",
      }),
    );
  });

  test("global lockfile field change or invalid JSONC falls back safely to all tests", () => {
    const base = makeLockfile({ maybeWsVersion: Option.none(), effectVersion: "4.2.2", wsDepVersion: "8.23.1", maybeExtraTop: Option.none() });
    const withOverrides = makeLockfile({
      maybeWsVersion: Option.none(),
      effectVersion: "4.2.2",
      wsDepVersion: "8.23.1",
      maybeExtraTop: Option.some(`"overrides": { "ws": "8.23.4" }`),
    });
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some(base), maybeCurrentText: Option.some(withOverrides) })).toEqual(
      DependencyDiffResult.FallbackAll({ reason: "bun.lock changed global lockfile field(s): overrides" }),
    );
    expect(diffBunLock({ path: "bun.lock", maybeBaseText: Option.some("{ broken"), maybeCurrentText: Option.some(base) })._tag).toBe("FallbackAll");
  });
});
