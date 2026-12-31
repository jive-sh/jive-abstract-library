import { Data, type Option } from "effect";
import type { EffectGen } from "effective-modules";

export interface Remote {
  readonly owner: string;
  readonly repo: string;
  /** npm `repository.url` form, e.g. git+https://github.com/owner/repo.git */
  readonly packageJsonUrl: string;
}

/** What differs between an earlier commit and HEAD. */
export type ChangesSince = Data.TaggedEnum<{
  /** The files that differ, as `/`-separated paths from the current directory; a rename is its old path and its new one. */
  Listed: { readonly files: ReadonlyArray<string> };
  /** Neither this clone nor origin has the commit (it was force-pushed away); `reason` is what git said of fetching it. */
  CommitUnavailable: { readonly reason: string };
}>;
export const ChangesSince = Data.taggedEnum<ChangesSince>();

/** Result of resolving a local git base commit for working-tree change detection outside GitHub Actions. */
export type LocalBaseCommit = Data.TaggedEnum<{
  Found: { readonly commitSha: string; readonly refName: string };
  NotFound: { readonly reason: string };
}>;
export const LocalBaseCommit = Data.taggedEnum<LocalBaseCommit>();

export interface IGit {
  /**
   * Reads and parses remote.origin.url. Returns None when the directory is not a git repository
   * or has no origin configured; a configured but unparseable remote, or a configuration git can't read, fails instead.
   */
  getRemoteOrigin(): EffectGen<Option.Option<Remote>, string>;
  /** The files git tracks under the current directory, as `/`-separated paths from it. */
  listTrackedFiles(): EffectGen<ReadonlyArray<string>, string>;
  /** The files under the current directory that git tracks or `git add .` would, as `/`-separated paths from it. */
  listFiles(): EffectGen<ReadonlyArray<string>, string>;
  /**
   * The files under the current directory that differ between `commit` and HEAD. A clone that lacks `commit` (a shallow CI
   * checkout) fetches it from origin first.
   */
  listFilesChangedSince(commit: string): EffectGen<ChangesSince, string>;
  /**
   * Finds the merge-base commit between `HEAD` and `maybeExplicitBase` (when provided) or the repository's default
   * remote branch (`origin/HEAD`, `origin/main`, `origin/master`). Returns `NotFound` when outside a git repo, when
   * `HEAD` has no commits yet, or when no base ref exists.
   */
  findLocalBaseCommit(input: { readonly maybeExplicitBase: Option.Option<string> }): EffectGen<LocalBaseCommit, string>;
  /**
   * The files under the current directory that differ between `commit` and the current working tree, including
   * staged changes, unstaged edits/deletions, and untracked non-gitignored files.
   */
  listWorkingTreeChangesSince(commit: string): EffectGen<ChangesSince, string>;
  /**
   * The UTF-8 contents of `path` (`/`-separated path from the current directory) at `commit`, or `None` when `path`
   * did not exist (or was not a regular file blob) at `commit`. Fails if git cannot read `commit`.
   */
  readFileAtCommit(input: { readonly commit: string; readonly path: string }): EffectGen<Option.Option<string>, string>;
}
