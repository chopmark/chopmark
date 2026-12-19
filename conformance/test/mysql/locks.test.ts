// MY-LOCK-01, MY-LOCK-01b, MY-LOCK-03, MY-LOCK-05 and MY-LOCK-06 (engines plan 8.2, "Locks and
// concurrency"; plan 6.2 rows 27, 28 and 40, 6.9). MySQL cannot lock a table without
// committing (LOCK TABLES commits the open transaction), so a preview or an apply holds the
// table against ALTER by touching it first, which takes the table's metadata lock until the
// transaction ends; then it reads the shape. The plan's touch (`SELECT 1 FROM t WHERE FALSE`)
// takes the read lock, and on 26.10 a waiting ALTER then deadlocks the transaction's own later
// write (FACT-21); an update's touch takes the write lock instead (`... WHERE FALSE FOR
// UPDATE`), and an insert's keeps the read lock, so an ALTER waiting at that moment ends the
// insert, which writes nothing (design 28, dispute D6; MY-LOCK-07 to MY-LOCK-09). Row locks wait at
// most lockTimeoutMs (innodb_lock_wait_timeout and lock_wait_timeout, whole seconds), and a
// change whose rows were locked ends "not applied" with the locked reason; a deadlock ends
// "not applied" with nothing written. A preview holds the metadata lock only while it runs,
// so an ALTER queued behind it, and the application's reads queued behind the ALTER, go on
// within lockTimeoutMs of its end.
//
// MY-LOCK-01 is a decider (plan 10.3: "that SELECT 1 FROM t WHERE FALSE takes the metadata
// lock"): it reports what the live server does with the touch, and asserts the build holds the
// table either way.
//
// Bugs these catch: a preview or apply that reads the shape before it holds the table (an
// ALTER slips in between); LOCK TABLES used inside the transaction (it commits); an apply that
// waits on a row lock without bound, or calls a lock wait anything but "locked"; a deadlock
// taken as unknown or retried into a second write; a preview whose lock waits are not bounded
// by lockTimeoutMs, so the metadata-lock queue stalls the application.
//
// MY-LOCK-01b (M6-rulings.md, Addendum 11, J1) pins the race that made MY-LOCK-01 and MY-LOCK-06
// fail about once in ten runs: an ALTER that waited for the preview runs as soon as the preview's
// ROLLBACK lets the table go; a preview that reads the shape after its ROLLBACK can meet it there.
// J1: the preview does not read the shape after its ROLLBACK; a change after that is the apply's.
//
// Assumptions: A2, A16, A17, A32 (ASSUMPTIONS.md); A-R10-23 ("Tenth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { dataLocks, markers, metadataLocks, rowsAsText } from './helpers/inspect.ts';
import { changeFiles, finalStatus, PASSPHRASE, startMysqlScenario, statuses, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE shaped (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO shaped VALUES (1, 'one'), (2, 'two');
CREATE TABLE pinned (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO pinned VALUES (1, 'one'), (2, 'two');
CREATE TABLE queued (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO queued VALUES (1, 'one'), (2, 'two');
CREATE TABLE locked (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO locked VALUES (1, 'one'), (2, 'two'), (3, 'three');
CREATE TABLE crossed (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO crossed VALUES (1, 'one'), (2, 'two');
CREATE TABLE filler (id INT AUTO_INCREMENT PRIMARY KEY, n INT NOT NULL) ENGINE=InnoDB;
CREATE TABLE held_apply (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO held_apply VALUES (1, 'one'), (2, 'two');
CREATE TABLE ins_pre (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO ins_pre VALUES (1, 'one');
CREATE TABLE ins_apply (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO ins_apply VALUES (1, 'one');
`;

const LOCK_TIMEOUT_MS = 2000;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.shaped', 'app.pinned', 'app.queued', 'app.locked', 'app.crossed', 'app.held_apply', 'app.ins_pre', 'app.ins_apply'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: String(LOCK_TIMEOUT_MS) },
  });
});

after(async () => {
  await s?.stop();
});

/** Settles a promise into its value or its error, without throwing. */
function settle<T>(p: Promise<T>): Promise<{ ok: T } | { error: Error & { errno?: number } }> {
  return p.then(
    (ok) => ({ ok }),
    (error: Error & { errno?: number }) => ({ error }),
  );
}

/** True when the promise has not settled within `ms`. */
async function stillWaiting(p: Promise<unknown>, ms: number): Promise<boolean> {
  const marker = Symbol('waiting');
  return (await Promise.race([p.then(() => null, () => null), sleep(ms).then(() => marker)])) === marker;
}

test('MY-LOCK-01: a preview held after its first statement (the touch) holds the table: the owner\'s ALTER TABLE waits for the preview and runs after it; the preview\'s shape is the old one throughout', async (t) => {
  const fired = s.proxy!.arm(/\bWHERE\s+FALSE\b/i, 'pause-next');
  const proposing = settle(s.agent.call('propose', { table: 'app.shaped', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }));
  await fired;
  // What the touch took, as the live server reports it (the decider).
  const held = await metadataLocks(s.db, 'app.shaped');
  const writerLocks = held.filter((l) => l.user === WRITER);
  t.diagnostic(`MY-LOCK-01 engine fact: after the touch, the writer holds on app.shaped: ${JSON.stringify(writerLocks)}`);
  // The plan's touch (`SELECT 1 FROM t WHERE FALSE`) takes SHARED_READ, and on 26.10 the
  // preview's own later write then deadlocks against an ALTER waiting for it (FACT-21). An
  // update's touch therefore takes the write lock (`... WHERE FALSE FOR UPDATE`, design 28,
  // dispute D6): SHARED_WRITE, for the whole transaction.
  assert.deepEqual(
    writerLocks.map((l) => [l.type, l.duration, l.status]),
    [['SHARED_WRITE', 'TRANSACTION', 'GRANTED']],
    'the touch holds the table\'s write metadata lock for the transaction',
  );
  const alterer = await s.mysql.root();
  try {
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    const altering = settle(alterer.exec('ALTER TABLE app.shaped ADD COLUMN late VARCHAR(10)'));
    await waitFor('the ALTER to wait for the metadata lock', async () => (await metadataLocks(s.db, 'app.shaped')).some((l) => l.status === 'PENDING'));
    assert.equal(await stillWaiting(altering, 500), true, 'the ALTER waits while the preview is held');
    assert.deepEqual(
      (await s.db.rows("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'shaped' ORDER BY ORDINAL_POSITION")).map((r) => r[0]),
      ['id', 'v'],
    );
    s.proxy!.release('forward');
    const proposal = await proposing;
    assert.ok('ok' in proposal, `the preview went on: ${'error' in proposal ? proposal.error.message : ''}`);
    const altered = await altering;
    assert.ok('ok' in altered, `the ALTER ran after the preview: ${'error' in altered ? altered.error.message : ''}`);
    // The preview read the shape it held: the old columns.
    const record = changeFiles(s.dataDir).find((c) => c.id === proposal.ok.change_id);
    assert.deepEqual(
      record.columns.map((c: { name: string }) => c.name),
      ['id', 'v'],
    );
    assert.deepEqual(
      (await s.db.rows("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'shaped' ORDER BY ORDINAL_POSITION")).map((r) => r[0]),
      ['id', 'v', 'late'],
    );
    // So the change, approved now, is stale, and writes nothing.
    assert.equal((await s.browser.decide(proposal.ok.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.ok.change_id });
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /column "late" was added/);
    assert.deepEqual(await rowsAsText(s.db, 'app.shaped'), [
      { id: '1', v: 'one', late: null },
      { id: '2', v: 'two', late: null },
    ]);
  } finally {
    await alterer.end();
  }
});

// Fails when: the preview reads the table's shape again after its ROLLBACK (fix5b, step 8), when it no
// longer holds the table: the ALTER that waited for it runs at that moment, and the proposal is
// refused with "The table changed while the preview ran" although everything was read under the
// lock (Addendum 11, J1). Passes whether or not the preview's connection sends anything after its
// ROLLBACK, as long as nothing it sends there refuses the proposal.
test('MY-LOCK-01b (J1): an ALTER that waited for the preview runs right after its ROLLBACK, before anything the preview sends next: the proposal is made with the old shape; the ALTER ran only after the ROLLBACK; the change, approved, ends stale naming the change to the table; nothing is written', async (t) => {
  const columns = async () => (await s.db.rows("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = 'pinned' ORDER BY ORDINAL_POSITION")).map((r) => r[0]);
  const touched = s.proxy!.arm(/\bWHERE\s+FALSE\b/i, 'pause-next');
  const proposing = settle(s.agent.call('propose', { table: 'app.pinned', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }));
  await touched;
  // The preview's connection, as the proxy numbers it: the one that sent the touch.
  const touch = [...s.proxy!.statements].reverse().find((x) => /\bWHERE\s+FALSE\b/i.test(x.text));
  assert.ok(touch, 'the proxy saw the touch');
  const alterer = await s.mysql.root();
  try {
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    // When the ALTER is done: what the preview's connection had sent by then.
    const altering = settle(alterer.exec('ALTER TABLE app.pinned ADD COLUMN late VARCHAR(10)').then(() => s.proxy!.statements.filter((x) => x.connection === touch.connection).map((x) => x.text)));
    await waitFor('the ALTER to wait for the metadata lock', async () => (await metadataLocks(s.db, 'app.pinned')).some((l) => l.status === 'PENDING'));
    assert.equal(await stillWaiting(altering, 500), true, 'the ALTER waits while the preview is held');
    // The preview goes on to its ROLLBACK; the first command its connection sends after it is held
    // until the ALTER, which can run once the ROLLBACK lets the table go, is done.
    const afterRollback = s.proxy!.arm(/^\s*ROLLBACK\s*$/i, 'pause-next');
    s.proxy!.release('forward');
    const altered = await Promise.race([altering, sleep(30_000).then(() => null)]);
    assert.ok(altered, 'the ALTER finished within 30 s of the preview going on');
    assert.ok('ok' in altered, `the ALTER ran: ${'error' in altered ? altered.error.message : ''}`);
    const sent = altered.ok;
    assert.ok(sent.some((x) => /^\s*ROLLBACK\s*$/i.test(x)), `the ALTER ran only after the preview's ROLLBACK; the preview's connection had sent: ${sent.slice(-4).join(' | ')}`);
    assert.deepEqual(await columns(), ['id', 'v', 'late']);
    // Then what was held after the ROLLBACK goes on; or the connection sent nothing more.
    const held = await Promise.race([afterRollback, sleep(500).then(() => null)]);
    t.diagnostic(held ? `held after the ROLLBACK until the ALTER was done: ${held.slice(0, 140)}` : 'the preview\'s connection sent nothing after its ROLLBACK');
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    const proposal = await Promise.race([proposing, sleep(30_000).then(() => null)]);
    assert.ok(proposal, 'the proposal was answered within 30 s');
    assert.ok('ok' in proposal, `the proposal is made: ${'error' in proposal ? proposal.error.message : ''}`);
    // It holds the shape the preview read under the lock: the old columns.
    const record = changeFiles(s.dataDir).find((c) => c.id === proposal.ok.change_id);
    assert.deepEqual(record.columns.map((c: { name: string }) => c.name), ['id', 'v']);
    // The change to the table is the apply's to find: approved now, the change is stale.
    if (s.proxy!.holding()) s.proxy!.release('forward');
    assert.equal((await s.browser.decide(proposal.ok.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.ok.change_id });
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /"late"/);
    assert.match(status.status_reason, /\badded\b/);
    assert.deepEqual(await markers(s.db, proposal.ok.change_id), []);
    assert.deepEqual(await rowsAsText(s.db, 'app.pinned'), [
      { id: '1', v: 'one', late: null },
      { id: '2', v: 'two', late: null },
    ]);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    s.proxy!.disarm();
    await alterer.end();
  }
});

test('MY-LOCK-03: a row locked by another session during apply: not applied after lockTimeoutMs, with the locked reason; the page says the rows were locked; nothing is written', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.locked', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
  const holder = await s.mysql.root();
  try {
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.locked WHERE id = 2 FOR UPDATE');
    const started = Date.now();
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const took = Date.now() - started;
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
    assert.ok(status.status_reason.startsWith('The rows or this change were locked by another session ('), status.status_reason);
    assert.match(status.status_reason, /Nothing was written\.$/);
    // It waited for the lock, and no longer than lockTimeoutMs (whole seconds on MySQL) and the time to answer.
    assert.ok(took >= LOCK_TIMEOUT_MS - 100, `the apply gave up after ${took} ms`);
    assert.ok(took < LOCK_TIMEOUT_MS + 8000, `the apply waited ${took} ms`);
    // The apply's transaction ended: no lock of the writer is waiting or held.
    assert.deepEqual(await dataLocks(s.db, WRITER), []);
    const page = await s.browser.open(proposal.change_id);
    assert.match(page.html, /<h3 id="bnH">Not applied\. The rows were locked by another session\.<\/h3>/);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
  }
  assert.deepEqual(await rowsAsText(s.db, 'app.locked'), [
    { id: '1', v: 'one' },
    { id: '2', v: 'two' },
    { id: '3', v: 'three' },
  ]);
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
});

test('MY-LOCK-05: a deadlock between an apply and another session: the apply is the one rolled back, not applied, nothing written; the other session goes on', async () => {
  // The apply locks rows 1 and 2 in key order. The other session, heavier (200 rows written
  // first, so InnoDB picks the apply as the victim), holds row 2, waits until the apply holds
  // row 1 and waits for row 2, then asks for row 1.
  const proposal = await s.agent.call('propose', {
    table: 'app.crossed',
    reason: 'Change both.',
    operations: [
      { key: { id: '1' }, set: { v: 'uno' } },
      { key: { id: '2' }, set: { v: 'dos' } },
    ],
  });
  const other = await s.mysql.root();
  try {
    await other.exec('START TRANSACTION');
    await other.exec('INSERT INTO app.filler (n) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT i FROM n');
    await other.rows('SELECT * FROM app.crossed WHERE id = 2 FOR UPDATE');
    // The approve form is in the decision bar's approve mode (design section 26.7).
    const page = await s.browser.open(proposal.change_id, '?decide=approve');
    const approval = s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
    await waitFor('the apply to hold row 1 and wait for row 2', async () => {
      const locks = await dataLocks(s.db, WRITER);
      return locks.some((l) => l.table === 'app.crossed' && l.data === '1' && l.status === 'GRANTED') && locks.some((l) => l.table === 'app.crossed' && l.data === '2' && l.status === 'WAITING');
    });
    const crossing = await settle(other.rows('SELECT * FROM app.crossed WHERE id = 1 FOR UPDATE'));
    assert.ok('ok' in crossing, `the other session was rolled back instead: ${'error' in crossing ? crossing.error.message : ''}`);
    assert.deepEqual(crossing.ok, [['1', 'one']]);
    assert.equal((await approval).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'not applied']);
    assert.match(status.status_reason, /[Dd]eadlock/);
    assert.match(status.status_reason, /Nothing was written/);
  } finally {
    await other.exec('ROLLBACK').catch(() => {});
    await other.end();
  }
  assert.deepEqual(await rowsAsText(s.db, 'app.crossed'), [
    { id: '1', v: 'one' },
    { id: '2', v: 'two' },
  ]);
  assert.deepEqual(await markers(s.db, proposal.change_id), []);
  assert.equal(await s.db.value('SELECT COUNT(*) FROM app.filler'), '0');
});

test('MY-LOCK-06: the metadata-lock queue: an ALTER waits behind a held preview and the application\'s reads wait behind the ALTER; all go on within lockTimeoutMs of the preview\'s end', async () => {
  const fired = s.proxy!.arm(/\bWHERE\s+FALSE\b/i, 'pause-next');
  const proposing = settle(s.agent.call('propose', { table: 'app.queued', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] }));
  await fired;
  const alterer = await s.mysql.root();
  const reader = await s.mysql.root();
  try {
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    await reader.exec('SET SESSION lock_wait_timeout = 60');
    const altering = settle(alterer.exec('ALTER TABLE app.queued ADD COLUMN late VARCHAR(10)'));
    await waitFor('the ALTER to wait', async () => (await metadataLocks(s.db, 'app.queued')).filter((l) => l.status === 'PENDING').length === 1);
    let readDone = 0;
    const reading = settle(reader.rows('SELECT id, v FROM app.queued ORDER BY id')).then((r) => {
      readDone = Date.now();
      return r;
    });
    // The queue, as MySQL reports it: the preview's lock granted, the ALTER's and the read's pending behind it.
    await waitFor('the read to queue behind the ALTER', async () => (await metadataLocks(s.db, 'app.queued')).filter((l) => l.status === 'PENDING').length === 2);
    const queue = await metadataLocks(s.db, 'app.queued');
    assert.deepEqual(
      queue.filter((l) => l.user === WRITER).map((l) => [l.type, l.status]),
      [['SHARED_WRITE', 'GRANTED']],
    );
    assert.ok(queue.some((l) => l.status === 'PENDING' && l.type === 'SHARED_READ' && l.user === 'root'), JSON.stringify(queue));
    assert.equal(await stillWaiting(reading, 500), true, 'the application\'s read waits behind the ALTER');
    s.proxy!.release('forward');
    const proposal = await proposing;
    const previewEnded = Date.now();
    assert.ok('ok' in proposal, `the preview went on: ${'error' in proposal ? proposal.error.message : ''}`);
    const altered = await altering;
    assert.ok('ok' in altered, `the ALTER ran: ${'error' in altered ? altered.error.message : ''}`);
    const read = await reading;
    assert.ok('ok' in read, `the read ran: ${'error' in read ? read.error.message : ''}`);
    assert.deepEqual(read.ok, [
      ['1', 'one'],
      ['2', 'two'],
    ]);
    assert.ok(readDone - previewEnded < LOCK_TIMEOUT_MS, `the application's read went on ${readDone - previewEnded} ms after the preview ended`);
    assert.equal((await s.browser.decide(proposal.ok.change_id, 'reject', PASSPHRASE)).status, 303);
  } finally {
    await alterer.end();
    await reader.end();
  }
});

test('MY-LOCK-06 (bounded): a preview that waits on a row lock gives up within lockTimeoutMs and lets go of the table, so the queue behind it cannot be held longer', async () => {
  const holder = await s.mysql.root();
  try {
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.queued WHERE id = 2 FOR UPDATE');
    const before = changeFiles(s.dataDir).length;
    const started = Date.now();
    const refused = await s.agent.raw('propose', { table: 'app.queued', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'dos' } }] });
    const took = Date.now() - started;
    assert.equal(refused.isError, true, refused.text.slice(0, 300));
    // A-B9: Postgres's preview says "The target rows are locked by another session. Try again shortly."
    assert.match(refused.text, /locked by another session/);
    assert.ok(took >= LOCK_TIMEOUT_MS - 100, `the preview gave up after ${took} ms`);
    assert.ok(took < LOCK_TIMEOUT_MS + 8000, `the preview waited ${took} ms`);
    assert.equal(changeFiles(s.dataDir).length, before);
    // The preview's transaction is over: the writer holds no lock on the table, of either kind.
    assert.deepEqual(
      (await metadataLocks(s.db, 'app.queued')).filter((l) => l.user === WRITER),
      [],
    );
    assert.deepEqual(await dataLocks(s.db, WRITER), []);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
  }
});

/** The columns of an app table now, in order. */
async function columnsNow(table: string): Promise<string[]> {
  return (await s.db.rows(`SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app' AND TABLE_NAME = '${table}' ORDER BY ORDINAL_POSITION`)).map((r) => r[0]!);
}

/** The touch of one table, in Chopmark's own SQL (A32): `SELECT 1 FROM `app`.`<table>` WHERE FALSE ...`. */
function touchOf(table: string): RegExp {
  return new RegExp(`FROM\\s+\`?app\`?\\.\`?${table}\`?\\s+WHERE\\s+FALSE\\b`, 'i');
}

test('MY-LOCK-07: an ALTER issued while an update\'s apply holds the table waits until the apply\'s transaction ends; the change is applied exactly as reviewed, then the ALTER runs', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.held_apply', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
  // Hold the apply right after its touch of the table (the preview has ended: the proxy is armed now).
  const fired = s.proxy!.arm(touchOf('held_apply'), 'pause-next');
  const page = await s.browser.open(proposal.change_id, '?decide=approve');
  const approval = s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  await fired;
  const alterer = await s.mysql.root();
  try {
    assert.deepEqual(
      (await metadataLocks(s.db, 'app.held_apply')).filter((l) => l.user === WRITER).map((l) => [l.type, l.duration, l.status]),
      [['SHARED_WRITE', 'TRANSACTION', 'GRANTED']],
      'the apply holds the table\'s write metadata lock for its transaction',
    );
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    const altering = settle(alterer.exec('ALTER TABLE app.held_apply ADD COLUMN late VARCHAR(10)'));
    await waitFor('the ALTER to wait for the apply', async () => (await metadataLocks(s.db, 'app.held_apply')).some((l) => l.user === 'root' && l.status === 'PENDING'));
    assert.equal(await stillWaiting(altering, 500), true, 'the ALTER waits while the apply is held');
    assert.deepEqual(await columnsNow('held_apply'), ['id', 'v']);
    s.proxy!.release('forward');
    assert.equal((await approval).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied', status.status_reason);
    assert.deepEqual(statuses(status), ['pending', 'approved', 'applied'], 'no deadlock, no unknown: the apply went on');
    assert.equal(status.receipt.execution.learned_from, 'commit reply');
    const altered = await altering;
    assert.ok('ok' in altered, `the ALTER ran after the apply: ${'error' in altered ? altered.error.message : ''}`);
    assert.deepEqual(await columnsNow('held_apply'), ['id', 'v', 'late']);
    // The row is the reviewed row; the other row is as it was; one marker.
    assert.deepEqual(await rowsAsText(s.db, 'app.held_apply'), [
      { id: '1', v: 'uno', late: null },
      { id: '2', v: 'two', late: null },
    ]);
    assert.equal((await markers(s.db, proposal.change_id)).length, 1);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await alterer.end();
  }
});

test('MY-LOCK-08: an ALTER waiting while an insert\'s preview holds the table ends the preview: refused, nothing proposed, nothing written, and the ALTER runs', async (t) => {
  const records = changeFiles(s.dataDir).length;
  const fired = s.proxy!.arm(touchOf('ins_pre'), 'pause-next');
  const proposing = s.agent.raw('propose', { table: 'app.ins_pre', reason: 'Add one.', operations: [{ insert: { id: '9', v: 'nine' } }] });
  await fired;
  const alterer = await s.mysql.root();
  try {
    t.diagnostic(`the insert's touch holds: ${JSON.stringify((await metadataLocks(s.db, 'app.ins_pre')).filter((l) => l.user === WRITER))}`);
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    const altering = settle(alterer.exec('ALTER TABLE app.ins_pre ADD COLUMN late VARCHAR(10)'));
    await waitFor('the ALTER to wait for the preview', async () => (await metadataLocks(s.db, 'app.ins_pre')).some((l) => l.user === 'root' && l.status === 'PENDING'));
    s.proxy!.release('forward');
    const answer = await proposing;
    assert.equal(answer.isError, true, `the insert was proposed against a table an ALTER was changing: ${answer.text.slice(0, 300)}`);
    t.diagnostic(`the preview's refusal: ${answer.text}`);
    assert.equal(changeFiles(s.dataDir).length, records, 'nothing was proposed');
    const altered = await altering;
    assert.ok('ok' in altered, `the ALTER ran: ${'error' in altered ? altered.error.message : ''}`);
    assert.deepEqual(await rowsAsText(s.db, 'app.ins_pre'), [{ id: '1', v: 'one', late: null }], 'nothing was written');
    assert.deepEqual(await dataLocks(s.db, WRITER), []);
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await alterer.end();
  }
});

test('MY-LOCK-09: an ALTER waiting while an insert\'s apply holds the table ends the apply: not applied, nothing written, no marker, never a write against the changed table', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.ins_apply', reason: 'Add one.', operations: [{ insert: { id: '9', v: 'nine' } }] });
  const fired = s.proxy!.arm(touchOf('ins_apply'), 'pause-next');
  const page = await s.browser.open(proposal.change_id, '?decide=approve');
  const approval = s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  await fired;
  const alterer = await s.mysql.root();
  try {
    await alterer.exec('SET SESSION lock_wait_timeout = 60');
    const altering = settle(alterer.exec('ALTER TABLE app.ins_apply ADD COLUMN late VARCHAR(10)'));
    await waitFor('the ALTER to wait for the apply', async () => (await metadataLocks(s.db, 'app.ins_apply')).some((l) => l.user === 'root' && l.status === 'PENDING'));
    s.proxy!.release('forward');
    assert.equal((await approval).status, 303);
    const status = await finalStatus(s, proposal.change_id);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.ok(!statuses(status).includes('applied'), statuses(status).join(' > '));
    assert.deepEqual(await markers(s.db, proposal.change_id), []);
    const altered = await altering;
    assert.ok('ok' in altered, `the ALTER ran: ${'error' in altered ? altered.error.message : ''}`);
    assert.deepEqual(await columnsNow('ins_apply'), ['id', 'v', 'late']);
    assert.deepEqual(await rowsAsText(s.db, 'app.ins_apply'), [{ id: '1', v: 'one', late: null }], 'nothing was written');
  } finally {
    if (s.proxy!.holding()) s.proxy!.release('forward');
    await alterer.end();
  }
});
