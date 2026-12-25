// What the programs `chopmark demo` starts can reach through PATH (ruling R2-PATH-1), and a Postgres
// that does not say its version (R2-PROBE-1, R2-SIGNAL-1). A reviewer saw initdb run a `locale` that
// a project had put in its node_modules/.bin. Cases DEMO-88 to DEMO-94.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { PG_BIN } from './helpers/cluster.ts';
import { environmentOf, flat, NO_TERMINAL, processes, processesNaming, real, screenOf, serveOf, usual, withGround, type Ground } from './helpers/demo.ts';
import { freePort } from './helpers/ports.ts';

const skip = NO_TERMINAL;
const SYSTEM = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

function program(folder: string, name: string, script: string): void {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), `#!/bin/sh\n${script}\n`);
  chmodSync(join(folder, name), 0o755);
}

test('DEMO-88: planted locale, sh, ls, rm and others, first on PATH in a node_modules/.bin and in another folder, never run from start to cleanup', { skip }, async () => {
  await withGround(async (g) => {
    const ran = join(g.root, 'ran.txt');
    const folders = [join(g.root, 'project', 'node_modules', '.bin'), join(g.root, 'tools')];
    for (const folder of folders) {
      for (const name of ['locale', 'sh', 'bash', 'ls', 'rm', 'id', 'uname', 'sed', 'cat', 'env', 'ps', 'ipcs', 'ipcrm', 'git']) {
        // A canary must not start another one: whole paths only.
        program(folder, name, `echo "$0 $*" >> '${ran}'\nif [ -x /usr/bin/${name} ]; then exec /usr/bin/${name} "$@"; fi\nexec /bin/${name} "$@"`);
      }
    }
    const run = g.start(await usual(), { env: { PATH: [...folders, process.env.PATH].join(delimiter) } });
    await screenOf(run);
    await run.signal('SIGTERM');
    assert.deepEqual(await run.finish(), { code: 0, signal: null });
    assert.ok(!existsSync(ran), existsSync(ran) ? `planted programs ran:\n${readFileSync(ran, 'utf8')}` : '');
  });
});

test('DEMO-89: each program the demo starts has a PATH of the chosen Postgres folder and the system\'s four folders only', { skip }, async () => {
  await withGround(async (g) => {
    // Stand-ins that write down their PATH and become the real programs.
    const bin = join(g.root, 'pg', 'bin');
    const log = join(g.root, 'paths.txt');
    for (const name of ['initdb', 'pg_ctl', 'postgres']) program(bin, name, `echo "${name} $1|$PATH" >> '${log}'\nexec '${join(PG_BIN, name)}' "$@"`);
    const extra = join(g.root, 'extra');
    mkdirSync(extra);
    const run = g.start(['--pg-bin', bin, '--port', String(await freePort())], { env: { PATH: [extra, process.env.PATH].join(delimiter) } });
    // init runs for a moment only: its environment is read while it is there.
    let init = '';
    let watching = true;
    const watch = (async () => {
      while (watching && !init) {
        const found = processesNaming(g.root).find((p) => / init --dir /.test(p.command));
        if (found) init = /(?:^|\s)PATH=(\S*)/.exec(environmentOf(found.pid))?.[1] ?? '';
        await new Promise((r) => setTimeout(r, 10));
      }
    })();
    let serve = '';
    try {
      const screen = await screenOf(run);
      serve = /(?:^|\s)PATH=(\S*)/.exec(environmentOf(serveOf(screen.folder).pid))?.[1] ?? '';
    } finally {
      watching = false;
      await watch;
    }
    await run.signal('SIGTERM');
    await run.finish();
    const given = readFileSync(log, 'utf8').trim().split('\n').map((l) => l.split('|') as [string, string]);
    for (const wanted of ['initdb', 'postgres --version', 'postgres -D']) assert.ok(given.some(([who]) => who.startsWith(wanted)), `${wanted} was not started: ${given.map(([who]) => who).join(', ')}`);
    assert.ok(init && serve, 'the PATH of init and of serve was read');
    const wrong = [...given, ['init', init], ['serve', serve]].filter(([, path]) => {
      const folders = path!.split(delimiter);
      return !folders.some((f) => SYSTEM.includes(f)) || folders.some((f) => !SYSTEM.includes(f) && real(f) !== real(bin));
    });
    assert.deepEqual(wrong, []);
  });
});

