import { Effect, Option } from "effect";
import type { EffectGen } from "effective-modules";
import type { LibraryModules } from "../index";
import { listedPaths, runBunTool } from "./shipped-bun";

/**
 * The kinds of file that can hold JavaScript or TypeScript which `bun lint` doesn't read: in a `<script>` element, an Astro
 * page's frontmatter or an MDX file's imports and exports. This library's list, whatever a package has.
 */
export const PAGE_FILE = /\.(?:astro|vue|svelte|mdx|html?)$/;

/**
 * A package's code, by the one rule this library has for it: each file `bun lint` reads with the shipped settings, and each
 * page file git tracks. Whatever the lint leaves out is generated, and so not code: what `.gitignore` lists, as a build's
 * output, and what the shipped settings leave out, as the files Convex generates.
 */
export function* listCodeFiles(input: {
  readonly rootDir: string;
  readonly trackedFiles: ReadonlyArray<string>;
}): EffectGen<ReadonlyArray<string>, string, LibraryModules.OSPlatform> {
  const { rootDir, trackedFiles } = input;
  const listed = yield* runBunTool({
    tool: "lint",
    args: ["--list-files", "--no-error-on-unmatched-pattern"],
    stdout: "pipe",
    stderr: "inherit",
    maybeCwd: Option.some(rootDir),
  });
  if (listed.exitCode !== 0) return yield* Effect.fail(`bun lint --list-files exited ${listed.exitCode}`);
  return [...listedPaths({ rootDir, stdout: listed.stdout }), ...trackedFiles.filter((file) => PAGE_FILE.test(file))];
}
