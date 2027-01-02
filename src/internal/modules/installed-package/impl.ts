import { createRequire } from "node:module";
import * as path from "node:path";
import { Array as Arr, Clock, Effect, Equal, FileSystem, Option, Record, Result, Schema, SchemaIssue, pipe, type PlatformError } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { MULTI_CALL_BINARY, WINDOWS_EXECUTABLE_SUFFIX } from "../../common/constants";
import { currentEnvironment } from "../os-platform/environment";
import { ifPresent } from "../os-platform/if-present";
import { PLATFORMS } from "../builder/interface";
import { libraryModules } from "../index";
import { SPAWN_PROCESS_DEFAULTS } from "../os-platform/interface";
import { detectInstall } from "./detect";
import type { FileIdentity, IInstalledPackage, Install, InstallationPolicy, InstallRun, PlatformPackage } from "./interface";
import { installSteps, powerShellProgram, shellScript } from "./steps";

const DistTags = Schema.Record(Schema.String, Schema.String);
const formatSchemaError = SchemaIssue.makeFormatterDefault();

/** Where a detached install's output goes, replaced by each run. */
const DETACHED_STDOUT_FILE = "last-install.stdout";
const DETACHED_STDERR_FILE = "last-install.stderr";
const FAILED_INSTALL_PREFIX = "failed-install-";
/** How many failed detached installs keep a record, newest first; older ones are deleted. */
const FAILED_INSTALLS_KEPT = 5;

