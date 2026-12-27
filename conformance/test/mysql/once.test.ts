// Twin of ../once.test.ts on MySQL, with MY-LOCK-04 (engines plan 8.2 (a): "'written once' is
// proved from the general log: one committed transaction of the writer's thread carries the
// change's UPDATE", and MY-LOCK-04). Promise 4, never twice: a change is applied at most once,
// whether a person approves it twice, two approvals race, or two Chopmark processes each think
// the change is theirs to apply.
//
// MySQL has no xmin. The proof here is the server's general log (mysql.general_log): every
// statement each writer connection sent, in order. Cut into transactions (START TRANSACTION or
// BEGIN to COMMIT or ROLLBACK; a statement outside one is its own transaction, autocommit being
// fixed on), exactly one transaction that ended in COMMIT may carry an UPDATE of the row with
// the asked value, and that same transaction must carry the change's marker insert. A preview's
// UPDATE ends in ROLLBACK and does not count.
//
// Until fix round 3 there was no named lock on MySQL: the marker row's own lock serialised two
// applies of one change (plan 6.2 row 30), and a copy's apply waited on the first's uncommitted
// marker row. Ruling R3-2 added a named lock per change, taken before an apply's first statement
// with GET_LOCK(<name>, 0); a copy that does not get it sends nothing more, and its change stays
// pending, with a sentence saying that another Chopmark process is applying it (addendum A4,
// A-R3-9). The copied-folder case below was brought in line with that in the sixth round.
//
// Bugs these catch: a second approval that writes again; a race between two approvals; two
// processes on copies of the data directory both writing; an apply that takes the row locks
// before inserting its marker (then the second apply would wait on the row, not the marker); a
// receipt the second process makes up.
//
// Assumptions: A9, A11, A15, A32 (ASSUMPTIONS.md); A-A3, A-A4 (fragment of group A).

