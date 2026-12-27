// Twin of ../record-digest.test.ts on MySQL (rulings R6-DIGEST-1 to R6-DIGEST-3): a change's digest is
// computed again whenever serve loads its record to show it, decide it, apply it or answer about it.
// The code is shared by the engines; ../helpers/edited-record.ts has the edits. MySQL makes no undo
// note, since it takes no deletes, so DIGEST-R6-02 has no twin.
//
//   DIGEST-R6-21  each edit of a waiting update: the page and status say so in one sentence, it
//                 cannot be approved, and nothing is written;
//   DIGEST-R6-23  the Inbox, after serve starts again, says it too;
//   DIGEST-R6-24  an applied change whose before value was edited: propose_undo proposes nothing;
//   DIGEST-R6-25  (control) an edit while the apply waits for a row lock: what was approved is written;
//   DIGEST-R6-26  (control) the keys of the record in another order: approved and applied;
//   DIGEST-R6-28  (control) a change made by an earlier release, named by CHOPMARK_TEST_RELEASE_COMMAND:
//                 shown, approved and applied by this build.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { approvedOnDisk, approveEdited, edit, EDITS, propose, readRecord, reorderKeys, saysChanged, sentenceLacks, statusText, type Ground } from '../helpers/edited-record.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const values = Array.from({ length: 99 }, (_, i) => `(${i + 1}, 'a', 'x')`).join(', ');
const SCHEMA = ['plain', 'twin'].map((t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, v VARCHAR(20), w VARCHAR(20)) ENGINE=InnoDB; INSERT INTO ${t} VALUES ${values};`).join('\n');
const TABLES = ['app.plain', 'app.twin'];
const EARLIER = process.env.CHOPMARK_TEST_RELEASE_COMMAND;

let s: MysqlScenario;

const ground = (of: MysqlScenario): Ground => ({
  agent: of.agent,
  browser: of.browser,
  dataDir: of.dataDir,
  named: (table) => `app.${table}`,
  rows: async () => JSON.stringify([await of.db.rows('SELECT * FROM app.plain ORDER BY id'), await of.db.rows('SELECT * FROM app.twin ORDER BY id')]),
});

const valueOf = async (id: number): Promise<unknown> => (await s.db.rows(`SELECT v FROM app.plain WHERE id = ${id}`)).map((r) => Object.values(r)[0])[0];

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES });
});

after(async () => {
  await s?.stop();
});

test('DIGEST-R6-21: a waiting change whose record was edited is not approvable, never applied, and the page and status say so', async () => {
  const g = ground(s);
  const problems: string[] = [];
  for (const [i, { what, change }] of EDITS.entries()) problems.push(...(await approveEdited(g, await propose(g, i + 1), what, change)));
  assert.deepEqual(problems, []);
});

test('DIGEST-R6-23: the Inbox says of an edited change that its record was changed after it was made', async () => {
  const id = await propose(ground(s), 20);
  edit(s.dataDir, id, (r) => void (r.reason = 'Another reason.'));
  await restartServe(s);
  const inbox = await s.browser.get(s.browser.path('/'));
  assert.ok(inbox.text.includes(id), 'the Inbox lists the change');
  assert.deepEqual(sentenceLacks('the Inbox', inbox.text), []);
});

test('DIGEST-R6-24: an applied change whose before value was edited: propose_undo proposes nothing, and status says the record was changed', async () => {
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

test('DIGEST-R6-25 (control): a record edited while its apply waits: what is written is what was approved', async () => {
  const g = ground(s);
  const id = await propose(g, 40);
  const other = await s.mysql.root('app');
  try {
    await other.exec('BEGIN');
    await other.rows('SELECT 1 FROM app.plain WHERE id = 40 FOR UPDATE');
    const deciding = s.browser.decide(id, 'approve', PASSPHRASE);
    await approvedOnDisk(g, id);
    edit(s.dataDir, id, EDITS[2]!.change);
    await other.exec('ROLLBACK');
    assert.equal((await deciding).status, 303);
  } finally {
    await other.end();
  }
  assert.equal(await valueOf(40), 'reviewed');
  const record = readRecord(s.dataDir, id);
  assert.equal(record.status, 'applied', record.statusReason);
  assert.equal(record.rows[0].after[1], 'reviewed', 'the record saved is the one that was approved');
});

test('DIGEST-R6-26 (control): the keys of a record in another order change nothing: it is shown, approved and applied', async () => {
  const g = ground(s);
  const id = await propose(g, 50);
  reorderKeys(s.dataDir, id);
  assert.ok(!saysChanged(await statusText(g, id)));
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal(readRecord(s.dataDir, id).status, 'applied');
  assert.equal(await valueOf(50), 'reviewed');
});

test('DIGEST-R6-28 (control): a change made by an earlier release is shown, approved and applied', { skip: !EARLIER && 'CHOPMARK_TEST_RELEASE_COMMAND names no earlier release' }, async () => {
  const now = process.env.CHOPMARK_TEST_COMMAND;
  const mine = (): void => {
    if (now === undefined) delete process.env.CHOPMARK_TEST_COMMAND;
    else process.env.CHOPMARK_TEST_COMMAND = now;
  };
  process.env.CHOPMARK_TEST_COMMAND = EARLIER;
  let old: MysqlScenario | undefined;
  try {
    old = await startMysqlScenario({ schema: SCHEMA, tables: TABLES });
    const id = await propose(ground(old), 1);
    mine();
    await restartServe(old);
    assert.ok(!saysChanged((await old.browser.get(old.browser.path('/'))).text));
    assert.ok(!saysChanged(await statusText(ground(old), id)));
    const { digest } = await old.browser.open(id, '?decide=approve');
    assert.equal(digest, readRecord(old.dataDir, id).digest);
    assert.equal((await old.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const record = readRecord(old.dataDir, id);
    assert.equal(record.status, 'applied', record.statusReason);
  } finally {
    mine();
    await old?.stop();
  }
});
