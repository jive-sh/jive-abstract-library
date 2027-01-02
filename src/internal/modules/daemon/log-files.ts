import { Effect, FileSystem, Option, Result, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { basename, dirname, resolve } from "node:path";
import { DAEMON_ID_PREFIX } from "../../common/constants";
import { ifPresent } from "../os-platform/if-present";
import { namedGroups } from "../os-platform/named-groups";

/**
 * Bounded rotation and stale-file cleanup for `~/.jive/logs/<daemon-id>.log`.
 *
 * Every platform service manager (launchd `StandardOutPath`, systemd `StandardOutput=append:`, Windows `.cmd` `>>`)
 * opens the canonical `.log` file in append mode and holds that handle for the lifetime of the daemon. Copy-truncate
 * rotation copies the tail into `.log.1` and truncates `.log` in place, so the open descriptor writes at offset 0 on
 * its next line without restarting the daemon or leaking an unlinked inode.
 */

const ROTATE_CHUNK_BYTES = 1024 * 1024;
const DEFAULT_FILE_MODE = 0o644;

const daemonLogIdOf = namedGroups(
  new RegExp(`^(?<id>${DAEMON_ID_PREFIX}\\.(?:_|[A-Za-z0-9-]+)\\.[A-Za-z0-9-]+\\.[A-Za-z0-9-]+\\.[0-9a-f]{10})\\.log(?:\\.\\d+)?$`),
  Schema.Struct({ id: Schema.String }),
);

const generationOf = namedGroups(/^(?<generation>[1-9]\d*)$/, Schema.Struct({ generation: Schema.NumberFromString }));

/** Extracts the daemon id from a Jive daemon log filename (`<id>.log` or `<id>.log.<n>`), or none for any other entry. */
export function parseDaemonLogId(fileName: string): Option.Option<string> {
  return Option.map(daemonLogIdOf(fileName), ({ id }) => id);
}

/** Parses the positive generation number of a rotated sibling (`<base>.1`, `<base>.2`, ...), or none. */
export function rotatedGeneration(fileName: string, baseLogName: string): Option.Option<number> {
  const prefix = `${baseLogName}.`;
  if (!fileName.startsWith(prefix)) return Option.none();
  return Option.map(generationOf(fileName.slice(prefix.length)), ({ generation }) => generation);
}

export interface RotateDaemonLogInput {
  readonly logPath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
}

/**
 * Rotates `logPath` in place when its size reaches `maxBytes`, keeping up to `maxFiles` rotated generations
 * (`<logPath>.1` .. `<logPath>.<maxFiles>`). Copying only the last `maxBytes` bytes bounds `.log.1` even when rotating
 * a pre-existing multi-gigabyte log file, and reads in fixed chunks so memory stays bounded.
 */
export function* rotateDaemonLog(input: RotateDaemonLogInput): EffectGen<boolean, string, FileSystem.FileSystem> {
  const { logPath, maxBytes, maxFiles } = input;
  if (maxBytes <= 0) return false;

  const fs = yield* FileSystem.FileSystem;
  const maybeInfo = yield* fsOp(ifPresent(fs.stat(logPath)));
  if (Option.isNone(maybeInfo)) return false;

  const info = maybeInfo.value;
  if (info.type !== "File") return false;

  const size = BigInt(info.size);
  const maxBytesBigInt = BigInt(maxBytes);
  if (size < maxBytesBigInt) return false;

  const dir = dirname(logPath);
  const base = basename(logPath);
  const keepCount = Math.max(0, Math.floor(maxFiles));
  const mode = info.mode & 0o777 || DEFAULT_FILE_MODE;

  // Prune generations at or past the retention cap first, freeing space before writing the new backup.
  const entries = yield* fsOp(fs.readDirectory(dir));
  for (const entry of entries) {
    const maybeGeneration = rotatedGeneration(entry, base);
    if (Option.exists(maybeGeneration, (generation) => generation >= keepCount)) {
      yield* fsOp(fs.remove(resolve(dir, entry), { force: true }));
    }
  }

  if (keepCount === 0) {
    yield* fsOp(fs.truncate(logPath, 0));
    return true;
  }

  const startOffset = size > maxBytesBigInt ? size - maxBytesBigInt : 0n;
  const bytesToCopy = Number(size - startOffset);
  const tempPath = `${logPath}.1.${process.pid}.${Date.now()}.tmp`;

  yield* Effect.ensuring(
    Effect.gen(function* () {
      yield* copyTail({ logPath, tempPath, startOffset, bytesToCopy, mode });
      for (let generation = keepCount - 1; generation >= 1; generation -= 1) {
        const from = `${logPath}.${generation}`;
        if (!(yield* fsOp(fs.exists(from)))) continue;
        const to = `${logPath}.${generation + 1}`;
        yield* fsOp(fs.remove(to, { force: true }));
        yield* fsOp(fs.rename(from, to));
      }
      const firstBackup = `${logPath}.1`;
      yield* fsOp(fs.remove(firstBackup, { force: true }));
      yield* fsOp(fs.rename(tempPath, firstBackup));
      yield* fsOp(fs.truncate(logPath, 0));
    }),
    Effect.ignore(fs.remove(tempPath, { force: true })),
  );

  return true;
}

/** Removes `logPath` and every rotated sibling (`<logPath>.<n>`), logging a warning on any file that cannot be removed. */
export function* removeDaemonLogFiles(logPath: string): EffectGen<ReadonlyArray<string>, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const dir = dirname(logPath);
  const base = basename(logPath);
  const targets: Array<string> = [logPath];

  const listed = yield* Effect.result(ifPresent(fs.readDirectory(dir)));
  if (Result.isSuccess(listed) && Option.isSome(listed.success)) {
    const siblings = listed.success.value
      .filter((entry) => Option.isSome(rotatedGeneration(entry, base)))
      .sort()
      .map((entry) => resolve(dir, entry));
    targets.push(...siblings);
  } else if (Result.isFailure(listed)) {
    yield* Effect.logWarning(`Could not list rotated logs beside ${logPath}: ${listed.failure.message}`);
  }

  const removed: Array<string> = [];
  for (const target of targets) {
    const existed = yield* Effect.result(fs.exists(target));
    if (Result.isFailure(existed) || !existed.success) continue;

    const deleted = yield* Effect.result(fs.remove(target, { force: true }));
    if (Result.isFailure(deleted)) {
      yield* Effect.logWarning(`Could not remove daemon log ${target}: ${deleted.failure.message}`);
      continue;
    }
    removed.push(target);
  }
  return removed;
}

