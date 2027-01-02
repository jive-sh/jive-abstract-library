import { Array as Arr, Effect, Option, Schema } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { namedGroups } from "../os-platform/named-groups";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import { ChangesSince, LocalBaseCommit, type IGit, type Remote } from "./interface";

const RemoteParts = Schema.Struct({ host: Schema.String, owner: Schema.String, repo: Schema.String });
const REMOTE_FORMS = [
  /^git@(?<host>[^:]+):(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
  /^ssh:\/\/git@(?<host>[^/]+)\/(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
  /^https?:\/\/(?:[^@]+@)?(?<host>[^/]+)\/(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
].map((pattern) => namedGroups(pattern, RemoteParts));

/** What `git config --get` exits with when the key isn't set, outside a repository included. */
const KEY_NOT_SET = 1;

/** `-z` output: NUL-terminated paths, never quoted. */
const splitPaths = (stdout: string): ReadonlyArray<string> => stdout.split("\0").filter((path) => path.length > 0);

export class GitImpl extends implementing(libraryModules.Git).uses(libraryModules.OSPlatform) implements IGit {
  *getRemoteOrigin(): EffectGen<Option.Option<Remote>, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "git",
      args: ["config", "--get", "remote.origin.url"],
    });
    if (result.exitCode === KEY_NOT_SET) return Option.none();
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`git config --get remote.origin.url exited ${result.exitCode}:\n${result.stderr.trim()}`);
    }

    const raw = result.stdout.trim();
    if (raw.length === 0) return Option.none();

    const maybeParts = Arr.head(Arr.getSomes(REMOTE_FORMS.map((read) => read(raw))));
    if (Option.isNone(maybeParts)) return yield* Effect.fail(`Cannot parse remote.origin.url "${raw}" as an owner/repo pair`);
    const { host, owner, repo } = maybeParts.value;
    return Option.some({ owner, repo, packageJsonUrl: `git+https://${host}/${owner}/${repo}.git` });
  }

  *listTrackedFiles(): EffectGen<ReadonlyArray<string>, string> {
    return splitPaths(yield* this.git(["ls-files", "-z"]));
  }

  *listFiles(): EffectGen<ReadonlyArray<string>, string> {
    return splitPaths(yield* this.git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  }

  *listFilesChangedSince(commit: string): EffectGen<ChangesSince, string> {
    const present = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "git",
      args: ["cat-file", "-e", `${commit}^{commit}`],
    });
    if (present.exitCode !== 0) {
      const fetched = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "git",
        args: ["fetch", "--no-tags", "--depth=1", "origin", commit],
      });
      if (fetched.exitCode !== 0) {
        return ChangesSince.CommitUnavailable({ reason: `git fetch origin ${commit} exited ${fetched.exitCode}:\n${fetched.stderr.trim()}` });
      }
    }
    // Compares the two commits' trees, which a depth-1 fetch of each is enough for, and leaves out what the build
    // wrote to the working tree.
    return ChangesSince.Listed({ files: splitPaths(yield* this.git(["diff", "--relative", "--name-only", "--no-renames", "-z", commit, "HEAD"])) });
  }

  *findLocalBaseCommit(input: { readonly maybeExplicitBase: Option.Option<string> }): EffectGen<LocalBaseCommit, string> {
    const headCheck = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "git",
      args: ["rev-parse", "--verify", "HEAD^{commit}"],
    });
    if (headCheck.exitCode !== 0) {
      return LocalBaseCommit.NotFound({ reason: "repository has no HEAD commit yet" });
    }

    if (Option.isSome(input.maybeExplicitBase)) {
      const explicitRef = input.maybeExplicitBase.value.trim();
      const verified = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "git",
        args: ["rev-parse", "--verify", `${explicitRef}^{commit}`],
      });
      if (verified.exitCode !== 0) {
        return LocalBaseCommit.NotFound({ reason: `explicit base ref "${explicitRef}" could not be resolved` });
      }
      const mergeBase = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "git",
        args: ["merge-base", "HEAD", explicitRef],
      });
      const commitSha = mergeBase.exitCode === 0 && mergeBase.stdout.trim().length > 0 ? mergeBase.stdout.trim() : verified.stdout.trim();
      return LocalBaseCommit.Found({ commitSha, refName: explicitRef });
    }

    const candidates: Array<{ readonly ref: string; readonly label: string }> = [];
    const originHead = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "git",
      args: ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    });
    if (originHead.exitCode === 0 && originHead.stdout.trim().length > 0) {
      const fullRef = originHead.stdout.trim();
      const label = fullRef.replace(/^refs\/remotes\//, "");
      candidates.push({ ref: fullRef, label });
    }
    candidates.push({ ref: "refs/remotes/origin/main", label: "origin/main" });
    candidates.push({ ref: "refs/remotes/origin/master", label: "origin/master" });

    for (const candidate of candidates) {
      const resolved = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "git",
        args: ["rev-parse", "--verify", `${candidate.ref}^{commit}`],
      });
      if (resolved.exitCode !== 0) continue;
      const mergeBase = yield* this.dependencies.OSPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command: "git",
        args: ["merge-base", "HEAD", candidate.ref],
      });
      if (mergeBase.exitCode === 0 && mergeBase.stdout.trim().length > 0) {
        return LocalBaseCommit.Found({ commitSha: mergeBase.stdout.trim(), refName: candidate.label });
      }
    }

    return LocalBaseCommit.NotFound({ reason: "no remote base branch (origin/main or origin/master) was found" });
  }

  *listWorkingTreeChangesSince(commit: string): EffectGen<ChangesSince, string> {
    const present = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: "git",
      args: ["cat-file", "-e", `${commit}^{commit}`],
    });
    if (present.exitCode !== 0) {
      return ChangesSince.CommitUnavailable({ reason: `commit ${commit} is not available locally` });
    }
    const diffFiles = splitPaths(yield* this.git(["diff", "--relative", "--name-only", "--no-renames", "-z", commit]));
    const untrackedFiles = splitPaths(yield* this.git(["ls-files", "-z", "--others", "--exclude-standard"]));
    return ChangesSince.Listed({ files: Arr.dedupe([...diffFiles, ...untrackedFiles]).sort() });
  }

  *readFileAtCommit(input: { readonly commit: string; readonly path: string }): EffectGen<Option.Option<string>, string> {
    const entry = yield* this.git(["ls-tree", "-z", input.commit, "--", input.path]);
    const maybeFirst = Arr.head(entry.split("\0").filter((line) => line.length > 0));
    if (Option.isNone(maybeFirst)) return Option.none();
    const maybeHeader = Arr.head(maybeFirst.value.split("\t"));
    if (Option.isNone(maybeHeader)) return Option.none();
    const parts = maybeHeader.value.split(" ");
    const maybeType = Arr.get(parts, 1);
    const maybeOid = Arr.get(parts, 2);
    if (!Option.contains(maybeType, "blob") || Option.isNone(maybeOid)) return Option.none();
    return Option.some(yield* this.git(["cat-file", "blob", maybeOid.value]));
  }

  /** Runs git, returning its stdout, and fails with its stderr when it exits nonzero. */
  private *git(args: ReadonlyArray<string>): EffectGen<string, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({ ...SPAWN_PROCESS_DEFAULTS, command: "git", args });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`git ${args.join(" ")} exited ${result.exitCode}:\n${result.stderr.trim()}`);
    }
    return result.stdout;
  }
}
