import { Array as Arr, type Option } from "effect";
import type { EffectGen } from "effective-modules";

export interface Platform {
  readonly id: string;
  readonly target: string;
  readonly os: string;
  readonly cpu: string;
  readonly runsOn: string;
}

export const PLATFORMS = [
  { id: "darwin-arm64", target: "bun-darwin-arm64", os: "darwin", cpu: "arm64", runsOn: "macos-latest" },
  { id: "darwin-x64", target: "bun-darwin-x64", os: "darwin", cpu: "x64", runsOn: "macos-15-intel" },
  { id: "linux-arm64", target: "bun-linux-arm64", os: "linux", cpu: "arm64", runsOn: "ubuntu-24.04-arm" },
  { id: "linux-x64", target: "bun-linux-x64", os: "linux", cpu: "x64", runsOn: "ubuntu-latest" },
  { id: "windows-x64", target: "bun-windows-x64", os: "win32", cpu: "x64", runsOn: "windows-latest" },
] as const satisfies readonly Platform[];

/** Folder the base package is built into, alongside one folder per platform id. */
export const BASE_PACKAGE_DIR = "base";

/** Looks up a supported AoT platform target by its `JIVE_BUILD_TARGET` id (e.g. `"linux-x64"`). */
export function findPlatformById(id: string): Option.Option<Platform> {
  return Arr.findFirst(PLATFORMS, (platform) => platform.id === id);
}

/** True when `id` names one of the native platform binary targets (`PLATFORMS`). */
export function isPlatformTarget(id: string): boolean {
  return PLATFORMS.some((platform) => platform.id === id);
}

export interface BuildInput {
  /** Build only the current machine's platform package, for a faster local turnaround (and native Bun AOT builds). */
  readonly localOnly: boolean;
  /**
   * Optional `JIVE_BUILD_TARGET` value (`"base"` or a platform id from `PLATFORMS`).
   * When none, builds `dist/base/` and the local platform (or all platforms when `localOnly` is false).
   */
  readonly maybeTarget: Option.Option<string>;
}

export interface BuildResult {
  /** Platform ids built (or preserved during `"base"`), each of which has a folder under dist/. */
  readonly platforms: ReadonlyArray<string>;
  /** Whether this package defines CLI entrypoints or daemons (which require a host platform binary to install locally). */
  readonly hasCommands: boolean;
}

export interface IBuilder {
  /**
   * Lays out the package folders under dist/ — `base` plus one per platform (or the requested `maybeTarget`) —
   * with every manifest stamped at the local environment's version. Turning those into a release is the deployer's job.
   */
  build(input: BuildInput): EffectGen<BuildResult, string>;
  /**
   * The package's commands built with `Cli`, found by running each `src/entrypoints/` command from source with
   * `--completion-protocol`: one whose `Cli` speaks the protocol this builder's launcher uses prints it and exits
   * zero, so an older `Cli` (from another jive-abstract-library version) is left out rather than called with flags
   * it lacks. Daemons
   * are never run (running one starts it), and a command still running after 30 seconds is stopped and counted
   * as not built with `Cli`. The build bakes the result into the launcher stubs.
   */
  listCompletionCommands(rootDir: string): EffectGen<ReadonlyArray<string>, string>;
}
