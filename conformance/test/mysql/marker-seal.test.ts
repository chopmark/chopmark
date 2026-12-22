// The sealed marker (design 28 after audit M2; the coordinator's rulings on M2-2 and M2-3). A
// row of chopmark.applied proves "applied" only when its keyed seal (`mac`) is right, its digest
// is the change's, and this install's own record shows an attempt saved before COMMIT. init
// makes a sealed mark row in the same table. These cases were added after the disputes DW-6 to
// DW-8, with the builder's audit-write-forged-marker.test.ts beside them:
//
//   MY-SEAL-01  a genuine earlier attempt on record, and its sealed marker, after a lost reply to
//               COMMIT: "cannot decide" (ruling R12 of the owner's decisions, 21 December 2026,
//               audit M7: a marker row is no proof on MySQL after an unknown COMMIT; before R12,
//               "applied"), and a second approval writes nothing;
//   MY-SEAL-02  the record store restored from a backup taken before the attempt, the marker
//               present: unknown, and never a second write;
//   MY-SEAL-03  a marker row carrying a genuine seal copied from another change's marker is no proof.
//
// Bugs these catch: a marker believed without the attempt on record (a restored or copied data
// directory writes the change again, or says applied for a write it never made); a seal that is
// checked for its form only, or not bound to the change id and digest; recovery that decides
// "not applied" while a sealed marker exists; an attempt on record that is never believed.
//
// Assumptions: A2, A11 (now five columns), A15, A32 (ASSUMPTIONS.md, "What the built adapter settled").

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, sleep, startServer, waitFor } from '../helpers/chopmark.ts';
import { hexText, markers, oneSealedMark, rowsAsText } from './helpers/inspect.ts';
import { MYSQLBINLOG } from './helpers/mysql-server.ts';
import { assertNoWitness, untilCannotDecide } from './helpers/no-witness.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two'), (3, 'three');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t'], viaProxy: true, serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

async function restart(): Promise<void> {
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env: SERVE_ENV });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

async function stop(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
}

/** The marker row of a change, whole (five columns). */
function markerRow(changeId: string) {
  return s.db.rows(`SELECT change_id, digest, approver, applied_at, mac FROM chopmark.applied WHERE change_id = ${hexText(changeId)}`);
}

/** Committed transactions (binary log) that updated row `id` of app.t, and whether the one that did carried the change's marker. */
async function writes(id: number, changeId: string): Promise<{ writes: number; withMarker: boolean }> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir).filter((n) => /^binlog\.\d{6}$/.test(n)).sort().map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const out = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(out.status, 0, out.stderr);
  const transactions = out.stdout.split('\nBEGIN\n').slice(1).map((t) => t.split('\nCOMMIT')[0]!);
  const writing = transactions.filter((t) => new RegExp(`### UPDATE \`app\`\\.\`t\`\\n### WHERE\\n###   @1=${id}\\n`).test(t));
  const withMarker = writing.length === 1 && writing[0]!.includes(`### INSERT INTO \`chopmark\`.\`applied\`\n### SET\n###   @1='${changeId}'\n`);
  return { writes: writing.length, withMarker };
}

test('MY-SEAL-01 (R12): a genuine earlier attempt on record and its sealed marker, the reply to COMMIT lost: "cannot decide", never applied; a second approval writes nothing', async () => {
  const mark = await oneSealedMark(s.db);
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  const fired = s.proxy!.arm('COMMIT', 'drop-after');
  const page = await s.browser.open(proposal.change_id, '?decide=approve');
  const approve = () => s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal((await approve()).status, 303);
  assert.match(await fired, /dropped the reply to COMMIT/);
  // The record shows the attempt, saved before COMMIT was sent.
  const record = changeFiles(s.dataDir).find((c) => c.id === proposal.change_id);
  assert.ok(record.attempt, 'the attempt is on record');
  const watched = await untilCannotDecide(s, proposal.change_id, 30_000);
  const marker = await markerRow(proposal.change_id);
  assert.equal(marker.length, 1);
  assert.equal(marker[0]![1], proposal.digest);
  assert.match(marker[0]![4] ?? '', /^[0-9a-f]{64}$/, 'the marker is sealed');
  await assertNoWitness(s, proposal.change_id, watched, { table: 'app.t', keys: ['["1"]'] });
  // Approving again changes nothing: one write, one marker, the mark as it was.
  // The same form sent again, as a second click would.
  assert.equal((await approve()).status, 409);
  assert.deepEqual(await writes(1, proposal.change_id), { writes: 1, withMarker: true });
  assert.deepEqual(await markerRow(proposal.change_id), marker);
  assert.deepEqual(await oneSealedMark(s.db), mark);
  assert.equal((await rowsAsText(s.db, 'app.t'))[0]!.v, 'uno');
});

