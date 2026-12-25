// Twin of ../record-undo.test.ts on MySQL: an undo rests only on what the digest covers (rulings R7-UNDO-1
// and -2), a mark of the earlier rules never makes a record trusted more (R7-EARLIER-1), and what the
// receipt and the lists say of an edited record (R7-RECEIPT-1, R7-LISTS-1).
//
// On MySQL only an update has an undo: Chopmark takes no deletes there, so none can be proposed, and the
// undo of an insert would be one. Recovery never finds that a change was applied, so no undo rests on
// what it read: UNDO-R7-24 checks that.
//
//   UNDO-R7-22     an update, the row changed since, and appliedRows set to what it is now;
//   UNDO-R7-23     (control) an insert, the same: there is no undo;
//   UNDO-R7-24     (control) attempt.readBack edited while the outcome is unknown: recovery does not make
//                  the change applied, and there is no undo;
//   UNDO-R7-25     (control) nothing edited: an update is undone, values MySQL made included;
//   UNDO-R7-27     (control) the same for an update that release 0.4.0 or later applied, named by
//                  CHOPMARK_TEST_RELEASE_COMMAND;
//   EARLIER-R7-21  an applied change, a before value edited, and each mark of the earlier rules: no undo;
//   EARLIER-R7-22  a waiting change, edited, and each mark: the page and status say why it is refused,
//                  and it is never written;
//   RECEIPT-R7-21  the receipt of an edited change does not offer the undo that is refused;
//   LISTS-R7-21    the Inbox and History mark an edited change while serve runs, and nobody opened it.
//   MARK-R8-21     a decided change, a before value edited, and each mark of the earlier rules: the page,
//                  History and status say that the record was changed (R8-MARK-1);
//   MARK-R8-22     (control) the mark alone: nothing is said of an edit.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep } from '../helpers/chopmark.ts';
import { apply, decidedAndMarked, EARLIER_MARKS, edit, forgetOutcome, listItem, marked, propose, readRecord, saysChanged, saysEarlierRules, statusText, undoRefused, type Ground } from '../helpers/edited-record.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const values = Array.from({ length: 99 }, (_, i) => `(${i + 1}, 'a', 'x')`).join(', ');
const SCHEMA = `
CREATE TABLE plain (id INT PRIMARY KEY, v VARCHAR(20), w VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO plain VALUES ${values};
CREATE TABLE made (id INT PRIMARY KEY, v VARCHAR(20), n DECIMAL(20, 5) DEFAULT 1.5, twice INT GENERATED ALWAYS AS (CHAR_LENGTH(v) * 2) STORED, half INT GENERATED ALWAYS AS (CHAR_LENGTH(v) DIV 2) VIRTUAL) ENGINE=InnoDB;
INSERT INTO made (id, v) VALUES (1, 'one'), (2, 'two');
`;
const TABLES = ['app.plain', 'app.made'];
const EARLIER = process.env.CHOPMARK_TEST_RELEASE_COMMAND;

let s: MysqlScenario;

const ground = (of: MysqlScenario): Ground => ({
  agent: of.agent,
  browser: of.browser,
  dataDir: of.dataDir,
  named: (table) => `app.${table}`,
  rows: async () => JSON.stringify([await of.db.rows('SELECT * FROM app.plain ORDER BY id'), await of.db.rows('SELECT * FROM app.made ORDER BY id')]),
});

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES });
});

after(async () => {
  await s?.stop();
});

async function applied(of: MysqlScenario, operation: unknown, table = 'plain'): Promise<string> {
  const { change_id } = await of.agent.call('propose', { table: `app.${table}`, reason: 'Change it.', operations: [operation] });
  await apply(ground(of), change_id);
  return change_id;
}

const valueOf = async (id: number): Promise<unknown> => (await s.db.rows(`SELECT v FROM app.plain WHERE id = ${id}`)).map((r) => Object.values(r)[0])[0];

