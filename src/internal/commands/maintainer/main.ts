/**
 * The commands for jive-abstract-library's own repository, which only its package.json's scripts start, from source:
 * `bun src/internal/commands/maintainer/main.ts <command>`. They are no part of the `jive-library` every package installs,
 * nor an entrypoint the build publishes, since the tests of this library's binary and its download times are of no use
 * to another package.
 */
import { Effect, Runtime, pipe } from "effect";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { version } from "../../../../package.json";
import { make, run } from "../../public/cli";
import { compiledBinaryTests } from "./compiled-binary-tests";
import { platformDownloadTimes } from "./platform-download-times";

const maintainer = make("maintainer", {
  "compiled-binary-tests": compiledBinaryTests,
  "platform-download-times": platformDownloadTimes,
});

BunRuntime.runMain(pipe(run(maintainer, { version }), Effect.provide(BunServices.layer)), {
  // Exit as soon as the command is done, whatever it leaves open, as jive-library does.
  teardown: (exit, onExit) =>
    Runtime.defaultTeardown(exit, (code) => {
      onExit(code);
      process.exit(code);
    }),
});
