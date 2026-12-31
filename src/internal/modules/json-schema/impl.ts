import { Effect, FileSystem, type Schema, pipe } from "effect";
import { implementing, type EffectGen } from "effective-modules";
import { renderPackageSchema, writePackageSchema } from "../../public/package-schema";
import { libraryModules } from "../index";
import type { IJsonSchema } from "./interface";

export class JsonSchemaImpl extends implementing(libraryModules.JsonSchema).uses(FileSystem.FileSystem) implements IJsonSchema {
  *render(schema: Schema.Top): EffectGen<string> {
    return yield* Effect.sync(() => renderPackageSchema(schema));
  }

  *writePackageSchema(rootDir: string, schema: Schema.Top): EffectGen<boolean, string> {
    return yield* pipe(writePackageSchema({ rootDir, schema }), Effect.provideService(FileSystem.FileSystem, this.getDependency(FileSystem.FileSystem)));
  }
}
