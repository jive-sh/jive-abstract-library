import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { Array as Arr, Effect, Option, Predicate, Record, Result, Schema, String as Str, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { BIN_DIR } from "../../common/constants";
import { errorMessage, parseJson } from "../package/json";
import { namedGroups } from "../os-platform/named-groups";
import { PackageManagerName, type Install } from "./interface";

/*
 * Install layouts this recognises, shown for a package `pkg` with command `cmd`:
 *
 *   project/node_modules/.bin/cmd -> ../pkg/bin/cmd             local, any manager
 *   ~/.bun/install/global/node_modules/pkg/bin/cmd              bun global (~/.bun/bin/cmd links here)
 *   ~/Library/pnpm/…, ~/.local/share/pnpm/global/…, ~/.pnpm-global/…   pnpm global
 *   ~/.config/yarn/global/node_modules/pkg/…, ~/.yarn/bin/cmd   yarn classic global
 *   ~/.nvm/versions/node/vX/lib/node_modules/pkg/…, /usr/local/lib/node_modules/pkg/…,
 *   /opt/homebrew/lib/node_modules/pkg/…, %APPDATA%/npm/node_modules/pkg/…        npm global
 *
 * The command's real path is used, so a link in a bin directory resolves to the package it belongs to.
 * The first `node_modules` in it is the install's: pnpm nests the package in a second one inside `.pnpm`.
 */
export function* detectInstall(input: {
  readonly packageName: string;
  readonly commandPath: string;
  readonly searchPath: string;
  readonly environment: Readonly<Record<string, string>>;
}): EffectGen<Option.Option<Install>, string> {
  const real = normalize(yield* resolveLinks(input.commandPath));
  const packagePath = `/node_modules/${input.packageName}`;
  const maybeRoot = upTo(real, "/node_modules/");
  const maybeAbovePackage = upTo(real, `${packagePath}/`);
  if (Option.isNone(maybeRoot) || Option.isNone(maybeAbovePackage)) return Option.none();
  const root = maybeRoot.value;
  const packageDir = real.slice(0, maybeAbovePackage.value.length + packagePath.length);

  const maybeGlobal = globalManager(real);
  if (Option.isSome(maybeGlobal)) {
    return Option.some({
      packageManager: maybeGlobal.value,
      scope: "global",
      cwd: root,
      packageDir,
      env: managerEnvironment({ ...input, packageManager: maybeGlobal.value, root }),
    });
  }

  if (!hasProjectMarkers(root)) return Option.none();
  const packageManager = Option.getOrElse(yield* projectManager(root), (): PackageManagerName => "npm");
  return Option.some({ packageManager, scope: "local", cwd: root, packageDir, env: withPath(input.environment, input.searchPath) });
}

// Manual upgrades use the broader manager hints below. Unattended installs require an actual global root.
const globalRoots = {
  bun: [/\/\.bun\/install\/global$/i],
  pnpm: [/\/pnpm\/global\/\d+$/i, /\/\.pnpm-global(?:\/(?:global\/)?\d+)?$/i],
  yarn: [/\/(?:\.config|appdata\/local)\/yarn\/global$/i],
  npm: [
    /^(?:\/usr(?:\/local)?|\/opt\/homebrew)\/lib$/i,
    /\/(?:\.nvm\/versions\/node|\.nodenv\/versions|\.asdf\/installs\/nodejs)\/[^/]+\/lib$/i,
    /\/(?:appdata\/roaming\/npm|program files\/nodejs)$/i,
  ],
} satisfies Record<PackageManagerName, ReadonlyArray<RegExp>>;
const decodeGlobalManifest = Schema.decodeUnknownOption(Schema.Struct({ dependencies: Schema.Record(Schema.String, Schema.NonEmptyString) }));

/** The Linux image has a shared Bun root for registration only. It never authorizes an upgrade. */
export function sharedDaemonPackage(commandPath: string, packageName: string): Option.Option<Pick<Install, "cwd" | "packageDir">> {
  const cwd = "/opt/bun-global";
  const packageDir = `${cwd}/node_modules/${packageName}`;
  return path.posix.dirname(commandPath) === `${packageDir}/${BIN_DIR}` ? Option.some({ cwd, packageDir }) : Option.none();
}

interface GlobalCommand {
  readonly install: Install;
  readonly packageName: string;
  readonly commandPath: string;
}

/** Both registration and automatic updates require a direct installation, regardless of write access. */
export function* isDirectGlobalInstall(input: GlobalCommand): EffectGen<boolean, string> {
  const { install, packageName, commandPath } = input;
  if (install.scope !== "global" || !globalRoots[install.packageManager].some((pattern) => pattern.test(install.cwd))) return false;
  const command = normalize(yield* resolveLinks(commandPath));
  if (path.posix.dirname(command) !== `${install.packageDir}/${BIN_DIR}`) return false;
  // pnpm links the top-level package to a versioned directory under node_modules/.pnpm.
  const direct = path.join(install.cwd, "node_modules", packageName);
  if (!existsSync(direct) || normalize(yield* resolveLinks(direct)) !== install.packageDir) return false;
  if (normalize(direct) !== install.packageDir) {
    const entry = install.packageDir.slice(0, -`/node_modules/${packageName}`.length);
    if (install.packageManager !== "pnpm" || path.posix.dirname(entry) !== `${install.cwd}/node_modules/.pnpm`) return false;
  }
  // npm installs directly into its prefix. The other managers record explicit requests in a global manifest.
  if (install.packageManager === "npm") return true;
  return yield* declaresGlobalDependency(install.cwd, packageName);
}

export function* declaresGlobalDependency(cwd: string, packageName: string): EffectGen<boolean, string> {
  const manifest = path.join(cwd, "package.json");
  if (!existsSync(manifest)) return false;
  const maybeGlobal = decodeGlobalManifest(yield* readManifest(manifest));
  return Option.exists(maybeGlobal, ({ dependencies }) => Object.hasOwn(dependencies, packageName));
}

/** The user may have removed the dependency or lost write access while the daemon was checking the registry. */
export function* requireGlobalUpgradeAccess(input: GlobalCommand): EffectGen<void, string> {
  const { install } = input;
  if (!(yield* isDirectGlobalInstall(input))) {
    return yield* Effect.fail(`${install.packageDir} is no longer a direct global installation`);
  }
  if (install.packageManager === "npm") {
    // POSIX npm appends lib/node_modules and expands configuration strings, even on the command line.
    const prefix = path.posix.dirname(install.cwd);
    if (path.posix.join(prefix, "lib") !== install.cwd || prefix.trim() !== prefix || prefix.includes("${")) {
      return yield* Effect.fail("npm cannot safely target the detected global prefix");
    }
    return;
  }
  const manifest = path.join(install.cwd, "package.json");
  yield* Effect.try({ try: () => accessSync(manifest, constants.W_OK), catch: (error) => `this process cannot write ${manifest}: ${errorMessage(error)}` });
}

/** What comes before the first `segment` in a path, whatever case either is in; none when it isn't in the path. */
const upTo = (file: string, segment: string): Option.Option<string> =>
  Option.map(Str.indexOf(segment.toLowerCase())(file.toLowerCase()), (at) => file.slice(0, at));

function globalManager(real: string): Option.Option<PackageManagerName> {
  const p = real.toLowerCase();
  if (p.includes("/.bun/bin/") || p.includes("/.bun/install/global/node_modules/")) return Option.some("bun");
  if (p.includes("/.pnpm-global/") || p.includes("/pnpm/global/") || p.includes("/library/pnpm/") || p.includes("/appdata/local/pnpm/"))
    return Option.some("pnpm");
  if (
    p.includes("/.yarn/bin/") ||
    p.includes("/appdata/local/yarn/bin/") ||
    p.includes("/.config/yarn/global/node_modules/") ||
    (p.includes("/appdata/local/yarn/") && p.includes("/global/node_modules/"))
  )
    return Option.some("yarn");
  if (
    p.includes("/.nvm/versions/node/") ||
    p.includes("/.nodenv/versions/") ||
    p.includes("/.asdf/installs/nodejs/") ||
    p.includes("/appdata/roaming/npm/") ||
    p.includes("/program files/nodejs/node_modules/") ||
    p.startsWith("/usr/local/bin/") ||
    p.startsWith("/opt/homebrew/bin/") ||
    p.startsWith("/usr/local/lib/node_modules/") ||
    p.startsWith("/opt/homebrew/lib/node_modules/") ||
    p.startsWith("/usr/lib/node_modules/")
  )
    return Option.some("npm");
  return Option.none();
}

const ManagerHome = Schema.Struct({ home: Schema.String });
const bunHomeOf = namedGroups(/^(?<home>.*)\/install\/global$/, ManagerHome);
const pnpmHomeOf = namedGroups(/^(?<home>.*)\/global\/\d+$/, ManagerHome);

/**
 * Bun keeps global packages in `$BUN_INSTALL/install/global`, and pnpm in `$PNPM_HOME/global/<n>`; each
 * reads that variable to find the directory again. A shell sets them, a service manager does not.
 */
function managerEnvironment(input: {
  readonly packageManager: PackageManagerName;
  readonly root: string;
  readonly searchPath: string;
  readonly environment: Readonly<Record<string, string>>;
}): Record<string, string> {
  const homeWhen = (manager: PackageManagerName, homeOf: typeof bunHomeOf) =>
    input.packageManager === manager ? Option.map(homeOf(input.root), ({ home }) => home) : Option.none();
  return {
    ...withPath(input.environment, input.searchPath),
    ...Record.getSomes({ BUN_INSTALL: homeWhen("bun", bunHomeOf), PNPM_HOME: homeWhen("pnpm", pnpmHomeOf) }),
  };
}

/** Windows spells it `Path` and treats the name case-insensitively, so every spelling is replaced. */
function withPath(environment: Readonly<Record<string, string>>, searchPath: string): Record<string, string> {
  return { ...Record.filter(environment, (_value, name) => name.toUpperCase() !== "PATH"), PATH: searchPath };
}

function hasProjectMarkers(dir: string): boolean {
  return ["package.json", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"].some((file) => existsSync(path.join(dir, file)));
}

/** The project's declared manager (`packageManager`, `devEngines`), else its lockfile, searching upwards. */
function* projectManager(dir: string): EffectGen<Option.Option<PackageManagerName>> {
  for (let current = dir; ; current = normalize(path.dirname(current))) {
    const manifest = path.join(current, "package.json");
    if (existsSync(manifest)) {
      const declared = yield* Effect.result(declaredManager(manifest));
      if (Result.isFailure(declared)) {
        yield* Effect.logWarning(`Cannot tell which package manager ${manifest} declares, so its lockfile decides: ${declared.failure}`);
      } else if (Option.isSome(declared.success)) {
        return declared.success;
      }
    }
    if (existsSync(path.join(current, "bun.lock")) || existsSync(path.join(current, "bun.lockb"))) return Option.some("bun");
    if (existsSync(path.join(current, "pnpm-lock.yaml"))) return Option.some("pnpm");
    if (existsSync(path.join(current, "yarn.lock"))) return Option.some("yarn");
    if (existsSync(path.join(current, "package-lock.json"))) return Option.some("npm");
    if (normalize(path.dirname(current)) === current) return Option.none();
  }
}

/** `"packageManager": "<name>@<version>"`, which corepack reads. */
const decodePackageManager = Schema.decodeUnknownOption(Schema.Struct({ packageManager: Schema.String }));
/** `"devEngines": { "packageManager": { "name": … } }`, or a list of them, which npm reads. */
const decodeDevEngines = Schema.decodeUnknownOption(Schema.Struct({ devEngines: Schema.Struct({ packageManager: Schema.Unknown }) }));
const decodeDevEngine = Schema.decodeUnknownOption(Schema.Struct({ name: Schema.String }));
const decodeManagerName = Schema.decodeUnknownOption(PackageManagerName);

const readManifest = (manifest: string) =>
  pipe(
    Effect.try({ try: () => readFileSync(manifest, "utf8"), catch: errorMessage }),
    Effect.flatMap((text) => parseJson({ subject: manifest, text })),
  );

/** The manager a package.json declares; none when it declares none of the four, and a failure when it can't be read. */
const declaredManager = (manifest: string): Effect.Effect<Option.Option<PackageManagerName>, string> =>
  pipe(
    readManifest(manifest),
    Effect.map((json) => {
      const devEngines = Option.match(decodeDevEngines(json), { onNone: () => [], onSome: (found) => Arr.ensure(found.devEngines.packageManager) });
      const names = Arr.getSomes([
        Option.map(decodePackageManager(json), ({ packageManager }) => packageManager),
        ...devEngines.map((engine) => Option.map(decodeDevEngine(engine), ({ name }) => name)),
      ]);
      return Arr.head(Arr.getSomes(names.map((name) => decodeManagerName(Arr.headNonEmpty(Str.split(name, "@"))))));
    }),
  );

/** The path a command really is at; the path as given when nothing is there. */
const resolveLinks = (file: string): Effect.Effect<string, string> =>
  pipe(
    Effect.try({ try: () => realpathSync(file), catch: (thrown) => thrown }),
    Effect.catch((thrown) =>
      Predicate.hasProperty(thrown, "code") && thrown.code === "ENOENT"
        ? Effect.succeed(file)
        : Effect.fail(`Cannot tell where ${file} is installed: ${errorMessage(thrown)}`),
    ),
  );

const normalize = (file: string): string => file.replace(/\\/g, "/");