test('UNDO-R7-22: an updated row changed since: appliedRows edited to what it is now does not let the undo overwrite it', async () => {
  const id = await applied(s, { key: { id: '2' }, set: { v: 'new' } });
  await s.db.exec("UPDATE app.plain SET v = 'later work' WHERE id = 2");
  assert.match(await s.agent.refusal('propose_undo', { change_id: id, reason: 'Put it back.' }), /changed since the change was applied/, 'the premise: the row is not as the change left it');
  edit(s.dataDir, id, (r) => void (r.appliedRows[0][1] = 'later work'));
  assert.deepEqual(await undoRefused(ground(s), id, 'appliedRows holds the row as it is now', saysChanged), []);
  assert.equal(await valueOf(2), 'later work');
});

test('UNDO-R7-23 (control): an inserted row changed since, and appliedRows edited: there is no undo of an insert', async () => {
  const id = await applied(s, { insert: { id: '201', v: 'new', w: 'x' } });
  await s.db.exec("UPDATE app.plain SET v = 'later work' WHERE id = 201");
  edit(s.dataDir, id, (r) => void (r.appliedRows[0][1] = 'later work'));
  assert.deepEqual(await undoRefused(ground(s), id, 'an insert', () => true), []);
  assert.equal(await valueOf(201), 'later work');
});

test('UNDO-R7-24 (control): attempt.readBack edited while the outcome is unknown: recovery does not call the change applied, and there is no undo', async () => {
  const id = await applied(s, { key: { id: '11' }, set: { v: 'new' } });
  await s.db.exec("UPDATE app.plain SET v = 'later work' WHERE id = 11");
  await s.agent.close().catch(() => {});
  await s.server.stop();
  edit(s.dataDir, id, (r) => {
    forgetOutcome(r);
    r.attempt.readBack[0][1] = 'later work';
  });
  await restartServe(s);
  for (let i = 0; i < 150 && !readRecord(s.dataDir, id).recovery; i += 1) await sleep(100);
  const record = readRecord(s.dataDir, id);
  assert.ok(record.recovery, 'recovery read the change');
  assert.equal(record.status, 'unknown', record.statusReason);
  assert.deepEqual(await undoRefused(ground(s), id, 'an unknown change', () => true), []);
  assert.equal(await valueOf(11), 'later work');
});

async function undone(of: MysqlScenario, ids: string[], before: string): Promise<void> {
  const g = ground(of);
  assert.notEqual(await g.rows(), before, 'the premise: the changes were written');
  for (const id of ids) {
    assert.ok(!saysChanged(await statusText(g, id)));
    await apply(g, (await of.agent.call('propose_undo', { change_id: id, reason: 'Put it back.' })).change_id);
  }
  assert.equal(await g.rows(), before);
}

test('UNDO-R7-25 (control): with nothing edited an update is undone, columns that MySQL fills included', async () => {
  const before = await ground(s).rows();
  await undone(s, [await applied(s, { key: { id: '20' }, set: { v: 'new' } }), await applied(s, { key: { id: '1' }, set: { v: 'longer than it was' } }, 'made')], before);
});

test('UNDO-R7-27 (control): updates applied by an earlier release are undone by this build', { skip: !EARLIER && 'CHOPMARK_TEST_RELEASE_COMMAND names no earlier release' }, async () => {
  const now = process.env.CHOPMARK_TEST_COMMAND;
  const mine = (): void => {
    if (now === undefined) delete process.env.CHOPMARK_TEST_COMMAND;
    else process.env.CHOPMARK_TEST_COMMAND = now;
  };
  process.env.CHOPMARK_TEST_COMMAND = EARLIER;
  let old: MysqlScenario | undefined;
  try {
    old = await startMysqlScenario({ schema: SCHEMA, tables: TABLES });
    const before = await ground(old).rows();
    const ids = [await applied(old, { key: { id: '1' }, set: { v: 'new' } }), await applied(old, { key: { id: '2' }, set: { v: 'longer than it was' } }, 'made')];
    mine();
    await restartServe(old);
    await undone(old, ids, before);
  } finally {
    mine();
    await old?.stop();
  }
});

