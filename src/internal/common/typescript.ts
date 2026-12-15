import { resolve } from "node:path";

/**
 * The TypeScript compiler the package itself installs (`typescript` is a peer dependency), which the build emits with and
 * the audit type-checks with, so both report what the package's own `tsc` reports.
 */
export const typeScriptCompilerPath = (input: { readonly rootDir: string; readonly os: string }): string =>
  resolve(input.rootDir, "node_modules", ".bin", input.os === "win32" ? "tsc.cmd" : "tsc");
