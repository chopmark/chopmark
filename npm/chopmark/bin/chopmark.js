#!/usr/bin/env node
// The chopmark command for npm. It runs the Chopmark program from the platform
// package that npm installed for this computer, with the same arguments,
// standard streams, signals and exit code. It downloads nothing and writes nothing.
'use strict';

const { spawn } = require('node:child_process');
const { constants } = require('node:os');
const { dirname, join } = require('node:path');

const PACKAGES = {
  'darwin arm64': '@chopmark/darwin-arm64',
  'darwin x64': '@chopmark/darwin-x64',
  'linux x64': '@chopmark/linux-x64',
  'linux arm64': '@chopmark/linux-arm64',
};
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP'];

function fail(message) {
  process.stderr.write(`chopmark: ${message}\n`);
  process.exit(1);
}

// The Linux builds need glibc; Node reports its version only when it runs on glibc.
function hasGlibc() {
  process.report.excludeNetwork = true;
  return Boolean(process.report.getReport().header.glibcVersionRuntime);
}

const name = PACKAGES[`${process.platform} ${process.arch}`];
if (!name || (process.platform === 'linux' && !hasGlibc())) {
  const where = process.platform === 'linux' && name ? `${process.platform} ${process.arch} without glibc` : `${process.platform} ${process.arch}`;
  fail(`there is no Chopmark build for ${where}; Chopmark runs on macOS and on Linux with glibc, on x64 and arm64 processors.`);
}

let binary;
try {
  binary = join(dirname(require.resolve(`${name}/package.json`)), 'bin', 'chopmark');
} catch {
  fail(`the package ${name}, which holds the Chopmark program for this computer, is not installed; install chopmark again without leaving out optional dependencies.`);
}

const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit' });
const forward = (signal) => child.kill(signal);
for (const signal of FORWARDED) process.on(signal, forward);

child.on('error', (error) => fail(`could not run ${binary}: ${error.message}`));
child.on('exit', (code, signal) => {
  if (signal === null) process.exit(code);
  // The program was ended by a signal: end this process by the same signal.
  for (const s of FORWARDED) process.removeListener(s, forward);
  process.exitCode = 128 + (constants.signals[signal] ?? 0);
  process.kill(process.pid, signal);
});
