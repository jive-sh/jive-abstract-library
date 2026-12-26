import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dev-server-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const UPDATED = "Updated package.schema.json\n";

/** Starts a dev server in a package that has `folders`. Both settings are the code that makes them. */
function startDevServer(input: { readonly folders: ReadonlyArray<string>; readonly genPackageJsonSchema: string; readonly maybeWatchPaths: string }) {
  const root = mkdtempSync(join(scratch, "package-"));
  writeFileSync(join(root, "package.json"), "{}\n");
  for (const folder of input.folders) mkdirSync(join(root, folder));
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { existsSync, readdirSync } from "node:fs";
    import { runDevServer } from ${JSON.stringify(resolve(import.meta.dir, "dev-server.ts"))};
    import { Effect, Option, Schema } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
    await runDevServer({ genPackageJsonSchema: ${input.genPackageJsonSchema}, maybeWatchPaths: ${input.maybeWatchPaths} });`,
    ],
    { cwd: root, stdout: "ignore", stderr: "pipe" },
  );
  const stderr = child.stderr.getReader();
  const printed: Array<string> = [];
  return {
    root,
    /** All it has printed once that ends with `ending`, or once it has stopped. */
    printedUpTo: async (ending: string) => {
      while (!printed.join("").endsWith(ending)) {
        const chunk = await stderr.read();
        if (chunk.done) break;
        printed.push(new TextDecoder().decode(chunk.value));
      }
      return printed.join("");
    },
    stop: async () => {
      child.kill();
      await child.exited;
    },
  };
}

test.each([
  { name: "src and package.json, unless told", folder: "src", maybeWatchPaths: "Option.none()", watched: "src, package.json" },
  { name: "the paths it is told", folder: "convex", maybeWatchPaths: 'Option.some(["package.json", "convex"])', watched: "package.json, convex" },
])(
  "the dev server writes the schema and watches $name",
  async ({ folder, maybeWatchPaths, watched }) => {
    const genPackageJsonSchema = "Effect.succeed(Schema.Struct({ name: Schema.String }))";
    const server = startDevServer({ folders: [folder], genPackageJsonSchema, maybeWatchPaths });
    const expected = `Watching ${server.root} (${watched})\n${UPDATED}`;
    expect(await server.printedUpTo(expected)).toBe(expected);
    await server.stop();
    expect(readFileSync(join(server.root, "package.json"), "utf8")).toContain('"$schema": "./package.schema.json"');
  },
  30_000,
);

test.each([
  { missing: "src", maybeWatchPaths: "Option.none()", watched: "src, package.json" },
  { missing: "convex/functions", maybeWatchPaths: 'Option.some(["convex/functions"])', watched: "convex/functions" },
])(
  "the dev server writes the schema again when $missing, missing at first, appears, and when it changes after that",
  async ({ missing, maybeWatchPaths, watched }) => {
    const folder = JSON.stringify(missing);
    // A schema with a property for each file in the folder.
    const genPackageJsonSchema = `Effect.sync(() =>
      Schema.Struct(Object.fromEntries((existsSync(${folder}) ? readdirSync(${folder}) : []).map((file) => [file, Schema.String]))))`;
    const server = startDevServer({ folders: [], genPackageJsonSchema, maybeWatchPaths });
    const path = join(server.root, missing);
    const schema = () => readFileSync(join(server.root, "package.schema.json"), "utf8");

    const waiting = `Watching ${server.root} (${watched})\n${UPDATED}Waiting for ${path}, which doesn't exist yet\n`;
    expect(await server.printedUpTo(waiting)).toBe(waiting);

    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "first.ts"), "");
    expect(await server.printedUpTo(`${waiting}${UPDATED}`)).toBe(`${waiting}${UPDATED}`);
    expect(schema()).toContain('"first.ts"');

    writeFileSync(join(path, "second.ts"), "");
    expect(await server.printedUpTo(`${waiting}${UPDATED}${UPDATED}`)).toBe(`${waiting}${UPDATED}${UPDATED}`);
    expect(schema()).toContain('"second.ts"');
    await server.stop();
  },
  30_000,
);
