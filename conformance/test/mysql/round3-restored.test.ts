// Ruling R3-3 (M5-rulings.md; audit M5-2, M5-6): a record with no attempt, read from disk.
//   - "COMMIT was never sent" is known only inside the apply that did not send it. For a record
//     read from disk with no attempt and no marker row, recovery says "not applied" only when the
//     rows hold the before image, as it does with an attempt. Otherwise the change is unknown.
//   - Recovery touches the table (the metadata lock) before it reads the table's shape, with or
//     without an attempt.
//
// The audit's script b2 (engines/A5/B/scripts/b2-restore.ts, R3): the apply is paused at its
// marker INSERT, the data directory is copied (the record: approved, no attempt), the apply then
// commits (applied). Later serve is stopped, the copy restored and serve started: the change is
// unknown again, with no attempt on record; recovery decides. Each case damages what recovery
// will find before it runs:
//
//   MY-R3-RESTORE-01 (R3c)  marker row deleted, the row changed to a third value: unknown (fix2: not applied);
//   MY-R3-RESTORE-02 (R3a)  marker kept, the row changed: unknown;
//   MY-R3-RESTORE-03 (R3b)  marker deleted, the row left at its after value: unknown;
//   MY-R3-RESTORE-04        marker deleted, the row put back to its before value: not applied (the control);
//   MY-R3-RESTORE-05        marker deleted, a column added to the table: unknown (fix2: not applied);
//   MY-R3-RESTORE-06        an insert: marker deleted, the inserted row's key given other values: unknown;
//   MY-R3-RESTORE-07 (M5-6) recovery of a change with no attempt touches the table before it reads its shape.
//
// In each: recovery writes nothing, and puts no marker back.
//
// Assumptions: A32, A-R3-11 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { cpSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, hexText, markers, rowsAsText } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE restored_rows (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO restored_rows VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a');
CREATE TABLE restored_orders (id INT AUTO_INCREMENT PRIMARY KEY, item VARCHAR(60) NOT NULL) ENGINE=InnoDB;
`;
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const FAST = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const MARKER_INSERT = /^\s*INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i;

let s: MysqlScenario;

interface Restorable {
  changeId: string;
  backup: string;
}
const cases = new Map<string, Restorable>();

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.restored_rows', 'app.restored_orders'], viaProxy: true, serveEnv: SLOW });
  // Every change is applied for real, with a backup of the data directory taken while its apply
  // was paused at the marker INSERT: approved, no attempt on record.
  const plan: [string, object][] = [
    ['01', { table: 'app.restored_rows', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'after1' } }] }],
    ['02', { table: 'app.restored_rows', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'after2' } }] }],
    ['03', { table: 'app.restored_rows', reason: 'Change v.', operations: [{ key: { id: '3' }, set: { v: 'after3' } }] }],
    ['04', { table: 'app.restored_rows', reason: 'Change v.', operations: [{ key: { id: '4' }, set: { v: 'after4' } }] }],
    ['05', { table: 'app.restored_rows', reason: 'Change v.', operations: [{ key: { id: '5' }, set: { v: 'after5' } }] }],
    ['06', { table: 'app.restored_orders', reason: 'One order.', operations: [{ insert: { item: 'widget' } }] }],
  ];
  for (const [name, proposal] of plan) {
    const p = await s.agent.call('propose', proposal);
    const paused = s.proxy!.arm(MARKER_INSERT, 'pause');
    const decided = s.browser.decide(p.change_id, 'approve', PASSPHRASE);
    await paused;
    const record = changeFiles(s.dataDir).find((c) => c.id === p.change_id);
    assert.equal(record?.status, 'approved');
    assert.ok(!record?.attempt, 'no attempt on record at the marker INSERT');
    const backup = join(s.projectDir, `backup-${name}`);
    cpSync(s.dataDir, backup, { recursive: true });
    s.proxy!.release('forward');
    assert.equal((await decided).status, 303);
    assert.equal((await s.agent.call('status', { change_id: p.change_id })).status, 'applied');
    cases.set(name, { changeId: p.change_id, backup });
  }
});

after(async () => {
  if (s?.proxy?.holding()) s.proxy.release('drop');
  await s?.stop();
});

/** Stops serve, restores a backup of the data directory, runs `damage` as root, starts serve with a short recovery interval. */
async function restore(c: Restorable, damage: string): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  rmSync(s.dataDir, { recursive: true, force: true });
  cpSync(c.backup, s.dataDir, { recursive: true });
  if (damage) await s.db.exec(damage);
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: FAST });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

/** Waits for a decision or three recovery rounds, then a little more, and returns the status. */
async function decided(changeId: string): Promise<any> {
  await waitFor('a decision or three recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: changeId });
    return (st.recovery?.attempts ?? 0) >= 3 || (st.status !== 'unknown' && st.status !== 'approved') ? st : undefined;
  }, 30_000);
  await sleep(600);
  return s.agent.call('status', { change_id: changeId });
}

function deleteMarker(changeId: string): string {
  return `DELETE FROM chopmark.applied WHERE change_id = ${hexText(changeId)};`;
}

async function rowV(id: number): Promise<string | null> {
  return (await rowsAsText(s.db, 'app.restored_rows')).find((r) => r.id === String(id))!.v;
}

// Fails when: a record with no attempt and no marker row is "not applied" while the rows hold something other than the before image (fix2: marker.rs:428-431).
test('MY-R3-RESTORE-01 (R3c): restored record with no attempt; marker row deleted and the row changed to a third value: unknown, never not applied', async () => {
  const c = cases.get('01')!;
  await restore(c, `${deleteMarker(c.changeId)} UPDATE app.restored_rows SET v = 'third' WHERE id = 1;`);
  const st = await decided(c.changeId);
  assert.notEqual(st.status, 'not applied', `a committed change reported not applied: ${st.status_reason}`);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.equal(await rowV(1), 'third', 'recovery wrote nothing');
  assert.deepEqual(await markers(s.db, c.changeId), [], 'no marker put back');
});

// Fails when: a sealed marker with no attempt is believed (applied) or ignored (not applied).
test('MY-R3-RESTORE-02 (R3a): restored record with no attempt; marker kept, the row changed: unknown', async () => {
  const c = cases.get('02')!;
  await restore(c, `UPDATE app.restored_rows SET v = 'later' WHERE id = 2;`);
  const st = await decided(c.changeId);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.equal(await rowV(2), 'later');
  assert.equal((await markers(s.db, c.changeId)).length, 1);
});

// Fails when: rows holding the after values with no marker are taken as not applied.
test('MY-R3-RESTORE-03 (R3b): restored record with no attempt; marker deleted, the row at its after value: unknown', async () => {
  const c = cases.get('03')!;
  await restore(c, deleteMarker(c.changeId));
  const st = await decided(c.changeId);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.equal(await rowV(3), 'after3');
  assert.deepEqual(await markers(s.db, c.changeId), []);
});

// Fails when: the rule is over-tightened: no marker and the before image must still give not applied.
test('MY-R3-RESTORE-04 (control): restored record with no attempt; marker deleted, the row put back to its before value: not applied', async () => {
  const c = cases.get('04')!;
  await restore(c, `${deleteMarker(c.changeId)} UPDATE app.restored_rows SET v = 'a' WHERE id = 4;`);
  const st = await decided(c.changeId);
  assert.equal(st.status, 'not applied', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown', 'not applied']);
  assert.equal(await rowV(4), 'a');
  assert.deepEqual(await markers(s.db, c.changeId), []);
});

// Fails when: rows that cannot be compared (the table's shape changed) count as "not the after values", so not applied.
test('MY-R3-RESTORE-05: restored record with no attempt; marker deleted, a column added to the table: unknown', async () => {
  const c = cases.get('05')!;
  await restore(c, `${deleteMarker(c.changeId)} ALTER TABLE app.restored_rows ADD COLUMN extra INT NULL;`);
  try {
    const st = await decided(c.changeId);
    assert.notEqual(st.status, 'not applied', st.status_reason);
    assert.equal(st.status, 'unknown', st.status_reason);
    assert.equal(await rowV(5), 'after5');
  } finally {
    await s.db.exec('ALTER TABLE app.restored_rows DROP COLUMN extra');
  }
});

// Fails when: an inserted row whose key now holds other values, with no marker, is taken as not applied.
test('MY-R3-RESTORE-06: an insert; restored record with no attempt; marker deleted, the inserted key given other values: unknown', async () => {
  const c = cases.get('06')!;
  const [row] = await rowsAsText(s.db, 'app.restored_orders');
  assert.equal(row!.item, 'widget');
  await restore(c, `${deleteMarker(c.changeId)} UPDATE app.restored_orders SET item = 'reused' WHERE id = ${row!.id};`);
  const st = await decided(c.changeId);
  assert.notEqual(st.status, 'not applied', st.status_reason);
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.deepEqual((await rowsAsText(s.db, 'app.restored_orders')).map((r) => r.item), ['reused']);
});

// Fails when: with no attempt, recovery reads the table's shape before it holds the table's metadata lock (fix2: apply.rs:795, touch=false), so a DDL can land between the two.
test('MY-R3-RESTORE-07 (M5-6): recovery of a change with no attempt touches the table (metadata lock) before it reads the table\'s shape, in the same transaction', async () => {
  const log = await generalLogOf(s.db, WRITER);
  const queries = log.filter((e) => e.command === 'Query');
  const byThread = new Map<string, typeof queries>();
  for (const e of queries) byThread.set(e.thread, [...(byThread.get(e.thread) ?? []), e]);
  const isTouch = (q: string) => /`?restored_rows`?\s+WHERE\s+FALSE\b/i.test(q);
  const isShapeRead = (q: string) => /information_schema/i.test(q) && (q.includes('restored_rows') || q.toLowerCase().includes(Buffer.from('restored_rows').toString('hex')));
  // Recovery's threads: they read chopmark.applied (the marker row) and write nothing (apply
  // inserts the marker; a preview updates or inserts rows).
  const recovery = [...byThread.entries()].filter(
    ([, own]) => own.some((e) => /^\s*SELECT\b[\s\S]*\bFROM\s+`?chopmark`?\.`?applied`?[\s\S]*\bchange_id\b/i.test(e.argument)) && !own.some((e) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(e.argument)),
  );
  const reading = recovery.filter(([, own]) => own.some((e) => isShapeRead(e.argument)));
  assert.ok(reading.length > 0, `recovery read the table's shape (recovery threads: ${recovery.length})`);
  const bad: string[] = [];
  for (const [thread, own] of reading) {
    const shape = own.findIndex((e) => isShapeRead(e.argument));
    const touch = own.findIndex((e) => isTouch(e.argument));
    const begin = own.findIndex((e) => /^\s*(START\s+TRANSACTION|BEGIN)\b/i.test(e.argument));
    const ended = own.slice(Math.max(touch, 0), shape + 1).some((e) => /^\s*(COMMIT|ROLLBACK)\b/i.test(e.argument));
    if (touch < 0 || touch > shape || begin < 0 || begin > touch || ended) bad.push(`thread ${thread}: ${own.map((e) => e.argument.replace(/\s+/g, ' ').slice(0, 90)).join(' | ')}`);
  }
  assert.deepEqual(bad, [], 'every shape read of restored_rows by recovery comes after a touch of it, in the same transaction');
});
