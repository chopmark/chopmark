// Ruling R-UNDO-3: whether an undo can pass the value limit on MySQL when the change itself did
// not. It cannot: no delete is possible, the undo of an insert is not offered, and the undo of an
// update sets the same columns of the same rows, so it names as many values as the update did.
//
//   UNDO-L10-20  (control) an update of exactly 20,000 values: its undo names 20,000 too, is taken,
//                and puts every row back; an update one row larger is refused at propose;
//   UNDO-L10-21  (control) a delete is refused, so there is no undo of one to promise.
//
// The Postgres cases, where the gap was: ../undo-limit.test.ts.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { approve, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

/** 40 values for each row: the key and 39 columns. */
const COLUMNS = Array.from({ length: 39 }, (_, i) => `c${i + 1}`);
const SCHEMA = `
SET SESSION cte_max_recursion_depth = 2000;
CREATE TABLE wide (id INT PRIMARY KEY, ${COLUMNS.map((c) => `${c} VARCHAR(10) NOT NULL DEFAULT 'a'`).join(', ')}) ENGINE=InnoDB;
INSERT INTO wide (id) WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 501) SELECT i FROM n;
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.wide'], serveEnv: { CHOPMARK_LIMIT_MAX_ROWS: '600' } });
});

after(async () => {
  await s?.stop();
});

const operations = (rows: number) => Array.from({ length: rows }, (_, i) => ({ key: { id: String(i + 1) }, set: Object.fromEntries(COLUMNS.map((c) => [c, 'b'])) }));
const counts = async (): Promise<string[]> => [String(await s.db.value(`SELECT COUNT(*) FROM app.wide WHERE ${COLUMNS.map((c) => `${c} = 'a'`).join(' AND ')}`)), String(await s.db.value(`SELECT COUNT(*) FROM app.wide WHERE ${COLUMNS.map((c) => `${c} = 'b'`).join(' AND ')}`))];

test('UNDO-L10-20 (control): an update of exactly 20,000 values can be undone, and its undo is taken: it names no more values than the update did', async () => {
  assert.match(await s.agent.refusal('propose', { table: 'app.wide', reason: 'One row more.', operations: operations(501) }), /names 20040 values/);
  const change = await s.agent.call('propose', { table: 'app.wide', reason: 'Set every column.', operations: operations(500) });
  assert.equal((await approve(s, change.change_id)).status, 'applied');
  assert.deepEqual(await counts(), ['1', '500']);
  const undo = await s.agent.call('propose_undo', { change_id: change.change_id, reason: 'Set them back.' });
  assert.equal((await approve(s, undo.change_id)).status, 'applied');
  assert.deepEqual(await counts(), ['501', '0']);
});

test('UNDO-L10-21 (control): a delete is refused on MySQL, so no page promises to undo one', async () => {
  const said = await s.agent.refusal('propose', { table: 'app.wide', reason: 'Remove one.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /delete/i);
});
