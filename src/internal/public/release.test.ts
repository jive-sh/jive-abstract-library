import { afterAll, expect, test } from "bun:test";
import { Array as Arr, Effect, Layer, Logger, Option, Result, pipe } from "effect";
import { BunFileSystem } from "@effect/platform-bun";
import { FetchHttpClient } from "effect/http";
import { effunct } from "effective-modules";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NpmImpl } from "../modules/npm/impl";
import { OSPlatformImpl } from "../modules/os-platform/impl";
import type { SpawnProcessInput } from "../modules/os-platform/interface";
import { packAndPublish, planNpmRelease, publishPackage } from "./release";

const scratch = mkdtempSync(join(tmpdir(), "release-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("an abstract's own package is not planned when it says that it is private", async () => {
  const plan = planNpmRelease({ name: "@test/client", version: "1.0.0", registry: Option.none(), isPrivate: true });
  expect(await Effect.runPromise(plan)).toEqual({ deploy: false });
});

test("an abstract's own package whose manifest says it is private is neither stamped nor packed", async () => {
  const packageDir = join(scratch, "client");
  const outDir = join(scratch, "out");
  for (const dir of [packageDir, outDir]) mkdirSync(dir);
  const text = JSON.stringify({ name: "@test/client", version: "0.0.0", private: true });
  writeFileSync(join(packageDir, "package.json"), text);
  const published = await Effect.runPromise(Effect.result(publishPackage({ packageDir, outDir, version: "1.0.0", distTag: "latest" })));
  expect(published).toEqual(Result.fail(`The package in ${packageDir} is marked private in its package.json, so it is never published`));
  expect(readFileSync(join(packageDir, "package.json"), "utf8")).toBe(text);
  expect(readdirSync(outDir)).toEqual([]);
});

/** Real npm module with a fake command runner and a loopback tarball host. */
async function standalone(scenario: "listed" | "delayed" | "refused" | "corrupt" | "conflict") {
  const packageDir = mkdtempSync(join(scratch, "package-"));
  const name = "@test/client";
  const version = "1.0.0";
  const events: string[] = [];
  const bytes = "standalone package";
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request) => {
      events.push(request.method);
      return new Response(scenario === "corrupt" ? "corrupt" : bytes);
    },
  });
  const registry = server.url.href;
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name, version: "0.0.0", publishConfig: { registry } }));
  const missing = { exitCode: 1, stdout: "", stderr: "npm error code E404" };
  let delayed = scenario === "delayed";
  const os = OSPlatformImpl.mockLayer({
    *findExecutable() {
      return Option.none();
    },
    *spawnProcess({ args }: SpawnProcessInput) {
      const ok = { exitCode: 0, stdout: "", stderr: "" };
      if (args.includes("package-registry.package")) return ok;
      if (Option.contains(Arr.get(args, 1), "pack")) return { ...ok, stdout: JSON.stringify([{ filename: "client.tgz", integrity }]) };
      if (Option.contains(Arr.get(args, 1), "publish")) {
        events.push("publish");
        return { ...ok, exitCode: scenario === "refused" ? 1 : 0 };
      }
      if (!args.includes("view") || !args.includes(`${name}@${version}`) || !args.includes(registry)) return yield* Effect.fail("Unexpected npm invocation");
      if (args.includes("version")) {
        events.push("version");
        return scenario === "listed" || scenario === "conflict" ? { ...ok, stdout: JSON.stringify(version) } : missing;
      }
      events.push("dist");
      if (delayed) {
        delayed = false;
        return missing;
      }
      const dist = { tarball: `${registry}client.tgz`, integrity: scenario === "conflict" ? "sha512-other" : integrity };
      return { ...ok, stdout: JSON.stringify(dist) };
    },
  });
  const logs: string[] = [];
  const logger = Logger.make(({ message }) => {
    logs.push(String(message));
  });
  try {
    const result = await Effect.runPromise(
      pipe(
        effunct(packAndPublish)({ packageDir, outDir: scratch, version, distTag: "latest" }),
        Effect.provide(pipe(NpmImpl.Layer, Layer.provideMerge(os), Layer.provideMerge(BunFileSystem.layer), Layer.provideMerge(FetchHttpClient.layer))),
        Effect.provide(Logger.layer([logger])),
        Effect.result,
      ),
    );
    return { result, events, logs };
  } finally {
    await server.stop(true);
  }
}

test("a standalone upload waits through a missing listing and downloads without publishing twice", async () => {
  const { result, events, logs } = await standalone("delayed");
  expect(Result.isSuccess(result)).toBe(true);
  expect(events).toEqual(["version", "publish", "dist", "dist", "GET"]);
  expect(logs).toContain("Published 1.0.0");
}, 60_000);

test("a listed standalone release verifies the download without another upload", async () => {
  const { result, events } = await standalone("listed");
  expect(Result.isSuccess(result)).toBe(true);
  expect(events).toEqual(["version", "dist", "GET"]);
});

test("a listed standalone package from another build fails before another upload or download", async () => {
  const { result, events, logs } = await standalone("conflict");
  expect(Result.isFailure(result) && result.failure).toContain("different bytes");
  expect(events).toEqual(["version", "dist"]);
  expect(logs).not.toContain("Published 1.0.0");
});

test("a corrupt standalone download fails without a success message", async () => {
  const { result, events, logs } = await standalone("corrupt");
  expect(Result.isFailure(result) && result.failure).toContain("does not match its registry integrity");
  expect(events).toEqual(["version", "publish", "dist", "GET"]);
  expect(logs).not.toContain("Published 1.0.0");
});

test("a refused standalone upload stops before any download", async () => {
  const { result, events, logs } = await standalone("refused");
  expect(Result.isFailure(result) && result.failure).toContain("npm publish failed");
  expect(events).toEqual(["version", "publish"]);
  expect(logs).not.toContain("Published 1.0.0");
});
