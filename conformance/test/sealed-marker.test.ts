// Ruling P2-2 (P2-rulings-postgres-0.4.0.md): the marker row on Postgres is sealed. Written by the
// test author before the build; the shapes and the words are in engines/T12/RULINGS-T12.md,
// section 2, and the unit tests of the truth table in src/engine/postgres/seal_tests.rs.
//
// - New rows carry the seal: column `mac` of chopmark.applied holds the lowercase hex of
//   HMAC-SHA256 under the configuration's lockSecret of "chopmark marker\n" + change id + "\n" +
//   digest, sent as a parameter of the INSERT, never in its text.
// - For a change whose attempt was made with sealing on ("markerSealed": true in the record), a
//   marker row is proof only when its seal is right and the attempt is on the change's record. A row
//   with a wrong or missing seal is "unknown", and the sentence says what was seen; never "applied",
//   never "not applied. Nothing was written".
// - The check of the marker tables accepts exactly two shapes: release 0.3.0's and the sealed one.
// - No way back by forgery: the column removed after sealed attempts exist leaves those changes
//   unknown, not judged by the old rule.
// - A new installation is sealed from its first row.
//
//   PG-P22-01  a new installation: init adds the column right after making the table; the first
//              change's row holds the right seal, sent as a parameter; its attempt says it is sealed;
//              serve and the Database page say nothing about a missing seal
//   PG-P22-02  sealed and right, the reply to COMMIT lost: recovery says applied
//   PG-P22-03  the seal taken away before recovery reads it: unknown, saying what was seen
//   PG-P22-04  a wrong seal (another secret's, another change's, 64 other digits): the same
//   PG-P22-05  another digest in the row of a sealed attempt: unknown
//   PG-P22-06  a sealed row and no attempt on record (a copy of the records from before the
//              attempt): unknown, never applied
//   PG-P22-07  a row written before the person approved, for a change with no attempt on record
//              (the writer's password is enough): no seal, wrong digits, a seal copied from another
//              change, another digest: unknown, saying what was seen, also after recovery's rounds;
//              never "applied" (release 0.3.0 said applied and wrote nothing), never "Nothing was
//              written" (Addendum 1, A2)
//   PG-P22-08  the check accepts exactly two shapes: a seal column of another type, with a default,
//              or under another name is refused at serve start
//   PG-P22-09  the column removed from a sealed installation (Addendum 1, A3): the configuration
//              says sealed; serve says the column is gone and names init --replace; an approval applies
//              nothing; every unsettled change with a row is unknown; init --replace adds the column
//              back and changes nothing else; a new change is sealed again; a change with an attempt
//              and no row is unknown while the column is lost, and stays so after it is back (B1)
//
// Assumptions: ASSUMPTIONS.md, "Fourteenth round".

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { Browser, connectAgent, decodeHtml, runCli, startServer, waitFor } from './helpers/chopmark.ts';
import { freePort, textTypes } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, tokenFrom, type Scenario } from './helpers/scenario.ts';

