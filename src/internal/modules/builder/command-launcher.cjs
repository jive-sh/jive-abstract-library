#!/usr/bin/env node
"use strict";
/**
 * Every command's file in a built package's commands/, which package.json's "bin" names, and in its bin/, the same for
 * every command: it is the command its own file name says.
 *
 * On macOS and Linux Node.js runs it once, when the package manager skipped postinstall.cjs (Bun, for a package it does
 * not trust). It has that script set the package up, then runs the program with what was typed. From then on the program
 * is in bin/, and the file in commands/ is this same text begun by a few lines of shell, which start the program and leave
 * no Node.js behind (SHELL_START in postinstall.cjs). On Windows a command starts through its .cmd shim, which always runs
 * this file, so it runs the program every time and sets up again only when the commands are stale.
 *
 * CommonJS for the reason postinstall.cjs gives: the package.json beside it makes this extensionless file CommonJS.
 */
const { spawnSync } = require("child_process");
const { realpathSync } = require("fs");
const { basename, dirname, join } = require("path");

// The real path: reached through a link in a bin directory, the package is wherever the link points.
const launcherPath = realpathSync(__filename);
const packageDir = dirname(dirname(launcherPath));
const postinstall = require(join(packageDir, "postinstall.cjs"));

const command = basename(launcherPath);
// A shell's, a launcher's or the user's own call to the completion code is left to do its job alone.
const setUpCompletion = !process.argv.slice(2, 3).some((word) => postinstall.COMPLETION_FLAGS.includes(word));
postinstall.setUpForRun({ packageDir, command, setUpCompletion });

const result = spawnSync(postinstall.commandTarget({ packageDir, command }), process.argv.slice(2), { stdio: "inherit" });
if (result.error instanceof Error) {
  console.error(result.error.message);
  process.exit(1);
}
// A program stopped by a signal has no exit code of its own.
process.exit(typeof result.status === "number" ? result.status : 1);
