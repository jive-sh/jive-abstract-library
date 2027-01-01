import { Effect, Layer, Logger, type Option, Schema, pipe } from "effect";
import { effunct, type EffectGen } from "effective-modules";
import { name as PACKAGE_NAME } from "../../../package.json";
import { CliError } from "../public/cli/run";
import { command, type Command, type NoFlags } from "../public/cli/tree";
import { UNKNOWN_ABSTRACTION } from "../public/ci-telemetry";
// import { withCiCommandTelemetry } from "../public/ci-telemetry";
import { BuildPlan } from "../public/build-plan";
import { DeployPlan, UnifiedDeployPlan } from "../public/deploy-plan";
import type { LibraryModules } from "../modules";
// import { environmentVariable } from "./environment";
import { layerLive } from "./layer";
import { stderrLogger } from "./logger";
// import { DEPLOY_ENVIRONMENT_ENV_VAR_NAME } from "./pipeline-context";
import { readDeployEnvironment, readOptionalPipelineContext, readPipelineContext, type PipelineContext } from "./pipeline-context";

type CicdAction<R> = () => EffectGen<void, string, R>;
type PipelineAction<R> = (context: PipelineContext) => EffectGen<void, string, R>;
type BuildPlanAction<R> = (maybeContext: Option.Option<PipelineContext>) => EffectGen<BuildPlan, string, R>;
type DeployInput = { environment: string; context: PipelineContext };
type DeployAction<R> = (input: DeployInput) => EffectGen<void, string, R>;
type DeployPlanAction<R> = (input: DeployInput) => EffectGen<DeployPlan, string, R>;
type UnifiedDeployPlanAction<R> = (context: PipelineContext) => EffectGen<UnifiedDeployPlan, string, R>;

/** A hook as a `Cli` command: it takes no flags, and fails with `CliError` once it has printed why. */
export type CicdCommand = Command<NoFlags, CliError, never>;

/** Configuration for an abstract's `cicd` command factory. */
export interface CicdCommandFactoryOptions {
  /** Exact package name of the abstract owning these hooks (for example `"jive-abstract-library"`), used on CI telemetry metrics. */
  readonly abstraction: string;
}

const DEFAULT_CICD_COMMAND_FACTORY_OPTIONS: CicdCommandFactoryOptions = {
  abstraction: UNKNOWN_ABSTRACTION,
};

/**
 * Wires the `cicd` subcommands of one abstract's CLI. Every abstract's hooks read the same pipeline inputs
 * and must map a typed failure onto a nonzero exit the same way, so that wiring is shared and only the
 * module graph a hook runs against differs.
 */
export interface CicdCommandFactory<R> {
  /** A `cicd` subcommand that takes no input from the pipeline (`get-config`, `build`, `audit`). */
  readonly makeCicdCommand: (name: string, description: string, action: CicdAction<R>) => CicdCommand;
  /** The `build-plan` hook: reads optional `JIVE_PIPELINE_CONTEXT`, validates the returned `BuildPlan`, and prints it as JSON on stdout. */
  readonly makeBuildPlanCommand: (name: string, description: string, action: BuildPlanAction<R>) => CicdCommand;
  /** A `cicd` subcommand given the run's pipeline context but no deploy target (`upload-artifacts`). */
  readonly makePipelineCommand: (name: string, description: string, action: PipelineAction<R>) => CicdCommand;
  /** A deploy hook, which additionally receives the environment it is acting on (`deploy`). */
  readonly makeDeployCommand: (name: string, description: string, action: DeployAction<R>) => CicdCommand;
  /**
   * The legacy per-environment `deploy-plan` hook: given the same input as `deploy`, its action decides whether
   * there is anything to deploy to that environment, and the command prints that decision as the JSON the pipeline validates.
   */
  readonly makeDeployPlanCommand: (name: string, description: string, action: DeployPlanAction<R>) => CicdCommand;
  /**
   * The unified `deploy-plan` hook: receives `JIVE_PIPELINE_CONTEXT`, validates the returned `UnifiedDeployPlan`,
   * and prints it as JSON on stdout.
   */
  readonly makeUnifiedDeployPlanCommand: (name: string, description: string, action: UnifiedDeployPlanAction<R>) => CicdCommand;
}

/**
 * Runs a command's program with `layer` provided, logging to stderr. On failure it prints `✗ <message>` and fails with
 * `CliError` (exit code 1).
 */
