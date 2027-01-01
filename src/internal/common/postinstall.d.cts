/** The client uses the same registrar that the builder also embeds as text for the package manager. */
declare const installer: {
  ensureDaemon(input: { readonly packageDir: string; readonly packageName: string; readonly daemonName: string }): boolean;
};
export = installer;