import assert from 'node:assert/strict';
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, startServer, waitFor } from '../helpers/chopmark.ts';
import { dataLocks, generalLogOf, markers, rowsAsText, type LogEntry } from './helpers/inspect.ts';
import { within } from './helpers/narrow.ts';
import { beyondTheLockLook, HELD_THEN_FREE, visible } from './helpers/round4-write.ts';
import { freePort, PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE counters (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO counters VALUES (1, 'one'), (2, 'two'), (3, 'three'), (4, 'four');
`;
const SERVE_ENV = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' };

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.counters'], serveEnv: SERVE_ENV });
});

after(async () => {
  await s?.stop();
});

async function propose(id: string, label: string): Promise<string> {
  const proposal = await s.agent.call('propose', { table: 'app.counters', reason: 'Relabel a counter.', operations: [{ key: { id }, set: { label } }] });
  return proposal.change_id;
}

interface Transaction {
  thread: string;
  statements: string[];
  end: 'commit' | 'rollback' | 'autocommit' | 'never ended';
}

/** The writer's connections' statements, cut into transactions, from the general log. */
function transactions(log: LogEntry[]): Transaction[] {
  const out: Transaction[] = [];
  const open = new Map<string, Transaction>();
  const close = (thread: string, end: Transaction['end']) => {
    const tx = open.get(thread);
    if (tx) {
      tx.end = end;
      out.push(tx);
      open.delete(thread);
    }
  };
  for (const entry of log) {
    if (entry.command === 'Connect' || entry.command === 'Quit') {
      close(entry.thread, 'never ended');
      continue;
    }
    if (entry.command !== 'Query') continue;
    const sql = entry.argument.trim();
    if (/^(START\s+TRANSACTION|BEGIN)\b/i.test(sql)) {
      // A second START TRANSACTION commits the first implicitly (plan 6.2 row 29).
      close(entry.thread, 'commit');
      open.set(entry.thread, { thread: entry.thread, statements: [], end: 'never ended' });
    } else if (/^COMMIT\b/i.test(sql)) {
      close(entry.thread, 'commit');
    } else if (/^ROLLBACK\b/i.test(sql)) {
      close(entry.thread, 'rollback');
    } else if (open.has(entry.thread)) {
      open.get(entry.thread)!.statements.push(sql);
    } else {
      out.push({ thread: entry.thread, statements: [sql], end: 'autocommit' });
    }
  }
  for (const thread of [...open.keys()]) close(thread, 'never ended');
  return out;
}

/** A text as Chopmark may write it in SQL: itself, or the hex of its UTF-8 bytes (plan 6.2 row 2). */
function carries(sql: string, text: string): boolean {
  return sql.includes(text) || sql.toLowerCase().includes(Buffer.from(text, 'utf8').toString('hex'));
}

/**
 * The row's label, and whether exactly one committed transaction of the writer's connections
 * updated the table with this label, the same transaction that inserted the change's marker.
 */
async function written(rowId: string, changeId: string, label: string): Promise<[string, boolean]> {
  const row = (await rowsAsText(s.db, 'app.counters')).find((r) => r.id === rowId)!;
  const all = transactions(await generalLogOf(s.db, WRITER));
  const updates = all.filter((tx) => tx.statements.some((sql) => /^UPDATE\b[\s\S]*\bcounters\b/i.test(sql) && carries(sql, label)));
  assert.ok(updates.length >= 1, `no transaction of ${WRITER} in the general log updated counters with "${label}"`);
  const committed = updates.filter((tx) => tx.end === 'commit' || tx.end === 'autocommit');
  const once =
    committed.length === 1 &&
    committed[0]!.statements.some((sql) => /INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i.test(sql) && carries(sql, changeId));
  return [row.label!, once];
}

test('twice: approving the same change a second time is refused, and it is applied exactly once', async () => {
  const id = await propose('1', 'uno');
  // The approve form is in the decision bar's approve mode (design section 26.7).
  const page = await s.browser.open(id, '?decide=approve');
  const first = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(first.status, 303);
  const second = await s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(second.status, 409);
  // The same session's second approval: the page shows the outcome of its own first one, the
  // receipt, and offers no second decision.
  assert.match(second.text, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  assert.doesNotMatch(second.text, /name="digest"/, 'no second decision is offered');
  assert.deepEqual(await written('1', id, 'uno'), ['uno', true]);
  assert.equal((await markers(s.db, id)).length, 1);
  // MySQL gives no transaction id (A15): the receipt has no Transaction row, and the live region
  // is told of the one write once, naming no transaction.
  assert.doesNotMatch(second.text, /<dt>Transaction<\/dt>/);
  assert.equal((second.text.match(/<h3 id="rcH">/g) ?? []).length, 1);
  const says = second.text.match(/data-say="Applied\. 1 row written[^"]*"/g) ?? [];
  assert.deepEqual(says, ['data-say="Applied. 1 row written."'], 'the one write, said once');
  assert.doesNotMatch(second.text, /data-elsewhere/, "it was this person's own decision");
  // A later look at the change says what happened, and moves nothing on by itself.
  const later = await s.browser.open(id);
  assert.match(later.html, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  assert.doesNotMatch(later.html, /data-fresh="true"/);
});

test('twice: two approvals of one change sent at the same moment apply it exactly once', async () => {
  const id = await propose('2', 'dos');
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const [a, b] = await Promise.all([s.browser.open(id, '?decide=approve'), other.open(id, '?decide=approve')]);
  const results = await Promise.all([
    s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: a.csrf, digest: a.digest, passphrase: PASSPHRASE }),
    other.post(other.path(`/changes/${id}/approve`), { csrf: b.csrf, digest: b.digest, passphrase: PASSPHRASE }),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [303, 409]);
  assert.deepEqual(await written('2', id, 'dos'), ['dos', true]);
  assert.equal((await markers(s.db, id)).length, 1);
});

// Fails when: the copy's apply goes past the named lock it did not get (waits on the marker row,
// writes, or says applied, not applied or unknown), its change moves, the person is not told why,
// or the row is written more than once.
test('twice: two Chopmark processes applying the same change concurrently (copied data directory) apply it exactly once; the copy, finding the change\'s named lock held, sends nothing more and leaves it pending', async () => {
  const id = await propose('3', 'tres');
  // A second process with its own copy of the data directory: both believe the change is pending.
  const copyDir = join(s.projectDir, 'copy-of-chopmark');
  cpSync(s.dataDir, copyDir, { recursive: true });
  const port2 = await freePort();
  const second = await startServer({ cwd: s.projectDir, dir: copyDir, port: port2, env: SERVE_ENV });
  const holder = await s.mysql.root();
  try {
    // Hold the target row so the first apply stops inside its transaction, holding its named lock.
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.counters WHERE id = 3 FOR UPDATE');
    const waiting = async () => (await dataLocks(s.db, WRITER)).filter((l) => l.status === 'WAITING').map((l) => l.table).sort();
    const browser2 = await Browser.unlocked(port2, PASSPHRASE);
    const page1 = await s.browser.open(id, '?decide=approve');
    const page2 = await browser2.open(id, '?decide=approve');
    const before2 = await browser2.changeJson(id);
    const first = s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page1.csrf, digest: page1.digest, passphrase: PASSPHRASE });
    await waitFor('the first apply to wait on the row lock', async () => JSON.stringify(await waiting()) === JSON.stringify(['app.counters']), 20_000);
    const mark = (await generalLogOf(s.db, WRITER)).length;
    // The copy's approval comes back while the first apply still waits: it did not wait on anything.
    const r2 = await within(15_000, 'the copy\'s approval to come back while the first apply waits', browser2.post(browser2.path(`/changes/${id}/approve`), { csrf: page2.csrf, digest: page2.digest, passphrase: PASSPHRASE }));
    assert.deepEqual(await waiting(), ['app.counters'], 'only the first apply waits; the copy waits on nothing');
    const shown = decodeHtml(r2.text + '\n' + (await browser2.open(id)).html);
    assert.match(shown, /another Chopmark process/i, 'the person is told another Chopmark process is applying this change');
    assert.match(shown, /applying|checking/i);
    assert.doesNotMatch(shown, /Nothing was written/);
    const pendingInCopy = await browser2.changeJson(id);
    assert.equal(pendingInCopy.status, 'pending', `the change stays as it was in the copy: ${pendingInCopy.status} ${pendingInCopy.status_reason ?? ''}`);
    assert.ok(Array.isArray(before2.history) && before2.history.length >= 1, `the change's history is in its JSON: ${JSON.stringify(Object.keys(before2))}`);
    assert.deepEqual(pendingInCopy.history, before2.history, 'the copy\'s history did not move');
    // The copy's apply: one GET_LOCK(<name>, 0), and after it on that connection nothing of the
    // change. Eighth round (dispute W-7; ruling R4-3): the Busy sentence says who holds the lock as
    // read, so one look at the holder (IS_USED_LOCK and the process list) may follow; it names no
    // table, takes no lock and carries no change id. What the case proved stays: the copy does not
    // go past the lock it did not get.
    const window = (await generalLogOf(s.db, WRITER)).slice(mark);
    const tries = window.filter((e) => e.command === 'Query' && /GET_LOCK/i.test(e.argument));
    assert.equal(tries.length, 1, `the copy tried the lock once: ${JSON.stringify(tries)}`);
    assert.match(tries[0]!.argument, /GET_LOCK\s*\([\s\S]+,\s*0\s*\)/i);
    const after = window.slice(window.indexOf(tries[0]!) + 1).filter((e) => e.thread === tries[0]!.thread && e.command !== 'Quit');
    assert.deepEqual(beyondTheLockLook(after, id), [], 'the copy sent more after it did not get the lock than the look at its holder');
    assert.deepEqual(window.filter((e) => /^\s*(START\s+TRANSACTION|BEGIN|INSERT|UPDATE|DELETE|REPLACE|COMMIT)\b|\bFOR\s+(UPDATE|SHARE)\b|\bWHERE\s+FALSE\b/i.test(e.argument)).map((e) => e.argument), [], 'the copy began a write, a locking read or a touch');
    await holder.exec('COMMIT');
    const r1 = await within(30_000, 'the first approval', first);
    assert.equal(r1.status, 303);
    const one = await s.browser.changeJson(id);
    const two = await browser2.changeJson(id);
    assert.equal(one.status, 'applied', one.status_reason);
    assert.equal(one.receipt.execution.learned_from, 'commit reply');
    assert.equal(two.status, 'pending', two.status_reason);
    assert.ok(!two.receipt?.execution, 'no receipt in the copy claims a write');
    const marker = await markers(s.db, id);
    assert.equal(marker.length, 1);
    assert.equal(one.receipt.execution.transaction_id, '');
    assert.equal(one.receipt.execution.transaction_time, marker[0]!.applied_at);
    assert.deepEqual(await written('3', id, 'tres'), ['tres', true]);
  } finally {
    await holder.exec('ROLLBACK').catch(() => {});
    await holder.end();
    await second.stop();
  }
});

