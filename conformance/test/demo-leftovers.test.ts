// What the next `chopmark demo` does with the folder of a demo that was killed (R-DEMO-11): it
// removes it, after it stopped that folder's Postgres, only when the name has the demo's form, it
// is a real folder and not a link, it belongs to this user, it holds the demo's marker file, and
// its lock is free. Otherwise it names the folder and leaves it. Cases DEMO-51 to DEMO-55; two
// demos at a time, and a process id that is another program's, are in demo-leftovers-live.test.ts.
//
// The form of the name and the marker's name are the program's own business: the cases take a true
// leftover and change one thing about it. A folder of another user is not tested: it needs one.

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { alive, clusterOf, endGround, flat, killedDemo, newGround, NO_TERMINAL, snapshot, startDemo, stillAlive, stopRest, withGround, type Ground, type Leftover } from './helpers/demo.ts';

const skip = NO_TERMINAL;

interface Shared {
  left: Leftover;
  /** What was still running after the demo was killed. */
  running: number[];
  /** What the next demo showed. */
  shown: string;
  canary: string;
  before: string;
}

let ground: Ground | undefined;
let shared: Promise<Shared> | undefined;

/** One true leftover and the demo after it, for DEMO-51 to DEMO-53. */
function afterAKill(): Promise<Shared> {
  shared ??= (async () => {
    const g = (ground = newGround());
    const canary = join(g.root, 'canary');
    mkdirSync(canary);
    writeFileSync(join(canary, 'canary.txt'), 'a file of the person\n');
    const left = await killedDemo(g);
    // A link inside it, which removing the folder must not follow. It is in the cluster: directly in
    // the folder it is a name no demo makes, and the folder would be left (DEMO-104).
    symlinkSync(canary, join(clusterOf(left.folder), 'link'));
    const before = snapshot(canary);
    const running = left.processes.map((p) => p.pid).filter(alive);
    const { run, screen } = await startDemo(g);
    assert.notEqual(screen.folder, left.folder);
    return { left, running, shown: run.shown(), canary, before };
  })();
  return shared;
}

after(async () => {
  if (ground) await endGround(ground);
});

test('DEMO-51: a true leftover: the next demo removes its folder, and nothing outside it through a link', { skip }, async () => {
  const { left, canary, before } = await afterAKill();
  assert.ok(!existsSync(left.folder), `${left.folder} is still there`);
  assert.equal(snapshot(canary), before);
});

test('DEMO-52: its Postgres, which was still running, is stopped', { skip }, async (t) => {
  const { left, running } = await afterAKill();
  if (!running.includes(left.postgres)) t.diagnostic('the Postgres of the killed demo ended with it');
  assert.deepEqual(await stillAlive([left.postgres]), []);
});

test('DEMO-53: its serve, which a shell leaves running too, does not outlive the folder', { skip }, async () => {
  const { left } = await afterAKill();
  assert.deepEqual(await stillAlive(left.processes.map((p) => p.pid)), []);
});

test('DEMO-54: a link of the right name to a folder that is a true leftover in all else: the link and the folder are left, and the demo names it', { skip }, async () => {
  await withGround(async (g) => {
    const left = await killedDemo(g);
    await stopRest(left);
    const kept = join(g.root, 'kept');
    renameSync(left.folder, kept);
    symlinkSync(kept, left.folder);
    const before = snapshot(kept);
    const { run } = await startDemo(g);
    assert.ok(lstatSync(left.folder).isSymbolicLink(), 'the link was removed');
    assert.equal(snapshot(kept), before, 'the folder the link points to was touched');
    assert.ok(flat(run.shown()).includes(basename(left.folder)), `the folder is not named: ${run.shown()}`);

    // The demo that ends removes its own folder only.
    await run.signal('SIGTERM');
    await run.finish();
    assert.equal(snapshot(kept), before);
    unlinkSync(left.folder);
  });
});

test('DEMO-55: a folder of the right name without the marker, and a leftover under a name of another form, are left; the first is named', { skip }, async () => {
  await withGround(async (g) => {
    const left = await killedDemo(g);
    await stopRest(left);
    // The leftover as it is, marker and all, under a name no demo gives.
    const renamed = join(g.tmp, 'my-own-folder');
    renameSync(left.folder, renamed);
    // Something of the person's under the demo's name: it has everything but the marker.
    mkdirSync(left.folder, { mode: 0o700 });
    writeFileSync(join(left.folder, 'canary.txt'), 'a file of the person\n');
    const before = [snapshot(renamed), snapshot(left.folder)];
    const { run } = await startDemo(g);
    assert.deepEqual([snapshot(renamed), snapshot(left.folder)], before);
    assert.equal(readFileSync(join(left.folder, 'canary.txt'), 'utf8'), 'a file of the person\n');
    assert.ok(flat(run.shown()).includes(basename(left.folder)), `the folder is not named: ${run.shown()}`);
    rmSync(renamed, { recursive: true, force: true });
  });
});