export interface PruneStaleDaemonLogsInput {
  readonly logDir: string;
  readonly activeIds: ReadonlySet<string>;
  readonly activeLogPaths: ReadonlySet<string>;
}

/**
 * Removes orphaned `<daemon-id>.log` and `<daemon-id>.log.<n>` files under `logDir` whose daemon id has no active
 * registration. Unrelated files (such as manual notes or the `upgrades/` directory) and every registered daemon's logs
 * are left untouched.
 */
export function* pruneStaleDaemonLogs(input: PruneStaleDaemonLogsInput): EffectGen<ReadonlyArray<string>, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  const listed = yield* Effect.result(ifPresent(fs.readDirectory(input.logDir)));
  if (Result.isFailure(listed)) {
    yield* Effect.logWarning(`Could not list daemon logs in ${input.logDir}: ${listed.failure.message}`);
    return [];
  }
  if (Option.isNone(listed.success)) return [];

  const removed: Array<string> = [];
  for (const entry of [...listed.success.value].sort()) {
    const maybeId = parseDaemonLogId(entry);
    if (Option.isNone(maybeId)) continue;

    const fullPath = resolve(input.logDir, entry);
    if (input.activeIds.has(maybeId.value) || input.activeLogPaths.has(fullPath)) continue;

    const statResult = yield* Effect.result(ifPresent(fs.stat(fullPath)));
    if (Result.isFailure(statResult) || Option.isNone(statResult.success) || statResult.success.value.type !== "File") continue;

    const deleted = yield* Effect.result(fs.remove(fullPath, { force: true }));
    if (Result.isFailure(deleted)) {
      yield* Effect.logWarning(`Could not remove stale daemon log ${fullPath}: ${deleted.failure.message}`);
      continue;
    }
    yield* Effect.log(`Removed stale daemon log ${fullPath}`);
    removed.push(fullPath);
  }
  return removed;
}

function* copyTail(input: {
  readonly logPath: string;
  readonly tempPath: string;
  readonly startOffset: bigint;
  readonly bytesToCopy: number;
  readonly mode: number;
}): EffectGen<void, string, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.scoped(
    Effect.gen(function* () {
      const source = yield* fsOp(fs.open(input.logPath, { flag: "r" }));
      const target = yield* fsOp(fs.open(input.tempPath, { flag: "w", mode: input.mode }));
      if (input.startOffset > 0n) {
        yield* fsOp(source.seek(input.startOffset, "start"));
      }
      const chunkSize = Math.min(ROTATE_CHUNK_BYTES, Math.max(1, input.bytesToCopy));
      const buffer = new Uint8Array(chunkSize);
      let remaining = input.bytesToCopy;
      while (remaining > 0) {
        const window = remaining < buffer.length ? buffer.subarray(0, remaining) : buffer;
        const bytesRead = Number(yield* fsOp(source.read(window)));
        if (bytesRead === 0) break;
        yield* fsOp(target.writeAll(window.subarray(0, bytesRead)));
        remaining -= bytesRead;
      }
    }),
  );
  // Preserve exact permissions regardless of process umask on POSIX; ignore platforms where chmod is unsupported.
  yield* Effect.ignore(fs.chmod(input.tempPath, input.mode));
}

function fsOp<A, R = never>(effect: Effect.Effect<A, { readonly message: string }, R>): Effect.Effect<A, string, R> {
  return pipe(
    effect,
    Effect.mapError((error) => error.message),
  );
}
