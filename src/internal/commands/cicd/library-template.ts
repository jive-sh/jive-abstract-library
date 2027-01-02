import { Effect, type FileSystem, Option, Schema, pipe } from "effect";
import type { EffectGen } from "effective-modules";
import { resolve } from "node:path";
import { name as PACKAGE_NAME, version as PACKAGE_VERSION } from "../../../../package.json";
import { PACKAGE_JSON_FILE } from "../../common/constants";
import { readManifestFile, updateManifestFile } from "../../modules/package/manifest-file";
import type { FinishBaseInput } from "../../public/build";
import { packageRootDir } from "../../public/daemons";

const Named = Schema.Struct({ name: Schema.OptionFromOptionalKey(Schema.String) });

const AbstractManifest = Schema.Struct({
  jive: Schema.Struct({
    abstract: Schema.Struct({
      replacements: Schema.Record(Schema.String, Schema.NonEmptyString),
    }),
  }),
});

/** Still JSON: the template's tags are inside its strings. */
const TemplateManifest = Schema.Struct({ devDependencies: Schema.Record(Schema.String, Schema.String) });

/**
 * Runs `jive-abstract-abstraction`'s `buildTemplate` step, which turns `src/template/` into `dist/base/template/`. It runs
 * in a child Bun process, so that TypeScript never type-checks `jive-abstract-abstraction`'s source, which depends on an
 * earlier release of this library.
 */
function* buildTemplate(rootDir: string): EffectGen<void, string, FileSystem.FileSystem> {
  const {
    jive: { abstract },
  } = yield* pipe(
    Schema.decodeUnknownEffect(AbstractManifest)(yield* readManifestFile(resolve(rootDir, PACKAGE_JSON_FILE))),
    Effect.mapError((e) => `${resolve(rootDir, PACKAGE_JSON_FILE)} has an invalid jive.abstract block: ${e.message}`),
  );
  const runner = `
import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Result, pipe } from "effect";
import { buildTemplate } from "jive-abstract-abstraction";
const result = await Effect.runPromise(
  pipe(
    buildTemplate({ rootDir: ${JSON.stringify(rootDir)}, abstract: ${JSON.stringify(abstract)} }),
    Effect.provide(BunFileSystem.layer),
    Effect.result,
  ),
);
if (Result.isFailure(result)) {
  process.stderr.write("✗ " + result.failure + "\\n");
  process.exit(1);
}
`;
  const child = yield* Effect.sync(() => Bun.spawnSync([process.execPath, "-e", runner], { cwd: rootDir, stdout: "inherit", stderr: "inherit" }));
  if (child.exitCode !== 0) return yield* Effect.fail(`buildTemplate exited with code ${child.exitCode}`);
}

/**
 * Makes the built template depend on the version it ships in, so a package made from it installs whatever the sample in
 * `src/template/` says. The sample says `workspace:*`, a version that can't go stale. `jive create` pins the package it
 * makes to the version it took the template from as well; this covers everything else that renders or reads the template.
 */
function* pinTemplateVersion(basePackageDir: string): EffectGen<void, string, FileSystem.FileSystem> {
  const manifest = resolve(basePackageDir, "template", `${PACKAGE_JSON_FILE}.ejs`);
  const { devDependencies } = yield* pipe(
    Schema.decodeUnknownEffect(TemplateManifest)(yield* readManifestFile(manifest)),
    Effect.mapError((e) => `${manifest} has no devDependencies: ${e.message}`),
  );
  if (!(PACKAGE_NAME in devDependencies)) return yield* Effect.fail(`${manifest} does not depend on ${PACKAGE_NAME}`);
  yield* updateManifestFile(manifest, { devDependencies: { ...devDependencies, [PACKAGE_NAME]: PACKAGE_VERSION } });
  yield* Effect.log(`The template depends on ${PACKAGE_NAME} ${PACKAGE_VERSION}`);
}

/**
 * This library's own addition to its base package, as its build's `finishBase`: its template, written and pinned before the
 * local install, so the installed copy has it as the published one does. Every other package that builds with
 * `jive-library cicd build` gets nothing from it, as the template belongs to this library alone.
 */
export function* finishLibraryBase(input: FinishBaseInput): EffectGen<void, string, FileSystem.FileSystem> {
  const rootDir = yield* packageRootDir;
  const { name } = yield* pipe(
    Schema.decodeUnknownEffect(Named)(yield* readManifestFile(resolve(rootDir, PACKAGE_JSON_FILE))),
    Effect.mapError((e) => `${resolve(rootDir, PACKAGE_JSON_FILE)} can't be read: ${e.message}`),
  );
  if (!Option.contains(name, PACKAGE_NAME)) return;
  yield* buildTemplate(rootDir);
  yield* pinTemplateVersion(input.basePackageDir);
}