export function runWithLayer<R, E>(layer: Layer.Layer<R, E, never>, program: () => EffectGen<void, string, R>): Effect.Effect<void, CliError> {
  return pipe(
    effunct(program)(),
    Effect.provide(layer),
    Effect.provide(Logger.layer([stderrLogger])),
    // The program's own message, or the layer failing to build.
    Effect.catch((failure: unknown) =>
      Effect.andThen(
        Effect.sync(() => process.stderr.write(`✗ ${String(failure)}\n`)),
        Effect.fail(new CliError({ message: String(failure), exitCode: 1 })),
      ),
    ),
  );
}

/**
 * Builds an abstract's hook commands against its own module graph. Each command runs its action with `runWithLayer`
 * (automatic CI command telemetry tagged with `_options.abstraction` remains commented out until the re-enablement
 * checklist in `jive-sh/jive-abstract-library#27` completes after `jive-sh/jive-abstract-organization#64`; once
 * re-enabled, `withCiCommandTelemetry` spools samples locally per job per `jive-sh/jive-abstract-organization#59`
 * for a single end-of-job flush): two hooks' stdout is parsed by the pipeline, so all of them log to stderr,
 * and a failing hook fails its pipeline step.
 */
export function makeCicdCommandFactory<R, E>(
  layer: Layer.Layer<R, E, never>,
  _options: CicdCommandFactoryOptions = DEFAULT_CICD_COMMAND_FACTORY_OPTIONS,
): CicdCommandFactory<R> {
  function hookCommand(_name: string, description: string, program: () => EffectGen<void, string, R>): CicdCommand {
    const hook = runWithLayer(layer, program);
    return command({
      description,
      flags: {},
      *run(): Effect.fn.Return<void, CliError> {
        // Kept disabled until jive-sh/jive-abstract-library#27 re-enablement after jive-sh/jive-abstract-organization#64 lands
        // (withCiCommandTelemetry now spools per-job JSONL for a single end-of-job flush per jive-sh/jive-abstract-organization#59).
        // yield* withCiCommandTelemetry(
        //   {
        //     abstraction: _options.abstraction,
        //     command: _name,
        //     maybeEnvironment: environmentVariable(DEPLOY_ENVIRONMENT_ENV_VAR_NAME),
        //   },
        //   hook,
        // );
        yield* hook;
      },
    });
  }

  return {
    makeCicdCommand: (name, description, action) => hookCommand(name, description, action),
    makeBuildPlanCommand: (name, description, action) => {
      function* program(): EffectGen<void, string, R> {
        const plan = yield* action(yield* readOptionalPipelineContext(name));
        const encoded = yield* pipe(
          Schema.encodeUnknownEffect(BuildPlan, { onExcessProperty: "error" })(plan),
          Effect.mapError((e) => `${name} produced an invalid build plan: ${e.message}`),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
      }
      return hookCommand(name, description, program);
    },
    makePipelineCommand: (name, description, action) => {
      function* program(): EffectGen<void, string, R> {
        yield* action(yield* readPipelineContext(name));
      }
      return hookCommand(name, description, program);
    },
    makeDeployCommand: (name, description, action) => {
      function* program(): EffectGen<void, string, R> {
        yield* action({
          environment: yield* readDeployEnvironment(name),
          context: yield* readPipelineContext(name),
        });
      }
      return hookCommand(name, description, program);
    },
    makeDeployPlanCommand: (name, description, action) => {
      function* program(): EffectGen<void, string, R> {
        const plan = yield* action({
          environment: yield* readDeployEnvironment(name),
          context: yield* readPipelineContext(name),
        });
        const encoded = yield* pipe(
          Schema.encodeUnknownEffect(DeployPlan)(plan),
          Effect.mapError((e) => `${name} produced an invalid plan: ${e.message}`),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
      }
      return hookCommand(name, description, program);
    },
    makeUnifiedDeployPlanCommand: (name, description, action) => {
      function* program(): EffectGen<void, string, R> {
        const plan = yield* action(yield* readPipelineContext(name));
        const encoded = yield* pipe(
          Schema.encodeUnknownEffect(UnifiedDeployPlan, { onExcessProperty: "error" })(plan),
          Effect.mapError((e) => `${name} produced an invalid unified deploy plan: ${e.message}`),
        );
        process.stdout.write(`${JSON.stringify(encoded)}\n`);
      }
      return hookCommand(name, description, program);
    },
  };
}

export const {
  makeCicdCommand,
  makeBuildPlanCommand,
  makePipelineCommand,
  makeDeployCommand,
  makeDeployPlanCommand,
  makeUnifiedDeployPlanCommand,
}: CicdCommandFactory<LibraryModules> = makeCicdCommandFactory(layerLive, { abstraction: PACKAGE_NAME });