const ROWS = 40;
const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text NOT NULL);
INSERT INTO t SELECT g, 'before ' || g FROM pg_catalog.generate_series(1, ${ROWS}) g;
`;
const SERVE_ENV = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200', CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '60000' };
// How long a test waits for recovery. Each round visits every unknown change, and a change that
// cannot be decided stays unknown, so a round takes longer with each case of this file, and longer
// on a slower machine (a CI runner running six files at once). The waits end as soon as
// recovery has done what they wait for; nothing asserts how fast it was.
const RECOVERY_WAIT_MS = 60_000;

// The words (RULINGS-T12.md, section 2; the same constants as src/engine/postgres/seal_tests.rs).
const LOOK = 'A person must look: rows that hold the after values do not prove that this change wrote them, and rows that hold other values do not prove that it did not.';
const UNSEALED_WITH_ATTEMPT = `chopmark.applied holds a row for this change that does not carry the seal this installation makes now, so that row proves nothing either way, and whether Chopmark's earlier attempt committed is not known. Chopmark left that row as it is. ${LOOK}`;
const DIFFERENT_WITH_ATTEMPT = `chopmark.applied holds a different record for this change id (another digest), so the marker row of Chopmark's earlier attempt is not there as it was written, and whether that attempt committed is not known. Chopmark left that row as it is. ${LOOK}`;
const SEALED_NO_ATTEMPT = `chopmark.applied holds a row for this change that carries Chopmark's seal, but this record shows no attempt to apply it (another copy of Chopmark, or this one before its records were restored from a copy, may have written it). Chopmark left that row as it is. ${LOOK}`;
// Addendum 1, A2: a row for a change with no attempt on record is never proof, in either shape (the apply and recovery alike).
const UNSEALED_NO_ATTEMPT = `chopmark.applied holds a row for this change that does not carry the seal this installation makes now, and this record shows no attempt to apply it, so whether the change was written is not known. Chopmark left that row as it is. ${LOOK}`;
const DIFFERENT_NO_ATTEMPT = `chopmark.applied holds a different record for this change id (another digest), which is not a marker row sealed by Chopmark for this change, and this record shows no attempt to apply it, so whether the change was written is not known. Chopmark left that row as it is. ${LOOK}`;
// Addendum 1, A3: a sealed installation whose column is gone.
const LOST_ROW = `chopmark.applied holds a row for this change, but the table has lost the column for Chopmark's seal, so that row proves nothing either way, and whether the change was written is not known. Chopmark left that row as it is. ${LOOK}`;
// Addendum 4, E1: Postgres's status of the attempt's transaction is the second witness; E2: the reason says
// "Chopmark cannot decide this from the database" and the page and the agent take their words from it.
const CANNOT_DECIDE = 'Chopmark cannot decide this from the database';
const CANNOT_DECIDE_NEXT_STEP = 'Do not propose this change again. Tell the person that Chopmark cannot decide this from the database, and that a person must look: status_reason says what Chopmark found.';
const committedUnsealed = (xid: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as committed, but the row chopmark.applied holds for this change does not carry the seal this installation makes now: the row was changed, or that transaction id now names another transaction (after a failover or a restore). Chopmark left that row as it is. ${LOOK}`;
const committedOtherDigest = (xid: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as committed, but chopmark.applied holds a different record for this change id (another digest). Chopmark left that row as it is. ${LOOK}`;
const xidOf = (id: string) => String(record(id).attempt?.transactionId ?? '');
// Addendum 6, G2: a row changed by an UPDATE is a new version written by the updating transaction (its xmin).
const xminOf = async (id: string) => (await s.db.query('SELECT xmin::pg_catalog.text AS x FROM chopmark.applied WHERE change_id = $1', [id])).rows[0]?.x as string;
const committedOtherWriter = (xid: string, xmin: string) => `Postgres reports the transaction of Chopmark's attempt (${xid}) as committed, but the row chopmark.applied holds for this change was written by another transaction (${xmin}): the row was written again, or that transaction id now names another transaction (after a crash, a failover or a restore). Chopmark left that row as it is. ${LOOK}`;
/** The words for a committed attempt and a row that is not its proof: whose row it is decides first (G2). */
const committedNotProof = async (id: string, ownWords: string) => ((await xminOf(id)) === xidOf(id) ? ownWords : committedOtherWriter(xidOf(id), await xminOf(id)));
const rolledBack = (xid: string) => `The database rolled this attempt back: Postgres reports its transaction ${xid} as aborted, and chopmark.applied holds no row for this change.`;
const COLUMN_LOST = "chopmark.applied has lost the column for Chopmark's seal, which this installation's marker rows carry, so Chopmark applies no change and takes no row there as proof until chopmark init --replace (with the same --dir) adds the column again.";
const APPLY_LOST = "Chopmark applies no change while chopmark.applied lacks the column for Chopmark's seal, which this installation's marker rows carry; run chopmark init --replace (with the same --dir) to add it again. This attempt wrote nothing.";
const UNSEALED = "chopmark.applied has no column for Chopmark's seal, so the marker rows Chopmark writes now carry none and prove a change applied by their digest alone, as in release 0.3.0, until chopmark init --replace (with the same --dir) adds the column.";
const ADD_COLUMN = 'ALTER TABLE chopmark.applied ADD COLUMN IF NOT EXISTS mac pg_catalog.text';

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], viaProxy: true, logStatements: true, serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

const config = () => JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
const hmac = (secret: string, id: string, digest: string) => createHmac('sha256', secret).update(`chopmark marker\n${id}\n${digest}`).digest('hex');
const sealOf = (id: string, digest: string) => hmac(config().lockSecret, id, digest);
const record = (id: string) => JSON.parse(readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8'));
const recordText = (id: string) => readFileSync(join(s.dataDir, 'changes', `${id}.json`), 'utf8');
/** Text with every run of white space as one space, and typographic apostrophes as plain ones. */
const flat = (text: string) => text.replace(/’/g, "'").replace(/\s+/g, ' ');
const pageText = (html: string) => flat(decodeHtml(html.replace(/<[^>]*>/g, ' ')));

async function propose(row: number, v: string): Promise<{ id: string; digest: string }> {
  const proposal = await s.agent.call('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: String(row) }, set: { v } }] });
  const digest: string = (await s.browser.changeJson(proposal.change_id)).digest;
  assert.match(digest, /^[0-9a-f]{64}$/);
  return { id: proposal.change_id, digest };
}

async function marker(id: string): Promise<Record<string, string | null>[]> {
  const cols = (await s.db.query("SELECT a.attname FROM pg_attribute a WHERE a.attrelid = 'chopmark.applied'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum")).rows.map((r: { attname: string }) => r.attname);
  return (await s.db.query(`SELECT ${cols.map((c) => `${c}::text AS ${c}`).join(', ')} FROM chopmark.applied WHERE change_id = $1`, [id])).rows;
}

async function valueOf(row: number): Promise<string> {
  return (await s.db.query('SELECT v FROM t WHERE id = $1', [row])).rows[0].v;
}

async function restart(env: Record<string, string> = SERVE_ENV): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port, env });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

