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
   * The UTF-8 contents of `path` (`/`-separated path from the current directory) at `commit`, or `None` when `path`
   * did not exist (or was not a regular file blob) at `commit`. Fails if git cannot read `commit`.
   */
  readFileAtCommit(input: { readonly commit: string; readonly path: string }): EffectGen<Option.Option<string>, string>;
}
