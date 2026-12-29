import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { name, version } from "../../../../package.json";

/** The template this library's own build ships (`bun run jive:cicd:build`, which CI runs before the tests), as a package made from it. */

const root = join(import.meta.dir, "../../../..");
const template = join(root, "dist/base/template");
const built = existsSync(template);
if (!built && "CI" in process.env) throw new Error(`${template} is missing: CI runs the build before this test`);

/**
 * Prints the package.json that jive-abstract-abstraction renders, as `jive create` has it do. A process of its own, because
 * importing the abstraction here would type-check the source it ships, and with it the older version of this library it uses.
 */
const RENDER = `
import { Effect } from "effect";
import { renderTemplate } from "jive-abstract-abstraction";
const contents = await Bun.file(${JSON.stringify(join(template, "package.json.ejs"))}).text();
const [manifest] = await Effect.runPromise(renderTemplate({ files: [{ path: "package.json.ejs", contents }], inputs: { packageName: "@acme/widget" } }));
console.log(manifest.contents);
`;
const Manifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String, devDependencies: Schema.Record(Schema.String, Schema.String) }));

test.skipIf(!built)("a package made from the template depends on the version the template ships in", () => {
  const { exitCode, stdout, stderr } = Bun.spawnSync([process.execPath, "-e", RENDER], { cwd: root });
  expect({ exitCode, stderr: stderr.toString() }).toMatchObject({ exitCode: 0 });
  expect(Schema.decodeUnknownSync(Manifest)(stdout.toString())).toMatchObject({ name: "@acme/widget", devDependencies: { [name]: version } });
});

test.skipIf(!built)("the built template ships renovate.json extending the shared Jive preset", async () => {
  const renovatePath = join(template, "renovate.json.ejs");
  expect(existsSync(renovatePath)).toBe(true);
  const parsed = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ extends: Schema.Array(Schema.String) })))(await Bun.file(renovatePath).text());
  expect(parsed.extends).toContain("github>jive-sh/.github");
});
