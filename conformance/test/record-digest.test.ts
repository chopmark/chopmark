// Rulings R6-DIGEST-1 to R6-DIGEST-3: a change's digest is computed again from its record whenever
// serve loads the record to show it, decide it, apply it, or answer status or propose_undo.
//
// The digest was computed once, when the change was made, and after that only compared with the one
// the page's form sent back. So a pending record whose undo note was taken out by hand was shown with
// no warning, approved and applied. The cases need write access to the data directory, as such an
// edit does. mysql/record-digest.test.ts is the twin; helpers/edited-record.ts has the edits.
//
//   DIGEST-R6-01  each edit of a waiting update: the page and status say so in one sentence, it
//                 cannot be approved, and nothing is written;
//   DIGEST-R6-02  a delete whose undo note and summary are taken out: the same;
//   DIGEST-R6-03  the Inbox, after serve starts again, says it too;
//   DIGEST-R6-04  an applied change whose before value was edited: propose_undo proposes nothing,
//                 status says that the record was changed, and does not say that nothing was written;
//   DIGEST-R6-05  (control) an edit while the apply waits for a row lock: what is written is what was
//                 approved, since serve read the record once;
//   DIGEST-R6-06  (control) the keys of the record in another order, and other white space: the
//                 digest is over sorted keys, so the content is the same, and it is applied;
//   DIGEST-R6-07  (control) a field the digest does not cover on purpose (the agent's name, the
//                 estimate of the table's rows): still approved and applied;
//   DIGEST-R6-08  (control) changes made by an earlier release, named by CHOPMARK_TEST_RELEASE_COMMAND:
//                 shown, approved and applied by this build. src/record_digest_tests.rs holds records
//                 release 0.4.0 wrote, for a machine without that program.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer } from './helpers/chopmark.ts';
import { approvedOnDisk, approveEdited, edit, EDITS, propose, readRecord, reorderKeys, saysChanged, sentenceLacks, statusText, type Ground } from './helpers/edited-record.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE plain (id integer PRIMARY KEY, v text, w text);
INSERT INTO plain SELECT g, 'a', 'x' FROM generate_series(1, 99) g;
CREATE TABLE twin (id integer PRIMARY KEY, v text, w text);
INSERT INTO twin SELECT g, 'a', 'x' FROM generate_series(1, 99) g;
CREATE TABLE tickets (id integer PRIMARY KEY, title text);
INSERT INTO tickets VALUES (1, 'one'), (2, 'two');
CREATE FUNCTION stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER tickets_stamp BEFORE INSERT ON tickets FOR EACH ROW EXECUTE FUNCTION stamp();
`;
const TABLES = ['public.plain', 'public.twin', 'public.tickets'];
const EARLIER = process.env.CHOPMARK_TEST_RELEASE_COMMAND;

let s: Scenario;

const ground = (of: Scenario): Ground => ({
  agent: of.agent,
  browser: of.browser,
  dataDir: of.dataDir,
  named: (table) => `public.${table}`,
  rows: async () => JSON.stringify((await of.db.query("SELECT 'plain' AS t, p.* FROM plain p UNION ALL SELECT 'twin', t.* FROM twin t UNION ALL SELECT 'tickets', id, title, '' FROM tickets ORDER BY 1, 2")).rows),
});

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: TABLES });
});

after(async () => {
  await s?.stop();
});

async function restart(of: Scenario): Promise<void> {
  await of.agent.close().catch(() => {});
  await of.server.stop();
  of.server = await startServer({ cwd: of.projectDir, dir: of.dataDir, port: of.port });
  of.agent = await connectAgent(of.server.base, of.token);
  of.browser = await Browser.unlocked(of.port, PASSPHRASE);
}

test('DIGEST-R6-01: a waiting change whose record was edited is not approvable, never applied, and the page and status say so', async () => {
  const g = ground(s);
  const problems: string[] = [];
  for (const [i, { what, change }] of EDITS.entries()) problems.push(...(await approveEdited(g, await propose(g, i + 1), what, change)));
  assert.deepEqual(problems, []);
});

test('DIGEST-R6-02: a delete whose undo note and summary were taken out of its record is not approvable, and its row stays', async () => {
  const g = ground(s);
  const proposal = await s.agent.call('propose', { table: 'public.tickets', reason: 'Remove it.', operations: [{ delete: { id: '1' } }] });
  assert.match(proposal.message, /not be able to undo/, 'the premise: this delete has an undo note');
  assert.deepEqual(
    await approveEdited(g, proposal.change_id, 'the undo note is taken out', (r) => {
      assert.ok(r.undoNote && r.undoSummary);
      delete r.undoNote;
      delete r.undoSummary;
    }),
    [],
  );
});

test('DIGEST-R6-03: the Inbox says of an edited change that its record was changed after it was made', async () => {
  const id = await propose(ground(s), 20);
  edit(s.dataDir, id, (r) => void (r.reason = 'Another reason.'));
  await restart(s);
  const inbox = await s.browser.get(s.browser.path('/'));
  assert.ok(inbox.text.includes(id), 'the Inbox lists the change');
  assert.deepEqual(sentenceLacks('the Inbox', inbox.text), []);
});

test('DIGEST-R6-04: an applied change whose before value was edited: propose_undo proposes nothing, and status says the record was changed', async () => {
  const g = ground(s);
  const id = await propose(g, 30);
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(readRecord(s.dataDir, id).status, 'applied');
  edit(s.dataDir, id, (r) => void (r.rows[0].before[1] = 'edited'));
  const problems: string[] = [];
  const undo = await s.agent.raw('propose_undo', { change_id: id, reason: 'Put it back.' });
  if (!undo.isError) problems.push('propose_undo made a change from the edited record');
  if (!saysChanged(undo.text)) problems.push('propose_undo does not say that the record was changed after it was made');
  const status = await statusText(g, id);
  if (!saysChanged(status)) problems.push('status does not say that the record was changed after it was made');
  if (/nothing was written/i.test(status)) problems.push('status says that nothing was written, and the change was applied');
  assert.deepEqual(problems, []);
});

test('DIGEST-R6-05 (control): a record edited while its apply waits: what is written is what was approved', async () => {
  const g = ground(s);
  const id = await propose(g, 40);
  const other = await s.cluster.connect('app');
  try {
    await other.query('BEGIN');
    await other.query('SELECT 1 FROM plain WHERE id = 40 FOR UPDATE');
    const deciding = s.browser.decide(id, 'approve', PASSPHRASE);
    await approvedOnDisk(g, id);
    edit(s.dataDir, id, EDITS[2]!.change);
    await other.query('ROLLBACK');
    assert.equal((await deciding).status, 303);
  } finally {
    await other.end();
  }
  assert.deepEqual((await s.db.query('SELECT v FROM plain WHERE id = 40')).rows, [{ v: 'reviewed' }]);
  const record = readRecord(s.dataDir, id);
  assert.equal(record.status, 'applied');
  assert.equal(record.rows[0].after[1], 'reviewed', 'the record saved is the one that was approved');
});

test('DIGEST-R6-06 (control): the keys of a record in another order change nothing: it is shown, approved and applied', async () => {
  const g = ground(s);
  const id = await propose(g, 50);
  reorderKeys(s.dataDir, id);
  assert.ok(!saysChanged(await statusText(g, id)));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(readRecord(s.dataDir, id).status, 'applied');
  assert.deepEqual((await s.db.query('SELECT v FROM plain WHERE id = 50')).rows, [{ v: 'reviewed' }]);
});

test('DIGEST-R6-07 (control): the agent\'s name and the estimate of the table\'s rows are not covered: a change is approved with others', async () => {
  const g = ground(s);
  const id = await propose(g, 60);
  edit(s.dataDir, id, (r) => {
    r.agentName = 'another-agent';
    r.tableRowsEstimate = 5000;
  });
  assert.ok(!saysChanged((await s.browser.open(id)).html));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(readRecord(s.dataDir, id).status, 'applied');
});

test('DIGEST-R6-08 (control): changes made by an earlier release are shown, approved and applied', { skip: !EARLIER && 'CHOPMARK_TEST_RELEASE_COMMAND names no earlier release' }, async () => {
  const now = process.env.CHOPMARK_TEST_COMMAND;
  const mine = (): void => {
    if (now === undefined) delete process.env.CHOPMARK_TEST_COMMAND;
    else process.env.CHOPMARK_TEST_COMMAND = now;
  };
  process.env.CHOPMARK_TEST_COMMAND = EARLIER;
  let old: Scenario | undefined;
  try {
    old = await startScenario({ schema: SCHEMA, tables: TABLES });
    const ids = [await propose(ground(old), 1)];
    for (const [table, operation] of [['public.plain', { insert: { id: '200', v: 'new' } }], ['public.tickets', { delete: { id: '1' } }]] as const) {
      ids.push((await old.agent.call('propose', { table, reason: 'Made by the earlier release.', operations: [operation] })).change_id);
    }
    assert.ok(readRecord(old.dataDir, ids[2]!).undoNote, 'the delete has an undo note');
    mine();
    await restart(old);
    assert.ok(!saysChanged((await old.browser.get(old.browser.path('/'))).text));
    for (const id of ids) {
      assert.ok(!saysChanged(await statusText(ground(old), id)));
      const { digest } = await old.browser.open(id, '?decide=approve');
      assert.equal(digest, readRecord(old.dataDir, id).digest);
      assert.equal((await old.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
      const record = readRecord(old.dataDir, id);
      assert.equal(record.status, 'applied', record.statusReason);
    }
    // And the undo of one of them.
    const undo = await old.agent.call('propose_undo', { change_id: ids[0], reason: 'Put it back.' });
    assert.equal((await old.browser.decide(undo.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.deepEqual((await old.db.query('SELECT v FROM plain WHERE id IN (1, 200) ORDER BY id')).rows, [{ v: 'a' }, { v: 'new' }]);
  } finally {
    mine();
    await old?.stop();
  }
});