test('MY-SEAL-02: the record store restored from a backup taken before the attempt, the marker present: unknown, and never a second write, through every recovery round', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  // A backup of the data directory while the change is pending.
  await stop();
  const backup = join(s.projectDir, 'backup-before-the-attempt');
  cpSync(s.dataDir, backup, { recursive: true });
  await restart();
  const first = await (async () => {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    return s.agent.call('status', { change_id: proposal.change_id });
  })();
  assert.equal(first.status, 'applied', first.status_reason);
  assert.equal(first.receipt.execution.learned_from, 'commit reply');
  const marker = await markerRow(proposal.change_id);
  assert.equal(marker.length, 1);
  // The records are restored from the backup: the change is pending there, with no attempt.
  await stop();
  rmSync(s.dataDir, { recursive: true, force: true });
  cpSync(backup, s.dataDir, { recursive: true });
  await restart();
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'pending');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const restored = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(restored.status, 'unknown', restored.status_reason);
  assert.deepEqual(statuses(restored), ['pending', 'approved', 'unknown']);
  assert.match(restored.status_reason, /carries Chopmark's seal, but this record shows no attempt to apply it/);
  assert.equal(restored.receipt.execution, null, 'no receipt claims a write');
  // Recovery runs again and again and never decides either way.
  await waitFor('three recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: proposal.change_id });
    return (st.recovery?.attempts ?? 0) >= 3 || st.status !== 'unknown' ? st : undefined;
  });
  await sleep(500);
  const later = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(later.status, 'unknown', later.status_reason);
  assert.deepEqual(statuses(later), ['pending', 'approved', 'unknown']);
  assert.deepEqual(await writes(2, proposal.change_id), { writes: 1, withMarker: true });
  assert.deepEqual(await markerRow(proposal.change_id), marker, 'the marker is left as it was');
  assert.equal((await rowsAsText(s.db, 'app.t'))[1]!.v, 'dos');
  await oneSealedMark(s.db);
});

test('MY-SEAL-03: a marker row carrying a genuine seal copied from another change\'s marker is no proof: not applied, nothing written, the row left as it is', async () => {
  const applied = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: [{ key: { id: '3' }, set: { v: 'drei' } }] });
  assert.equal((await s.browser.decide(applied.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: applied.change_id })).status, 'applied');
  const genuine = (await markerRow(applied.change_id))[0]!;
  assert.match(genuine[4] ?? '', /^[0-9a-f]{64}$/);
  const proposal = await s.agent.call('propose', { table: 'app.t', reason: 'Change v again.', operations: [{ key: { id: '3' }, set: { v: 'tres' } }] });
  // An administrator (root) writes the change's marker with the other change's genuine seal.
  await s.db.exec(
    `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(proposal.change_id)}, ${hexText(proposal.digest)}, 'test reviewer', UTC_TIMESTAMP(6), ${hexText(genuine[4]!)})`,
  );
  const forged = await markerRow(proposal.change_id);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.notEqual(status.status, 'applied', `a copied seal made Chopmark say applied: ${status.status_reason}`);
  assert.equal(status.status, 'not applied', status.status_reason);
  assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
  assert.match(status.status_reason, /does not carry Chopmark's seal/);
  assert.equal((await rowsAsText(s.db, 'app.t'))[2]!.v, 'drei', 'nothing was written');
  assert.deepEqual(await markerRow(proposal.change_id), forged, 'the row is left as it was');
  // MY-SEAL-01, MY-SEAL-02, the change applied here, and the forged row.
  assert.equal((await markers(s.db)).filter((m) => !/^mark-/.test(m.change_id)).length, 4);
});
