import { libraryModules } from "../modules";

/**
 * Running host processes and reading facts about the host, for a package's own modules to depend on
 * (`implementing(x).uses(OSPlatform)`, then `this.dependencies.OSPlatform`). Provide `OSPlatformImpl.Layer`.
 */
export const OSPlatform = libraryModules.OSPlatform;
export { OSPlatformImpl } from "../modules/os-platform/impl";
export {
  SPAWN_PROCESS_DEFAULTS,
  type IOSPlatform,
  type ProcessResult,
  type ProcessStdio,
  type SpawnProcessInput,
  type SpawnProcessSettings,
} from "../modules/os-platform/interface";
