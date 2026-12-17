// Tests the npm packages as a user gets them: installs the launcher and this
// computer's platform package from their tarballs into an empty folder, offline,
// then runs the launcher and compares it with the program run directly.
//
//   node tools/npm-pack.mjs <dir> <platform>=<binary>
//   node tools/npm-test.mjs <dir>
//
// It checks that the launcher passes on output and exit codes, passes a signal on
// to the program and ends by it, and says one clear sentence when the platform
// package is missing or the platform is not supported.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const dir = resolve(process.argv[2] ?? '');
const platform = `${process.platform}-${process.arch}`;
const tarballs = readdirSync(dir);
const launcherTgz = tarballs.find((f) => /^chopmark-\d.*\.tgz$/.test(f));
const platformTgz = tarballs.find((f) => f.startsWith(`chopmark-${platform}-`) && f.endsWith('.tgz'));
if (!launcherTgz || !platformTgz) {
  console.error(`tools/npm-test.mjs: ${dir} needs chopmark-<version>.tgz and chopmark-${platform}-<version>.tgz (made by tools/npm-pack.mjs).`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'chopmark-npm-test-'));
const env = { ...process.env, PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}` };
delete env.CHOPMARK_DATABASE_URL;
delete env.CHOPMARK_DIR;
const run = (command, args, options = {}) => spawnSync(command, args, { cwd: work, env, encoding: 'utf8', ...options });
let programPid;

function ok(name) {
  console.log(`ok - ${name}`);
}

/** Waits for `promise` at most 30 seconds. */
function within(promise, what) {
  let timer;
  const late = new Promise((_, fail) => {
    timer = setTimeout(() => fail(new Error(`waited 30 seconds for ${what}`)), 30_000);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

try {
  // An empty project, an empty cache and a registry address where nothing listens.
  writeFileSync(join(work, 'package.json'), '{"private": true}\n');
  const install = run('npm', [
    'install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--no-package-lock',
    '--cache', join(work, 'npm-cache'), '--registry', 'http://127.0.0.1:9/',
    join(dir, launcherTgz), join(dir, platformTgz),
  ]);
  assert.equal(install.status, 0, `npm install failed:\n${install.stdout}${install.stderr}`);
  ok(`installed ${launcherTgz} and ${platformTgz} offline`);

  const launcher = join(work, 'node_modules', '.bin', 'chopmark');
  const program = join(work, 'node_modules', '@chopmark', platform, 'bin', 'chopmark');

  for (const args of [['version'], ['no-such-command'], ['serve', '--dir', join(work, 'missing')]]) {
    const direct = run(program, args);
    const through = run(launcher, args);
    assert.equal(through.status, direct.status, `exit code of chopmark ${args.join(' ')}`);
    assert.equal(through.stdout, direct.stdout, `standard output of chopmark ${args.join(' ')}`);
    assert.equal(through.stderr, direct.stderr, `standard error of chopmark ${args.join(' ')}`);
    ok(`chopmark ${args.join(' ')}: exit code ${direct.status} and output are the program's own`);
  }
  // Started as npx starts it, the program writes the commands it prints as "npx chopmark"
  // (CHOPMARK_INVOKED_AS, design section 25); run directly, as above.
  const npx = run(launcher, ['no-such-command'], {
    env: { ...env, npm_command: 'exec', npm_config_user_agent: 'npm/10.9.0 node/v22.18.0 linux x64 workspaces/false' },
  });
  assert.equal(npx.status, 2);
  assert.equal(npx.stderr, 'chopmark: Unknown command "no-such-command".\n  Run "npx chopmark help" for usage.\n');
  ok('started as npx starts it: the program says "npx chopmark help"');
  assert.equal(run(launcher, ['version']).status, 0);
  assert.match(run(launcher, ['version']).stdout, /^\d+\.\d+\.\d+/);
  assert.notEqual(run(launcher, ['no-such-command']).status, 0);

  // A signal sent to the launcher reaches the program. init waits on a server that
  // accepts the connection and never answers. SIGTERM goes to the launcher only;
  // the program must have ended by the time the launcher ends by the same signal.
  const server = createServer();
  const connected = new Promise((done) => server.on('connection', (socket) => done(socket)));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const child = spawn(launcher, ['init', '--dir', join(work, 'signal')], {
    cwd: work,
    env: { ...env, CHOPMARK_DATABASE_URL: `postgresql://nobody@127.0.0.1:${server.address().port}/nothing?sslmode=disable` },
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  const exited = new Promise((done) => child.on('exit', (code, signal) => done({ code, signal })));
  const socket = await within(Promise.race([connected, exited.then(() => null)]), 'the program to connect');
  assert.ok(socket, 'the program connected before it exited');
  socket.resume();
  const programs = run('ps', ['-axo', 'pid=,ppid=']).stdout.trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  programPid = programs.find(([, ppid]) => ppid === child.pid)?.[0];
  assert.ok(programPid, 'the program runs as a child of the launcher');
  child.kill('SIGTERM');
  const ended = await within(exited, 'the launcher to exit');
  assert.deepEqual(ended, { code: null, signal: 'SIGTERM' });
  assert.throws(() => process.kill(programPid, 0), { code: 'ESRCH' }, 'the program had ended when the launcher ended');
  socket.destroy();
  server.close();
  ok('SIGTERM to the launcher ends the program, and the launcher ends by SIGTERM');

  // The platform package left out (npm install --omit=optional).
  rmSync(join(work, 'node_modules', '@chopmark', platform), { recursive: true });
  const missing = run(launcher, ['version']);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, '');
  assert.equal(
    missing.stderr,
    `chopmark: the package @chopmark/${platform}, which holds the Chopmark program for this computer, is not installed; install chopmark again without leaving out optional dependencies.\n`,
  );
  ok('without the platform package: exit code 1 and one clear sentence');

  // A platform with no build. Node is told it runs on Windows before the launcher starts.
  const preload = join(work, 'windows.cjs');
  writeFileSync(preload, "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
  const windows = run(process.execPath, ['--require', preload, join(work, 'node_modules', 'chopmark', 'bin', 'chopmark.js'), 'version']);
  assert.equal(windows.status, 1);
  assert.equal(
    windows.stderr,
    `chopmark: there is no Chopmark build for win32 ${process.arch}; Chopmark runs on macOS and on Linux with glibc, on x64 and arm64 processors.\n`,
  );
  ok('on an unsupported platform: exit code 1 and one clear sentence');
} finally {
  if (programPid) {
    try {
      process.kill(programPid, 'SIGKILL');
    } catch {
      // already ended
    }
  }
  rmSync(work, { recursive: true, force: true });
}
