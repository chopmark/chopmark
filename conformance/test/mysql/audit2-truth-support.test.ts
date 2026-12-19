// Audit M4, findings M4-13 and M4-14 (low): two refusals whose reasons were false.
//
//   M4-13  an indexed VIRTUAL generated column stopped every update of its table, saying a
//          foreign key could carry the change; no foreign key can point at a virtual column
//          (MySQL 26.10), so updates are possible; since ruling H1 (tenth round) not of a column
//          the indexed expression reads, which counts as part of an index;
//   M4-14  a STORED generated column in a foreign key to a table not given: inserts are
//          refused (rightly), but the refusal said the column "must be given as null ... left out
//          it would take its default", and describe said inserts were possible. Now describe
//          and the refusal give one true reason.
//   M4-18  describe called a column changeable on a table that takes no updates.
//
// Bugs these catch: the wide refusal kept for virtual columns; a false reason; describe and
// propose disagreeing.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { rowArrays } from './helpers/inspect.ts';
import { PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE people (
  id INT PRIMARY KEY,
  first VARCHAR(20) NOT NULL,
  last VARCHAR(20) NOT NULL,
  note VARCHAR(20) NOT NULL,
  full_name VARCHAR(41) AS (CONCAT(first, ' ', last)) VIRTUAL,
  KEY (full_name)
) ENGINE=InnoDB;
INSERT INTO people (id, first, last, note) VALUES (1, 'Ada', 'Lovelace', 'n1'), (2, 'Alan', 'Turing', 'n2');
CREATE TABLE hidden_parent (g INT PRIMARY KEY) ENGINE=InnoDB;
INSERT INTO hidden_parent VALUES (10), (20);
CREATE TABLE kid (
  id INT PRIMARY KEY,
  a INT NOT NULL,
  g INT AS (a * 10) STORED,
  KEY (g),
  CONSTRAINT kid_g FOREIGN KEY (g) REFERENCES hidden_parent (g)
) ENGINE=InnoDB;
INSERT INTO kid (id, a) VALUES (1, 1);
CREATE TABLE stamped (
  id INT PRIMARY KEY,
  note VARCHAR(20) NOT NULL,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  KEY (updated_at)
) ENGINE=InnoDB;
INSERT INTO stamped (id, note) VALUES (1, 'n');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.people', 'app.kid', 'app.stamped'] });
});

after(async () => {
  await s?.stop();
});

async function applied(table: string, key: Record<string, string>, set: Record<string, string>): Promise<any> {
  const proposal = await s.agent.call('propose', { table, reason: 'Fix a value.', operations: [{ key, set }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: proposal.change_id });
}

// Tenth round (dispute D-4; ruling H1, M6-rulings.md Addendum 8): a column that an indexed virtual
// column is computed from counts as part of an index, because writing it moves an index entry. So the
// update of `first` (read by full_name) is refused with that reason and the row is left as it was; the
// update of `note` (read by no index) still applies. What M4-13 proved stays: the indexed virtual
// column does not stop the table's updates, and no reason speaks of a foreign key.
test('M4-13: a table with an indexed VIRTUAL generated column takes updates of a column no index reads; a column the indexed expression reads is part of an index (H1)', async () => {
  const described = await s.agent.call('describe', {});
  const people = described.tables.find((t: any) => t.table === 'app.people');
  assert.ok(people, JSON.stringify(described.tables.map((t: any) => t.table)));
  assert.equal(people.actions.update.possible, true, JSON.stringify(people.reasons));
  assert.ok(!JSON.stringify(people).includes('could carry'), JSON.stringify(people));
  const one = await applied('app.people', { id: '1' }, { note: 'changed' });
  assert.equal(one.status, 'applied', one.status_reason);
  const cols = Object.fromEntries(people.columns.map((c: any) => [c.name, c]));
  for (const name of ['first', 'last']) {
    assert.equal(cols[name].changeable, false, `${name} is read by the indexed full_name: ${JSON.stringify(cols[name])}`);
    assert.match(String(cols[name].note), /index/, JSON.stringify(cols[name]));
  }
  assert.equal(cols.note.changeable, true, JSON.stringify(cols.note));
  const said = await s.agent.refusal('propose', { table: 'app.people', reason: 'Change a first name.', operations: [{ key: { id: '2' }, set: { first: 'Alonzo' } }] });
  assert.match(said, /^Operation 1: column "first" cannot be changed: /, said);
  assert.match(said, /\bindex\b/, `the reason is the index the column is computed into: ${said}`);
  assert.doesNotMatch(said, /could carry|foreign key/i, said);
  assert.deepEqual(await rowArrays(s.db, 'app.people'), [
    ['1', 'Ada', 'Lovelace', 'changed', 'Ada Lovelace'],
    ['2', 'Alan', 'Turing', 'n2', 'Alan Turing'],
  ]);
});

test('M4-14: inserts into a table whose STORED generated column is in a foreign key to a table not given: describe and propose refuse with one true reason', async () => {
  const described = await s.agent.call('describe', {});
  const kid = described.tables.find((t: any) => t.table === 'app.kid');
  assert.ok(kid);
  assert.equal(kid.actions.insert.possible, false, JSON.stringify(kid));
  const reason = /column g is generated by MySQL and part of the foreign key "kid_g", which points to app\.hidden_parent, a table the agent was not given/;
  // One reason, and it is this one (a second, untrue reason beside it would pass a count of matches).
  assert.equal(kid.actions.insert.reasons.length, 1, JSON.stringify(kid.actions.insert));
  assert.match(kid.actions.insert.reasons[0], reason);
  const said = await s.agent.refusal('propose', { table: 'app.kid', reason: 'Add a row.', operations: [{ insert: { id: '2', a: '2' } }] });
  assert.match(said, reason);
  assert.doesNotMatch(said, /must be given as null|take its default/);
  assert.deepEqual(await rowArrays(s.db, 'app.kid'), [['1', '1', '10']]);
});

test('M4-18: on a table that takes no updates, describe calls no column changeable', async () => {
  const described = await s.agent.call('describe', {});
  const stamped = described.tables.find((t: any) => t.table === 'app.stamped');
  assert.ok(stamped);
  assert.equal(stamped.actions.update.possible, false, JSON.stringify(stamped.reasons));
  const note = stamped.columns.find((c: any) => c.name === 'note');
  assert.ok(note, JSON.stringify(stamped.columns));
  assert.deepEqual([note.changeable, note.note], [false, 'not changeable: this table takes no updates (see its reasons)']);
});
