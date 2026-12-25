// How `chopmark demo` ends (R-DEMO-10): on SIGINT, SIGTERM and SIGHUP it stops serve, then
// Postgres, then removes its folder, and exits with 0. Cases DEMO-41 to DEMO-45; a demo that is
// stopped while it starts, and a closed terminal, are in demo-ending-early.test.ts.

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { sleep } from './helpers/chopmark.ts';
import { flat, NO_TERMINAL, postmaster, processesNaming, processesOf, serveOf, startDemo, stillAlive, withGround, type DemoRun, type Ground, type Screen } from './helpers/demo.ts';

const skip = NO_TERMINAL;

/** Starts a demo, ends it with `stop`, and checks what it said and that nothing of it is left. */
async function ends(stop: (run: DemoRun, screen: Screen) => Promise<void>, also: (g: Ground, run: DemoRun, screen: Screen) => Promise<void> = async () => {}): Promise<void> {
  await withGround(async (g) => {
    const { run, screen } = await startDemo(g);
    const mine = processesOf(await run.pid(), g.root).map((p) => p.pid);
    assert.ok(mine.includes(postmaster(screen.folder).pid) && mine.includes(serveOf(screen.folder).pid));
    const from = run.shown().length;
    await stop(run, screen);
    await also(g, run, screen);
    assert.deepEqual(await run.finish(), { code: 0, signal: null }, run.shown());
    assert.ok(!existsSync(screen.folder), `${screen.folder} is still there`);
    assert.deepEqual(readdirSync(g.tmp), []);
    // Nothing is left when the demo ends, not some time after it.
    assert.deepEqual(await stillAlive(mine, 500), [], 'processes of the demo are left');
    assert.deepEqual(processesNaming(g.root), []);

    const said = flat(run.shown().slice(from));
    assert.match(said, /\bstopped\b/i);
    assert.ok(run.shown().slice(from).includes(screen.folder), `the folder that was removed is not named: ${said}`);
    assert.match(said, /\bremoved\b/i);
    // An entry in an agent's settings, and the two commands for a real database.
    assert.match(said, /claude mcp remove chopmark-demo\b/);
    assert.match(said, /chopmark init\b.*chopmark serve\b/);
  });
}

test('DEMO-41: SIGINT: serve stops before Postgres, then the folder goes; exit 0, nothing left, and the last lines say what to do next', { skip }, async () => {
  const order: string[] = [];
  await ends(async (run, screen) => {
    const [server, serve] = [postmaster(screen.folder).pid, serveOf(screen.folder).pid];
    const there = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await run.signal('SIGINT');
    // What must go last is looked at first: "it is gone and the other is there" was then true.
    for (let i = 0; i < 20_000; i++) {
      const folder = existsSync(screen.folder);
      const postgres = there(server);
      const chopmark = there(serve);
      if (!postgres && chopmark) order.push('Postgres was gone while serve was there');
      if (!folder && (postgres || chopmark)) order.push('the folder was gone while a process was there');
      if (!postgres && !chopmark) break;
      await sleep(2);
    }
  });
  assert.deepEqual([...new Set(order)], []);
});

test('DEMO-42: SIGTERM: the same', { skip }, async () => {
  await ends((run) => run.signal('SIGTERM'));
});

test('DEMO-43: SIGHUP to the demo while its terminal is open: the same', { skip }, async () => {
  await ends((run) => run.signal('SIGHUP'));
});

test('DEMO-44: Ctrl+C typed in the terminal, which reaches the demo\'s children too: the same', { skip }, async () => {
  await ends(async (run) => run.type('\x03'));
});

test('DEMO-45: more signals while it cleans up do not interrupt it', { skip }, async () => {
  await ends(
    (run) => run.signal('SIGINT'),
    async (_g, run) => {
      // At once, as when a launcher passes on what the terminal sent already, and then again and again.
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
      for (let i = 0; i < 300 && !run.ended(); i++) {
        await run.signal(signals[i % 3]!);
        await sleep(15);
      }
    },
  );
});
