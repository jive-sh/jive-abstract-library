import { createHash } from "node:crypto";
import { Array as Arr, Layer, Option, Record as Rec, Schema } from "effect";
import { NPM_PACKAGE_SPEC } from "../../common/constants";
import type { LibraryModules } from "../index";
import { OSPlatformImpl } from "../os-platform/impl";
import type { SpawnProcessInput } from "../os-platform/interface";

const Attachment = Schema.Struct({
  data: Schema.String,
});

const PublishPayload = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.NonEmptyString,
    "dist-tags": Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Schema.String)),
    versions: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown)),
    _attachments: Schema.OptionFromOptionalKey(Schema.Record(Schema.String, Attachment)),
  }),
);

interface StoredPackage {
  readonly name: string;
  readonly distTags: Record<string, string>;
  readonly versions: Record<string, Record<string, unknown>>;
  readonly time: Record<string, string>;
}

export interface StandInRegistryWrite {
  readonly method: string;
  readonly pathname: string;
  readonly packageName: string;
  readonly versions: ReadonlyArray<string>;
  readonly tags: ReadonlyArray<string>;
  readonly status: number;
}

export interface StandInMetadataRequest {
  readonly packageName: string;
  readonly status: number;
}

export interface StandInTarballDownload {
  readonly method: string;
  readonly packageName: string;
  readonly filename: string;
  readonly status: number;
}

export interface StandInRegistry {
  /** Normalized loopback URL with trailing slash (for example `http://127.0.0.1:45678/`). */
  readonly url: string;
  /** Synthetic non-production bearer token accepted by this stand-in registry. */
  readonly token: string;
  /** Every mutating HTTP request received by this stand-in registry. */
  readonly writes: ReadonlyArray<StandInRegistryWrite>;
  /** Every metadata GET request received by this stand-in registry. */
  readonly metadataRequests: ReadonlyArray<StandInMetadataRequest>;
  /** Every tarball HEAD or GET request received by this stand-in registry. */
  readonly tarballDownloads: ReadonlyArray<StandInTarballDownload>;
  /** Published version strings currently stored for `packageName`. */
  publishedVersions(packageName: string): ReadonlyArray<string>;
  /** Dist-tags currently stored for `packageName`. */
  distTags(packageName: string): Readonly<Record<string, string>>;
  /** Stops the HTTP server and closes active connections. */
  stop(): Promise<void>;
}

const TARBALL_ROUTE = /^\/(.+?)\/-\/([^/]+)$/;

function unscopedName(packageName: string): string {
  const slash = packageName.lastIndexOf("/");
  return slash >= 0 ? packageName.slice(slash + 1) : packageName;
}

