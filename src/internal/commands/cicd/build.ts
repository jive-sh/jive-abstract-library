import { Effect, Layer, Option } from "effect";
import { name as PACKAGE_NAME } from "../../../../package.json";
import { defineBuildCommand } from "../../public/build";
import { libraryManifest } from "./library-manifest";

export const build = defineBuildCommand({
  abstraction: PACKAGE_NAME,
  description: "check package.json, build the package folders under dist/, write package.schema.json, and install the result locally",
  layer: Layer.empty,
  maybeManifest: Option.some(libraryManifest),
  finishBase: () => Effect.void,
});
