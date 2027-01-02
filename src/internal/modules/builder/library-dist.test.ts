import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Array as Arr, Option, Schema } from "effect";

/**
 * This library as its own build emits it (`bun run jive:cicd:build`, which CI runs before the tests): a consumer such as
 * @jive-sh/jive compiles its commands from the emitted JS in dist/base/dist, not from src. tsc emits only TypeScript, so
 * the builder copies the files postinstall-script.ts embeds as text next to the emitted JS; without them, a consumer's
 * build fails to resolve the imports, as jive-abstract-library 0.14.4's did.
 */

const root = join(import.meta.dir, "..", "..", "..", "..");
const emitted = join(root, "dist", "base", "dist");
const built = existsSync(emitted);
if (!built && "CI" in process.env) throw new Error(`${emitted} is missing: CI runs the build before this test`);

const EMBEDDED = { POSTINSTALL_SOURCE: "internal/common/postinstall.cjs", COMMAND_LAUNCHER_SOURCE: "internal/modules/builder/command-launcher.cjs" };
/** What the build itself runs, embedded the same way. */
const EMIT_SOURCE = "internal/modules/builder/emit-source.cjs";
const Embedded = Schema.Struct({ POSTINSTALL_SOURCE: Schema.String, COMMAND_LAUNCHER_SOURCE: Schema.String });

const outdir = mkdtempSync(join(tmpdir(), "library-dist-"));
afterAll(() => rmSync(outdir, { recursive: true, force: true }));

test.skipIf(!built)("the emitted JS has the files postinstall-script.ts embeds, unchanged, and bundles them as their text", async () => {
  for (const file of [...Object.values(EMBEDDED), EMIT_SOURCE]) {
    expect({ file, text: readFileSync(join(emitted, file), "utf8") }).toEqual({ file, text: readFileSync(join(root, "src", file), "utf8") });
  }

  // Bundled as a consumer's build bundles it, then run: each export must be its file's text.
  const bundled = await Bun.build({ entrypoints: [join(emitted, "internal", "common", "postinstall-script.js")], target: "bun", outdir });
  expect({ success: bundled.success, logs: bundled.logs }).toEqual({ success: true, logs: [] });
  const { path } = Option.getOrThrow(Arr.head(bundled.outputs));
  expect(Schema.decodeUnknownSync(Embedded)({ ...(await import(path)) })).toEqual({
    POSTINSTALL_SOURCE: readFileSync(join(root, "src", EMBEDDED.POSTINSTALL_SOURCE), "utf8"),
    COMMAND_LAUNCHER_SOURCE: readFileSync(join(root, "src", EMBEDDED.COMMAND_LAUNCHER_SOURCE), "utf8"),
  });
});
