// `chopmark demo` beside another demo that runs, and beside programs that are not its own
// (R-DEMO-11). Cases DEMO-56 to DEMO-58.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { rawRequest } from './helpers/chopmark.ts';
import { startCluster } from './helpers/cluster.ts';
import { alive, clusterOf, customerOne, killedDemo, NO_TERMINAL, postmaster, processesOf, startDemo, stillAlive, stopRest, withGround } from './helpers/demo.ts';

const skip = NO_TERMINAL;

test('DEMO-56: two demos side by side: the second leaves the first and its folder alone, and each ends by itself', { skip }, async () => {
  await withGround(async (g) => {
    const first = await startDemo(g);
    const mine = processesOf(await first.run.pid(), first.screen.folder).map((p) => p.pid);
    const server = postmaster(first.screen.folder).pid;
    const second = await startDemo(g);
    assert.notEqual(second.screen.folder, first.screen.folder);
    const works = async (label: string) => {
      assert.ok(!first.run.ended() && existsSync(first.screen.folder), `${label}: the first demo is gone:\n${first.run.shown()}`);
      assert.equal(postmaster(first.screen.folder).pid, server, label);
      assert.deepEqual(mine.filter((pid) => !alive(pid)), [], `${label}: a process of the first demo is gone`);
      assert.equal((await rawRequest(first.screen.port, 'GET', '/', { Host: `localhost:${first.screen.port}` })).status, 200, label);
      assert.equal((await customerOne(first.screen.folder)).plan, 'free', label);
    };
    await works('beside the second');
    await second.run.signal('SIGTERM');
    assert.deepEqual(await second.run.finish(), { code: 0, signal: null });
    assert.ok(!existsSync(second.screen.folder));
    await works('after the second ended');
    await first.run.signal('SIGTERM');
    assert.deepEqual(await first.run.finish(), { code: 0, signal: null });
    assert.ok(!existsSync(first.screen.folder));
  });
});

test('DEMO-57: a leftover whose postmaster.pid names a Postgres with its data directory elsewhere: that Postgres is not stopped', { skip }, async () => {
  const canary = await startCluster();
  try {
    await withGround(async (g) => {
      const left = await killedDemo(g);
      const file = join(clusterOf(left.folder), 'postmaster.pid');
      const own = readFileSync(file, 'utf8');
      await stopRest(left);
      const theirs = readFileSync(join(canary.dir, 'data', 'postmaster.pid'), 'utf8');
      const pid = Number(theirs.split('\n')[0]);
      // The process id alone: the file goes on naming the leftover's own data directory.
      writeFileSync(file, own.replace(/^\d+/, String(pid)), { mode: 0o600 });
      await startDemo(g);
      assert.deepEqual(await stillAlive([pid], 1500), [pid], 'a Postgres that is not the demo\'s was stopped');
      await (await canary.connect()).end();
    });
  } finally {
    canary.stop();
  }
});

test('DEMO-58: the same with the other Postgres\'s whole postmaster.pid', { skip }, async () => {
  const canary = await startCluster();
  try {
    await withGround(async (g) => {
      const left = await killedDemo(g);
      const file = join(clusterOf(left.folder), 'postmaster.pid');
      await stopRest(left);
      const theirs = readFileSync(join(canary.dir, 'data', 'postmaster.pid'), 'utf8');
      writeFileSync(file, theirs, { mode: 0o600 });
      await startDemo(g);
      const pid = Number(theirs.split('\n')[0]);
      assert.deepEqual(await stillAlive([pid], 1500), [pid], 'a Postgres that is not the demo\'s was stopped');
      await (await canary.connect()).end();
    });
  } finally {
    canary.stop();
  }
});