export class InstalledPackageImpl
  extends implementing(libraryModules.InstalledPackage).uses(libraryModules.OSPlatform, FileSystem.FileSystem)
  implements IInstalledPackage
{
  *detect(input: { readonly packageName: string; readonly commandPath: string; readonly searchPath: string }): EffectGen<Option.Option<Install>, string> {
    return yield* detectInstall({ ...input, environment: yield* Effect.sync(currentEnvironment) });
  }

  *version(install: Install): EffectGen<string, string> {
    const manifestPath = path.join(install.packageDir, "package.json");
    const text = yield* pipe(
      this.getDependency(FileSystem.FileSystem).readFileString(manifestPath),
      Effect.mapError((e) => `Cannot read ${manifestPath}: ${e.message}`),
    );
    return yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ version: Schema.NonEmptyString })))(text),
      Effect.map(({ version }) => version),
      Effect.catchTag("SchemaError", (e) => Effect.fail(`${manifestPath} has no version: ${formatSchemaError(e.issue)}`)),
    );
  }

  /**
   * Resolved from the package's directory as Node would resolve it, which finds the platform package
   * wherever the manager put it (beside it, or nested under it). When several are installed — npm's `--cpu`
   * and `--os` flags allow that — the one matching this process wins, which is the launcher's rule too.
   */
  *platform(input: { readonly packageName: string; readonly install: Install }): EffectGen<Option.Option<PlatformPackage>> {
    const { os, cpu } = yield* this.dependencies.OSPlatform.getCurrentPlatform();
    return yield* Effect.sync(() => {
      // Throws for a package that isn't there. Bun says the same of one it may not read, so the two can't be told apart.
      const resolve = Option.liftThrowable(createRequire(path.join(input.install.packageDir, "package.json")).resolve);
      const installed = Arr.getSomes(
        PLATFORMS.map((platform) => Option.map(resolve(`${input.packageName}-${platform.id}/package.json`), (manifestPath) => ({ platform, manifestPath }))),
      );
      const maybeChosen = installed.length === 1 ? Arr.head(installed) : Arr.findFirst(installed, ({ platform }) => platform.os === os && platform.cpu === cpu);
      return Option.map(maybeChosen, ({ platform, manifestPath }) => ({
        id: platform.id,
        programPath: path.join(path.dirname(manifestPath), platform.os === "win32" ? `${MULTI_CALL_BINARY}${WINDOWS_EXECUTABLE_SUFFIX}` : MULTI_CALL_BINARY),
      }));
    });
  }

  *installedProgram(input: { readonly commandPath: string; readonly platformPackage: PlatformPackage }): EffectGen<Option.Option<FileIdentity>, string> {
    const maybeCommand = yield* this.fileIdentity(input.commandPath);
    const maybeProgram = yield* this.fileIdentity(input.platformPackage.programPath);
    return Option.isSome(maybeCommand) && Equal.equals(maybeCommand, maybeProgram) ? maybeCommand : Option.none();
  }

  *unwritableInstallDirectory(install: Install): EffectGen<Option.Option<string>> {
    const fs = this.getDependency(FileSystem.FileSystem);
    for (const directory of [install.cwd, path.dirname(install.packageDir)]) {
      // Whatever stops it writing there, installing is left to whoever can.
      if (Result.isFailure(yield* Effect.result(fs.access(directory, { writable: true })))) return Option.some(directory);
    }
    return Option.none();
  }

  *distTags(input: { readonly packageName: string; readonly install: Install }): EffectGen<Readonly<Record<string, string>>, string> {
    const { packageName, install } = input;
    const query = install.packageManager === "yarn" || install.packageManager === "bun" ? "info" : "view";
    const args = [query, packageName, "dist-tags", "--json"];
    const result = yield* this.dependencies.OSPlatform.spawnProcess({
      ...SPAWN_PROCESS_DEFAULTS,
      command: install.packageManager,
      args,
      maybeCwd: Option.some(install.cwd),
      maybeEnv: Option.some(install.env),
    });
    const failure = `${[install.packageManager, ...args].join(" ")} failed in ${install.cwd}`;
    if (result.exitCode !== 0) {
      return yield* Effect.fail(`${failure} with exit code ${result.exitCode}:\n${[result.stdout, result.stderr].join("\n").trim()}`);
    }

    // Yarn classic prints one JSON event per line, and exits zero even when the request failed.
    const maybeJson = install.packageManager === "yarn" ? yarnInspectData(result.stdout) : Option.some(result.stdout);
    if (Option.isNone(maybeJson)) return yield* Effect.fail(`${failure}:\n${[result.stdout, result.stderr].join("\n").trim()}`);
    return yield* pipe(
      Schema.decodeUnknownEffect(Schema.fromJsonString(DistTags))(maybeJson.value),
      Effect.catchTag("SchemaError", (e) => Effect.fail(`${failure}: unexpected output: ${formatSchemaError(e.issue)}`)),
    );
  }

  *installVersion(input: {
    readonly packageName: string;
    readonly install: Install;
    readonly version: string;
    readonly run: InstallRun;
    readonly policy: InstallationPolicy;
  }): EffectGen<void, string> {
    const { install, run } = input;
    const steps = installSteps(input, input.policy);
    const osPlatform = this.dependencies.OSPlatform;

    if (run._tag === "AfterExit") {
      yield* osPlatform.startDetached({
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          powerShellProgram({
            steps,
            cwd: install.cwd,
            pid: process.pid,
            afterFailure: run.afterFailure,
          }),
        ],
        cwd: install.cwd,
        env: install.env,
      });
      return;
    }

    if (run._tag === "Detached") {
      const fs = this.getDependency(FileSystem.FileSystem);
      const output = {
        stdoutPath: path.join(run.outputDirectory, DETACHED_STDOUT_FILE),
        stderrPath: path.join(run.outputDirectory, DETACHED_STDERR_FILE),
      };
      // The last run's files go first, so output from a run that never starts is not taken for this one's.
      yield* pipe(
        fs.makeDirectory(run.outputDirectory, { recursive: true }),
        Effect.andThen(fs.remove(output.stdoutPath, { force: true })),
        Effect.andThen(fs.remove(output.stderrPath, { force: true })),
        Effect.mapError((e) => `Cannot prepare ${run.outputDirectory} for the install's output: ${e.message}`),
      );
      const script = shellScript({ steps, cwd: install.cwd, output });
      // systemd-run starts the unit from the user manager, which knows nothing of this process's
      // environment, so what the install needs is passed explicitly.
      const command = run.systemdUnit
        ? {
            command: "systemd-run",
            args: [
              "--user",
              "--wait",
              "--collect",
              ...["PATH", "BUN_INSTALL", "PNPM_HOME"].flatMap((name) =>
                Option.toArray(Option.map(Record.get(install.env, name), (value) => `--setenv=${name}=${value}`)),
              ),
              "/bin/sh",
              "-c",
              script,
            ],
          }
        : { command: "/bin/sh", args: ["-c", script] };
      const exitCode = yield* osPlatform.runDetached({ ...command, cwd: install.cwd, env: install.env });
      if (exitCode !== 0) {
        return yield* Effect.fail(
          yield* this.recordFailedInstall({
            spec: `${input.packageName}@${input.version}`,
            cwd: install.cwd,
            exitCode,
            output,
            outputDirectory: run.outputDirectory,
          }),
        );
      }
      return;
    }

    for (const step of steps) {
      // The new version's install script exists only once the install has run, so it is checked here.
      if (Option.isSome(step.onlyIfExists)) {
        const file = step.onlyIfExists.value;
        const exists = yield* pipe(
          this.getDependency(FileSystem.FileSystem).exists(file),
          Effect.mapError((e) => `Cannot tell whether to run ${step.argv.join(" ")}: ${e.message}`),
        );
        if (!exists) continue;
      }
      yield* Effect.log(`Running: ${step.argv.join(" ")}`);
      const [command, ...args] = step.argv;
      const result = yield* osPlatform.spawnProcess({
        ...SPAWN_PROCESS_DEFAULTS,
        command,
        args,
        maybeCwd: Option.some(install.cwd),
        maybeEnv: Option.some(install.env),
        stdout: "inherit",
        stderr: "inherit",
      });
      if (result.exitCode !== 0) return yield* Effect.fail(`${step.argv.join(" ")} exited with code ${result.exitCode}`);
    }
  }

  /** None when the file is missing, or its file system reports no inode. */
  private *fileIdentity(file: string): EffectGen<Option.Option<FileIdentity>, string> {
    const maybeInfo = yield* pipe(
      ifPresent(this.getDependency(FileSystem.FileSystem).stat(file)),
      Effect.mapError((e) => `Cannot look at ${file}: ${e.message}`),
    );
    // Effect 4.0 reports both IDs as numbers, and 4.1 and later as bigints.
    return Option.flatMap(maybeInfo, (info) => Option.map(info.ino, (inode) => ({ device: BigInt(info.dev), inode: BigInt(inode) })));
  }

  /**
   * Keeps a failed detached install's output and exit code in a record of its own, deleting all but the newest few, and
   * returns the failure to report: the exit code, the last line the install printed to standard error, and the record.
   */
  private *recordFailedInstall(input: {
    readonly spec: string;
    readonly cwd: string;
    readonly exitCode: number;
    readonly output: { readonly stdoutPath: string; readonly stderrPath: string };
    readonly outputDirectory: string;
  }): EffectGen<string> {
    const fs = this.getDependency(FileSystem.FileSystem);
    const stdout = yield* Effect.result(ifPresent(fs.readFileString(input.output.stdoutPath)));
    const stderr = yield* Effect.result(ifPresent(fs.readFileString(input.output.stderrPath)));
    const finishedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const recordPath = path.join(input.outputDirectory, `${FAILED_INSTALL_PREFIX}${finishedAt.replace(/[:.]/g, "-")}.log`);
    const printed = Result.match({
      onFailure: (e: PlatformError.PlatformError) => `(it could not be read: ${e.message})`,
      onSuccess: (maybeText: Option.Option<string>) =>
        Option.match(
          Option.filter(maybeText, (text) => text.trim() !== ""),
          {
            onNone: () => "(nothing)",
            onSome: (text) => text.trimEnd(),
          },
        ),
    });
    const neverWritten = (output: typeof stdout) => Result.isSuccess(output) && Option.isNone(output.success);
    const record = [
      `Installing ${input.spec} in ${input.cwd} exited with code ${input.exitCode} at ${finishedAt}.`,
      "",
      ...(neverWritten(stdout) && neverWritten(stderr)
        ? ["The install script never started, so it printed nothing; what started it printed to the log of the process that ran it."]
        : ["Standard output:", printed(stdout), "", "Standard error:", printed(stderr)]),
      "",
    ].join("\n");

    const maybeLastErrorLine = pipe(
      Option.flatten(Result.getSuccess(stderr)),
      Option.flatMap((text) =>
        Arr.last(
          text
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line !== ""),
        ),
      ),
    );
    const failure =
      `installing ${input.spec} exited with code ${input.exitCode}` + Option.match(maybeLastErrorLine, { onNone: () => "", onSome: (line) => `: ${line}` });
    const kept = yield* Effect.result(
      pipe(
        fs.writeFileString(recordPath, record),
        Effect.andThen(fs.readDirectory(input.outputDirectory)),
        Effect.flatMap((names) =>
          Effect.forEach(
            names
              .filter((name) => name.startsWith(FAILED_INSTALL_PREFIX))
              .sort()
              .slice(0, -FAILED_INSTALLS_KEPT),
            (name) => fs.remove(path.join(input.outputDirectory, name), { force: true }),
          ),
        ),
      ),
    );
    return Result.isSuccess(kept)
      ? `${failure}; its output is in ${recordPath}`
      : `${failure}; its output could not be kept in ${recordPath}: ${kept.failure.message}`;
  }
}

const decodeInspectEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.Literal("inspect"), data: Schema.Unknown })));

/** The data of the one event line that answers `yarn info`; none when every line is another event or none at all. */
const yarnInspectData = (stdout: string): Option.Option<string> =>
  Option.map(Arr.head(Arr.getSomes(stdout.split("\n").map((line) => decodeInspectEvent(line)))), ({ data }) => JSON.stringify(data));