function encodePackagePath(packageName: string): string {
  return packageName
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Starts an in-process localhost HTTP stand-in npm registry supporting `PUT /<pkg>` publish, `GET /<pkg>` packument
 * metadata, and `HEAD`/`GET /<pkg>/-/<tarball>.tgz` downloads with zero external network calls or real credentials.
 */
export function startStandInRegistry(input: { readonly token: string } = { token: "jive-stand-in-test-token" }): StandInRegistry {
  const { token } = input;
  const packages = new Map<string, StoredPackage>();
  const tarballs = new Map<string, Uint8Array<ArrayBuffer>>();
  const writes: Array<StandInRegistryWrite> = [];
  const metadataRequests: Array<StandInMetadataRequest> = [];
  const tarballDownloads: Array<StandInTarballDownload> = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const requestUrl = new URL(request.url);
      const pathname = requestUrl.pathname;
      const origin = requestUrl.origin;

      if (pathname === "/-/ping" && request.method === "GET") {
        return Response.json({});
      }

      const maybeTarballMatch = Option.fromNullOr(TARBALL_ROUTE.exec(pathname));
      if (Option.isSome(maybeTarballMatch)) {
        const maybeRawPkg = Arr.get(maybeTarballMatch.value, 1);
        const maybeRawFile = Arr.get(maybeTarballMatch.value, 2);
        if (Option.isNone(maybeRawPkg) || Option.isNone(maybeRawFile)) {
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        const packageName = decodeURIComponent(maybeRawPkg.value);
        const filename = decodeURIComponent(maybeRawFile.value);
        const maybeBytes = Option.fromUndefinedOr(tarballs.get(`${packageName}/${filename}`));
        if (Option.isNone(maybeBytes)) {
          tarballDownloads.push({ method: request.method, packageName, filename, status: 404 });
          return Response.json({ error: "Not found" }, { status: 404 });
        }
        tarballDownloads.push({ method: request.method, packageName, filename, status: 200 });
        const headers = {
          "content-type": "application/octet-stream",
          "content-length": String(maybeBytes.value.byteLength),
        };
        if (request.method === "HEAD") {
          return new Response("", { status: 200, headers });
        }
        if (request.method === "GET") {
          return new Response(maybeBytes.value, { status: 200, headers });
        }
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }

      if (pathname.length > 1 && !pathname.startsWith("/-/")) {
        const packageName = decodeURIComponent(pathname.slice(1));

        if (request.method === "GET") {
          const maybePkg = Option.fromUndefinedOr(packages.get(packageName));
          if (Option.isNone(maybePkg)) {
            metadataRequests.push({ packageName, status: 404 });
            return Response.json({ error: "Not found" }, { status: 404 });
          }
          metadataRequests.push({ packageName, status: 200 });
          const pkg = maybePkg.value;
          return Response.json({
            _id: pkg.name,
            name: pkg.name,
            "dist-tags": pkg.distTags,
            versions: pkg.versions,
            time: pkg.time,
          });
        }

        if (request.method === "PUT") {
          const maybeAuth = Option.fromNullOr(request.headers.get("authorization"));
          if (!Option.contains(maybeAuth, `Bearer ${token}`)) {
            writes.push({ method: "PUT", pathname, packageName, versions: [], tags: [], status: 401 });
            return Response.json({ error: "Unauthorized" }, { status: 401 });
          }

          const bodyText = await request.text();
          const maybePayload = Schema.decodeUnknownOption(PublishPayload)(bodyText);
          if (Option.isNone(maybePayload)) {
            writes.push({ method: "PUT", pathname, packageName, versions: [], tags: [], status: 400 });
            return Response.json({ error: "Invalid publish payload" }, { status: 400 });
          }

          const payload = maybePayload.value;
          const payloadVersions = Object.entries(payload.versions);
          const versionNames = payloadVersions.map(([version]) => version);
          const payloadTags: Readonly<Record<string, string>> = Option.getOrElse(payload["dist-tags"], () => ({}));
          const tagNames = Object.keys(payloadTags);
          const attachments: Readonly<Record<string, { readonly data: string }>> = Option.getOrElse(payload._attachments, () => ({}));

          const now = new Date().toISOString();
          const maybeExisting = Option.fromUndefinedOr(packages.get(packageName));
          const isNewPackage = Option.isNone(maybeExisting);
          const stored: StoredPackage = Option.getOrElse(maybeExisting, () => ({
            name: packageName,
            distTags: {},
            versions: {},
            time: { created: now, modified: now },
          }));

          for (const version of versionNames) {
            if (version in stored.versions) {
              writes.push({ method: "PUT", pathname, packageName, versions: versionNames, tags: tagNames, status: 409 });
              return Response.json({ error: `Cannot publish over previously published version ${version}` }, { status: 409 });
            }
          }

          const attachmentEntries = Object.entries(attachments);
          for (const [version, versionEntry] of payloadVersions) {
            const expectedAttachmentKey = `${packageName}-${version}.tgz`;
            const maybeAttachment = Option.orElse(Rec.get(attachments, expectedAttachmentKey), () =>
              Option.map(Arr.head(attachmentEntries), ([, value]) => value),
            );
            if (Option.isNone(maybeAttachment)) {
              writes.push({ method: "PUT", pathname, packageName, versions: versionNames, tags: tagNames, status: 400 });
              return Response.json({ error: `Missing tarball attachment for ${packageName}@${version}` }, { status: 400 });
            }
            const bytes = new Uint8Array(Buffer.from(maybeAttachment.value.data, "base64"));
            const shasum = createHash("sha1").update(bytes).digest("hex");
            const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
            const filename = `${unscopedName(packageName)}-${version}.tgz`;
            tarballs.set(`${packageName}/${filename}`, bytes);
            const tarballUrl = `${origin}/${encodePackagePath(packageName)}/-/${encodeURIComponent(filename)}`;
            stored.versions[version] = {
              ...versionEntry,
              dist: {
                integrity,
                shasum,
                tarball: tarballUrl,
              },
            };
            stored.time[version] = now;
          }

          for (const [tag, version] of Object.entries(payloadTags)) {
            stored.distTags[tag] = version;
          }
          // Match npm's registry invariant: a newly created package always has a `latest` dist-tag so `npm view <name> name` succeeds immediately.
          if (isNewPackage && !("latest" in stored.distTags)) {
            const maybeFirstVersion = Arr.head(versionNames);
            if (Option.isSome(maybeFirstVersion)) {
              stored.distTags["latest"] = maybeFirstVersion.value;
            }
          }
          stored.time["modified"] = now;
          packages.set(packageName, stored);

          writes.push({ method: "PUT", pathname, packageName, versions: versionNames, tags: tagNames, status: 200 });
          return Response.json({ ok: true, id: packageName, rev: `1-${writes.length}` }, { status: 200 });
        }

        if (request.method !== "HEAD") {
          writes.push({ method: request.method, pathname, packageName, versions: [], tags: [], status: 405 });
        }
        return Response.json({ error: "Method not allowed" }, { status: 405 });
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        writes.push({ method: request.method, pathname, packageName: "", versions: [], tags: [], status: 404 });
      }
      return Response.json({ error: "Not found" }, { status: 404 });
    },
  });

  return {
    url: `${server.url.origin}/`,
    token,
    writes,
    metadataRequests,
    tarballDownloads,
    publishedVersions: (packageName) =>
      Option.match(Option.fromUndefinedOr(packages.get(packageName)), {
        onNone: () => [],
        onSome: (pkg) => Object.keys(pkg.versions),
      }),
    distTags: (packageName) =>
      Option.match(Option.fromUndefinedOr(packages.get(packageName)), {
        onNone: () => ({}),
        onSome: (pkg) => ({ ...pkg.distTags }),
      }),
    stop: async () => {
      await server.stop(true);
    },
  };
}

