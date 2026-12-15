import type { Option } from "effect";
import type { EffectGen } from "effective-modules";

export interface Remote {
  readonly owner: string;
  readonly repo: string;
  /** npm `repository.url` form, e.g. git+https://github.com/owner/repo.git */
  readonly packageJsonUrl: string;
}

export interface IGit {
  /**
   * Reads and parses remote.origin.url. Returns None when the directory is not a git repository
   * or has no origin configured; a configured but unparseable remote fails instead.
   */
  getRemoteOrigin(): EffectGen<Option.Option<Remote>, string>;
  /** The files git tracks under the current directory, as `/`-separated paths from it. */
  listTrackedFiles(): EffectGen<ReadonlyArray<string>, string>;
  /**
   * The files under the current directory that differ between `commit` and HEAD, as `/`-separated paths from it; a
   * rename is its old path and its new one. A clone that lacks `commit` (a shallow CI checkout) fetches it from origin
   * first. None, with git's reason logged, when origin cannot supply it (it was force-pushed away).
   */
  listFilesChangedSince(commit: string): EffectGen<Option.Option<ReadonlyArray<string>>, string>;
}
