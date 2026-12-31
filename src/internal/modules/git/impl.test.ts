import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Result, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { libraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import type { SpawnProcessInput } from "../os-platform/interface";
import { GitImpl } from "./impl";
import { ChangesSince, LocalBaseCommit, type IGit } from "./interface";

// Tests here start several processes, which on a busy machine wait for a core longer than Bun's default 5 seconds.
setDefaultTimeout(60_000);

const repositories: string[] = [];
afterAll(() => repositories.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** Runs git in `cwd` as a committer of its own, so a machine with no git identity can commit. */
function git(input: { readonly cwd: string; readonly args: ReadonlyArray<string> }): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...input.args], { cwd: input.cwd });
  if (result.exitCode !== 0) throw new Error(`git ${input.args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** A repository with `package/` holding a.ts, b.ts and c.ts in its first commit, and its second commit's changes. */
function makeRepository(): { readonly root: string; readonly packageDir: string; readonly firstCommit: string } {
  const root = mkdtempSync(join(tmpdir(), "git-impl-"));
  repositories.push(root);
  const packageDir = join(root, "package");
  mkdirSync(join(packageDir, "src"), { recursive: true });
  git({ cwd: root, args: ["init", "--quiet"] });
  for (const file of ["a.ts", "b.ts", "c.ts"]) writeFileSync(join(packageDir, "src", file), `export const ${file.slice(0, 1)} = 1;\n`);
  writeFileSync(join(root, "outside.ts"), "export {};\n");
  git({ cwd: root, args: ["add", "."] });
  git({ cwd: root, args: ["commit", "--quiet", "-m", "first"] });
  const firstCommit = git({ cwd: root, args: ["rev-parse", "HEAD"] });

  writeFileSync(join(packageDir, "src", "a.ts"), "export const a = 2;\n");
  git({ cwd: root, args: ["mv", "package/src/b.ts", "package/src/renamed b.ts"] });
  writeFileSync(join(root, "outside.ts"), "export const changed = true;\n");
  git({ cwd: root, args: ["commit", "--quiet", "-am", "second"] });
  // Left uncommitted: what a build writes to the working tree is not part of the commit.
  writeFileSync(join(packageDir, "src", "c.ts"), "export const c = 3;\n");
  return { root, packageDir, firstCommit };
}

/** Runs `use` against the Git module with git run in `cwd`, as the package's own process would be. */
const withGit = async <A>(input: { readonly cwd: string; readonly use: (git: IGit) => EffectGen<A, string> }): Promise<A> =>
  Result.getOrThrow(await gitResult(input));

function gitResult<A>(input: { readonly cwd: string; readonly use: (git: IGit) => EffectGen<A, string> }): Promise<Result.Result<A, string>> {
  const real = new OSPlatformImpl();
  const osPlatform = OSPlatformImpl.mockLayer({
    *spawnProcess(spawn: SpawnProcessInput) {
      return yield* real.spawnProcess({ ...spawn, maybeCwd: Option.some(input.cwd) });
    },
  });
  return Effect.runPromise(
    pipe(
      effunct(function* () {
        return yield* input.use(yield* libraryModules.Git);
      })(),
      Effect.result,
      Effect.provide(pipe(GitImpl.Layer, Layer.provideMerge(osPlatform))),
    ),
  );
}

/** An empty repository whose origin is `url`. */
function repositoryWithOrigin(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), "git-impl-origin-"));
  repositories.push(dir);
  git({ cwd: dir, args: ["init", "--quiet"] });
  git({ cwd: dir, args: ["config", "remote.origin.url", url] });
  return dir;
}

test.each([
  { url: "git@github.com:acme/widget.git", packageJsonUrl: "git+https://github.com/acme/widget.git" },
  { url: "ssh://git@gitlab.example/acme/widget", packageJsonUrl: "git+https://gitlab.example/acme/widget.git" },
  { url: "https://user:token@github.com/acme/widget.js.git", packageJsonUrl: "git+https://github.com/acme/widget.js.git" },
])("reads the origin $url without its credentials", async ({ url, packageJsonUrl }) => {
  const repo = packageJsonUrl.endsWith("widget.js.git") ? "widget.js" : "widget";
  expect(await withGit({ cwd: repositoryWithOrigin(url), use: (git) => git.getRemoteOrigin() })).toEqual(Option.some({ owner: "acme", repo, packageJsonUrl }));
});

test("has no origin outside a repository, or in one that sets none", async () => {
  const outside = mkdtempSync(join(tmpdir(), "git-impl-outside-"));
  repositories.push(outside);
  const { root } = makeRepository();
  for (const cwd of [outside, root]) expect(await withGit({ cwd, use: (git) => git.getRemoteOrigin() })).toEqual(Option.none());
});

test("fails on an origin that names no owner and repo", async () => {
  expect(await gitResult({ cwd: repositoryWithOrigin("/srv/git/widget"), use: (git) => git.getRemoteOrigin() })).toEqual(
    Result.fail('Cannot parse remote.origin.url "/srv/git/widget" as an owner/repo pair'),
  );
});

test("fails, with git's reason, on a configuration git can't read, which is not the same as no origin", async () => {
  const cwd = repositoryWithOrigin("git@github.com:acme/widget.git");
  writeFileSync(join(cwd, ".git", "config"), '[remote "origin\n');
  expect(await gitResult({ cwd, use: (git) => git.getRemoteOrigin() })).toEqual(
    expect.objectContaining({
      _tag: "Failure",
      failure: expect.stringMatching(/^git config --get remote\.origin\.url exited \d+:\n.*bad config line/),
    }),
  );
});

test("lists the files git tracks under the current directory, from it", async () => {
  const { packageDir } = makeRepository();
  expect(await withGit({ cwd: packageDir, use: (git) => git.listTrackedFiles() })).toEqual(["src/a.ts", "src/c.ts", "src/renamed b.ts"]);
});

test("lists the files git would track too, but not those .gitignore names", async () => {
  const { packageDir } = makeRepository();
  writeFileSync(join(packageDir, ".gitignore"), "built.ts\n");
  writeFileSync(join(packageDir, "built.ts"), "");
  writeFileSync(join(packageDir, "new.ts"), "");
  const files = await withGit({ cwd: packageDir, use: (git) => git.listFiles() });
  expect(files.toSorted()).toEqual([".gitignore", "new.ts", "src/a.ts", "src/c.ts", "src/renamed b.ts"]);
});

const CHANGED = ChangesSince.Listed({ files: ["src/a.ts", "src/b.ts", "src/renamed b.ts"] });

test("lists the files under the current directory that a commit changed since, a rename as both its paths", async () => {
  const { packageDir, firstCommit } = makeRepository();
  expect(await withGit({ cwd: packageDir, use: (git) => git.listFilesChangedSince(firstCommit) })).toEqual(CHANGED);
});

test("fetches the commit from origin when a shallow clone lacks it", async () => {
  const { root, firstCommit } = makeRepository();
  git({ cwd: root, args: ["config", "uploadpack.allowAnySHA1InWant", "true"] });
  const cloneParent = mkdtempSync(join(tmpdir(), "git-impl-clone-"));
  repositories.push(cloneParent);
  git({ cwd: cloneParent, args: ["clone", "--quiet", "--depth=1", `file://${root}`, "clone"] });
  const clonedPackage = join(cloneParent, "clone", "package");
  expect(Bun.spawnSync(["git", "cat-file", "-e", `${firstCommit}^{commit}`], { cwd: clonedPackage }).exitCode).not.toBe(0);
  expect(await withGit({ cwd: clonedPackage, use: (git) => git.listFilesChangedSince(firstCommit) })).toEqual(CHANGED);
});

