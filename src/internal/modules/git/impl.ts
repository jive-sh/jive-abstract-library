import { Effect, Option } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { libraryModules } from "../index";
import type { IGit, Remote } from "./interface";

const REMOTE_PATTERNS = [
  /^git@(?<host>[^:]+):(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
  /^ssh:\/\/git@(?<host>[^/]+)\/(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
  /^https?:\/\/(?:[^@]+@)?(?<host>[^/]+)\/(?<owner>[^/]+)\/(?<repo>[^/]+?)(?:\.git)?$/,
];

/** `-z` output: NUL-terminated paths, never quoted. */
const splitPaths = (stdout: string): ReadonlyArray<string> => stdout.split("\0").filter((path) => path.length > 0);

export class GitImpl extends implementing(libraryModules.Git).uses(libraryModules.OSPlatform) implements IGit {
  *getRemoteOrigin(): EffectGen<Option.Option<Remote>, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      command: "git",
      args: ["config", "--get", "remote.origin.url"],
    });
    if (result.exitCode !== 0) return Option.none();

    const raw = result.stdout.trim();
    if (raw.length === 0) return Option.none();

    for (const pattern of REMOTE_PATTERNS) {
      const groups = pattern.exec(raw)?.groups;
      if (!groups?.["host"] || !groups["owner"] || !groups["repo"]) continue;
      const { host, owner, repo } = groups as { host: string; owner: string; repo: string };
      return Option.some({
        owner,
        repo,
        packageJsonUrl: `git+https://${host}/${owner}/${repo}.git`,
      });
    }

    return yield* Effect.fail(`Cannot parse remote.origin.url "${raw}" as an owner/repo pair`);
  }

  *listTrackedFiles(): EffectGen<ReadonlyArray<string>, string> {
    return splitPaths(yield* this.git(["ls-files", "-z"]));
  }

  *listFilesChangedSince(commit: string): EffectGen<Option.Option<ReadonlyArray<string>>, string> {
    const present = yield* this.dependencies.OSPlatform.spawnProcess({ command: "git", args: ["cat-file", "-e", `${commit}^{commit}`] });
    if (present.exitCode !== 0) {
      const fetched = yield* this.dependencies.OSPlatform.spawnProcess({
        command: "git",
        args: ["fetch", "--no-tags", "--depth=1", "origin", commit],
      });
      if (fetched.exitCode !== 0) {
        yield* Effect.logWarning(`git fetch origin ${commit} exited ${fetched.exitCode}:\n${fetched.stderr.trim()}`);
        return Option.none();
      }
    }
    // Compares the two commits' trees, which a depth-1 fetch of each is enough for, and leaves out what the build
    // wrote to the working tree.
    return Option.some(splitPaths(yield* this.git(["diff", "--relative", "--name-only", "--no-renames", "-z", commit, "HEAD"])));
  }

  /** Runs git, returning its stdout, and fails with its stderr when it exits nonzero. */
  private *git(args: ReadonlyArray<string>): EffectGen<string, string> {
    const result = yield* this.dependencies.OSPlatform.spawnProcess({ command: "git", args });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`git ${args.join(" ")} exited ${result.exitCode}:\n${result.stderr.trim()}`);
    }
    return result.stdout;
  }
}
