/** The client uses the same registrar that the builder also embeds as text for the package manager. */
declare const installer: {
  canRemoveRegistration(record: import("../modules/daemon/interface").DaemonRegistration, platform: string, home: string): boolean;
  windowsShimIds(entries: ReadonlyArray<string>): ReadonlyArray<string>;
  ensureDaemon(input: { readonly packageDir: string; readonly packageName: string; readonly daemonName: string }): boolean;
};
export = installer;
