// Whose name a change carries when several clients share serve and its one token, on MySQL (rulings
// R-CN-1 to R-CN-4). The name is chosen in src/mcp.rs, before any engine is asked, so
// ../client-name.test.ts has most of the cases, and these four hold the same on MySQL's records.
// Written by the test author before the fix.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { NamedClient, answered, assertNamed, assertOwnOrNone, assertUnnamed, recordOf, request } from '../helpers/named-client.ts';
import { PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const A = 'first-client';
const B = 'second-client';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: `CREATE TABLE things (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB; INSERT INTO things VALUES (1, 'a'), (2, 'b'), (3, 'c'), (4, 'd'), (5, 'e'), (6, 'f');`,
    tables: ['app.things'],
    noAgent: true,
  });
});

after(async () => {
  await s?.stop();
});

let row = 0;
const change = (reason: string) => ({ table: 'app.things', reason, operations: [{ key: { id: String(++row) }, set: { v: `new ${row}` } }] });

// First in the file: serve has heard from no other client.
test('NAME-CN-31 (control): on MySQL, one client: the name it gave on connecting is recorded and shown', async () => {
  const a = await NamedClient.connect(s, A);
  await assertNamed(s, await a.propose(change('From the only client.')), A, 'the change');
});

test('NAME-CN-32: on MySQL, A and B connect and propose in turn: each change is its own client\'s', async () => {
  const a = await NamedClient.connect(s, A);
  const b = await NamedClient.connect(s, B);
  const first = await a.propose(change('From A.'));
  const second = await b.propose(change('From B.'));
  await assertOwnOrNone(s, first, a, [B], 'A\'s change');
  await assertOwnOrNone(s, second, b, [A], 'B\'s change');
});

test('NAME-CN-33: on MySQL, a request with no session and no name, after A connected: its change has no name', async () => {
  await NamedClient.connect(s, A);
  const r = await request(s, 'tools/call', { name: 'propose', arguments: change('No session, no name.') });
  await assertUnnamed(s, JSON.parse(answered(r)).change_id, [A], 'its change');
});

test('NAME-CN-34: on MySQL, A proposes the undo of B\'s change, B connected last: the undo is not B\'s', async () => {
  const a = await NamedClient.connect(s, A);
  const b = await NamedClient.connect(s, B);
  const id = await b.propose(change('From B.'));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  await waitFor('B\'s change to be applied', async () => recordOf(s, id).status === 'applied');
  const undo = await a.propose({ change_id: id, reason: 'A takes it back.' }, 'propose_undo');
  assert.equal(recordOf(s, undo).undoOf, id);
  await assertOwnOrNone(s, undo, a, [B], 'A\'s undo');
  await assertOwnOrNone(s, id, b, [A], 'B\'s change');
});