test('EARLIER-R7-21: an applied change with a mark of the earlier rules has no undo, so a mark never makes an edited record trusted', async () => {
  const problems: string[] = [];
  for (const [i, { field, value }] of EARLIER_MARKS.entries()) {
    for (const edited of [true, false]) {
      const id = await applied(s, { key: { id: String(50 + i * 2 + Number(edited)) }, set: { v: 'new' } });
      edit(s.dataDir, id, (r) => {
        if (edited) r.rows[0].before[1] = 'edited';
        r[field] = value;
      });
      problems.push(...(await undoRefused(ground(s), id, `${field}${edited ? ', and a before value edited' : ''}`, saysEarlierRules)));
    }
  }
  assert.deepEqual(problems, []);
});

test('EARLIER-R7-22: a waiting change with a mark of the earlier rules: the page and status say that it is refused for them, and it is never written', async () => {
  const g = ground(s);
  const problems: string[] = [];
  for (const [i, { field, value }] of EARLIER_MARKS.entries()) {
    const id = await propose(g, 60 + i);
    const before = await g.rows();
    edit(s.dataDir, id, (r) => {
      r.operations[0].set.v = 'edited';
      r.rows[0].asked.v = 'edited';
      r.rows[0].after[1] = 'edited';
      r[field] = value;
    });
    if (!saysEarlierRules(await statusText(g, id))) problems.push(`${field}: status does not say it`);
    if (!saysEarlierRules((await s.browser.open(id)).html)) problems.push(`${field}: the page does not say it`);
    await s.browser.decide(id, 'approve', PASSPHRASE);
    if (['applied', 'approved'].includes(readRecord(s.dataDir, id).status)) problems.push(`${field}: it was applied`);
    if ((await g.rows()) !== before) problems.push(`${field}: it was written`);
  }
  assert.deepEqual(problems, []);
});

test('RECEIPT-R7-21: the receipt of an applied change whose record was edited does not offer to reverse it', async () => {
  const offersUndo = (html: string): boolean => /To reverse this|Undo Chopmark change/.test(html);
  const id = await applied(s, { key: { id: '70' }, set: { v: 'new' } });
  assert.ok(offersUndo((await s.browser.open(id)).html), 'the premise: the receipt offers it before the edit');
  edit(s.dataDir, id, (r) => void (r.rows[0].after[1] = 'edited'));
  const { html } = await s.browser.open(id);
  assert.ok(saysChanged(html), 'the page says that the record was changed');
  assert.ok(!offersUndo(html), 'the receipt offers an undo that propose_undo refuses');
});

test('LISTS-R7-21: the Inbox and History mark a change whose record was edited while serve runs, before anyone opens it', async () => {
  const g = ground(s);
  const waiting = [await propose(g, 80), await propose(g, 81), await propose(g, 82)];
  const decided = [await applied(s, { key: { id: '85' }, set: { v: 'new' } }), await applied(s, { key: { id: '86' }, set: { v: 'new' } }), await applied(s, { key: { id: '87' }, set: { v: 'new' } })];
  for (const id of [waiting[1]!, decided[1]!]) edit(s.dataDir, id, (r) => void (r.reason = 'Another reason.'));
  const marks = async (page: string, ids: string[]): Promise<boolean[]> => {
    const { text } = await s.browser.get(s.browser.path(page));
    const items = ids.map((id) => listItem(text, id));
    assert.ok(items.every(Boolean), `${page} lists the three changes`);
    return items.map(marked);
  };
  assert.deepEqual({ inbox: await marks('/', waiting), history: await marks('/history', decided) }, { inbox: [false, true, false], history: [false, true, false] });
});

test('MARK-R8-21: an edited record of a decided change is called changed whatever mark of the earlier rules it holds', async () => {
  assert.deepEqual(await decidedAndMarked(ground(s), await applied(s, { key: { id: '90' }, set: { v: 'new' } }), true), []);
});

test('MARK-R8-22 (control): a decided change with such a mark and nothing edited is not called changed', async () => {
  assert.deepEqual(await decidedAndMarked(ground(s), await applied(s, { key: { id: '91' }, set: { v: 'new' } }), false), []);
});
