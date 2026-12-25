// The shared memory of the demo's Postgres (rulings R2-SHM-1 and R2-SHM-2). Postgres makes a small
// System V segment for a cluster; killed, or stopped while initdb runs it, it leaves the segment
// behind, and no program removes it until the machine starts again. Cases DEMO-95 to DEMO-101.
//
// A segment is told from others by its key, the inode number of the cluster's folder
// (helpers/demo-planted.ts). Segments that are not of a case's own cluster are never counted or
// touched: this machine may have some, and other test files start Postgres at the same time.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { alive, clusterOf, commandOf, flat, killedDemo, kill, NO_TERMINAL, postmaster, processTree, startDemo, stillAlive, usual, withGround, type DemoRun, type Ground } from './helpers/demo.ts';
import { deadPid, holdSegment, kitOf, pastLeftovers, pidFileWith, plant, removeOwnSegments, segmentKey, segments, segmentsOf } from './helpers/demo-planted.ts';

const skip = NO_TERMINAL;

/** Runs a case, then removes the segments of its clusters that nothing uses, whether it passed or not. */
async function withKeys(run: (g: Ground, keys: number[]) => Promise<void>): Promise<void> {
  const keys: number[] = [];
  try {
    await withGround((g) => run(g, keys));
  } finally {
    removeOwnSegments(keys);
  }
}

/**
 * Waits until initdb's Postgres has made its segment, and gives the segment's key. initdb runs
 * Postgres twice: to make the first files, and then as `postgres --single`. With `single` this waits
 * for the second one. It goes by what runs and not by the time, which differs with the machine's load.
 */
async function duringInitdb(g: Ground, run: DemoRun, single: boolean): Promise<number> {
  return waitFor(
    'the segment of initdb\'s Postgres',
    async () => {
      if (run.ended()) throw new Error(`The demo ended first. It showed:\n${run.shown()}`);
      const [folder] = readdirSync(g.tmp);
      if (!folder) return undefined;
      let key: number;
      try {
        key = segmentKey(join(g.tmp, folder, 'cluster'));
      } catch {
        return undefined; // No cluster yet.
      }
      const [made] = segmentsOf(key);
      return made && (!single || commandOf(made.creator).includes(' --single')) ? key : undefined;
    },
    20_000,
    1,
  );
}

/**
 * When a demo is ended: at the first Postgres of initdb or at the second, and this many milliseconds
 * later. A Postgres that is busy when it is told to stop does not come to its own cleanup in time.
 * How often that happens depends on the machine, so in the held tries it always does: that Postgres
 * is stopped (SIGSTOP) just before the demo is ended.
 */
const TRIES = [
  { single: false, wait: 0, held: true },
  { single: true, wait: 0, held: true },
  { single: true, wait: 40, held: true },
  { single: false, wait: 0, held: false },
  { single: true, wait: 0, held: false },
  { single: true, wait: 60, held: false },
  { single: true, wait: 120, held: false },
  { single: true, wait: 200, held: false },
];

/** Ends a demo in eight moments of initdb, from the first in which there is a segment, and gives the tries that left one. */
async function endedDuringInitdb(end: (run: DemoRun) => Promise<void>, over: (run: DemoRun) => Promise<void>): Promise<void> {
  await withKeys(async (g, keys) => {
    const left: string[] = [];
    for (const [i, { single, wait, held }] of TRIES.entries()) {
      const run = g.start(await usual());
      const pid = await run.pid();
      const key = await duringInitdb(g, run, single);
      keys.push(key);
      await new Promise((r) => setTimeout(r, wait));
      const [made] = segmentsOf(key);
      if (held && made) kill(made.creator, 'SIGSTOP');
      await end(run);
      await over(run);
      assert.deepEqual(await stillAlive([pid], 15_000), [], `try ${i + 1}: the demo (these are process ids) still runs after 15 s. It showed:\n${run.shown()}\n${processTree(g.root, pid)}`);
      for (const s of segmentsOf(key)) left.push(`try ${i + 1}, ${wait} ms after ${single ? 'postgres --single' : 'the first Postgres'} was there${held ? ', held' : ''}: ${JSON.stringify(s)}`);
      assert.deepEqual(readdirSync(g.tmp), [], `try ${i + 1}`);
    }
    assert.deepEqual(left, [], 'segments were left behind');
  });
}

