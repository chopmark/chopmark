#!/usr/bin/env node
// The chopmark command for npm. It runs the Chopmark program from the platform
// package that npm installed for this computer, with the same arguments,
// standard streams, signals and exit code. It downloads nothing and writes nothing.
// It tells the program how the person started it (CHOPMARK_INVOKED_AS), so that the
// commands the program prints are the ones the person can type.
'use strict';

const { spawn } = require('node:child_process');
const { realpathSync } = require('node:fs');
const { constants } = require('node:os');
const { basename, delimiter, dirname, join } = require('node:path');

const PACKAGES = {
  'darwin arm64': '@chopmark/darwin-arm64',
  'darwin x64': '@chopmark/darwin-x64',
  'linux x64': '@chopmark/linux-x64',
  'linux arm64': '@chopmark/linux-arm64',
};
const FORWARDED = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * How the person started Chopmark: "npx chopmark" when npm runs it for npx or npm exec;
 * "chopmark" when no package manager runs it and the first chopmark on PATH is this
 * launcher, outside any node_modules/.bin; otherwise nothing, and the program names
 * itself by its path. The program takes only these two values.
 */
function invokedAs(env, self, realpath = realpathSync) {
  const agent = env.npm_config_user_agent;
  if (env.npm_command === 'exec' && (!agent || agent.startsWith('npm/'))) return 'npx chopmark';
  if (env.npm_command || env.npm_lifecycle_event || agent) return undefined;
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    let found;
    try {
      found = realpath(join(dir, 'chopmark'));
    } catch {
      continue;
    }
    const inPackage = basename(dir) === '.bin' && basename(dirname(dir)) === 'node_modules';
    return found === self && !inPackage ? 'chopmark' : undefined;
  }
  return undefined;
}

function fail(message) {
  process.stderr.write(`chopmark: ${message}\n`);
  process.exit(1);
}

// The Linux builds need glibc; Node reports its version only when it runs on glibc.
function hasGlibc() {
  process.report.excludeNetwork = true;
  return Boolean(process.report.getReport().header.glibcVersionRuntime);
}

function main() {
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

  const env = { ...process.env };
  delete env.CHOPMARK_INVOKED_AS;
  const invoked = invokedAs(process.env, realpathSync(__filename));
  if (invoked) env.CHOPMARK_INVOKED_AS = invoked;

  const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit', env });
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
}

if (require.main === module) main();

module.exports = { invokedAs };
