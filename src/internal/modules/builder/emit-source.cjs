"use strict";
/**
 * `tsc`, except that of the files a tsconfig.json's "include" finds outside the source folder it reads only declarations.
 * So a package can include its tests and scripts, to have them type-checked and to see them in an editor, and its build
 * emits src alone: plain `tsc --rootDir src` fails on every other file it would emit (TS6059).
 *
 * The build runs this text as `node -e <text> <TypeScript's folder> <the source folder> <tsc's arguments>`. TypeScript reads
 * the package's own tsconfig.json, so whatever that says or extends holds and errors name the package's files. No other
 * config is written anywhere, so none can be left behind or shared by two builds.
 *
 * A file that source imports from outside the folder still fails, as it must: the built package would lack it.
 */
const { isAbsolute, relative } = require("path");

const [, typeScriptDir, sourceDir, ...args] = process.argv;
const ts = require(typeScriptDir);

/** What tsc would emit: every TypeScript and JavaScript file but a declaration (`a.d.ts`, `a.d.mts`, `a.d.css.ts`). */
const isEmitted = (file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) && !/\.d\.(?:[^./\\]+\.)?[cm]?ts$/.test(file);
const isOutside = (file) => {
  const fromSource = relative(sourceDir, file);
  return isAbsolute(fromSource) || /^\.\.(?:[/\\]|$)/.test(fromSource);
};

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

function emitSource() {
  const { options, errors } = ts.parseCommandLine(args);
  if (errors.length > 0) return report(errors);
  const configHost = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: (diagnostic) => report([diagnostic]) };
  const config = ts.getParsedCommandLineOfConfigFile(options.project, options, configHost);
  // A config that can't be read has been reported.
  if (!config) return;
  const program = ts.createProgram({
    rootNames: config.fileNames.filter((file) => !(isEmitted(file) && isOutside(file))),
    options: config.options,
    projectReferences: config.projectReferences,
    configFileParsingDiagnostics: config.errors,
  });
  const { diagnostics } = program.emit();
  report(ts.sortAndDeduplicateDiagnostics([...ts.getPreEmitDiagnostics(program), ...diagnostics]));
}
emitSource();