test('DEMO-95: Ctrl+C in eight moments of initdb: exit 0, and no segment is left', { skip }, async () => {
  await endedDuringInitdb(
    async (run) => run.type('\x03'),
    async (run) => assert.deepEqual(await run.finish(), { code: 0, signal: null }, run.shown()),
  );
});

test('DEMO-96: the terminal is closed in the same moments: no segment is left', { skip }, async () => {
  await endedDuringInitdb(
    async (run) => run.closeTerminal(),
    async (run) => void (await run.finish()),
  );
});

test('DEMO-97: a demo that ran and is stopped leaves no segment (control)', { skip }, async () => {
  await withKeys(async (g, keys) => {
    const { run, screen } = await startDemo(g);
    const key = segmentKey(clusterOf(screen.folder));
    keys.push(key);
    // Without this the other cases would prove nothing: the key is how they know a segment.
    assert.equal(segmentsOf(key).length, 1, `the demo's Postgres has no segment with the key ${key}: ${JSON.stringify(segments())}`);
    await run.signal('SIGTERM');
    assert.deepEqual(await run.finish(), { code: 0, signal: null });
    assert.deepEqual(segmentsOf(key), []);
  });
});

test('DEMO-98: the demo\'s Postgres is killed outright: the demo ends, and removes its segment', { skip }, async () => {
  await withKeys(async (g, keys) => {
    const { run, screen } = await startDemo(g);
    const key = segmentKey(clusterOf(screen.folder));
    keys.push(key);
    kill(postmaster(screen.folder).pid, 'SIGKILL');
    await run.finish();
    assert.deepEqual(segmentsOf(key), []);
    assert.deepEqual(readdirSync(g.tmp), []);
  });
});

test('DEMO-99: the demo and its Postgres are killed outright: the next demo removes the folder and the segment', { skip }, async () => {
  await withKeys(async (g, keys) => {
    const left = await killedDemo(g);
    const key = segmentKey(clusterOf(left.folder));
    keys.push(key);
    kill(left.postgres, 'SIGKILL');
    kill(left.serve, 'SIGKILL');
    assert.deepEqual(await stillAlive(left.processes.map((p) => p.pid), 10_000), []);
    assert.equal(segmentsOf(key).length, 1, 'a killed Postgres leaves its segment');
    const run = g.start(await usual());
    await pastLeftovers(run);
    assert.ok(!existsSync(left.folder), run.shown());
    assert.deepEqual(segmentsOf(key), []);
  });
});

/** A planted folder whose postmaster.pid names a segment of the test's own program, met by a demo. */
async function namesSegment(attach: boolean): Promise<void> {
  const held = await holdSegment(attach);
  try {
    await withGround(async (g) => {
      const kit = await kitOf(g);
      const folder = plant(g, kit);
      const cluster = join(folder, kit.cluster);
      mkdirSync(cluster, { mode: 0o700 });
      writeFileSync(join(cluster, 'postmaster.pid'), pidFileWith(kit, { pid: deadPid(), dataDir: cluster, segment: held }), { mode: 0o600 });
      const before = segments().find((s) => s.id === held.id);
      assert.deepEqual(before, { id: held.id, key: held.key, attached: attach ? 1 : 0, creator: held.pid });
      const run = g.start(await usual());
      await pastLeftovers(run);
      assert.deepEqual(segments().find((s) => s.id === held.id), before, 'the segment was removed or marked');
      assert.ok(alive(held.pid));
      assert.match(flat(run.shown()), /\bshared memory\b/i, 'the demo does not say that it left the segment');
    });
  } finally {
    await held.end();
  }
}

test('DEMO-100: a planted postmaster.pid names a segment that a program is attached to: it is left, and the demo says so', { skip }, async () => {
  await namesSegment(true);
});

test('DEMO-101: the same with one that nothing is attached to, whose maker still runs', { skip }, async () => {
  await namesSegment(false);
});
