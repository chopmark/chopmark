// Design section 22.5: foreign keys to tables the agent was not given. A foreign
// key's check runs as the other table's owner, so its pass or fail tells the agent
// about rows it cannot read.
//   - A column is locked when it is part of a foreign key whose other end is not a
//     chosen table, either way: a key that points out of the table, and a key in
//     another table that points at it, whatever its ON UPDATE action.
//   - A locked column cannot be asked for in propose; the reason says the key
//     reaches a table the agent was not given.
//   - A key whose other end is a chosen table, or the same table, changes nothing.
//   - A key added after the review stops the apply.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE secrets (code text PRIMARY KEY, note text);
INSERT INTO secrets VALUES ('known', 'hidden'), ('a', 'hidden too');
CREATE TABLE orders (id integer PRIMARY KEY, secret_code text REFERENCES secrets (code), v text);
INSERT INTO orders VALUES (1, 'known', 'a'), (2, 'known', 'a');
CREATE TABLE accounts (id integer PRIMARY KEY, handle text UNIQUE, v text);
INSERT INTO accounts VALUES (1, 'h1', 'a');
CREATE TABLE audit (id integer PRIMARY KEY, account_handle text REFERENCES accounts (handle));
INSERT INTO audit VALUES (1, 'h1');
CREATE TABLE parents (id integer PRIMARY KEY, v text);
INSERT INTO parents VALUES (1, 'a'), (2, 'b');
CREATE TABLE kids (id integer PRIMARY KEY, parent_id integer REFERENCES parents (id), v text);
INSERT INTO kids VALUES (1, 1, 'a');
CREATE TABLE tree (id integer PRIMARY KEY, up integer REFERENCES tree (id), v text);
INSERT INTO tree VALUES (1, NULL, 'root'), (2, 1, 'leaf');
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.orders', 'public.accounts', 'public.parents', 'public.kids', 'public.tree'] });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function column(table: string, name: string): any {
  return described.tables.find((t: { table: string }) => t.table === table).columns.find((c: { name: string }) => c.name === name);
}

async function applied(table: string, key: string, set: Record<string, string | null>): Promise<void> {
  const proposal = await s.agent.call('propose', { table, reason: 'A change to a key.', operations: [{ key: { id: key }, set }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
}

test('foreign key reach: a column of a key that points to a table the agent was not given cannot be asked for, whatever value is guessed', async () => {
  for (const guess of ['known', 'guess']) {
    const said = await s.agent.refusal('propose', { table: 'public.orders', reason: 'Probe a hidden table.', operations: [{ key: { id: '1' }, set: { secret_code: guess } }] });
    assert.match(said, /column "secret_code" cannot be changed: it is part of the foreign key "orders_secret_code_fkey", which points to public\.secrets, a table the agent was not given/);
    assert.doesNotMatch(said, /violates foreign key/);
  }
  const c = column('public.orders', 'secret_code');
  assert.equal(c.changeable, false);
  assert.match(JSON.stringify(c), /a table the agent was not given/);
  // The table's other columns can still be changed.
  assert.equal(column('public.orders', 'v').changeable, true);
  await applied('public.orders', '1', { v: 'known' });
});

test('foreign key reach: a column another table\'s key points at is locked, with no ON UPDATE action too', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.accounts', reason: 'Probe who references it.', operations: [{ key: { id: '1' }, set: { handle: 'h2' } }] });
  assert.match(said, /column "handle" cannot be changed: it is part of the foreign key "audit_account_handle_fkey", which points at it from public\.audit, a table the agent was not given/);
  assert.equal(column('public.accounts', 'handle').changeable, false);
  assert.equal((await rowsAsText(s.db, 'accounts'))[0]!.handle, 'h1');
});

test('foreign key reach: a key to a chosen table, or to the same table, changes nothing', async () => {
  assert.equal(column('public.kids', 'parent_id').changeable, true);
  assert.equal(column('public.parents', 'id').changeable, true);
  assert.equal(column('public.tree', 'up').changeable, true);
  await applied('public.kids', '1', { parent_id: '2' });
  await applied('public.tree', '2', { up: null });
});

test('foreign key reach: a key to a table the agent was not given, added after the review, stops the apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.orders', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'known' } }] });
  await s.db.query('ALTER TABLE orders ADD CONSTRAINT orders_v_fkey FOREIGN KEY (v) REFERENCES secrets (code)');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', JSON.stringify(status));
    assert.equal((await rowsAsText(s.db, 'orders'))[1]!.v, 'a');
  } finally {
    await s.db.query('ALTER TABLE orders DROP CONSTRAINT orders_v_fkey');
  }
});