test('MY-LOCK-04: two Chopmark processes approve one change at the same moment, with nothing held; it is applied once, and the other, with no attempt on record, says unknown and writes nothing', async () => {
  const id = await propose('4', 'cuatro');
  const copyDir = join(s.projectDir, 'second-copy-of-chopmark');
  cpSync(s.dataDir, copyDir, { recursive: true });
  const port2 = await freePort();
  const second = await startServer({ cwd: s.projectDir, dir: copyDir, port: port2, env: SERVE_ENV });
  try {
    const browser2 = await Browser.unlocked(port2, PASSPHRASE);
    const [page1, page2] = await Promise.all([s.browser.open(id, '?decide=approve'), browser2.open(id, '?decide=approve')]);
    const [r1, r2] = await Promise.all([
      s.browser.post(s.browser.path(`/changes/${id}/approve`), { csrf: page1.csrf, digest: page1.digest, passphrase: PASSPHRASE }),
      browser2.post(browser2.path(`/changes/${id}/approve`), { csrf: page2.csrf, digest: page2.digest, passphrase: PASSPHRASE }),
    ]);
    const views = [await s.browser.changeJson(id), await browser2.changeJson(id)];
    const responses = [r1, r2];
    // Whichever process wins writes it, from its commit reply. The other either took the named
    // lock after the winner let it go, met its sealed marker with no attempt on its own record and
    // says unknown (design 28 after audit M2, DW-8), or found the lock held, sent nothing more and
    // left the change pending (ruling R3-2, A-R3-9; sixth round: which one depends on timing).
    const statuses = views.map((v) => v.status).sort();
    assert.ok(JSON.stringify(statuses) === JSON.stringify(['applied', 'unknown']) || JSON.stringify(statuses) === JSON.stringify(['applied', 'pending']), JSON.stringify(statuses));
    const winner = views.find((v) => v.status === 'applied');
    const other = views.find((v) => v.status !== 'applied');
    assert.equal(winner.receipt.execution.learned_from, 'commit reply');
    assert.equal(responses[views.indexOf(winner)]!.status, 303);
    if (other.status === 'unknown') {
      assert.equal(responses[views.indexOf(other)]!.status, 303);
      assert.match(other.status_reason, /carries Chopmark's seal, but this record shows no attempt to apply it/);
    } else {
      // The approval that found the lock held is answered (303 or 409) with the reason, or the page says it.
      const loser = views.indexOf(other);
      assert.ok([303, 409].includes(responses[loser]!.status), String(responses[loser]!.status));
      const page = await (loser === 0 ? s.browser : browser2).open(id);
      const shown = decodeHtml(responses[loser]!.text + '\n' + page.html);
      // Ruling R-LOCK-1: which true sentence it is depends on when the winner let the lock go. Still
      // held at a look: another Chopmark process is applying the change. Let go meanwhile: the lock
      // was held a moment ago and is not held now, so try again. Never "another account": the
      // winner is Chopmark's own.
      const copyApplying = /another Chopmark process/i.test(shown) && /applying this change/i.test(shown);
      assert.ok(copyApplying || HELD_THEN_FREE.test(shown), `the person is told neither true sentence: ${visible(responses[loser]!.text).slice(0, 900)}`);
      assert.doesNotMatch(shown, /another account/i, 'the lock was held by the other Chopmark process, not by another account');
      assert.deepEqual(other.history.map((h: { status: string }) => h.status), ['pending'], 'the change stays as it was in the losing process');
    }
    assert.ok(!other.receipt?.execution, 'no receipt claims a write');
    const marker = await markers(s.db, id);
    assert.equal(marker.length, 1);
    assert.equal(marker[0]!.digest, winner.digest);
    assert.deepEqual(await written('4', id, 'cuatro'), ['cuatro', true]);
    // Nothing else of the table moved.
    assert.deepEqual(
      (await rowsAsText(s.db, 'app.counters')).map((r) => r.label),
      ['uno', 'dos', 'tres', 'cuatro'],
    );
  } finally {
    await second.stop();
  }
});