/**
 * Proposes a change of `row`, approves it, and loses the reply to its COMMIT after the server
 * committed; before recovery's first look at the marker table (its LOCK ... IN ACCESS SHARE MODE),
 * the proxy pauses it. `then` runs while recovery waits (the test's own change to the marker row);
 * then recovery goes on. Returns the change, judged by at least `rounds` recovery rounds since.
 */
async function lostReply(row: number, then: (id: string, digest: string) => Promise<void>, rounds = 3): Promise<{ id: string; digest: string; status: any; sealedOnRecord: unknown }> {
  const { id, digest } = await propose(row, `after ${row}`);
  const committed = s.proxy!.arm('COMMIT', 'drop-after');
  const decided = s.browser.decide(id, 'approve', PASSPHRASE);
  assert.match(await committed, /dropped the reply to COMMIT/);
  // Armed in the same turn of the event loop: no recovery round can reach its lock first.
  const paused = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  let sealedOnRecord: unknown;
  try {
    assert.equal((await decided).status, 303);
    assert.match(await paused, /pausing/);
    const unknown = await s.agent.call('status', { change_id: id });
    assert.equal(unknown.status, 'unknown', JSON.stringify(unknown));
    sealedOnRecord = record(id).attempt?.markerSealed;
    await then(id, digest);
  } finally {
    // Whatever happened, recovery goes on, so that the file's other cases are not held.
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  const status = await waitFor(`${rounds} recovery rounds`, async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= rounds) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  return { id, digest, status, sealedOnRecord };
}

/** The apply's attempt on record said its marker row was sealed ("markerSealed": true). */
function assertSealedAttempt(sealedOnRecord: unknown): void {
  assert.equal(sealedOnRecord, true, "the apply's attempt on record does not say its marker row was sealed");
}

/**
 * An unknown change whose sentence is `said`, exactly, and that says nothing it cannot know (E2: the
 * reason says Chopmark cannot decide; the agent's next step and the page say so, and nothing that
 * promises it will settle; "sent the commit" only where a COMMIT was sent).
 */
async function assertUnknown(status: any, said: string, what: string, commitSent = true, browser: Browser = s.browser): Promise<void> {
  assert.equal(status.status, 'unknown', `${what}: ${JSON.stringify(status).slice(0, 400)}`);
  assert.ok(flat(status.status_reason).includes(said), `${what}: the sentence is not the ruled one:\n${status.status_reason}\nwanted:\n${said}`);
  assert.ok(flat(status.status_reason).includes(`${CANNOT_DECIDE}: `), `${what}: the reason does not say "${CANNOT_DECIDE}": ${status.status_reason}`);
  assert.doesNotMatch(status.status_reason, /Nothing was written|not applied/i, `${what}: ${status.status_reason}`);
  assert.doesNotMatch(status.status_reason.replace(/chopmark\.applied/g, ''), /\bapplied\b/i, `${what}: ${status.status_reason}`);
  assert.equal(status.receipt?.execution ?? null, null, `${what}: an unknown change has no receipt`);
  assert.equal(status.next_step, CANNOT_DECIDE_NEXT_STEP, `${what}: the agent's next step`);
  const page = pageText((await browser.get(browser.path(`/changes/${status.change_id}`))).text);
  for (const never of ['The database did not answer', 'did not answer after', 'There is nothing to do', 'marks this change Applied or Not applied', 'until this settles']) {
    assert.ok(!page.includes(never), `${what}: the page says ${JSON.stringify(never)}`);
  }
  if (!commitSent) assert.ok(!page.includes('sent the commit'), `${what}: the timeline says the commit was sent; none was`);
  // Addendum 6, G5 (P2A-19): nothing was written, so the timeline does not say Chopmark began writing it.
  if (!commitSent) assert.ok(!page.includes('began writing it'), `${what}: the timeline says "began writing it"; nothing was written`);
}

// ---- a new installation -----------------------------------------------------------------------------

// Fails when: init makes chopmark.applied without the seal column, a marker row carries no seal or a wrong one, the seal is in the statement's text, or the attempt does not say it was sealed.
test('PG-P22-01 (P2-2): a new installation is sealed from its first row', async () => {
  const lines = s.initOutput.split('\n');
  const at = lines.findIndex((l) => l === '  CREATE TABLE IF NOT EXISTS chopmark.applied (');
  assert.ok(at >= 0, 'init prints the CREATE TABLE of chopmark.applied');
  const close = lines.findIndex((l, i) => i > at && l === '  );');
  assert.equal(lines[close + 1], `  ${ADD_COLUMN};`, 'right after the CREATE TABLE, init adds the seal column');
  const column = (
    await s.db.query(
      "SELECT a.attname::text, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull::text AS notnull, (SELECT count(*) FROM pg_attrdef d WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum)::text AS defaults, (a.attnum = (SELECT max(b.attnum) FROM pg_attribute b WHERE b.attrelid = a.attrelid AND NOT b.attisdropped))::text AS last FROM pg_attribute a WHERE a.attrelid = 'chopmark.applied'::regclass AND a.attname = 'mac'",
    )
  ).rows;
  assert.deepEqual(column, [{ attname: 'mac', type: 'text', notnull: 'false', defaults: '0', last: 'true' }]);
  // Addendum 1, A3: the configuration records that the installation is sealed, as its last field.
  assert.equal(config().markerSealed, true, 'the configuration says the installation is sealed');
  assert.match(readFileSync(join(s.dataDir, 'config.json'), 'utf8'), /,\n {2}"markerSealed": true\n\}\n?$/, 'the field is the last one');
  // serve and the Database page say nothing about a missing seal.
  assert.ok(!flat(s.server.output()).includes("no column for Chopmark's seal"), s.server.output());
  const database = await s.browser.get(s.browser.path('/database'));
  assert.equal(database.status, 200);
  assert.ok(!pageText(database.text).includes("no column for Chopmark's seal"));
  // The first change.
  const logFrom = readFileSync(s.cluster.logFile).length;
  const { id, digest } = await propose(1, 'after 1');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'applied', JSON.stringify(status));
  const rows = await marker(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.digest, digest);
  assert.equal(rows[0]!.mac, sealOf(id, digest), 'the marker row carries HMAC-SHA256 of "chopmark marker\\n" + id + "\\n" + digest under lockSecret');
  assert.equal(record(id).attempt.markerSealed, true);
  assert.match(recordText(id), /"attempt": \{\n {4}"markerSealed": true,\n {4}"startedAt": /, 'the field is the attempt\'s first');
  // The seal is a parameter of the INSERT, not in its text.
  const log = readFileSync(s.cluster.logFile).subarray(logFrom).toString('utf8');
  const insert = log.split('\n').filter((l) => /INSERT INTO chopmark\.applied/.test(l));
  assert.equal(insert.length, 1, insert.join('\n'));
  assert.ok(insert[0]!.includes('$4') && !insert[0]!.includes(sealOf(id, digest)), `the statement's text holds the seal: ${insert[0]}`);
});