/**
 * `OSPlatform` layer backed by the real host `OSPlatformImpl` that routes `bunx npm@^11.5.1` to the pre-installed
 * `npm` binary so real `NpmImpl` + `DeployerImpl` tests never reach the real npm registry even to resolve `bunx`.
 */
export function hostNpmPlatformLayer(input: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}): Layer.Layer<LibraryModules.OSPlatform> {
  const host = new OSPlatformImpl();
  const isWindows = process.platform === "win32";
  return OSPlatformImpl.mockLayer({
    *getCurrentDirectory() {
      return input.cwd;
    },
    *getCurrentPlatform() {
      return yield* host.getCurrentPlatform();
    },
    *findExecutable(command: string) {
      return yield* host.findExecutable(command);
    },
    *readEnv(name: string) {
      return Rec.get(input.env, name);
    },
    *spawnProcess(spawn: SpawnProcessInput) {
      const isPinnedNpm = spawn.command === "bunx" && Option.contains(Arr.head(spawn.args), NPM_PACKAGE_SPEC);
      const command = isPinnedNpm ? (isWindows ? "cmd.exe" : "npm") : spawn.command;
      const args = isPinnedNpm ? (isWindows ? ["/d", "/c", "npm", ...spawn.args.slice(1)] : spawn.args.slice(1)) : spawn.args;
      const mergedEnv = Option.match(spawn.maybeEnv, {
        onNone: () => input.env,
        onSome: (provided) => ({ ...input.env, ...provided }),
      });
      return yield* host.spawnProcess({
        ...spawn,
        command,
        args,
        maybeEnv: Option.some(mergedEnv),
      });
    },
  });
}
