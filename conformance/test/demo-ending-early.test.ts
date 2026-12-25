// `chopmark demo` stopped before its screen is there, and a demo whose terminal is closed
// (R-DEMO-10). Cases DEMO-46 to DEMO-49.

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { alive, clusterOf, NO_TERMINAL, processesNaming, processesOf, startDemo, stillAlive, usual, walk, withGround, type Ground } from './helpers/demo.ts';

const skip = NO_TERMINAL;

/** Starts a demo, sends it SIGINT once `when` is true of its temporary folder, and checks that nothing is left. */
async function stoppedWhen(what: string, when: (g: Ground) => boolean): Promise<void> {
  await withGround(async (g) => {
    const run = g.start(await usual());
    const pid = await run.pid();
    await waitFor(
      what,
      async () => {
        if (when(g)) return true;
        if (run.ended()) throw new Error(`The demo ended before ${what}. It showed:\n${run.shown()}`);
        return undefined;
      },
      30_000,
      2,
    );
    assert.doesNotMatch(run.shown(), /\/changes\/[0-9a-f]{8}-/, `the screen was there before ${what}: the case came too late`);
    const mine = processesOf(pid, g.root).map((p) => p.pid);
    await run.signal('SIGINT');
    assert.deepEqual(await run.finish(), { code: 0, signal: null }, run.shown());
    assert.deepEqual(readdirSync(g.tmp), []);
    assert.deepEqual(await stillAlive(mine, 500), []);
    assert.deepEqual(processesNaming(g.root), []);
  });
}

/** Whether the demo's cluster is there and has a file of this name. */
function clusterHas(g: Ground, name: string): boolean {
  const [folder] = readdirSync(g.tmp);
  if (!folder) return false;
  try {
    return existsSync(join(clusterOf(join(g.tmp, folder)), name));
  } catch {
    return false; // No cluster yet.
  }
}

test('DEMO-46: SIGINT as soon as the folder is there: it is removed, and nothing goes on', { skip }, async () => {
  await stoppedWhen('its folder', (g) => readdirSync(g.tmp).length > 0);
});

test('DEMO-47: SIGINT while the cluster is made: the same', { skip }, async () => {
  await stoppedWhen('the first file of the cluster', (g) => clusterHas(g, 'PG_VERSION'));
});

test('DEMO-48: SIGINT as Postgres starts, before Chopmark is set up: Postgres is stopped too', { skip }, async () => {
  await stoppedWhen('Postgres', (g) => clusterHas(g, 'postmaster.pid') && walk(g.tmp, (path) => existsSync(join(path, 'PG_VERSION'))).every((path) => !path.endsWith('/config.json')));
});

test('DEMO-49: a closed terminal: nothing is left, though nobody reads the last lines', { skip }, async () => {
  await withGround(async (g) => {
    const { run, screen } = await startDemo(g);
    const pid = await run.pid();
    const mine = processesOf(pid, g.root).map((p) => p.pid);
    assert.ok(mine.length >= 3 && alive(pid));
    run.closeTerminal();
    // Its exit code goes to a shell that is gone; DEMO-43 checks it.
    assert.deepEqual(await stillAlive(mine, 30_000), []);
    assert.ok(!existsSync(screen.folder), `${screen.folder} is still there`);
    assert.deepEqual(readdirSync(g.tmp), []);
    assert.deepEqual(processesNaming(g.root), []);
  });
});