test("says a commit origin can't supply is unavailable, with git's reason", async () => {
  const { packageDir } = makeRepository();
  const gone = "0123456789abcdef0123456789abcdef01234567";
  expect(await withGit({ cwd: packageDir, use: (git) => git.listFilesChangedSince(gone) })).toEqual(
    ChangesSince.CommitUnavailable({ reason: expect.stringMatching(new RegExp(`^git fetch origin ${gone} exited 128:\\n.*'origin'`)) }),
  );
});

test("reads a file's contents at an earlier commit relative to the current directory, returning None when absent", async () => {
  const { root, packageDir, firstCommit } = makeRepository();
  expect(await withGit({ cwd: packageDir, use: (git) => git.readFileAtCommit({ commit: firstCommit, path: "src/a.ts" }) })).toEqual(
    Option.some("export const a = 1;\n"),
  );
  expect(await withGit({ cwd: root, use: (git) => git.readFileAtCommit({ commit: firstCommit, path: "package/src/a.ts" }) })).toEqual(
    Option.some("export const a = 1;\n"),
  );
  expect(await withGit({ cwd: packageDir, use: (git) => git.readFileAtCommit({ commit: firstCommit, path: "src/renamed b.ts" }) })).toEqual(Option.none());
  expect(await withGit({ cwd: packageDir, use: (git) => git.readFileAtCommit({ commit: firstCommit, path: "src" }) })).toEqual(Option.none());
});

test("findLocalBaseCommit resolves origin/main, explicit base ref, or NotFound when no remote base exists", async () => {
  const { root, packageDir, firstCommit } = makeRepository();
  expect(await withGit({ cwd: packageDir, use: (g) => g.findLocalBaseCommit({ maybeExplicitBase: Option.none() }) })).toEqual(
    LocalBaseCommit.NotFound({ reason: "no remote base branch (origin/main or origin/master) was found" }),
  );
  expect(await withGit({ cwd: packageDir, use: (g) => g.findLocalBaseCommit({ maybeExplicitBase: Option.some(firstCommit) }) })).toEqual(
    LocalBaseCommit.Found({ commitSha: firstCommit, refName: firstCommit }),
  );
  git({ cwd: root, args: ["update-ref", "refs/remotes/origin/main", firstCommit] });
  expect(await withGit({ cwd: packageDir, use: (g) => g.findLocalBaseCommit({ maybeExplicitBase: Option.none() }) })).toEqual(
    LocalBaseCommit.Found({ commitSha: firstCommit, refName: "origin/main" }),
  );
});

test("listWorkingTreeChangesSince includes committed changes, working-tree edits, and untracked non-ignored files", async () => {
  const { packageDir, firstCommit } = makeRepository();
  writeFileSync(join(packageDir, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(packageDir, "ignored.ts"), "export const ignored = 1;\n");
  writeFileSync(join(packageDir, "src", "untracked.ts"), "export const untracked = 1;\n");
  expect(await withGit({ cwd: packageDir, use: (g) => g.listWorkingTreeChangesSince(firstCommit) })).toEqual(
    ChangesSince.Listed({ files: [".gitignore", "src/a.ts", "src/b.ts", "src/c.ts", "src/renamed b.ts", "src/untracked.ts"] }),
  );
});
