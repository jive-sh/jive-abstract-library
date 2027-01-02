# jive-abstract-library

The [Jive](https://github.com/jive-sh/jive) abstract for npm libraries and command-line tools. A package extends it
by pointing its six CI/CD scripts at this package's CLI, `jive-library`. From then on it gets, with no CI
configuration of its own:

- a build that type-checks and emits its TypeScript, compiles each of its commands into a standalone binary for
  macOS, Linux and Windows, and lays the result out as npm packages;
- an audit that type-checks it, runs the test files that import a file changed since its branch last passed
  ([which tests the audit runs](#which-tests-the-audit-runs)), lints it and checks its formatting
  ([the shared lint and format settings](#the-shared-lint-and-format-settings)), and lists every failure at the end;
- a publish to npm on every push to a branch it deploys, skipped when that version is already on the registry;
- a JSON Schema for the `jive` block of its `package.json`, so an editor completes and checks it;
- one strict `tsconfig.json` shared with every other package built with this abstract.

`jive create library` makes a new package of this kind from [`src/template/`](src/template/).

## A package built with it

```json
{
  "$schema": "./package.schema.json",
  "name": "@my-scope/my-library",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "jive:cicd:build:plan": "jive-library cicd build-plan",
    "jive:cicd:build": "jive-library cicd build",
    "jive:cicd:audit": "jive-library cicd audit",
    "jive:cicd:deploy:plan": "jive-library cicd deploy-plan",
    "jive:cicd:upload-artifacts": "jive-library cicd upload-artifacts",
    "jive:cicd:deploy": "jive-library cicd deploy",
    "dev": "jive-library dev"
  },
  "devDependencies": { "jive-abstract-library": "<this package's version>" },
  "jive": {
    "library": { "copy": ["README.md"] }
  }
}
```

Its `tsconfig.json` is one line:

```json
{ "extends": "jive-abstract-library/tsconfig.json" }
```

What each folder under `src` means:

| Path | Means |
| --- | --- |
| `src/index.ts` | The library's exports, published as the package's `"."` export |
| `src/entrypoints/<command>.ts` | One command on the installer's PATH, named after the file |
| `src/daemons/<name>.ts` | A daemon started at login, discovered automatically by the build |

## Moving to 0.41.0

0.41.0 checks more, so a package that passed before can be refused when it takes this version, directly or through its
abstract. Each line is what the audit (or the build) names, and the simplest fix; the sections below say why.

| Refused for | Simplest fix |
| --- | --- |
| `jive.library.daemons` is no longer a setting | Delete `"daemons": []` (or the list) from `jive.library` in `package.json`: nothing reads it. An abstract made from an older template has it |
| `jive.library.provisionWithJive`, or any other key of `jive` the schema doesn't know | Delete it, or correct it to the setting the message names |
| A `tsconfig.json` that type-checks less than the shared one | Extend the shared `tsconfig.json` (or your abstract's) and take out what turns its checks off; only `noUnusedLocals` and `noUnusedParameters` may be `false` |
| A second `package.json` in the repository | Give that package a repository of its own, or make its code a module of this one. A template, a test fixture (in `fixture` or `fixtures`) or a GitHub Action in `.github/actions` may keep one |
| A Renovate file besides `renovate.json`, `renovate` in `package.json`, a preset besides `github>jive-sh/.github`, `ignorePresets`, or `automerge` | Delete it, so `renovate.json` is `{ "extends": ["github>jive-sh/.github"] }` plus your own `packageRules` |
| Script code in a page (`.astro`, `.vue`, `.svelte`, `.mdx`, `.html`) | Move it into a `.ts` file and import that from the page: `<script>import "./showcase";</script>` |
| Code and no test file | Add a test beside what it tests, in a file named `*.test.ts` |
| Two versions of `effect` or `convex` in `bun.lock` | Make every dependency take the same version, then run `bun install` |
| `no-floating-promises`, `no-misused-promises` | `await` the promise, or handle its failure; pass a function that returns nothing where nothing is awaited |
| `fetch`, `axios`, `got`, `node-fetch`, `undici` | Call HTTP through Effect's `HttpClient`, from `effect/http`. Code only tests use, such as a file that replaces `fetch`, goes in a folder named `test` or `e2e` (from 0.41.1) |
| `zod`, `yup`, `io-ts` | Decode with Effect's `Schema` |
| Prisma, Drizzle, TypeORM, Kysely | Query the database with effect-qb |
| `console` | `Effect.log` |
| An interface method returning `Effect.Effect` | Return `Effect.fn.Return<A, E, R>`, or `EffectGen<A, E, R>` with effective-modules |
| A schema named `…Struct`, `…Encoded` or `…Decoded` | Name it for the thing alone |
| `switch-exhaustiveness-check` | A `case` for each member the `default` stood for |
| An extension on a relative import (`./greeting.ts`) | Drop it: `./greeting` (a `.json` import keeps its own) |
| An unused parameter before a used one | Delete it, or start its name with `_` |
| `no-floating-effect`, `yield-star`, `return-yield-star` | `yield*` the Effect, or `return yield*` it |
| `maybe-prefix`: the word Option | Name the value for what it holds, as `maybeRepo` for `repoOption`; a function for what it returns |
| `no-convex-full-table-scan`, `no-convex-unbounded-read` | Query through `.withIndex(...)`, and read with `.take(n)`, `.paginate(...)`, `.first()` or `.unique()` |

## The six hooks

Jive's reusable pipeline runs each `jive:cicd:*` script with no arguments
([`CICD_API.md`](https://github.com/jive-sh/jive/blob/main/CICD_API.md) is the contract). Migrated packages define
`jive:cicd:build:plan` and omit `jive.cicd` and `jive:cicd:get-config` from `package.json`.

| Hook | What `jive-library` does |
| --- | --- |
| `build-plan` | Inspects `src/entrypoints/` and `src/daemons/` plus `JIVE_PIPELINE_CONTEXT` (optional when run locally) and prints a `BuildPlan` JSON (`{ tasks, ordering }`) on stdout: pure libraries plan a single `base` task on `ubuntu-latest`; CLI/daemon packages plan 2 parallel tasks (`base`, `linux-x64`) on `ubuntu-latest` for `PULL_REQUEST`, and 6 parallel tasks (`base` on `ubuntu-latest`, `darwin-arm64` on `macos-latest`, `darwin-x64` on `macos-15-intel`, `linux-arm64` on `ubuntu-24.04-arm`, `linux-x64` on `ubuntu-latest`, `windows-x64` on `windows-latest`) on `COMMIT` / `DIRECT_WORKFLOW_RUN` / local |
| `build` | Target-aware via `JIVE_BUILD_TARGET`. When unset (local dev), builds `dist/base/` and the current host platform only (`localOnly: true`, since Bun 1.5 `--aot --trim` compiles natively and does not cross-compile; reusing emit and binaries via `dist/.jive-build-manifest.json` when inputs are unchanged), writes `package.schema.json`, and installs locally. When set to `base`, builds only `dist/base/` (without wiping pre-existing `dist/<platform>/` directories if present locally), writes `package.schema.json`, and skips local install for CLI/daemon packages when no host platform binary is present. When set to any platform target (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `windows-x64`), compiles only `dist/<target>/` with Bun 1.5 native AOT (`--compile --aot --trim --aot-allow-code-from-disk --compile-autoload-package-json`) without writing `dist/base/` (preventing artifact merge collisions) and skips `package.schema.json` and local install. Every leg first checks `package.json` against `PackageJsonSchema` and `jive.library.copy`; run by another abstract's `runLibraryHook("build")`, which sets `JIVE_DELEGATED_AUDIT=1`, it leaves `package.json`'s check and `package.schema.json` to that abstract, whose schema knows its own block of `jive`, and checks only `jive.library.copy`. An abstract built with [`defineBuildCommand`](#for-abstracts-extending-this-one) adds its own step to every build that writes `dist/base/`, between the compile and the install decision |
| `audit` | Target-aware via `JIVE_BUILD_TARGET`. When unset or `base`, runs the full source audit: `package.json` manifest validation (against `PackageJsonSchema`, `jive.library.copy`, and exact `"$schema": "./package.schema.json"`, with no key in `jive` its schema doesn't know) plus `package.schema.json` freshness check (skipped when `JIVE_DELEGATED_AUDIT=1` is set by `runLibraryHook("audit")` so an extending abstract validates its own schema), `tsc --noEmit -p tsconfig.json` (skipped when comparing against a passed run with zero code, config, or dependency changes, such as a `package.json` version-only bump), `bun test` on the test files that depend on a file or dependency changed since the branch last passed, failing a package that has code and no test file ([below](#which-tests-the-audit-runs)), the Renovate settings check ([below](#renovate)), one version each of `effect` and `convex` in `bun.lock` ([below](#one-copy-of-effect-and-of-convex)), and the source checks: `tsconfig.json` type-checking as much as the shared one, one package in the repository, script code only in files the lint reads, and `bun lint` / type-aware rules / Convex query rules / `bun fmt` ([below](#the-shared-lint-and-format-settings)). When set to any platform target (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `windows-x64`), verifies `dist/<target>/package.json` and `multi-call-binary(.exe)` and natively smoke-tests the compiled AOT binary on its native runner (multi-call dispatcher plus `--version` and `--help` on every `Cli` command) without redundantly re-running host tests or lint. The smoke test runs copies of the binary from a temporary folder. On GitHub Actions, the audit moves build files and ancestor `node_modules` folders out of the way so commands cannot rely on files that an installation lacks. Linux and macOS move the whole checkout. On Windows, the shell keeps the checkout directory open. The audit moves its contents except for the running audit executable and the directories needed to reach it. The audit uses the suffix `.out-of-reach-for-jive-audit` for backups. It restores moved files after success, failure, SIGINT or SIGTERM. If a command fails, the audit runs it again after restoration to identify dependencies on build paths. Outside GitHub Actions, the checkout stays in place. On Windows, the audit ends processes running from the temporary folder before removing it. A lock that blocks a move or cleanup for more than 10 seconds fails the audit. If both the command and cleanup fail, the audit reports both errors. |
| `deploy-plan` | In unified plan mode (`JIVE_DEPLOY_ENVIRONMENT` unset, called post-matrix after `dist/` artifacts merge), reads `JIVE_PIPELINE_CONTEXT` and prints a `UnifiedDeployPlan` JSON: when the package is not `private`, the event is `COMMIT` or `DIRECT_WORKFLOW_RUN`, `sourceBranch` is `"main"`, and npm does not already list `dist/base/package.json`'s version, schedules `Publish Tag latest` on `ubuntu-latest` requiring `["NPM_TOKEN"]`; otherwise prints `{"tasks":[],"ordering":"sequential"}`. When `JIVE_DEPLOY_ENVIRONMENT` is set (legacy fallback), prints `{"deploy":false}` or `{"deploy":true,"url":"<its npm page>"}` |
| `upload-artifacts` | Nothing; publishing happens in `deploy`, per planned task |
| `deploy` | Stamps `dist/base/` and every `dist/<platform>/` folder with the environment's version (bare on `latest`, a prerelease elsewhere), ensures `0755` on non-Windows binaries before packing so executable bits survive into tarballs, and publishes them under the environment's dist-tag |

`jive-library cicd get-config` and the optional `jive.cicd` block remain supported during transition for downstream
abstracts that have not yet migrated to `jive:cicd:build:plan`. Packages defining `jive:cicd:build:plan` require
neither `jive:cicd:get-config` nor `jive.cicd`.

A push without a version bump publishes nothing: `deploy-plan` finds the version on npm. Package creation and
trusted-publisher configuration happen at organization deploy time rather than during library CI; `deploy` only stamps,
packs, and publishes the package. `jive-library dev` keeps `package.schema.json` current while `package.json` and `src`
change.

> **Note:** Automatic CI metric wrapping (`withCiCommandTelemetry`) in `makeCicdCommandFactory` and
> `defineAuditCommand` remains paused until the re-enablement checklist in `jive-sh/jive-abstract-library#27`
> completes after `jive-sh/jive-abstract-organization#64` lands. The batched job-scoped spool + flush contract
> (`jive-sh/jive-abstract-organization#59`) and all telemetry/timing helpers (`withCiCommandTelemetry`,
> `spoolCiCommandTelemetry`, `flushCiCommandTelemetry`, `resolveCiTelemetrySpoolFile`, `parseCiTelemetrySpool`,
> `buildCiTelemetryBatchFromSpool`, `emitCiCommandTelemetry`, `withCiStepTiming`, `recordCiStepTiming`) are
> exported from `src/index.ts`.

### Batched CI telemetry spool and single end-of-job flush

To avoid sending one `jive org <org> on observability.metric ingestBatch` CLI/HTTP request per pipeline step
(`jive-sh/jive-abstract-organization#59`), CI step telemetry uses a **job-scoped local spool + single end-of-job flush**:

1. **Zero-network per-step spooling:** When a job spool path is resolvable — either from an explicit
   `JIVE_CI_TELEMETRY_SPOOL_FILE` or automatically derived under `RUNNER_TEMP` as
   `jive-ci-telemetry-<GITHUB_RUN_ID>[-<GITHUB_RUN_ATTEMPT>]-<GITHUB_JOB>.jsonl` — `withCiCommandTelemetry`
   (and `spoolCiCommandTelemetry`) atomically appends each metric sample (`ci.step.runs`, `ci.step.duration`)
   as a single NDJSON line to that `0600` file with **zero CLI or network calls**. Passing and failing steps
   alike append their samples on exit while keeping stdout completely clean.
2. **Single end-of-job flush:** Run `jive-library cicd flush-telemetry` (optionally `--spool-file <path>`) or
   call `flushCiCommandTelemetry` once when the job finishes (for example, in an `if: always()` job post-hook or
   action `post:` step so failed jobs' timings still arrive, while keeping `reusable-pipeline.yml` free of
   telemetry instrumentation per `jive-sh/jive#21`). Flush reads all spooled samples for the job, merges them
   into **one** `observability.metric ingestBatch --id cicd --input -` request with strictly monotonic timestamps
   per series, and deletes the spool file.
3. **Fail-open and opt-out guarantees:**
   - Setting `JIVE_CI_TELEMETRY_DISABLED=1` (or `true`) skips both spooling and flushing with zero CLI calls.
   - A missing or empty spool file is a silent no-op (zero CLI calls).
   - If the organization has no observability connector installed, OIDC is unavailable, or the CLI fails/times
     out, flush logs a redacted single-line notice on stderr, deletes the spool file, and exits `0`.

When `JIVE_CI_STEP_TIMINGS_FILE` is set (managed in CI by `withCiCommandTelemetry` when enabled), `build`, `audit`, and
`deploy` append per-step wall-clock timings to that file without writing to stdout, failing open on any filesystem error:

- `build`: `build:compile`, `build:completions` (when probing entrypoints), `build:base`, `build:compile:<platform>`
  (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `windows-x64`), `build:install-local`
- `audit`: `audit:manifest`, `audit:tsc`, `audit:test`, `audit:renovate`, `audit:single-copies`, `audit:lint`, `audit:type-aware-lint`, `audit:lint-scans`, `audit:fmt` (or
  `audit:platform-artifact` on platform binary legs). The Convex query rules run in the one program the type-aware rules
  build, so `audit:type-aware-lint` holds their time and `audit:lint-scans` only prints what they found
- `deploy`: `deploy:pack`, `deploy:publish:<platform>`, `deploy:wait-npm`, `deploy:publish:base`

Other abstracts can reuse the exported `withCiStepTiming` and `recordCiStepTiming` helpers from `src/index.ts` to record
their own sub-steps in the same format.

## Which tests the audit runs

**A package that has code has tests.** The audit refuses a package with code and no test file (one `bun test` runs, named
`*.test.ts` or `*.spec.ts`, in any of the extensions it reads), and says how much code it found. Its code is, by the one rule
this package has for it, every file `bun lint` reads with the settings here, and every page file git tracks (see [what is
checked](#the-shared-lint-and-format-settings)). What the lint leaves out is generated, so not code: what `.gitignore`
lists, such as a build's `dist`, and the files Convex generates, which `bunfig.toml` here leaves out. A package with no
code, or only generated code, passes with nothing to test. A package made from a template passes, since each template ships
with a test.

The audit runs only the test files whose result the changes since the baseline can alter, and skips
`tsc --noEmit` when zero code, config, or dependency inputs changed (for example, a `package.json` version-only bump).
Pass `--all` to `jive-library cicd audit` (or set `JIVE_AUDIT_FULL=1`) to bypass affected-file scoping and run every
check unconditionally.

1. **In GitHub Actions (`GITHUB_ACTIONS=true`)**: it asks GitHub's API for the newest push run of the same workflow that
   passed on the branch (`GITHUB_REF_NAME` for push and manual runs, or `GITHUB_BASE_REF` for pull requests), fetches
   that commit into the shallow checkout, and lists files differing between that commit and `HEAD`. Jive's pipeline gives
   the audit step the run's `GITHUB_TOKEN` for this; none of the checks the audit runs gets it.
2. **Locally (outside GitHub Actions)**: it resolves the merge-base with `JIVE_AUDIT_BASE` (if set) or the repository's
   remote default branch (`origin/HEAD`, `origin/main`, or `origin/master`) and lists all files differing between that
   base commit and the current working tree, including staged edits, unstaged edits, and untracked non-gitignored files.
   When no remote base branch exists (for example, a freshly initialized repository), it falls back conservatively to the
   full suite.
3. `package.json` and `bun.lock` are **not** treated as blanket invalidation triggers by filename alone — they are
   structurally diffed against the base commit:
   - **Pure `package.json` metadata changes** (`version`, `description`, `keywords`, `homepage`, `bugs`, `repository`,
     `author`, `contributors`, `license`, `funding`, `private`, `publishConfig`) mark **zero files dirty**. A
     version-only bump runs 0 tests and skips `tsc`.
   - **`package.json` dependency section changes** (`dependencies`, `devDependencies`, `peerDependencies`,
     `optionalDependencies`) compute the exact set of added, removed, or version-spec-changed package names.
   - **`bun.lock` (JSONC) changes** diff workspace metadata (ignoring `name` and `version`), workspace dependency maps,
     and resolved `packages` entries, tracing transitive upgrades through the lockfile's reverse dependency graph back
     to the direct workspace dependencies that depend on them.
   - Every changed package name is matched against tracked and working-tree files that import it (static `import`,
     `export ... from`, `import()`, `require()`, `import type ... from`, exact or subpath, scoped `@scope/name` or
     unscoped). DefinitelyTyped `@types/<pkg>` packages map to `<pkg>` (and `@types/scope__pkg` to `@scope/pkg`).
4. From the changed repo files and the files importing any changed package, it walks the reverse dependency graph to the
   non-ignored test files (the names `bun test` finds, never scanning `.gitignore`d build outputs under `dist/`) that
   depend on any of them, directly or through other files, logs which test files are selected vs skipped and why, and
   passes only the selected paths to `bun test`.

A file depends on:

- every local module it imports, exports from, `import()`s or `require()`s, resolved by TypeScript's module resolution
  with the package's own `tsconfig.json`, and followed through a workspace package's `node_modules` link to its
  source. Local `import type` and `export type` are left out: they are erased before a test runs.
- every bare npm package it imports (runtime or `import type`) when that package (or one of its transitive dependencies
  in `bun.lock`) changed.
- every tracked file or folder one of its strings names, from its own folder or from the package root: a test that
  runs `bun src/entrypoints/cli.ts` depends on that entrypoint and everything it imports, and one that reads
  `join(import.meta.dir, "fixtures", name)` depends on every file in `fixtures/`.

Every test file runs when:

- `--all` is passed to `cicd audit` or `JIVE_AUDIT_FULL=1` is set;
- there is nothing to compare with: in GitHub Actions, an event other than `push`, `pull_request` or
  `workflow_dispatch`, a branch or pull request base branch no push run has passed on yet, an API that doesn't answer,
  or a passed commit that can no longer be fetched; locally, a repository with no `HEAD` commit or no remote base branch
  (`origin/HEAD`, `origin/main`, `origin/master`) and no `JIVE_AUDIT_BASE`;
- a global or build-affecting `package.json` field changed (`scripts`, `type`, `main`, `module`, `types`, `exports`,
  `imports`, `bin`, `files`, `workspaces`, `overrides`, `resolutions`, `patchedDependencies`, `trustedDependencies`,
  `engines`, `config`, `tsconfig`, `jive`, or any unknown structural field), or `package.json` / `bun.lock` was added,
  removed, or unparseable;
- a global `bun.lock` field (`lockfileVersion`, `configVersion`, `overrides`, `patchedDependencies`, `trustedDependencies`)
  or workspace set changed;
- a global toolchain, compiler, ambient-type, or preload dependency changed: `typescript`, `bun`, `bun-types`,
  `@types/bun`, `@types/node`, test runners/bundlers/linters (`vitest`, `jest`, `esbuild`, `vite`, `eslint`, `oxlint`,
  `biome`, `prettier`, etc.), `jive-abstract-*` packages, packages referenced in `tsconfig.json` (`extends`,
  `compilerOptions.types`, `jsxImportSource`, `plugins`), or packages/files listed in `bunfig.toml` `preload`;
- `bunfig.toml`, `tsconfig*.json`, or a non-JSONC lockfile (`bun.lockb`, `package-lock.json`, `yarn.lock`,
  `pnpm-lock.yaml`) changed;
- a test depends on a file with an import the graph can't follow: a computed `import(name)` or `require(name)`, or a
  relative import of a file that isn't there.

Its log names the passed run, the changed files, any structural `package.json` / `bun.lock` diff result, and the test
files it runs, or why it runs every one.

A package with no test files runs none, which is not a failure. One whose test files `bun test` is told to leave out, by a
`[test]` section in its `bunfig.toml`, fails.

### Compiler-resolved test selection and registered units

Each audit that compares with a baseline selects which tests and registered units to run using a declaration-level analysis
([jive-abstract-library#50](https://github.com/jive-sh/jive-abstract-library/issues/50)) and exposes the resulting
`SelectionPlan` (including its canonical-JSON SHA-256 `digest`) on `AuditContext.selection`. Extending abstracts can pass
`registerUnits` to `defineAuditCommand` / `runAuditSuite` to register multi-target units (`UnitTarget` with TypeScript's
`moduleSuffixes`, `EntryPoint.Module` or `EntryPoint.Export`, and additive per-unit `extraDependencies`), and
`AuditBuildTargetMode.Custom` handlers receive `{ target, context }` so custom and device audit targets read the same plan.
Missing registered targets or entry points fail the audit.

It reads both revisions with TypeScript 7.1, the compiler the typed lint rules use. The baseline's text of each changed file
comes from git and is laid over the checkout, so nothing else is checked out. A declaration is named by its file and the
declarations it sits in (`src/billing.ts › Billing › warningText`), never by its line. Each changed declaration is classified
as one of these:

| Change | What it means | What it runs |
| --- | --- | --- |
| added or removed | Only one revision has it. | The units that reach it, in the revision that has it. |
| what runs changed | Its syntax differs once types, comments, layout, quotes and parentheses are left out. | The units that reach it. |
| a name resolves elsewhere | The text is the same, but a name in it now means another declaration. | The units that reach it. |
| its top level changed | An import, a statement, or an initializer that may do more than make a value. | Every unit that loads the file. |
| only types changed | Nothing runs differently. | No unit; `tsc` still runs. |

A unit runs when, from its entry points (for an ordinary test file, the file itself and every `bunfig.toml` preload), it can
reach a changed declaration through what the compiler says each name refers to, aliases and re-exports resolved. A method
counts as reached once something refers to it, or to an interface or base member it implements or overrides, and its class
has been made (`new`, `Impl.Layer`, or any use of the class as a value, but not effective-modules' `Impl.mockLayer`, which
never makes one). So a call through an Effect service's interface reaches only the implementations the unit provides.
Accessors, `toString`, `toJSON`, `valueOf`, `then`, symbol-named members, and members an outside type the class implements or
extends names (Effect's, Node's, Bun's) count as reached as soon as the class is made.

A unit also runs when:

- it names a changed file, or a folder a changed file is in or was added to, in a string or constant path, loads a changed
  file that isn't code (such as JSON), owns a changed snapshot in `__snapshots__/`, or declares the file or folder in its
  own `extraDependencies` (additive only; a file one unit declares covers no other unit);
- it uses a dependency whose version changed;
- it reads a file through a path its code computes (Node's or Bun's `fs`, `Bun.file`, Effect's `FileSystem`), and any file
  that isn't code changed;
- it starts a process whose code the source doesn't name (a computed command or script, `bun run`, `bunx`, `git`, the
  package's own command), or loads or evaluates code the same way (`import(expr)`, `require(expr)`, `eval`, `new Function`),
  and anything changed. Strictly file-blind outside tools (`echo`, `sleep`, `ps`, and similar), a runtime given a tracked
  script by a constant path, and `bun -e` with a constant module string and constant `cwd` are resolved instead;
- it uses a module in the package that git doesn't track, which a build writes, and anything changed.

Every unit runs when TypeScript 7.1 or git fails, when a changed code file is in no program, or when no running unit names,
loads, or declares a changed file that isn't code (apart from license files and conventional repository documentation such as
`README.md`, `DESIGN.md`, `CHANGELOG.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, `AGENTS.md`, and
`CLAUDE.md`). A file some other unreached declaration names is not covered by that.

## Renovate

**No package can let Renovate merge by itself, or replace the shared preset.** Jive's dependency-update workflow verifies
and merges each update, so the audit refuses, naming the file or the setting and what to do:

- **Every config file Renovate reads besides the root `renovate.json`**, by its path: `renovate.jsonc` and `renovate.json5`,
  the three forms in `.github/`, `.gitlab/` and the folder of each other platform Renovate runs on (`.gitea/`, `.forgejo/`,
  `.bitbucket/` and the rest), `.renovaterc` and its three forms, as Renovate 45.57.0 lists them
  ([`lib/config/app-strings.ts`](https://github.com/renovatebot/renovate/blob/45.57.0/lib/config/app-strings.ts)); the
  `renovate` key of `package.json`, which it reads too; and Dependabot's `.github/dependabot.yml` and `.yaml`. Renovate uses
  the first it finds, so any of them could take over.
- **A `renovate.json` that extends anything but `github>jive-sh/.github`**, at its top level and alone. Renovate resolves an
  `extends` in every object of the file, a `packageRules` entry or a manager's block included, and a preset can extend others
  and live anywhere, so no list of presets that turn automerge on could be complete: every other preset is refused by name,
  wherever it is, `:automergeAll` among them.
- **`ignorePresets`**, wherever it is, since it can drop the shared preset or one it extends.
- **`automerge` or `platformAutomerge` set to `true`** at any level: the top, `lockFileMaintenance`, an update type's block
  (`major`, `minor`, `vulnerabilityAlerts`), a manager's block (`npm`) or a `packageRules` entry, however deep.

```json
{ "$schema": "https://docs.renovatebot.com/renovate-schema.json", "extends": ["github>jive-sh/.github"] }
```

A package's own `packageRules` stay its own, such as one that freezes a test's pinned alias with `"enabled": false`.

## One copy of effect and of convex

Two copies of `effect` don't know each other's services, tags or errors, and two of `convex` don't share its validators and
function references, so code that type-checks fails while it runs. The audit refuses a package whose `bun.lock` installs
more than one version of either, and names each version, where it is installed and what brings it in:

```text
bun.lock installs 2 copies of effect, of versions that differ, and a program must load one:
  4.2.2 at effect, brought in by my-package, jive-abstract-library
  3.21.0 at some-tool/effect, brought in by some-tool
```

The fix is to make every dependency take the same version and run `bun install`. A copy installed on purpose under a name
of its own, as `"effect-v3": "npm:effect@3"` for a migration test, is allowed only through `ALLOWED_COPIES` in this
package, with its reason: a package can't allow one itself. Other packages, the Jive abstracts among them, may nest older
copies of one another, which is normal: they build each other one release behind.

## The `library` block

Every field is required: the schema is how an author finds out what can be configured.

**A key the schema doesn't know, anywhere in the `jive` block, fails the build and the audit**, which name the key and the
setting it is closest to, as in `package.json's jive.library.cop is not a setting: did you mean jive.library.copy?`. An
abstract's own block, such as `jive.abstract`, is known through that abstract's schema. `jive.library.daemons` and
`provisionWithJive`, which earlier versions read, fail with a message to delete them. Keys outside `jive` are left alone,
since a `package.json` holds what npm and other tools read. This package's own `package.json` holds the `jive.abstract`
block that jive-abstract-abstraction's template step reads, which its own build script decodes, since the two packages are
built one release behind each other.

- **`copy`**: the files and folders, by path from the package root, that the build copies verbatim into the published
  package and adds to its `files` and `exports` (a file as `"./<path>"`, a folder as `"./<path>/*"`). A README or
  LICENSE ships only when `copy` lists it. Anything the build generates or manages can't be listed: `package.json`,
  `package.schema.json`, `src`, `dist`, `commands`, `bin`, `postinstall.cjs`, and a `node_modules` or `.git` folder at any
  depth.
  An abstract extending this one reserves what its own build writes too (`jive-abstract-abstraction` reserves
  `template`). The generated `package.schema.json` offers exactly the package's other files and folders, and the
  build fails, naming each entry, on one that is reserved, doesn't exist, isn't written from the package root, or is
  listed twice.

## Daemons

Daemons are discovered automatically from `src/daemons/<name>.ts` (sorted, excluding `*.test.ts`), with no duplicate
declaration in `package.json`. The build records the discovered daemon names in the generated `dist/base/package.json`
(`jive.daemons`) for `postinstall.cjs`.

Installing the package registers each daemon to start at login (a LaunchAgent on macOS, a `systemctl --user` unit on
Linux, a scheduled task on Windows) and starts it. A package manager may rerun that step on installs of other packages:
bun reruns a trusted folder dependency's postinstall on every later global install. So a daemon is stopped and started
again only when the unit file the install would write, or the content of the executable it runs, differs from what is
registered. An upgrade of the package changes the executable, so it restarts the daemon on the new version. Any other
install leaves a running daemon alone, and starts it only if the service manager no longer runs it. With `CI` set, the
install registers nothing. Everything the install step prints goes to stderr: when the package manager skips it
(`bun x`), a command's first run does it, and that command's stdout stays the command's own.

When you run a command from a checkout's own `dist/base` directory, even through a symlink, the launcher can repair
command links and set up shell completion. It leaves daemon registrations and logs untouched. If you explicitly install
that folder with `bun add -g --trust ./dist/base`, the install script still registers the daemons.

- **Bounded daemon log rotation**: each daemon logs to `~/.jive/logs/<daemon-id>.log` in append mode across macOS,
  Linux and Windows. Once that file reaches 10 MiB, copy-truncate rotation moves at most the last 10 MiB into
  `<daemon-id>.log.1`, shifts existing backups up to 3 rotated generations (`.log.1` through `.log.3`, capping each
  daemon at ~40 MiB total), preserves file permissions, and truncates `<daemon-id>.log` in place so a long-running
  daemon's open descriptor resumes at offset 0 without restarting. Rotation runs on startup and periodically inside
  `exitWhenUninstalled()`, as well as during install/upgrade in `postinstall.cjs`, and rotation errors are non-fatal.
- **Stale daemon log cleanup**: when a daemon registration is removed, replaced, or uninstalled (in `postinstall.cjs`
  or `exitWhenUninstalled()`), its `<daemon-id>.log` and rotated `<daemon-id>.log.*` files are deleted. Running
  `repairDaemonRecords` (as `jive daemons` does) and reinstalling a package also prune orphaned daemon log files
  under `~/.jive/logs/` whose daemon ID is no longer registered, leaving active daemon logs and unrelated files (such
  as `upgrades/`) untouched.

`files`, `exports` and `repository` are refused in a source `package.json`: the build writes them.

**`"private": true` keeps a package off npm.** The build writes it into every manifest under `dist`, `deploy-plan` skips each
deploy and says why, and `deploy` refuses to run. The build and the audit are the same as for any package, and so is the
install on this machine at the end of the build. An abstract that publishes a package of
its own making tells `planNpmRelease` whether that one is private, and `publishPackage` refuses one whose manifest says so.

## The shared tsconfig

This package publishes its own root [`tsconfig.json`](tsconfig.json) through `copy`, and every package built with it
extends that file, this package included. It sets Bun's bundler-mode TypeScript (`module` `Preserve`,
`moduleResolution` `bundler`, `noEmit`, `types` `["bun"]`, `preserveSymlinks`), then `strict` and these checks:
`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noImplicitReturns`,
`noUnusedLocals`, `noUnusedParameters`, `noPropertyAccessFromIndexSignature`, `noFallthroughCasesInSwitch` and
`noUncheckedSideEffectImports`, with `allowUnreachableCode` and `allowUnusedLabels` off.

**The audit refuses a `tsconfig.json` that type-checks less than this one.** It reads the package's own, and that of each
folder the type check uses ([every TypeScript file is type-checked](#every-typescript-file-is-type-checked)), with everything
it extends. Then it compares `strict`, each option `strict` turns on, and each check above with the value here. An option
that is off, or unset because the file extends nothing, fails the audit, which names the option, its value and the config
that sets it:

```text
✗ tsconfig.json type-checks less than jive-abstract-library/tsconfig.json, with what it extends:
    noImplicitReturns is false in tsconfig.json, where jive-abstract-library/tsconfig.json has true
    exactOptionalPropertyTypes is false in tsconfig.json, where jive-abstract-library/tsconfig.json has true
    Extend jive-abstract-library/tsconfig.json, or the tsconfig.json of the abstract the package is built with, and take out what turns these off
```

`noUnusedLocals` and `noUnusedParameters` may be off: the shared lint finds the same unused names, with the differences it
names, in every file but those Convex generates, and no package can switch it off
([the shared lint and format settings](#the-shared-lint-and-format-settings)). The gap is an unused `private` member, which
nothing refuses in a package that turns `noUnusedLocals` off.
A Convex backend turns them off, since its functions import generated files with unused names. The other options stay the
package's own, since they say what TypeScript reads and emits, not what it checks: `lib`,
`types`, `jsx`, `paths`, `include` and the rest. A folder that is a package of its own whose dependencies aren't installed,
a fixture or a template, isn't type-checked, so its `tsconfig.json` isn't read either.

- Its `include` and `exclude` use `${configDir}`, so they name the extending package's own `src`, `dist` and
  `node_modules`, never this package's. Every `.ts`, `.tsx`, `.mts` and `.cts` file under `src` is included, so the audit
  type-checks it and the build emits it, imported or not. Of two files that differ only in extension, such as `view.ts` and
  `view.tsx`, TypeScript reads the `.ts` one alone.
- **A package can include its tests and scripts too**, by naming their folders in an `include` of its own, which replaces the
  shared one. An editor then checks them as it does source. The audit checks them either way
  ([every TypeScript file is type-checked](#every-typescript-file-is-type-checked)). The build emits `src` alone whatever `include` says, so none of them
  ships. Source that imports a file from outside `src` fails the build, since the built package would lack it. A folder whose
  files need other options, such as browser code that needs `DOM`, gets a `tsconfig.json` of its own instead:

```json
{ "extends": "jive-abstract-library/tsconfig.json", "include": ["src", "test", "scripts"] }
```

- **A package with `.tsx` files sets its own `jsx`**, since only it knows its JSX runtime, and adds `DOM` to `lib` if it runs
  in a browser. Without `jsx`, TypeScript refuses the first tag. A published library uses `react-jsx`, which emits `.js`;
  `preserve` emits `.jsx` files that only a bundler can read:

```json
{
  "extends": "jive-abstract-library/tsconfig.json",
  "compilerOptions": { "lib": ["ESNext", "DOM"], "jsx": "react-jsx", "jsxImportSource": "react" }
}
```

- A package also type-checks the `.ts` source its dependencies ship, since `skipLibCheck` skips only `.d.ts` files.
  So a package passes these checks only once every dependency that ships source passes them too.
- **A package in a Bun workspace turns `preserveSymlinks` off.** Bun installs a workspace's dependencies as links into a
  store ([isolated installs](https://bun.com/docs/pm/isolated-installs)), and TypeScript finds what a dependency itself
  depends on only by following the link. Without this, `bun:test` has no types, and the audit fails saying so. A workspace
  installed with `linker = "hoisted"` doesn't need it:

```json
{ "extends": "jive-abstract-library/tsconfig.json", "compilerOptions": { "preserveSymlinks": false } }
```

- **A package that gets this library through another abstract extends that abstract's `tsconfig.json`**, not this one, which
  it can't reach in an isolated install ([for abstracts extending this one](#for-abstracts-extending-this-one)).
- **A path alias stays in the package's own `tsconfig.json`**, beside the `extends`. Bun resolves an extended file's
  `paths` from that file's folder and doesn't substitute `${configDir}` there, so an alias in the shared file would
  point into `node_modules/jive-abstract-library`:

```json
{ "extends": "jive-abstract-library/tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }
```

### Every TypeScript file is type-checked

The audit first runs `tsc -p tsconfig.json`, which reads the files the package's `tsconfig.json` includes and those they
import. **Then it type-checks every other TypeScript file git tracks, each with the options of the nearest `tsconfig.json`
above it.** So a type error in a test, a script or a folder that no config names fails the audit, with nothing to set up:

```text
Type-checking 5 TypeScript file(s) more with the options of tsconfig.json
Type-checking 17 TypeScript file(s) more with the options of design/tsconfig.json
2 TypeScript file(s) can't be type-checked, as the dependencies of test/fixture aren't installed
```

- **A folder that needs other options has a `tsconfig.json` of its own**, such as one with the DOM in `lib`. The name counts: a
  `tsconfig.dashboard.json` is only read by what names it.
- **Of its options, those about output are left out**, as `rootDir` and `composite`, since nothing is written.
- **Of `src/view.ts` and `src/view.tsx`, TypeScript itself reads only the first.** This checks both.
- **A package of its own whose dependencies aren't installed**, a fixture or a template, is only counted. No type check could say
  anything about it. Install its dependencies before the audit to have it checked.
- **A file that imports the package by its own name**, as an example of its use does, gets the package as the build
  left it in `dist`, by its `exports`. So such a file needs the build before the audit, as a pipeline has it, and the audit
  says so when there is none.
- **Declaration files** (`.d.ts`) are left out: with `skipLibCheck`, TypeScript checks none of them.

Including a folder in the package's `tsconfig.json` still helps an editor, and spares the second run.

## The shared lint and format settings

After the type check and the tests, the audit runs [`bun lint`](https://bun.com/docs/lint) and
[`bun fmt`](https://bun.com/docs/format), Bun's own linter and formatter, with the settings in this package's
[`bunfig.toml`](bunfig.toml), and between them six rules of its own that need types: `no-inferred-nullish`,
`no-nullable-object` and `maybe-prefix` for values that can be absent, and `no-floating-effect`, `yield-star` and
`return-yield-star` for Effects that never run. A package that declares `convex` gets two more, for its Convex queries
(below).

**A package turns this on by running the audit**, with no setting to add: its `jive:cicd:audit` script is
`jive-library cicd audit`, as [above](#a-package-built-with-it), and the lint comes with the version of
`jive-abstract-library` it installs. A package of another abstract gets it when that abstract's audit runs
[`runLibraryHook("audit")`](#for-abstracts-extending-this-one). Both tools run via `bun` on `PATH` (Bun 1.5.0 or later),
and the six rules on the TypeScript 7.1 this package installs, so a package's own version of TypeScript doesn't matter.
A new version of `jive-abstract-library` can bring new rules.

**`null` and `undefined` are banned**, in every written form. A value that may be absent is an Effect
[`Option`](https://effect.website/docs/data-types/option/):

| Instead of | Write |
| --- | --- |
| `null`, `undefined`, `void 0` | `Option.none()` |
| `string \| null`, `string \| undefined` | `Option.Option<string>` |
| `{ label?: string }`, `Partial<T>` | `{ label: Option.Option<string> }` |
| `(label?: string) => …` | `(maybeLabel: Option.Option<string>) => …`, or a default value |
| `user?.name` | `Option.map(maybeUser, (user) => user.name)` |
| `name ?? "none"` | `Option.getOrElse(maybeName, () => "none")` |
| `name === undefined` | `Option.isNone(maybeName)` |
| `ages.get("ann")!` | `Option.fromNullishOr(ages.get("ann"))`, then `Option.match` |
| `let resolve!: () => void` | a value where it is declared, such as `Promise.withResolvers()` |

Casts other than `as const` are banned too, since one can hide an `undefined`, and so are comments that hide a type
error, a lint finding or unformatted code. Bun's default rules are on, except `require-yield`, and `ban-ts-comment`, whose
work a stricter pattern does, and a warning fails the audit as an error does. Unused names are refused as TypeScript's `noUnusedLocals` and `noUnusedParameters` refuse them,
since the audit leaves those two to the lint: every unused parameter, not only those after the last one used, unless its name
starts with `_`. Two differences: a variable whose name starts with `_`, such as `const _draft = …`, isn't reported; and an
unused `private` member is refused only where `noUnusedLocals` is on, as the shared tsconfig has it. The lint finds an unused
`#private` member only: typescript-eslint's rule for `private` ones refuses every member a module reads through
`Effect.gen({ self: this }, …)`, as `self.member`, so it is left off.

**A value whose type includes either word is refused too**, though neither is written: `ages.get("ann")`, `names[0]`, what
a library returns. `no-inferred-nullish` finds these from the types, and the value becomes an `Option` where it is read:

```ts
const maybeAge = Option.fromUndefinedOr(ages.get("ann"));
```

A result nobody uses, such as that of `mkdirSync(path, { recursive: true })` on a line of its own, is not reported. A value
of type `any` hides what it can be, so reading a property of one, calling it, assigning it or passing it on is refused by
Bun's `no-unsafe-*` rules, whose messages say no more than that: decode it with Effect's `Schema` first, or declare its type
where it comes from. A test may assign and pass one, because `bun:test` types its matchers `any`.

**An object that holds properties under any name is refused when it is passed on whole** and those can be null or
undefined, as in `{ ...process.env }` or `{ env: process.env }`: no property is read there, so nothing else would find them.
An array that holds such an object and a function that returns one are refused too. `no-nullable-object` asks for an object
of only the ones that are set. For the environment that is `currentEnvironment()`,
which this package exports:

```ts
export const currentEnvironment = () => Record.getSomes(Record.map(process.env, Option.fromUndefinedOr));
```

A library's own options given back to it, as a `ts.CompilerOptions` copied into another, are not reported, and neither is
JSON, where `null` is data.

**A variable or parameter that holds an `Option` starts with `maybe`** (`maybeAge`), so a reader sees that it can be empty.
**No name says `Option` instead**: a variable is `maybeRepoAccess`, never `repoAccessOption`, and a function or method that
returns an `Option` is named for what it returns, `getRepoAccess`, never `getRepoAccessOption`. A function counts when it
returns one at once, or as the value of an `Effect`, the result of a generator or what a `Promise` gives. `maybe-prefix`
refuses any other name, and says the better one. It reads the types, so a name such as `optional` or `options`, or one of
what holds no `Option`, is never reported, and the word stays where what the `Option` holds is named for an option itself, as
in `maybeSelectedOption` for an `Option<MenuOption>`. It leaves properties alone, since a schema, a manifest or a flag can set theirs, and
a variable taken out of an object under the property's own name.

Five ways past these checks remain:

- a function that returns an `any` under a declared type;
- a function passed by name whose result can be `undefined` (`names.map(byName.get, byName)`);
- an object whose own named properties can be `undefined`, passed on whole. Reporting those would refuse right code, since
  libraries take and give such objects: `JSON.stringify({ ...publicKey, kid })` for a `JsonWebKey`, whose every property is
  optional, or `{ ...ts.sys, readFile }`;
- an object that holds them under any name, passed as an argument by itself (`Object.values(process.env)`), since that is also
  how one is converted, given a name (`const env = process.env`), since its properties are checked where they are read, or
  handed to a function that takes any type (`Effect.sync(() => process.env)`);
- plain JavaScript, which declares no types.

**An Effect that nothing runs is refused.** An Effect does nothing until it is run, and so does a generator whose steps are
Effects: what an `effective-modules` method or an `Effect.fn.Return` method returns. The type check says nothing when one is
made and dropped, so three rules find it, in `Effect.gen`, in `Effect.fn` and in a class's generator methods alike:

| Rule | Refuses | Write |
| --- | --- | --- |
| `no-floating-effect` | a statement whose value is an Effect, a Stream or such a generator, which nobody yields, returns or assigns: `store.save(key);`, `Effect.log("done");` | `yield* store.save(key);` |
| `yield-star` | `yield` without its star of an Effect or such a generator, which hands it back instead of running it: `const user = yield users.find(id);` | `const user = yield* users.find(id);` |
| `return-yield-star` | `yield*` of what can only fail, as a statement with code after it, which TypeScript takes to go on: `if (!found) { yield* Effect.fail("missing"); }` | `return yield* Effect.fail("missing");` |

A generator whose steps are other values, such as an iterator, is never reported, nor a value that is yielded for nothing
(`yield* Effect.forkScoped(job);`), nor a fiber or a promise that a statement starts (`Effect.runFork(program);`). The
rules go by the types, so an Effect under another name is found, and a function that only happens to be named like one is
not.

**Code is written the Effect way**, and these rules refuse the other ways:

| Refused | Write instead | Rule |
| --- | --- | --- |
| an import or `export … from` of `axios`, `node-fetch`, `got` or `undici`, or a path inside one | Effect's `HttpClient`, from `effect/http` | `no-restricted-imports` |
| the same of `zod`, `yup` or `io-ts` | Effect's `Schema` | `no-restricted-imports` |
| the same of `@prisma/client`, `drizzle-orm`, `typeorm` or `kysely` | `effect-qb` | `no-restricted-imports` |
| `console.log` and every other use of `console` | `Effect.log`, `Effect.logWarning` or `Effect.logError`, whose logger formats the line | `no-console` |
| `fetch(…)`, `globalThis.fetch(…)` | Effect's `HttpClient`, from `effect/http` | `no-restricted-globals` |
| a promise nobody awaits or returns | `await` it, or run the work as an Effect | `@typescript-eslint/no-floating-promises` |
| a promise used as a condition, spread, or passed where a callback returns nothing, as in `forEach(async …)` | `await` it first, or an Effect | `@typescript-eslint/no-misused-promises` |
| an interface method that returns `Effect.Effect<A, E, R>` | a generator its callers `yield*`, returning `Effect.fn.Return<A, E, R>`, or `EffectGen<A, E, R>` with `effective-modules` | `no-restricted-syntax` |
| a `switch` on a union that leaves a member to `default` or out | a `case` for every member, so adding a member finds every `switch` on it | `@typescript-eslint/switch-exhaustiveness-check` |
| in TypeScript, an extension on a relative import that doesn't need one, as in `./user.ts` or `./user.js` | `./user` | `import/extensions` |
| a schema named with `Struct`, `Encoded` or `Decoded` at the end, as in `UserStruct = Schema.Struct(…)` | the domain concept alone: `User` | `no-restricted-syntax` |

Three kinds of file are exempt from one rule each, by name: a test (`*.test.ts`, `*.spec.ts` and their JavaScript and
JSX forms) may call the fake server it started with `fetch`, and so may the code only tests use, in a folder named
`test` or `e2e` at any depth, which may also replace `fetch` so that no test reaches the network; a `.cjs` file, such as
a launcher that runs before Effect is loaded, may write with `console`; and `import/extensions` reads only TypeScript,
since plain JavaScript that Node.js runs needs every extension. TypeScript keeps the extension of a JSON file and of
`.cjs` and `.mjs` JavaScript, which it needs.

These get past those rules:

- `fetch` in code a package ships from a folder named `test` or `e2e`, which is for code only tests use;
- `require()` and `import()` of a library Effect replaces, which `no-restricted-imports` doesn't read;
- an interface property whose type is a function that returns an `Effect.Effect`, since a data interface holds such
  functions too, and `Effect` imported under another name;
- a schema built other than by a direct `Schema.<constructor>(…)` call, as in `Schema.Struct(…).pipe(…)`.

These rules for Effect code are left out, since each refuses right code that no setting here can tell apart:

- **`throw`**: a Convex function reports its errors by throwing `ConvexError`, and a test throws to fail.
- **`async` functions** (`oxc/no-async-await`) and **`new Promise`** (`promise/avoid-new`): Convex handlers are `async` by
  their API, and the one module that wraps a Promise API needs them; no file name marks that module.
- **`process.env`** (`n/no-process-env`) and **`Effect.runPromise` and the other exits** (`no-restricted-properties`): an
  entrypoint and the one module that reads the environment need them, and no file name marks those either.
- **ANSI colour escapes and `WARNING:` or `ERROR:` at the start of a string**: tests check for them in what a logger prints,
  and exempting tests would copy the whole list of text patterns, which holds the bans on comments that hide findings.
- **Schema names ending in `Schema`, `Fields` or `Object`**: `ConfigSchema` names a schema as plainly as `Config` does,
  and a task's fields or a JSON object is the domain concept itself.
- **`@typescript-eslint/strict-boolean-expressions`**: it refuses every `if (items.length)`, which is right code.

**A package whose `package.json` declares `convex`, in any of its dependencies, gets two rules for its Convex queries**, whatever
abstract it is built with, so a package of Convex functions needs no line of its own in its audit script:

- `no-convex-full-table-scan` refuses a query that reads a whole table: `db.query(...)` read without `.withIndex(...)` or
  `.withSearchIndex(...)`, `.fullTableScan()`, a query passed or returned where a `Query`, an `OrderedQuery` or an
  `AsyncIterable` is expected before it has an index, and `.filter(...)` over `by_creation_time` or `by_id` with no range;
- `no-convex-unbounded-read` refuses `.collect()` and `for await (… of query)` over a query, indexed or not: read a page with
  `.take(n)` or `.paginate(...)`, or one document with `.first()` or `.unique()`.

They know a query by the types Convex declares (`QueryInitializer`, `Query`, `OrderedQuery`), so the `.collect()` of an Effect
stream or any other `for await` is never reported. They run on the TypeScript 7.1 program the type-aware rules build, so they
read each TypeScript file with the options of the nearest `tsconfig.json` and leave out what those leave out, such as a
fixture whose dependencies aren't installed. What Convex generates is left out too, and so are test files
(`*.test.*`, `*.spec.*`), since a test reads a whole table of its own test database on purpose. An organization's Convex
code, which its build generates, is checked by jive-abstract-organization's own audit.

**When a check fails**, the others still run, so one audit reports everything. Each finding shows the line, what is
wrong, for a banned form what to write instead, the rule, and the place:

```text
Running bun lint
1 | const ages = new Map([["ann", 41]]);
2 | export const youngest = null;
                            ^
error: null is banned: use Option.none(), or Option.fromNullishOr(value) on a value a library returns.  no-restricted-syntax
    at src/ages.ts:2:25

Running type-aware rules
3 | export const listed = [ages.get('ann')];
                           ^
error: This can be undefined: pass it to Option.fromUndefinedOr right here.  no-inferred-nullish
    at src/ages.ts:3:24

Running bun fmt
src/ages.ts
The change bun fmt wants, as a patch: save it from the next line on as a file, and run git apply <file> in the package's folder
diff --git a/src/ages.ts b/src/ages.ts
index e7f59f1..805c76e 100644
--- a/src/ages.ts
+++ b/src/ages.ts
@@ -1,3 +1,3 @@
 const ages = new Map([["ann", 41]]);
 export const youngest = null;
-export const listed = [ages.get('ann')];
+export const listed = [ages.get("ann")];
✗ bun lint failed: fix each finding above: it names the file, the line, the rule and what is wrong, and for a banned form what to use instead. For a no-unsafe rule, the value is any: decode it with Effect's Schema, or declare its type where it comes from. Where the type can't be resolved, nothing declares it: install the package that does, or add its library, such as DOM, to lib in tsconfig.json
    Lint again, without the rest of the audit: node_modules/jive-abstract-library/bin/jive-library lint
✗ type-aware rules failed: fix each finding above: it names the file, the line, the rule and what to use instead
    Lint again, without the rest of the audit: node_modules/jive-abstract-library/bin/jive-library lint
✗ bun fmt failed: the files listed above aren't formatted: apply the patch above, or format them with:
    bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig
```

Under GitHub Actions, the findings of `bun lint` and the type-aware rules are also annotations on their lines.

**A file that isn't formatted is fixed from the log alone**: the audit prints the change `bun fmt` wants as a patch. Save it, from
the line after the one that introduces it, as a file, and run `git apply <file>` in the package's folder. Its paths start from
the top of the repository, where `git apply` reads them, so it fits a package that is a folder of its repository too. The
audit formats copies of the files in a temporary folder, removed when the check ends or is interrupted, and never changes a file of the
package. The patch is printed whole, however long, since one cut short no longer applies and a package fixed part by part
would take a run for each part. When `bun fmt` can't finish, as on a file that isn't valid code, the audit says so and
prints no patch.

**What is checked** is every JavaScript and TypeScript file a person writes, in any folder: source, tests, scripts,
templates and fixtures. Files a tool writes are left out in one of two ways: the package's `.gitignore` lists them, as
it does `dist` or a fixture's built site, or `bunfig.toml` here names them, as it does the files Convex generates.
The six type-aware rules check each TypeScript file with the options of the nearest `tsconfig.json`, whether or not its
`include` lists the file, and always with `strictNullChecks` and `noUncheckedIndexedAccess` on.

**Script code lives in files the lint reads.** A page file git tracks (`.astro`, `.vue`, `.svelte`, `.mdx`, `.html` or
`.htm`, this package's list) can hold JavaScript or TypeScript that `bun lint` doesn't read. So in one, a `<script>`
element, an Astro page's frontmatter and an MDX file's imports and exports may hold only imports, and an Astro frontmatter
also `const { … } = Astro.props;`. The audit refuses anything more, naming the page and the line, and the code moves into a
`.ts` file that the page imports, where every check here reads it:

```astro
---
import { EXAMPLES } from "../data/examples";
const { title } = Astro.props;
---
<h2>{title}</h2>
<script>
  import "./showcase";
</script>
```

A `<script>` of data, such as `type="application/ld+json"` or an import map, is not code. The expressions in a page's
markup, as `{title}` above, are not read either.

A folder with a `package.json` of its own, such as a fixture or a template, may have dependencies nobody installed, and
then nothing is known of their types. The rules that need types leave out two kinds of files there, and the audit names the
folder and what is missing:

- those that import such a dependency, or a file that isn't there;
- those whose own `tsconfig.json` extends such a dependency, since TypeScript then reads them with other settings. The folder's
  `package.json` has to declare it. A path it extends that isn't there is a mistake, and fails the audit.

Install the folder's dependencies before the audit to have those files checked too. Everything else still applies to them. A
`package.json` can't hide a package's own source: a file that can run has all it imports, and what the package's own
`tsconfig.json` reads is never left out for its settings. The audit fails, naming the file, on one there that isn't valid code.

Two more cases leave files out of the rules that need types, and the audit says so. Plain JavaScript in a package with no
`tsconfig.json` is one, since nothing says what types it can use; TypeScript in such a package still fails the type check and
those rules. The other is a package whose dependencies have no types until it turns `preserveSymlinks` off
([the shared tsconfig](#the-shared-tsconfig)): the type check fails naming that, and the findings it would cause are left out.

**To lint a package while you work**, run this in its folder, with files or folders after it to lint only those:

```sh
node_modules/jive-abstract-library/bin/jive-library lint
```

It runs `bun lint`, the six type-aware rules and, for a package that declares `convex`, the Convex query rules, with the audit's
own code, so it finds what the audit's lint finds. The audit lints
after the build and the tests, so if those write files that change a type, run them first. `--fix` first writes the fixes `bun lint`
knows. No other flag of `bun lint` is taken, since some of them leave out rules.
**Don't use `bun lint` itself for this, even with the settings here:** it can't run the six type-aware rules or the Convex query rules, and doesn't say that
it left them out.

**To format a package**, run this in its folder. The audit prints the command when a file needs it:

```sh
bun --config=node_modules/jive-abstract-library/bunfig.toml fmt --no-script --no-config --no-editorconfig
```

Lines are up to 160 characters, and the rest of the layout is Bun's default (2 spaces, double quotes, semicolons).

**Formatting changes a file's layout and leaves its strings alone, with three exceptions.** By default, Bun also formats the
GraphQL, CSS, HTML and Markdown inside template literals, which changes the strings the program reads. The settings here turn
that off. A key keeps the quotes it was written with, and imports, class names and comments keep their order and text. The
exceptions have no setting that stops them:

- **Spaces in JSX text**: `<Text>a  b</Text>` becomes `<Text>a b</Text>`. The lint refuses such text, so that it is noticed
  before it changes. Write `<Text>{"a  b"}</Text>` to keep both spaces.
- **The table of a `` test.each`…` ``**: its columns are aligned. The test runner gets the same rows.
- **A line break inside a JSX attribute's quotes**, in a file with Windows line endings: it becomes `\n`, as every line
  ending does.

**A repository holds one package.** The audit refuses each `package.json` git tracks below the package's root, naming it:
give that package a repository of its own, or make its code a module of this one. Three kinds may stay, by where they are,
which a package can't change:

- an abstract's template, at `src/template/`, and that template's own template, at `src/template/src/template/`;
- a test fixture: a package in a folder named `fixture` or `fixtures`, or below one;
- a GitHub Action of the repository's own pipeline, directly in a folder under `.github/actions/`: GitHub runs an action from
  the folder its `action.yml` is in, so one that installs dependencies needs its `package.json` there, and it is never
  published.

A `package.json` git doesn't track, such as one a build or a test writes, is left alone. Since the rule goes by folder names,
it lets through a second package someone puts in a folder named `fixtures`, or at `src/template/` of a package that is no
abstract. `jive-library lint` doesn't check this; the audit does.

**A package can't change these settings.** The audit fails, naming what to delete beside what the checks find, on:

- an ESLint, oxlint, Prettier or oxfmt settings, ignore or suppressions file, and an ESLint one in a folder above the
  package, which Bun reads as well;
- `eslintConfig`, `eslintIgnore` or `prettier` in `package.json`, or a `patchedDependencies` entry for this package;
- a `[lint]`, `[fmt]` or `[format]` section in the package's own `bunfig.toml` (its other sections are fine), unless the
  whole file is a copy of this package's;
- a code file git tracks that `bun lint` would skip: one `.gitignore` lists, one in a `node_modules` folder, or one
  named `.min.js`.

An `.editorconfig` and scripts named `lint` or `fmt` may stay: the audit doesn't use them.

## For abstracts extending this one

Every other abstract builds its CLI from this package's exports in [`src/index.ts`](src/index.ts) (also re-exported by
`jive-abstract-abstraction` so concrete abstracts inherit down `jive-abstract-library` -> `jive-abstract-abstraction` ->
`jive-abstract-*` -> implementations) rather than restating them: `Cli` (the command tree, its help and Tab completion),
`makeCicdCommandFactory` (the hooks' input reading, output printing, and exit codes, with automatic CI telemetry
temporarily commented out pending `jive-sh/jive-abstract-organization#59`, including
`makeBuildPlanCommand` and `makeUnifiedDeployPlanCommand`), the build with an abstract's own step before the local
install (`defineBuildCommand`, `DefineBuildCommandInput`, `FinishBaseInput`), the extensible audit phase runner
(`defineAuditCommand`, `runAuditSuite`, `resolveAuditContext`, `AuditContext`, `AuditPhase`, `AuditPhaseTrigger`, `AuditLintExtension`,
`AuditBuildTargetMode`, `BaseAuditMode`, `verifyPlatformArtifact`), shared plan schemas (`RunsOn`, `PlanOrdering`,
`BuildPlanTask`, `BuildPlan`, `UnifiedDeployPlanTask`, `UnifiedDeployPlan`, and legacy `DeployPlan`),
`makeJivePackageJsonSchema` (the fields every Jive package has, plus the abstract's own block, including exact
`"$schema": "./package.schema.json"` validation), manifest & editor schema helpers (`renderPackageSchema`,
`writePackageSchema`, `verifyPackageSchema`, `buildPackageManifest`, `auditPackageManifest`, `loadPackageJson`,
`loadPackageJsonIn`, `PACKAGE_SCHEMA_FILE`, `PACKAGE_SCHEMA_REF`, `DELEGATED_AUDIT_ENV`, `isPlatformTarget`),
`OSPlatform` (running processes, and reading the environment and the machine), `Git`, `PipelineHistory`, `TestSelector`,
`ChangeImpact`, `AffectedFiles`, `LocalBaseCommit`, `AUDIT_FULL_ENV`, `AUDIT_BASE_ENV`, `isFullAuditRequested`,
`findChangedFiles`, `diffPackageJson`, and `diffBunLock` (shared change detection, structural manifest/lockfile diffing,
and dependency-graph selection for custom test suites and lint extensions), `discoverLibrarySchema` and
`resolveCopyEntries` (the `library` block narrowed to a package's files, and the build's check of `copy`, each taking
the paths the abstract's own build writes), `readOptionalPipelineContext` (the pipeline run a hook is part of, or none by
hand), the release helpers (`releaseVersion`, `releaseDistTag`, `planNpmRelease`, `publishPackage`), and the Convex query
rules with the way the audit prints a finding (`findConvexScanProblems`, `printFinding`, `Finding`), for an abstract whose
Convex code is generated, which the audit's lint never reads.

`previewBranchTag(branch)` is the npm tag of a git branch's preview, by which two abstracts agree without knowing each other:
the one that publishes a branch's preview package sets it, and the one that builds a preview on a branch of the same name
finds that package by it. For `feature/New Login` it is `preview-branch-feature-new-login-` and 8 hex digits: the name in
lowercase, with each run of characters other than letters, digits and hyphens as one hyphen, cut to 60 characters, then the start
of the exact name's SHA-256. npm takes it for any branch name. Two branches share a tag only when they read alike and their
hashes start with the same 8 digits, 1 in 4 billion for such a pair; the last one published then holds it.
`branchPreviewIdentifier(branch)` is the same without `preview-`, for naming a branch's own deployment.
`PREVIEW_BRANCH_TAG_PREFIX` is what an abstract that sets the tag refuses at the start of an environment's name, since an
environment's name is its tag. `publishPackage` doesn't set the branch's tag.

Every abstract calls `buildPackageManifest` in its `build` hook (writing `package.schema.json`, setting
`"$schema": "./package.schema.json"`, and validating `package.json` plus any cross-field rules; `defineBuildCommand` calls it
with its `maybeManifest`) and builds its `audit`
hook with `defineAuditCommand` (inheriting manifest validation, `--all` / `JIVE_AUDIT_FULL=1`, target dispatch, shared
`AuditContext` with `changedFiles`, `affectedFiles`, `isFullAudit`, `selectAffected`, `withScratchDir`, and
`withCiStepTiming`, plus declarative `lintExtensions` and `phases` gated by `AuditPhaseTrigger`; automatic CI telemetry
is temporarily commented out pending `jive-sh/jive-abstract-organization#59`). `runLibraryHook("audit")`
and `runLibraryHookWithEnv` remain exported for abstracts delegating core checks to their installed `jive-library` CLI.

**An abstract that adds files to the base package builds its `build` hook with `defineBuildCommand`**, so the copy the
build installs on the machine is the one it publishes. Its `finishBase` step is given the absolute path of `dist/base/`
and runs on every build that writes it: after the compile, and before this package decides whether to install locally,
the `base` leg that skips the install because the machine's platform folder is missing included. It never runs on a
platform leg, and when it fails the build fails with nothing installed. The target, the platform legs and whether to
install stay this package's: `jive-library cicd build` is the same function with a step that does nothing.

Its `maybeManifest` is the one `defineAuditCommand` takes, so the abstract defines its manifest once and hands it to
both. Every leg, a platform leg included, checks `package.json` against it and runs its `validate` before the compile.
A leg that writes `dist/base/` also writes its schema to `package.schema.json` before the check, and again after the
local install, and leaves it there when the build fails, so the audit's check of that file passes after any build.
`jive-library cicd build` passes this package's own manifest, the one its audit checks.

```ts
const manifest = {
  schema: PackageJsonSchema,
  maybeJsonSchema: Option.some(genPackageJsonSchema),
  validate: (packageJson: PackageJson) => checkCopy(packageJson),
};

export const build = defineBuildCommand({
  abstraction: PACKAGE_NAME,
  description: "jive-abstract-library's build, with the template written into dist/base/ before the local install",
  layer: BunFileSystem.layer,
  maybeManifest: Option.some(manifest),
  finishBase: ({ basePackageDir }) => writeTemplate(basePackageDir),
});
```

**These exports follow the rules above.** What may be absent is an `Option`, and every field of an input is
required, so a call says what it leaves out. `spawnProcess` has the one input with defaults, which a call
spreads before the settings that differ:

```ts
const { exitCode, stdout } = yield* osPlatform.spawnProcess({
  ...SPAWN_PROCESS_DEFAULTS, // this process's folder and environment, no input, output captured, no time limit
  command: "git",
  args: ["status", "--porcelain"],
  maybeCwd: Option.some(packageDir),
});
```

An abstract whose hook does what this package's does, alone or among other steps, runs it with `runLibraryHook(hook)`,
where `hook` is one of the six names above. An audit that also checks the abstract's own output:

```ts
export const audit = makeCicdCommand("audit", "jive-abstract-library's audit, then check the built site", function* () {
  yield* runLibraryHook("audit");
  yield* checkSite();
});
```

It runs the `jive-library` of the `jive-abstract-library` the abstract depends on, in the package's folder, with the calling
hook's environment, input and output, and fails when that hook fails. It finds it as Node.js finds a package from the
abstract's own folder, so the abstract has `jive-abstract-library` in its `dependencies`, and a package that uses the
abstract needs neither it nor TypeScript of its own.

**An abstract publishes a `tsconfig.json` of its own for its packages to extend.** In a workspace that Bun installs the
isolated way, a package can reach only what it depends on itself, so `"extends": "jive-abstract-library/tsconfig.json"` fails
with TS6053 in a package that gets this library through the abstract. The abstract's file extends this one, and can add what
every package of its kind needs:

```json
{ "extends": "jive-abstract-library/tsconfig.json" }
```

It can't turn a check of this one off, but for `noUnusedLocals` and `noUnusedParameters`: the audit would refuse the
`tsconfig.json` of every package that extends it ([the shared tsconfig](#the-shared-tsconfig)).

The abstract lists it in `jive.library.copy`, so that it ships and `exports` names it, and its template's `tsconfig.json` is
`{ "extends": "jive-abstract-<kind>/tsconfig.json" }`. This is the abstract's own root `tsconfig.json` when that says nothing
about the abstract alone. One with a `paths` or an `exclude` for the abstract's own source would hand those to every package, so
the abstract then publishes another file, such as `tsconfig.package.json`.

## Developing

```sh
bun install
bun run jive:cicd:audit   # type check, tests, lint and format check
bun run jive:cicd:build   # dist/base and the platform packages, the template step, then a local install
```

This package builds itself from source. Its build's `finishBase` step, on targets that build `dist/base/` and only when the
package being built is this one, runs `jive-abstract-abstraction`'s `buildTemplate` helper to turn `src/template/` into the
template `jive create library` renders, then puts the version of this package's own `package.json` in it, in place of the
sample's `workspace:*`: the local install has the template as the published package does. Its audit then runs
`bun src/internal/commands/maintainer/main.ts compiled-binary-tests`, the tests of the compiled binary, of installs
and of shell completion on each leg; `bun run platform-download-times` prints how long each platform package of every
release took to download. Neither is a command of the `jive-library` every package installs.

The audit lints and formats this package with the `bun` that runs it, which must be 1.5.0 or later. `bun fmt` typed in its
folder uses the same settings, since `bunfig.toml` is its own. To lint it, run `bun src/entrypoints/jive-library.ts lint`: `bun lint`
has the settings too, but not the six type-aware rules or the Convex query rules.

Run tests and builds on a person's machine with `HOME` set to a scratch folder inside the package (`.scratch/` is
gitignored): a build's local install sets up Tab completion in the home folder's shell files.
