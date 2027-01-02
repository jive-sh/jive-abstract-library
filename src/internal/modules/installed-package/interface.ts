import { Data, Schema, type Option } from "effect";
import type { EffectGen } from "effective-modules";

export const PackageManagerName = Schema.Literals(["bun", "pnpm", "npm", "yarn"]);
export type PackageManagerName = typeof PackageManagerName.Type;

export type InstallationPolicy = "any" | "global";

/** How a package was installed on this machine, and so how its package manager is run again for it. */
export interface Install {
  readonly packageManager: PackageManagerName;
  readonly scope: "global" | "local";
  /**
   * Where the package manager runs: the project, for a local install, and for a global one the directory
   * holding the global `node_modules`. The manager's configuration there (`.npmrc`, `bunfig.toml`) is what
   * the install used, so a custom registry applies without this library knowing about it.
   */
  readonly cwd: string;
  /** The installed package's real directory. */
  readonly packageDir: string;
  /**
   * The environment the manager runs with: this process's, with `PATH` replaced by the search path the
   * caller supplied, plus `BUN_INSTALL` or `PNPM_HOME` for a global bun or pnpm install, read from where
   * the package is. A daemon has neither from its service manager, and without them bun installs into the
   * default location and pnpm refuses a global install.
   */
  readonly env: Readonly<Record<string, string>>;
}

/** The platform package installed with a package, which holds the one program all of the package's commands run. */
export interface PlatformPackage {
  /** The platform id, such as `darwin-arm64`. */
  readonly id: string;
  /** The program, which `postinstall.cjs` hard-links every command to, or copies it to on Windows. */
  readonly programPath: string;
}

/**
 * A file on disk, by the device and inode that identify it whatever its path: an install replaces a command by linking a
 * new file at its path, while a running process keeps the file it started from.
 */
export interface FileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

/** Where `installVersion` runs the install, which decides what it can survive. */
export type InstallRun = Data.TaggedEnum<{
  /** A child of this process, with its output, failing when a step fails. */
  Attached: {};
  /**
   * In a process of its own that survives this one being stopped: its own session on macOS and Linux, and a
   * transient systemd user unit when this process runs in one, whose stop kills its whole cgroup. Waits for
   * it, so a failure is still reported if this process outlives it.
   *
   * Its standard output and error go to files in `outputDirectory`, since a transient unit's would go to the
   * journal, where nobody reading this process's log looks. A failed run leaves a record there of both and its
   * exit code, and the newest few records are kept.
   */
  Detached: { readonly systemdUnit: boolean; readonly outputDirectory: string };
  /**
   * Windows, where a running executable cannot be replaced: a helper waits for this process to exit, then
   * installs. `afterFailure` runs if the install fails, to bring back what this process's exit stopped.
   */
  AfterExit: { readonly afterFailure: Option.Option<ReadonlyArray<string>> };
}>;
export const InstallRun = Data.taggedEnum<InstallRun>();

export interface IInstalledPackage {
  /**
   * How the command at `commandPath` was installed: globally or into a project, by bun, pnpm, yarn or npm.
   * None when it is not inside an install, such as a build run from a checkout. `searchPath` is the `PATH`
   * the package manager is looked up on. A project's package.json that can't be read is a warning, and its lockfile
   * then decides the manager. Fails when `commandPath` is there and can't be followed to the package.
   */
  detect(input: { readonly packageName: string; readonly commandPath: string; readonly searchPath: string }): EffectGen<Option.Option<Install>, string>;
  /** The version the installed package's manifest names. */
  version(install: Install): EffectGen<string, string>;
  /**
   * The platform package installed beside the package, which holds its commands' binary. None when it has none.
   * Resolved as Node would, so ask once: Bun remembers a lookup that failed for the rest of the process, so asking
   * again after an install would not see a platform package that was missing while it ran.
   */
  platform(input: { readonly packageName: string; readonly install: Install }): EffectGen<Option.Option<PlatformPackage>>;
  /**
   * The platform package's program, when the command at `commandPath` is that same file: `postinstall.cjs` hard-links
   * every command to it once an install has finished. None while an install is replacing the package (the command or
   * the program is missing, or the command is still the launcher the package ships), and on Windows, whose commands
   * are copies of the program rather than links to it. Fails when a file that is there can't be looked at.
   */
  installedProgram(input: { readonly commandPath: string; readonly platformPackage: PlatformPackage }): EffectGen<Option.Option<FileIdentity>, string>;
  /**
   * The first directory installing the package writes that this process cannot: the one the package manager runs in, or
   * the one holding the package. None when it can write both. Installing without that access fails, so it is left to
   * whoever has it.
   */
  unwritableInstallDirectory(install: Install): EffectGen<Option.Option<string>>;
  /** The package's dist-tags as the manager that installed it reports them, from the registry it is configured for. */
  distTags(input: { readonly packageName: string; readonly install: Install }): EffectGen<Readonly<Record<string, string>>, string>;
  /**
   * Installs `<packageName>@<version>` the way it was installed, then runs the new version's `postinstall.cjs`
   * where the manager skips install scripts (bun and pnpm do, for packages not on their allowlist). Skipped,
   * the commands stay JS launchers until first run, and a registered daemon, started without `node` on its
   * PATH, fails at its next start and is never re-registered for the new version.
   */
  installVersion(input: {
    readonly packageName: string;
    readonly install: Install;
    readonly version: string;
    readonly run: InstallRun;
    readonly policy: InstallationPolicy;
  }): EffectGen<void, string>;
}