// ---- the truth table, live ----------------------------------------------------------------------------

// Fails when: recovery does not take a sealed row of a sealed attempt as proof.
test('PG-P22-02 (P2-2): sealed and right, the reply to COMMIT lost: recovery says applied', async () => {
  const { id, digest, status, sealedOnRecord } = await lostReply(2, async () => {});
  assert.equal(status.status, 'applied', JSON.stringify(status));
  assert.equal(status.status_reason, 'Applied. The reply to COMMIT was lost; recovery took the change lock and found the marker row.');
  assert.equal(status.receipt.execution.learned_from, 'recovery');
  assert.equal(await valueOf(2), 'after 2');
  assertSealedAttempt(sealedOnRecord);
  assert.equal((await marker(id))[0]!.mac, sealOf(id, digest));
});

// Fails when: a row whose seal was taken away is taken as proof (0.3.0's rule), or called "not applied".
test('PG-P22-03 (P2-2): a sealed attempt, and its row with the seal taken away before recovery reads it: unknown, saying what was seen', async () => {
  const { id, status, sealedOnRecord } = await lostReply(3, async (id) => {
    // On a build without the seal column the row carries no seal already.
    await s.db.query('UPDATE chopmark.applied SET mac = NULL WHERE change_id = $1', [id]).catch(() => {});
  });
  await assertUnknown(status, await committedNotProof(id, committedUnsealed(xidOf(id))), 'no seal');
  assert.notEqual(await xminOf(id), xidOf(id), 'the UPDATE wrote a new version of the row');
  assertSealedAttempt(sealedOnRecord);
  // The change was written: "not applied" would be false, and "applied" is not proven.
  assert.equal(await valueOf(3), 'after 3');
  const page = await s.browser.get(s.browser.path(`/changes/${id}`));
  assert.ok(!pageText(page.text).includes('Nothing was written'), 'the page says nothing was written');
});

