import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "dev-server-test-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test.each([
  { name: "src and package.json, unless told", maybeWatchPaths: "Option.none()", watched: "src, package.json" },
  { name: "the paths it is told", maybeWatchPaths: 'Option.some(["package.json", "convex"])', watched: "package.json, convex" },
])(
  "the dev server writes the schema and watches $name",
  async ({ maybeWatchPaths, watched }) => {
    const root = mkdtempSync(join(scratch, "package-"));
    writeFileSync(join(root, "package.json"), "{}\n");
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { runDevServer } from ${JSON.stringify(resolve(import.meta.dir, "dev-server.ts"))};
    import { Effect, Option, Schema } from ${JSON.stringify(Bun.resolveSync("effect", import.meta.dir))};
    await runDevServer({ genPackageJsonSchema: Effect.succeed(Schema.Struct({ name: Schema.String })), maybeWatchPaths: ${maybeWatchPaths} });`,
      ],
      {
        cwd: root,
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const printed: Array<string> = [];
    for await (const chunk of child.stderr) {
      printed.push(new TextDecoder().decode(chunk));
      if (printed.join("").includes("Updated package.schema.json")) break;
    }
    child.kill();
    await child.exited;
    expect(printed.join("")).toBe(`Watching ${root} (${watched})\nUpdated package.schema.json\n`);
    expect(readFileSync(join(root, "package.json"), "utf8")).toContain('"$schema": "./package.schema.json"');
  },
  30_000,
);
