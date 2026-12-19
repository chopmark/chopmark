// The stdio bridge on MySQL (ruling S1-9: the bridge does not know which database serve is using;
// engines/T13/RULINGS-T13.md). Written by the test author before the command exists.
//
// MY-STDIO-01: the connect words (MySQL's own, which differ from Postgres's in one sentence) and
//   tools/list, in both eras, through the bridge are serve's answers over HTTP, byte for byte.
// MY-STDIO-02: describe and read through the bridge are serve's answers over HTTP; the bridge exits 0
//   when standard input ends, having written only protocol messages.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { assertFiltered, assertProtocolOnly, assertSame, assertTokenNowhere, bridgeEnv, call, initialize, MODERN_META, startBridge, type Bridge } from '../helpers/bridge.ts';
import { startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO customers VALUES (41, 'free'), (42, 'free');
`;

let s: MysqlScenario;
let bridge: Bridge;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.customers'], noAgent: true });
  // A folder of its own beside the data directory, not in it.
  const cwd = join(s.projectDir, 'bridge');
  mkdirSync(cwd, { recursive: true });
  bridge = startBridge({ env: bridgeEnv(s.port, s.token), cwd });
});

after(async () => {
  await bridge?.stop();
  await s?.stop();
});

test('MY-STDIO-01: the connect words and the tool list through the bridge are serve\'s', async () => {
  const init = await assertSame(bridge, s.port, s.token, initialize(1), 'initialize (2025)');
  assert.match(init.message.result.instructions, /unless its reason says that Chopmark cannot decide this from the database/, 'MySQL\'s own connect words');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 2, method: 'server/discover', params: { _meta: MODERN_META } }, 'server/discover (2026-07-28)');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'tools/list (2025)');
  await assertSame(bridge, s.port, s.token, { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: MODERN_META } }, 'tools/list (2026-07-28)');
});

test('MY-STDIO-02: describe and read through the bridge are serve\'s; the bridge ends with 0', async () => {
  await assertSame(bridge, s.port, s.token, call(5, 'describe'), 'describe');
  await assertSame(bridge, s.port, s.token, call(6, 'read', { sql: 'SELECT id, plan FROM app.customers ORDER BY id' }), 'read');
  await assertSame(bridge, s.port, s.token, call(7, 'read', { sql: 'DELETE FROM app.customers' }), 'a refused read');
  bridge.end();
  assert.deepEqual(await bridge.exited(), { code: 0, signal: null }, bridge.stderr());
  assertProtocolOnly(bridge, 'MySQL');
  assertTokenNowhere(bridge, s.token, 'MySQL');
  assertFiltered(bridge.stderr(), 'MySQL');
});