// Fails when: a seal that is not Chopmark's for this change and digest is taken as proof.
test('PG-P22-04 (P2-2): a sealed attempt, and its row with a wrong seal: unknown, the same words', async () => {
  const wrong: [string, (id: string, digest: string) => string][] = [
    ['a seal made with another secret', (id, digest) => hmac('another installation', id, digest)],
    ['the seal of another change', (_id, digest) => sealOf('7c9e6679-7425-40de-944b-e07fc1f90ae7', digest)],
    ['64 other hex digits', () => 'ab'.repeat(32)],
  ];
  let row = 4;
  for (const [what, make] of wrong) {
    const { id, status, sealedOnRecord } = await lostReply(row, async (id, digest) => {
      await s.db.query('UPDATE chopmark.applied SET mac = $2 WHERE change_id = $1', [id, make(id, digest)]).catch((e: Error) => assert.fail(`the marker row has no seal column: ${e.message}`));
    });
    await assertUnknown(status, await committedNotProof(id, committedUnsealed(xidOf(id))), what);
    assert.notEqual(await xminOf(id), xidOf(id), 'the UPDATE wrote a new version of the row');
    assertSealedAttempt(sealedOnRecord);
    row++;
  }
});

// Fails when: a row with another digest beside a sealed attempt is called "not applied" or "applied".
test('PG-P22-05 (P2-2): a sealed attempt, and a row for its id with another digest: unknown', async () => {
  const { id, status, sealedOnRecord } = await lostReply(8, async (id) => {
    await s.db.query("UPDATE chopmark.applied SET digest = pg_catalog.repeat('0', 64) WHERE change_id = $1", [id]);
  });
  await assertUnknown(status, await committedNotProof(id, committedOtherDigest(xidOf(id))), 'another digest');
  assert.notEqual(await xminOf(id), xidOf(id), 'the UPDATE wrote a new version of the row');
  assertSealedAttempt(sealedOnRecord);
});

