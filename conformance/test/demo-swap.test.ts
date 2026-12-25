// The folder of a killed demo is another one by the time it is removed (ruling R2-REMOVE-1). While
// the next demo waited for a serve that ignored SIGTERM, a reviewer put a link to a folder of their
// own in the leftover's place, and the demo emptied that folder. Cases DEMO-85 to DEMO-87.
//
// The program that ignores SIGTERM is the test's own (helpers/demo-planted.ts): it writes down the
// signal, and the case swaps the folder at that moment, while the demo waits for it to end.

import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { alive, flat, NO_TERMINAL, usual, withGround, type DemoRun, type Ground } from './helpers/demo.ts';
import { decoy, kitOf, listing, pastLeftovers, pidFileWith, plant, victimFolder, deadPid, type Decoy, type Kit } from './helpers/demo-planted.ts';

const skip = NO_TERMINAL;

/** Plants a leftover with a serve that ignores SIGTERM, starts a demo, and runs `then` once it was told to stop. */
async function whileItWaits(then: (o: { g: Ground; kit: Kit; folder: string; run: DemoRun; serve: Decoy }) => Promise<void>): Promise<void> {
  await withGround(async (g) => {
    const kit = await kitOf(g);
    const folder = plant(g, kit);
    mkdirSync(join(folder, kit.cluster), { mode: 0o700 });
    writeFileSync(join(folder, kit.cluster, 'postmaster.pid'), pidFileWith(kit, { pid: deadPid(), dataDir: join(folder, kit.cluster), segment: { key: 1, id: 2147483000 } }));
    mkdirSync(join(folder, kit.data), { mode: 0o700 });
    writeFileSync(join(folder, kit.data, 'config.json'), '{}\n');
    const serve = await decoy(g, 'chopmark', 'serve', ['--dir', join(folder, kit.data)]);
    const run = g.start(await usual());
    await waitFor('the demo to stop the leftover\'s serve', async () => {
      if (run.ended()) throw new Error(`The demo ended first. It showed:\n${run.shown()}`);
      return serve.signals().includes('TERM');
    });
    await then({ g, kit, folder, run, serve });
  });
}

test('DEMO-85: the leftover is swapped for a link to a folder of the person\'s: nothing of either is removed, and the demo says so', { skip }, async () => {
  await whileItWaits(async ({ g, kit, folder, run }) => {
    const victim = victimFolder(join(g.root, 'victim'), kit);
    const moved = join(g.root, 'moved');
    const before = [listing(victim), listing(folder).replaceAll(folder, moved)];
    renameSync(folder, moved);
    symlinkSync(victim, folder);
    await pastLeftovers(run);
    assert.equal(listing(victim), before[0], 'the person\'s folder was changed');
    assert.equal(listing(moved), before[1], 'the folder that was moved away was changed');
    assert.ok(lstatSync(folder).isSymbolicLink(), 'the link was removed');
    assert.ok(flat(run.shown()).includes(basename(folder)), `the folder is not named: ${run.shown()}`);
    unlinkSync(folder);
  });
});

test('DEMO-86: the leftover is swapped for another real folder, which has a marker and a lock too: that one is not removed', { skip }, async () => {
  await whileItWaits(async ({ g, kit, folder, run }) => {
    const other = victimFolder(join(g.root, 'other'), kit);
    const before = listing(other).replaceAll(other, folder);
    renameSync(folder, join(g.root, 'moved'));
    renameSync(other, folder);
    await pastLeftovers(run);
    assert.equal(listing(folder), before, 'a folder that was not the one checked was changed');
    assert.ok(flat(run.shown()).includes(basename(folder)), `the folder is not named: ${run.shown()}`);
  });
});

test('DEMO-87: SIGTERM while the demo waits for a leftover\'s program ends the demo at once, with exit 0 (R2-SIGNAL-1)', { skip }, async () => {
  await whileItWaits(async ({ folder, run, serve }) => {
    assert.ok(alive(serve.pid));
    await run.signal('SIGTERM');
    assert.deepEqual(await run.finish(5000), { code: 0, signal: null });
    // A leftover that was not finished stays for the next demo.
    assert.ok(lstatSync(folder).isDirectory());
  });
});
