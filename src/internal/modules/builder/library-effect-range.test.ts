import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Option, Schema, pipe } from "effect";
import { currentEnvironment } from "../os-platform/environment";

/**
 * This library's published source against both ends of the Effect range its peerDependencies allow. A consumer's
 * type-check reads that source (`types` names src/index.ts) with the consumer's own Effect, while this package's
 * type-check only ever sees the one version in its lockfile, so a type Effect changed inside the range fails every
 * consumer and nothing here: 0.18.2 did, on Effect 4.1.0's `bigint` file IDs.
 *
 * The versions come from the registry on each run, so the newest is the one a consumer installs today.
 */

const root = join(import.meta.dir, "..", "..", "..", "..");
const base = join(root, "dist", "base");
const built = existsSync(join(base, "package.json"));
if (!built && "CI" in process.env) throw new Error(`${base} has no package.json: CI runs the build before this test`);

const { peerDependencies, devDependencies } = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      peerDependencies: Schema.Struct({ effect: Schema.String, typescript: Schema.String }),
      devDependencies: Schema.Struct({ "@types/bun": Schema.String }),
    }),
  ),
)(readFileSync(join(root, "package.json"), "utf8"));

function run(input: { readonly cmd: ReadonlyArray<string>; readonly cwd: string }) {
  // tsc otherwise leaves a compile cache in the temporary folder.
  const result = Bun.spawnSync({ cmd: [...input.cmd], cwd: input.cwd, env: { ...currentEnvironment(), NODE_DISABLE_COMPILE_CACHE: "1" } });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

/** The version at one end of the range, among those the registry lists. */
function effectVersion(end: "oldest" | "newest"): string {
  const listed = run({ cmd: ["bun", "info", "effect", "versions", "--json"], cwd: root });
  expect(listed).toMatchObject({ exitCode: 0 });
  const inRange = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(listed.stdout)
    .filter((version) => Bun.semver.satisfies(version, peerDependencies.effect))
    .sort(Bun.semver.order);
  return pipe(inRange.at(end === "oldest" ? 0 : -1), Option.fromUndefinedOr, Option.getOrThrow);
}

test.skipIf(!built || process.platform === "win32").each(["oldest", "newest"] as const)(
  "the packed library type-checks and loads with the %s Effect its peer range allows",
  (end) => {
    const effect = effectVersion(end);
    // Outside this repo, so nothing resolves from its node_modules.
    const consumer = mkdtempSync(join(tmpdir(), "library-effect-range-"));
    try {
      expect(run({ cmd: ["bun", "pm", "pack", "--destination", consumer], cwd: base })).toMatchObject({ exitCode: 0 });
      const tarballs = readdirSync(consumer);
      expect(tarballs).toHaveLength(1);

      writeFileSync(
        join(consumer, "package.json"),
        JSON.stringify({
          name: "library-effect-range",
          private: true,
          dependencies: {
            "jive-abstract-library": `file:./${Option.getOrThrow(Arr.head(tarballs))}`,
            // Effect releases its packages together, and a consumer on this version has all of them at it.
            effect,
            "@effect/platform-bun": effect,
            "@effect/platform-node-shared": effect,
            typescript: peerDependencies.typescript,
            "@types/bun": devDependencies["@types/bun"],
          },
        }),
      );
      mkdirSync(join(consumer, "src"));
      writeFileSync(join(consumer, "src", "index.ts"), `export * from "jive-abstract-library";\n`);
      writeFileSync(
        join(consumer, "tsconfig.json"),
        JSON.stringify({
          extends: "jive-abstract-library/tsconfig.json",
          include: ["src/**/*.ts", "node_modules/jive-abstract-library/src/**/*.ts"],
          exclude: [],
        }),
      );
      // The optional dependencies are the compiled commands, which a type-check doesn't read.
      expect(run({ cmd: ["bun", "install", "--omit=optional", "--ignore-scripts"], cwd: consumer })).toMatchObject({ exitCode: 0 });

      const typeCheck = run({ cmd: [join("node_modules", ".bin", "tsc"), "--noEmit", "-p", "tsconfig.json", "--pretty", "false"], cwd: consumer });
      expect({ effect, exitCode: typeCheck.exitCode, errors: typeCheck.stdout }).toEqual({ effect, exitCode: 0, errors: "" });
      // skipLibCheck hides a dependency built for another Effect, which fails only when it loads.
      const load = run({ cmd: ["bun", join("src", "index.ts")], cwd: consumer });
      expect({ effect, exitCode: load.exitCode, errors: load.stderr }).toEqual({ effect, exitCode: 0, errors: "" });
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  },
  180_000,
);