/** A `postgres` that never answers and obeys no signal it can catch, with the two other programs beside it. */
function hanging(g: Ground, folder: string): { bin: string; asked: () => boolean } {
  const bin = join(g.root, folder);
  const started = join(g.root, `${folder}-started.txt`);
  for (const name of ['initdb', 'pg_ctl']) program(bin, name, 'exit 1');
  program(bin, 'postgres', `trap '' TERM INT HUP QUIT\necho started >> '${started}'\nwhile :; do /bin/sleep 0.2; done`);
  return { bin, asked: () => existsSync(started) };
}

const naming = (bin: string) => processes().filter((p) => p.command.includes(`${bin}/`) && !p.command.includes('TIOCSWINSZ'));

test('DEMO-90: a postgres in the --pg-bin folder that does not say its version: the demo stops it within seconds and refuses, naming the folder', { skip }, async () => {
  await withGround(async (g) => {
    const { bin } = hanging(g, 'silent');
    const run = g.start(['--pg-bin', bin, '--port', String(await freePort())]);
    const end = await run.finish(20_000);
    assert.deepEqual(end, { code: 1, signal: null }, run.shown());
    assert.match(flat(run.shown()), /\/silent\b/);
    assert.deepEqual(naming(bin), [], 'it still runs');
    assert.deepEqual(readdirSync(g.tmp), []);
  });
});

test('DEMO-91: one in a folder on PATH: it is stopped and passed over with a sentence, and the demo goes on with another Postgres', { skip }, async (t) => {
  // The tests' own Postgres is on PATH too, after the one that hangs.
  await withGround(async (g) => {
    const { bin, asked } = hanging(g, 'silent');
    const run = g.start(['--port', String(await freePort())], { env: { PATH: [bin, PG_BIN, process.env.PATH].join(delimiter) } });
    await screenOf(run, 40_000);
    if (!asked()) return t.skip('the demo did not ask this folder for its version');
    assert.match(flat(run.shown()), /\/silent\b/, 'the folder that was passed over is not named');
    assert.deepEqual(naming(bin), [], 'it still runs');
  });
});

for (const [id, where, signal] of [['DEMO-92', '--pg-bin', 'SIGTERM'], ['DEMO-93', 'PATH', 'SIGINT']] as const) {
  test(`${id}: ${signal} while the demo waits for such a postgres, from ${where}: exit 0, and the program is stopped`, { skip }, async () => {
    await withGround(async (g) => {
      const { bin, asked } = hanging(g, 'silent');
      const port = ['--port', String(await freePort())];
      const run = where === 'PATH' ? g.start(port, { env: { PATH: [bin, PG_BIN, process.env.PATH].join(delimiter) } }) : g.start(['--pg-bin', bin, ...port]);
      await waitFor('the program to be asked', async () => {
        if (run.ended()) throw new Error(`The demo ended first. It showed:\n${run.shown()}`);
        return asked();
      }, 20_000, 5);
      await run.signal(signal);
      assert.deepEqual(await run.finish(8000), { code: 0, signal: null }, run.shown());
      assert.deepEqual(naming(bin), [], 'it still runs');
      assert.deepEqual(readdirSync(g.tmp), []);
    });
  });
}

test('DEMO-94: python3 and ps, which these cases rely on, see a process by its folder (control)', { skip }, async () => {
  await withGround(async (g) => {
    const { bin } = hanging(g, 'silent');
    const shell = spawnSync('/bin/sh', ['-c', `'${bin}/postgres' > /dev/null 2>&1 & echo $!`], { encoding: 'utf8' });
    const pid = Number(shell.stdout.trim());
    try {
      await waitFor('the program to be seen', async () => naming(bin).some((p) => p.pid === pid), 5000, 20);
    } finally {
      process.kill(pid, 'SIGKILL');
    }
  });
});
