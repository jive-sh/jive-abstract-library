import { BunFileSystem } from "@effect/platform-bun";
import { Effect, Option } from "effect";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { defineBuildCommand } from "../../public/build";
import { libraryManifest } from "./library-manifest";
import { finishLibraryBase } from "./library-template";

export const build = defineBuildCommand({
  abstraction: PACKAGE_NAME,
  description: "check package.json, build the package folders under dist/, write package.schema.json, and install the result locally",
  layer: BunFileSystem.layer,
  maybeManifest: Option.some(libraryManifest),
  finishBase: (input) => Effect.gen(() => finishLibraryBase(input)),
});