// Fails when: a sealed row is proof for a record that shows no attempt (release 0.3.0: "applied", from "marker from an earlier attempt").
test('PG-P22-06 (P2-2): a sealed row, and a record with no attempt (a copy of the records made before the attempt): unknown, never applied', async () => {
  const { id } = await propose(9, 'after 9');
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const copy = join(s.projectDir, 'copy-p22-06');
  cpSync(s.dataDir, copy, { recursive: true });
  await restart();
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const other = await startServer({ cwd: s.projectDir, dir: copy, env: SERVE_ENV });
  const agent = await connectAgent(other.base, s.token);
  try {
    const browser = await Browser.unlocked(other.port, PASSPHRASE);
    assert.equal((await browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const status = await waitFor('two recovery rounds of the copy', async () => {
      const st = await agent.call('status', { change_id: id });
      return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 2) ? st : undefined;
    }, RECOVERY_WAIT_MS);
    await assertUnknown(status, SEALED_NO_ATTEMPT, 'a sealed row, no attempt on record', false, browser);
  } finally {
    await agent.close().catch(() => {});
    await other.stop();
    await restart();
  }
  assert.equal((await marker(id)).length, 1, 'one marker row, left as it was');
});

/** The writer's own session, with the password in the configuration (what an agent that reads it can do). */
async function asWriter(sql: string, params: unknown[]): Promise<void> {
  const writer = new pg.Client({ connectionString: config().writerUrl, types: textTypes });
  writer.on('error', () => {});
  await writer.connect();
  try {
    await writer.query(sql, params);
  } finally {
    await writer.end();
  }
}

// Fails when: a row written before the approval for a change with no attempt on record is taken as proof (0.4.0 before this round, as 0.3.0: "Applied by an earlier attempt ... Nothing was written now.", and the row unchanged), or called "not applied", or the sentence says more than was seen (Addendum 1, A2 and A5).
test('PG-P22-07 (P2-2, A2, A5): a row written before the person approved, for a change with no attempt on record, is never proof: unknown, saying what was seen, also after recovery\'s rounds', async () => {
  // A seal Chopmark really made, for another change (PG-P22-01's), copied onto this one's row.
  const copied = (await s.db.query('SELECT mac FROM chopmark.applied WHERE mac IS NOT NULL ORDER BY applied_at LIMIT 1').then((r) => r.rows, () => []))[0]?.mac ?? 'ef'.repeat(32);
  const cases: [string, number, (id: string, digest: string) => [string, unknown[]], string][] = [
    ['no seal', 10, (id, digest) => ['INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)', [id, digest, 'nobody']], UNSEALED_NO_ATTEMPT],
    ['64 hex digits that are not the seal', 11, (id, digest) => ['INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'nobody', 'cd'.repeat(32)]], UNSEALED_NO_ATTEMPT],
    ['the seal copied from another change', 16, (id, digest) => ['INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4)', [id, digest, 'nobody', copied]], UNSEALED_NO_ATTEMPT],
    ['another digest', 12, (id) => ['INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)', [id, 'e'.repeat(64), 'nobody']], DIFFERENT_NO_ATTEMPT],
  ];
  for (const [what, row, forge, said] of cases) {
    const { id, digest } = await propose(row, `after ${row}`);
    const [sql, params] = forge(id, digest);
    await asWriter(sql, params);
    const before = await marker(id);
    assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    const applied = await s.agent.call('status', { change_id: id });
    await assertUnknown(applied, said, `${what}, the apply`, false);
    assert.doesNotMatch(applied.status_reason, /Applied by an earlier attempt|marker from an earlier attempt/, `${what}: ${applied.status_reason}`);
    // Recovery reads it again, round after round, and says the same (A5: unknown on Postgres).
    const later = await waitFor(`${what}: two recovery rounds`, async () => {
      const st = await s.agent.call('status', { change_id: id });
      return st.recovery && st.recovery.attempts >= 2 ? st : undefined;
    }, RECOVERY_WAIT_MS);
    await assertUnknown(later, said, `${what}, recovery`, false);
    assert.equal(await valueOf(row), `before ${row}`, `${what}: the row is unchanged`);
    assert.deepEqual(await marker(id), before, `${what}: Chopmark left that row as it is`);
    const page = await s.browser.get(s.browser.path(`/changes/${id}`));
    assert.ok(!pageText(page.text).includes('Nothing was written'), `${what}: the page says nothing was written`);
    // Addendum 6, G5: the apply read chopmark.applied first and wrote nothing: "Chopmark began the attempt".
    assert.ok(pageText(page.text).includes('Chopmark began the attempt'), `${what}: the timeline does not say "Chopmark began the attempt"`);
  }
});

// ---- the two shapes ------------------------------------------------------------------------------------

async function serveRefuses(): Promise<string> {
  const port = await freePort();
  const r = await runCli(['serve', '--dir', s.dataDir, '--port', String(port)], { cwd: s.projectDir, env: SERVE_ENV, timeoutMs: 20_000 }).catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
  assert.equal(r.code, 1, `serve started, or failed otherwise: ${r.stdout}${r.stderr}`);
  return flat(r.stdout + r.stderr);
}

// Fails when: the check takes a third shape (a seal column of another kind) for one of the two.
test('PG-P22-08 (P2-2): the check of the marker tables accepts exactly two shapes: a seal column of another type, with a default, or under another name is refused at serve start', async () => {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  try {
    for (const [change, undo, said] of [
      ['ALTER TABLE chopmark.applied ALTER COLUMN mac TYPE character varying(64)', 'ALTER TABLE chopmark.applied ALTER COLUMN mac TYPE pg_catalog.text', 'column mac of chopmark.applied is "character varying(64)", not "text"'],
      ["ALTER TABLE chopmark.applied ALTER COLUMN mac SET DEFAULT ''", 'ALTER TABLE chopmark.applied ALTER COLUMN mac DROP DEFAULT', `column mac of chopmark.applied is "text default ''::text", not "text"`],
      ['ALTER TABLE chopmark.applied RENAME COLUMN mac TO seal', 'ALTER TABLE chopmark.applied RENAME COLUMN seal TO mac', 'chopmark.applied has a column Chopmark did not make: seal'],
    ]) {
      await s.db.query(change!);
      try {
        const refusal = await serveRefuses();
        assert.ok(refusal.includes(said!), `${change}: the refusal does not name what differs (${said}): ${refusal}`);
      } finally {
        await s.db.query(undo!);
      }
    }
  } finally {
    await restart();
  }
});

// ---- no way back by forgery -------------------------------------------------------------------------------

// Fails when: a sealed installation whose seal column is gone is taken for an old one (Addendum 1, A3): the old rule for any change, an approval applied, a row taken as proof; or init --replace changes more than the column.
test('PG-P22-09 (P2-2, A3): the seal column removed from a sealed installation: serve says it is gone and names init --replace, an approval applies nothing, every unsettled change with a row is unknown; init --replace puts the column back and changes nothing else', async () => {
  assert.equal(config().markerSealed, true, 'the configuration says the installation is sealed');
  // Addendum 2, B1: a change whose COMMIT never reached the server (an attempt on record, no row), its
  // recovery held at its first look at the marker table, then a change whose reply was lost after it
  // committed (a row); the column is dropped while recovery waits.
  const gone = await propose(18, 'after 18');
  const dropped = s.proxy!.arm('COMMIT', 'drop-before');
  const decidedGone = s.browser.decide(gone.id, 'approve', PASSPHRASE);
  assert.match(await dropped, /dropped before forwarding COMMIT/);
  const held = s.proxy!.arm('LOCK TABLE chopmark.applied IN ACCESS SHARE MODE', 'pause');
  let id = '';
  let status: any;
  try {
    assert.equal((await decidedGone).status, 303);
    assert.match(await held, /pausing/);
    assert.equal((await s.agent.call('status', { change_id: gone.id })).status, 'unknown');
    assertSealedAttempt(record(gone.id).attempt?.markerSealed);
    const second = await propose(13, 'after 13');
    id = second.id;
    const committed = s.proxy!.arm('COMMIT', 'drop-after');
    const decided = s.browser.decide(id, 'approve', PASSPHRASE);
    assert.match(await committed, /dropped the reply to COMMIT/);
    assert.equal((await decided).status, 303);
    assert.equal((await s.agent.call('status', { change_id: id })).status, 'unknown');
    assertSealedAttempt(record(id).attempt?.markerSealed);
    await s.db.query('ALTER TABLE chopmark.applied DROP COLUMN mac');
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
  }
  status = await waitFor('three recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 3) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  await assertUnknown(status, LOST_ROW, 'the column removed, a sealed attempt and its row');
  assert.equal(await valueOf(13), 'after 13');
  const goneStatus = await waitFor('recovery of the change with no row', async () => {
    const st = await s.agent.call('status', { change_id: gone.id });
    return st.status !== 'unknown' || (st.recovery && st.recovery.attempts >= 2) ? st : undefined;
  }, RECOVERY_WAIT_MS);
  // Addendum 5, F1: Postgres reports the attempt's transaction as rolled back and there is no row, so the
  // change was not applied, also with the column lost (B1's unknown stays where the status is committed
  // or not available: PG-E4-01 and the unit tests).
  assert.equal(goneStatus.status, 'not applied', `the column removed, a rolled-back attempt and no row: ${JSON.stringify(goneStatus).slice(0, 400)}`);
  assert.ok(flat(goneStatus.status_reason).includes(rolledBack(xidOf(gone.id))), `the words: ${goneStatus.status_reason}`);
  assert.doesNotMatch(goneStatus.status_reason, /Nothing was written/, goneStatus.status_reason);
  assert.equal(await valueOf(18), 'before 18', 'its COMMIT never reached the server');
  // serve starts and says the column is gone, once; the Database page too; never the sentence of a table never sealed.
  await restart();
  const out = flat(s.server.output());
  assert.equal(out.split(COLUMN_LOST).length - 1, 1, `serve says the column is gone, once: ${s.server.output()}`);
  assert.ok(!out.includes(UNSEALED), 'a sealed installation is not taken for one never sealed');
  const database = await s.browser.get(s.browser.path('/database'));
  assert.ok(pageText(database.text).includes(COLUMN_LOST), 'the Database page says the column is gone');
  const databaseText = pageText(database.text);
  const still = await waitFor('two more recovery rounds', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.recovery && st.recovery.attempts >= status.recovery.attempts + 2 ? st : undefined;
  }, RECOVERY_WAIT_MS);
  await assertUnknown(still, LOST_ROW, 'after a restart without the column');
  // An approval applies nothing: the row is unchanged, no marker row, never "applied".
  const plain = await propose(14, 'after 14');
  assert.equal((await s.browser.decide(plain.id, 'approve', PASSPHRASE)).status, 303);
  const refused = await s.agent.call('status', { change_id: plain.id });
  assert.equal(refused.status, 'not applied', JSON.stringify(refused).slice(0, 400));
  assert.ok(flat(refused.status_reason).includes(APPLY_LOST), `the words: ${refused.status_reason}`);
  assert.doesNotMatch(refused.status_reason, /Nothing was written/, refused.status_reason);
  assert.equal(await valueOf(14), 'before 14', 'the row is unchanged');
  assert.deepEqual(await marker(plain.id), [], 'no marker row');
  // A row written meanwhile for a pending change with no attempt: approved, it applies nothing, and
  // with a row there the change is unknown (the apply reads the row first, as it does today).
  const forged = await propose(15, 'after 15');
  await asWriter('INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3)', [forged.id, forged.digest, 'nobody']);
  assert.equal((await s.browser.decide(forged.id, 'approve', PASSPHRASE)).status, 303);
  await assertUnknown(await s.agent.call('status', { change_id: forged.id }), LOST_ROW, 'a row for a pending change, the column lost', false);
  assert.equal(await valueOf(15), 'before 15');
  // init --replace adds the column back, and nothing else changes in the table or its rows.
  const describe = async () =>
    (
      await s.db.query(
        "SELECT pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ' ' || a.attnotnull, ', ' ORDER BY a.attnum) AS columns, (SELECT pg_catalog.string_agg(pg_catalog.pg_get_constraintdef(c.oid), ', ') FROM pg_constraint c WHERE c.conrelid = 'chopmark.applied'::regclass) AS constraints, (SELECT relacl::text FROM pg_class WHERE oid = 'chopmark.applied'::regclass) AS acl, (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'chopmark.applied'::regclass) AS owner FROM pg_attribute a WHERE a.attrelid = 'chopmark.applied'::regclass AND a.attnum > 0 AND NOT a.attisdropped",
      )
    ).rows[0];
  const rowsNow = async () => (await s.db.query('SELECT change_id, digest, approver, applied_at::text, xact_id::text FROM chopmark.applied ORDER BY change_id')).rows;
  const shapeBefore = await describe();
  const rowsBefore = await rowsNow();
  await s.agent.close().catch(() => {});
  await s.server.stop();
  const proxied = s.appUrl.replace(`:${s.cluster.port}/`, `:${s.proxy!.port}/`);
  const replaced = await runCli(
    ['init', '--dir', s.dataDir, '--tables', 'public.t', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply', '--replace'],
    { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: proxied, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  assert.ok(replaced.stdout.includes(`  ${ADD_COLUMN};`), 'init --replace prints the statement that adds the column');
  const shapeAfter = await describe();
  assert.equal(shapeAfter.columns, `${shapeBefore.columns}, mac text false`, 'the column is added last, and no other column changes');
  assert.deepEqual({ ...shapeAfter, columns: '' }, { ...shapeBefore, columns: '' }, 'constraints, grants and owner are as they were');
  assert.deepEqual(await rowsNow(), rowsBefore, 'every row is kept as it was');
  assert.equal((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE mac IS NOT NULL')).rows[0].n, '0', 'no row is given a seal it did not have');
  assert.equal(config().markerSealed, true, 'still sealed');
  // The rounds are counted from the record as serve left it, read while no serve runs. Counted from
  // `still`, the rounds serve made with the column lost, after `still` and before it stopped, could
  // already make up the count, and the test would read the sentence of a round that saw no column.
  const roundsBefore: number = record(id).recovery?.attempts ?? 0;
  s.token = tokenFrom(s.projectDir);
  await restart();
  assert.ok(!flat(s.server.output()).includes('column for Chopmark\'s seal'), 'once the column is back, serve says nothing about it');
  // The change whose seal was lost stays unknown: its row now holds no seal (Chopmark's seal was taken away).
  const after = await waitFor('two recovery rounds after init --replace', async () => {
    const st = await s.agent.call('status', { change_id: id });
    return st.recovery && st.recovery.attempts >= roundsBefore + 2 ? st : undefined;
  }, RECOVERY_WAIT_MS);
  // The column dropped and added back rewrites no row: the row is still the attempt's own (G2), without its seal.
  assert.equal(await xminOf(id), xidOf(id), "the row is still the attempt's own");
  await assertUnknown(after, committedUnsealed(xidOf(id)), 'after init --replace');
  // B1: the configuration says when init put the lost column back; the rolled-back attempt made before
  // the loss, with no row, stays not applied (Addendum 5, F1).
  assert.match(String(config().markerLostAt), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/, 'the configuration records when init put the lost column back');
  assert.ok(record(gone.id).attempt.startedAt < config().markerLostAt, 'the attempt was made before');
  const goneAfter = await s.agent.call('status', { change_id: gone.id });
  assert.equal(goneAfter.status, 'not applied', `after init --replace: ${JSON.stringify(goneAfter).slice(0, 400)}`);
  assert.equal(goneAfter.status_reason, goneStatus.status_reason, 'after init --replace, the same words');
  const next = await propose(17, 'after 17');
  assert.equal((await s.browser.decide(next.id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await marker(next.id))[0]!.mac, sealOf(next.id, next.digest));
  // Addendum 4, E8 (P2A-10), checked last so that the rest of this case runs on a build without it: the
  // Database page says when it last checked, with the time.
  assert.match(databaseText, /when last checked[^.]{0,60}\d{1,2}:\d{2}/i, 'the Database page does not say when it last checked');
});
