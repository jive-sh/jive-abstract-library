"use strict";
/**
 * Type-checks the files it is given with the options of a tsconfig.json, whether or not that config includes them, and prints
 * what is wrong as `tsc` does.
 *
 * The audit runs this text as `node -e <text> <what to check, as JSON>`: the folder of the package's TypeScript, the
 * tsconfig.json, the files, and the package's own name with the folder its build left it in, each in a list that is empty when
 * there is none. TypeScript reads the package's own config, so whatever that says or extends holds, and no other config is
 * written anywhere. It exits 2 on a type error, as tsc does, and 3 when a file also needs the package built.
 */
const { join } = require("path");

const { typeScriptDir, tsconfig, files, own } = JSON.parse(process.argv[1]);
const ts = require(typeScriptDir);

const formatHost = {
  getCurrentDirectory: ts.sys.getCurrentDirectory,
  getCanonicalFileName: (file) => (ts.sys.useCaseSensitiveFileNames ? file : file.toLowerCase()),
  getNewLine: () => ts.sys.newLine,
};
/** Prints what is wrong as tsc does, and exits as tsc does when something is. */
const report = (diagnostics) => {
  if (diagnostics.length === 0) return;
  ts.sys.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, formatHost));
  if (diagnostics.some(({ category }) => category === ts.DiagnosticCategory.Error)) process.exitCode = 2;
};

/** Whether a file imports the package by its own name, and no build left it anywhere. */
let needsBuild = false;

/** The config includes no file: it is asked for its options alone. */
const NO_INPUTS = 18003;
/** What a config says of the output and of the files it lists, which would refuse a file it doesn't include. */
const OF_OUTPUT = [
  "composite",
  "incremental",
  "tsBuildInfoFile",
  "rootDir",
  "outDir",
  "outFile",
  "declaration",
  "declarationDir",
  "declarationMap",
  "emitDeclarationOnly",
];

/**
 * A host that finds the package's own name where the build left the package, as in a project that installed it: an example of
 * how to use the package imports it so. From a file inside the built package, its name leads to what its "exports" say.
 */
function hostWithOwnPackage(options) {
  const host = ts.createCompilerHost(options);
  const namedBy = (specifier) => own.filter(({ name }) => specifier === name || specifier.startsWith(`${name}/`));
  const cache = ts.createModuleResolutionCache(host.getCurrentDirectory(), host.getCanonicalFileName, options);
  const resolveFrom = (name, containingFile, redirected, literal, source) =>
    ts.resolveModuleName(name, containingFile, options, host, cache, redirected, ts.getModeForUsageLocation(source, literal, options));
  return {
    ...host,
    resolveModuleNameLiterals: (literals, containingFile, redirected, _options, source) =>
      literals.map((literal) => {
        const found = resolveFrom(literal.text, containingFile, redirected, literal, source);
        if (found.resolvedModule) return found;
        const named = namedBy(literal.text);
        if (named.some(({ folders }) => folders.length === 0)) needsBuild = true;
        const inBuilt = named
          .flatMap(({ folders }) => folders)
          .map((folder) => resolveFrom(literal.text, join(folder, "index.ts"), redirected, literal, source));
        const [resolved = found] = inBuilt.filter(({ resolvedModule }) => resolvedModule);
        return resolved;
      }),
  };
}

function checkTypes() {
  const configHost = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => report([diagnostic]) };
  const config = ts.getParsedCommandLineOfConfigFile(tsconfig, {}, configHost);
  // A config that can't be read has been reported.
  if (!config) return;
  const ownOptions = Object.fromEntries(Object.entries(config.options).filter(([name]) => !OF_OUTPUT.includes(name)));
  const options = { ...ownOptions, noEmit: true };
  // Such as a package it extends that isn't there. Each is about the config, not about a file that was asked for.
  const configErrors = config.errors.filter(({ code }) => code !== NO_INPUTS);
  const program = ts.createProgram({
    // The declaration files the config includes give the others types they don't import.
    rootNames: [...config.fileNames.filter((file) => /\.d\.(?:[^./\\]+\.)?[cm]?ts$/.test(file)), ...files],
    options,
    host: hostWithOwnPackage(options),
    configFileParsingDiagnostics: configErrors,
  });
  const asked = new Set(files.map((file) => ts.sys.resolvePath(file)));
  // The files they import are checked with the options of their own config.
  const diagnostics = ts
    .getPreEmitDiagnostics(program)
    .filter((each) => !each.file || configErrors.includes(each) || asked.has(ts.sys.resolvePath(each.file.fileName)));
  report(ts.sortAndDeduplicateDiagnostics(diagnostics));
}
checkTypes();
if (needsBuild && process.exitCode === 2) process.exitCode = 3;
