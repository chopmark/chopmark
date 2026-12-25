// The port `chopmark demo` picks (R-DEMO-7): the first free one from 7421 to 7430, and never 7420,
// where a person's real Chopmark is. Cases DEMO-31 to DEMO-36.
//
// The ten ports are the whole machine's, so only this file uses them, and its cases run one after
// another. Each case first takes all ten: when something that is not the tests' has one of them,
// the case skips and says which, and nothing is done to that program. Then it lets go of those the
// demo should find free. No other port is touched, 7420 neither.

import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import type { Server } from 'node:net';
import { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';
import { PG_BIN } from './helpers/cluster.ts';
import { flat, hold, letGo, listeners, NO_TERMINAL, processesNaming, processesOf, screenOf, withGround, type Ground } from './helpers/demo.ts';
import { freePort } from './helpers/ports.ts';

const skip = NO_TERMINAL;
const PORTS = Array.from({ length: 10 }, (_, i) => 7421 + i);
const IPV6 = Object.values(networkInterfaces()).some((list) => list?.some((a) => a.address === '::1'));
const PG = ['--pg-bin', PG_BIN];

/** Runs a case with the ports in `busy` held by this process, each on the addresses given, and the others free. */
async function withPorts(t: TestContext, busy: Map<number, string[]>, run: (g: Ground) => Promise<void>): Promise<void> {
  const held = new Map<string, Server>();
  const release = async (key: string) => {
    const server = held.get(key);
    held.delete(key);
    if (server) await letGo(server);
  };
  try {
    for (const port of PORTS) {
      for (const host of IPV6 ? ['127.0.0.1', '::1'] : ['127.0.0.1']) {
        const server = await hold(port, host);
        if (!server) {
          t.skip(`port ${port} on ${host} is in use by a program that is not the tests'`);
          return;
        }
        held.set(`${port} ${host}`, server);
      }
    }
    for (const key of [...held.keys()]) {
      const [port, host] = key.split(' ');
      if (!busy.get(Number(port))?.includes(host!)) await release(key);
    }
    await withGround(run);
  } finally {
    for (const key of [...held.keys()]) await release(key);
  }
}

const both = ['127.0.0.1', '::1'];

test('DEMO-31: with all ten ports free the demo takes 7421', { skip }, async (t) => {
  await withPorts(t, new Map(), async (g) => {
    const run = g.start(PG);
    const screen = await screenOf(run);
    assert.equal(screen.port, 7421);
    const found = listeners(processesOf(await run.pid(), g.root).map((p) => p.pid));
    assert.ok(found.length > 0 && found.every((one) => one.endsWith(':7421')), found.join(', '));
  });
});

test('DEMO-32: with 7421 busy on 127.0.0.1 and 7422 busy on ::1 alone, it takes the next that is free on both', { skip }, async (t) => {
  await withPorts(t, new Map([[7421, ['127.0.0.1']], [7422, ['::1']]]), async (g) => {
    assert.equal((await screenOf(g.start(PG))).port, IPV6 ? 7423 : 7422);
  });
});

test('DEMO-33: with 7421 to 7429 busy it takes 7430, the last', { skip }, async (t) => {
  await withPorts(t, new Map(PORTS.slice(0, 9).map((port) => [port, both])), async (g) => {
    assert.equal((await screenOf(g.start(PG))).port, 7430);
  });
});

test('DEMO-34: with all ten busy it refuses, names the ports, offers --port, and leaves nothing', { skip }, async (t) => {
  await withPorts(t, new Map(PORTS.map((port) => [port, both])), async (g) => {
    const run = g.start(PG);
    const { code } = await run.finish();
    const said = flat(run.shown());
    assert.equal(code, 1, said);
    assert.match(said, /\b7421\b.*\b7430\b/);
    assert.match(said, /--port\b/);
    assert.deepEqual(readdirSync(g.tmp), []);
    assert.deepEqual(processesNaming(g.root), []);
  });
});

test('DEMO-35: --port overrides, also with all ten busy', { skip }, async (t) => {
  const port = await freePort();
  await withPorts(t, new Map(PORTS.map((one) => [one, both])), async (g) => {
    assert.equal((await screenOf(g.start([...PG, '--port', String(port)]))).port, port);
  });
});

test('DEMO-36: a port given with --port that is busy: the demo refuses, names it, takes no other, and leaves nothing', { skip }, async () => {
  const port = await freePort();
  const server = await hold(port, '127.0.0.1');
  assert.ok(server);
  try {
    await withGround(async (g) => {
      const run = g.start([...PG, '--port', String(port)]);
      const { code } = await run.finish();
      const said = flat(run.shown());
      assert.equal(code, 1, said);
      assert.match(said, new RegExp(`\\b${port}\\b`));
      assert.match(said, /--port\b/);
      assert.deepEqual(readdirSync(g.tmp), []);
      assert.deepEqual(processesNaming(g.root), []);
    });
  } finally {
    await letGo(server);
  }
});
