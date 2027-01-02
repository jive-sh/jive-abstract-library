export const BASE_PACKAGE_TAG = "latest";
export const BIN_DIR = "bin";
export const BUN_LOCK_FILE = "bun.lock";
export const BUNFIG_FILE = "bunfig.toml";
/** Set by the outermost abstraction hook so delegated `runLibraryHook` child processes do not double-emit. */
export const CI_TELEMETRY_ACTIVE_ENV = "JIVE_CI_TELEMETRY_ACTIVE";
/** Set to `"1"` or `"true"` to opt out of CI command telemetry emission and flushing. */
export const CI_TELEMETRY_DISABLED_ENV = "JIVE_CI_TELEMETRY_DISABLED";
/** Explicit path to the job-scoped NDJSON telemetry spool file (overrides the path derived from `RUNNER_TEMP`, `GITHUB_RUN_ID`, and `GITHUB_JOB`). */
export const CI_TELEMETRY_SPOOL_FILE_ENV = "JIVE_CI_TELEMETRY_SPOOL_FILE";
/**
 * Set by `runLibraryHook` on the `jive-library` it runs for another abstract, whatever the hook. That abstract's schema
 * knows blocks of `jive` this library's doesn't, such as `jive.abstract`, so the abstract checks `package.json` and writes
 * `package.schema.json` itself, and `jive-library cicd audit` and `cicd build` leave both to it: the audit skips its
 * manifest and `package.schema.json` checks, and the build skips its manifest check and never writes `package.schema.json`.
 * The build still checks `jive.library.copy`, which it reads to lay out the package.
 *
 * Named for the audit, which read it first. It keeps that name: abstracts re-export this constant, and one built on an
 * older version of this library sets the variable by this name for the `jive-library` its hook runs.
 */
export const DELEGATED_AUDIT_ENV = "JIVE_DELEGATED_AUDIT";
export const CLI_CMD_NAME = "jive-library";
/** What a built package's "bin" names: a launcher per command, which starts its program in `BIN_DIR` (`postinstall.cjs`). */
export const COMMANDS_DIR = "commands";
export const DAEMON_SOURCE_DIR = "src/daemons";
export const ENTRYPOINT_SOURCE_DIR = "src/entrypoints";
/**
 * Prefix every daemon registration carries, on every platform: the record file name, the launchd label, the
 * systemd unit and the scheduled task are all this same one string.
 *
 * It exists so Jive's own registrations are identifiable without the registry — which is the recovery path
 * for exactly the orphaned-unit problem the registry is there to prevent — and so a command that lists
 * daemons and their statuses has one thing to look for rather than three per-platform conventions.
 */
export const DAEMON_ID_PREFIX = "jive-daemon";

/** Directory under the user's home where every Jive daemon's registration record and log live. */
export const DAEMON_HOME_DIR = ".jive";
export const DAEMON_REGISTRY_SUBDIR = "daemons";
export const DAEMON_LOG_SUBDIR = "logs";
/** Maximum size of a daemon's active log file before copy-truncate rotation (10 MiB). */
export const DAEMON_LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Number of rotated generations kept beside `<id>.log` (`<id>.log.1` .. `<id>.log.N`). */
export const DAEMON_LOG_MAX_FILES = 3;
/** Under the log directory: one directory per install a daemon keeps upgraded, holding its installs' output. */
export const UPGRADE_LOG_SUBDIR = "upgrades";
/**
 * Tells `postinstall.cjs` to link the command targets and stop, leaving daemons unregistered.
 *
 * An argument rather than an environment variable: this is one caller telling one callee about one
 * invocation, and an ambient variable would be inherited by everything either of them spawns.
 */
export const REPAIR_ONLY_FLAG = "--repair-only";
export const POSTINSTALL_SCRIPT = "postinstall.cjs";
export const PACKAGE_JSON_FILE = "package.json";
export const PACKAGE_SCHEMA_FILE = "package.schema.json";
export const PACKAGE_SCHEMA_REF = `./${PACKAGE_SCHEMA_FILE}`;
export const RENOVATE_CONFIG_FILE = "renovate.json";
export const RENOVATE_PRESET = "github>jive-sh/.github";
export const LOCAL_ALIAS_SUFFIX = "-local";
export const MULTI_CALL_BINARY = "multi-call-binary";
export const NPM_PACKAGE_SPEC = "npm@^11.5.1";
export const NPM_REGISTRY_URL = "https://registry.npmjs.org";
export const NPM_WEBSITE_URL = "https://www.npmjs.com";
export const NODE_MODULES_DIR = "node_modules";
export const GIT_DIR = ".git";
export const OUTDIR = "dist";
export const SOURCE_DIR = "src";
export const PUBLISH_ORDER_FILE = "publish-order.json";
export const TARBALL_EXTENSION = ".tgz";
export const WINDOWS_EXECUTABLE_SUFFIX = ".exe";
export const WORKDIR = "build-temp";
