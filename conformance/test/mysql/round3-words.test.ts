// Ruling R3-5 (M5-rulings.md): what people and agents are told. Rule for every item: a sentence
// shown to a person or an agent must be true in every state that can show it. These cases assert
// on the facts each sentence must carry or must not claim, in the states the audit lists; whole
// sentences only where the ruling fixes the words.
//
//   MY-R3-WORDS-01 (M5-4)   an unknown change recovery has judged the same way three times says
//                           "Chopmark cannot decide this from the database", on the page and to the
//                           agent; neither says "There is nothing to do" or "status will settle it";
//   MY-R3-WORDS-02 (M5-68)  the advice of marker.rs:304 ("if the change's rows hold its after values,
//                           it was applied") is gone from every unknown sentence; the new advice says
//                           rows do not prove it either way;
//   MY-R3-WORDS-03 (M5-81)  "not applied" from recovery, with an attempt on record: the sentence says
//                           what recovery saw (the rows hold their before values; chopmark.applied
//                           holds no marker row) and nothing recovery cannot see ("The transaction did
//                           not commit", "Nothing was written"), on the page too;
//   MY-R3-WORDS-04 (MY-TRUTH-05) no marker row ever known: the table "holds no marker row", not
//                           that the row "is gone (deleted, ...)";
//   MY-R3-WORDS-05 (M5-80, M5-81, M5-66, M5-23, M5-22) init's closing text states the two limits
//                           and names the proxied session and the view defined as the writer;
//   MY-R3-WORDS-06 (M5-75)  serve's refusal of a table-wide UPDATE grant does not say the account
//                           lacks UPDATE on the columns (table-wide UPDATE covers them);
//   MY-R3-WORDS-07 (M5-28)  after a REVOKE that leaves a table no updatable column, serve's refusal
//                           gives the `init --replace` advice;
//   MY-R3-WORDS-08 (M5-28)  a column renamed only by case is not called "no longer there".
//
// Assumptions: A-R3-13, A-R3-14 (ASSUMPTIONS.md, "Fifth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml, waitFor } from '../helpers/chopmark.ts';
import { hexText } from './helpers/inspect.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, statuses, unwrapped, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(60) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a'), (2, 'a'), (3, 'a'), (4, 'a'), (5, 'a');
CREATE TABLE t2 (id INT PRIMARY KEY, v VARCHAR(20), w VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t2 VALUES (1, 'a', 'b');
CREATE TABLE t3 (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t3 VALUES (1, 'a');
CREATE TABLE t4 (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t4 VALUES (1, 'a');
`;
const SLOW = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const FAST = { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const OLD_ADVICE = "if the change's rows hold its after values, it was applied";

let s: MysqlScenario;
const ids: Record<string, string> = {};

/** A change whose COMMIT is lost (drop-after: the server committed; drop-before: it never got it). */
async function lost(rows: number[], v: string, fault: 'drop-after' | 'drop-before'): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.t', reason: 'Change v.', operations: rows.map((id) => ({ key: { id: String(id) }, set: { v: `${v}${id}` } })) });
  const fired = s.proxy!.arm('COMMIT', fault);
  assert.equal((await s.browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
  await fired;
  const st = await s.agent.call('status', { change_id: p.change_id });
  assert.equal(st.status, 'unknown', st.status_reason);
  return p.change_id;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t', 'app.t2', 'app.t3', 'app.t4'], viaProxy: true, serveEnv: SLOW });
  // A: committed, then the application changes row 1: unknown for ever (sealed marker, rows neither image).
  ids.A = await lost([1, 2], 'x', 'drop-after');
  await s.db.exec("UPDATE app.t SET v = 'later' WHERE id = 1");
  // B: committed, then its marker row deleted: no marker, the rows at the after image.
  ids.B = await lost([3], 'x', 'drop-after');
  await s.db.exec(`DELETE FROM chopmark.applied WHERE change_id = ${hexText(ids.B)}`);
  // C: COMMIT never reached the server: no marker, the rows at the before image (not applied).
  ids.C = await lost([4], 'x', 'drop-before');
  // D: COMMIT never reached the server, then the owner writes the after value itself.
  ids.D = await lost([5], 'x', 'drop-before');
  await s.db.exec("UPDATE app.t SET v = 'x5' WHERE id = 5");
  // Recovery, many rounds.
  await restartServe(s, FAST);
  await waitFor('four recovery rounds for every unknown change', async () => {
    for (const id of [ids.A, ids.B, ids.D]) if (((await s.agent.call('status', { change_id: id! })).recovery?.attempts ?? 0) < 4) return false;
    return (await s.agent.call('status', { change_id: ids.C! })).status !== 'unknown';
  }, 60_000, 200);
});

after(async () => {
  await s?.stop();
});

/** The visible text of a change's page (tags removed, entities decoded, spaces folded). */
async function pageText(id: string): Promise<string> {
  const page = await s.browser.open(id);
  assert.equal(page.status, 200);
  return decodeHtml(page.html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
}

// Fails when: a change that recovery cannot settle is shown as one it will settle by itself (fix2: detail.rs:1107-1120 "There is nothing to do", view.rs:420 "status will settle it").
test('MY-R3-WORDS-01: an unknown change judged the same way three times says "Chopmark cannot decide this from the database", on the page and to the agent, and never that there is nothing to do', async () => {
  const st = await s.agent.call('status', { change_id: ids.A! });
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.ok((st.recovery?.attempts ?? 0) >= 3, JSON.stringify(st.recovery));
  const agentText = JSON.stringify(st);
  assert.ok(agentText.includes('Chopmark cannot decide this from the database'), `the agent is told: ${st.status_reason} / ${st.next_step}`);
  assert.ok(!/status will settle it/i.test(agentText), `the agent is told status will settle it: ${st.next_step}`);
  const page = await pageText(ids.A!);
  assert.ok(page.includes('Chopmark cannot decide this from the database'), 'the page says Chopmark cannot decide this from the database');
  assert.doesNotMatch(page, /There is nothing to do/, 'the page says there is nothing to do');
  assert.doesNotMatch(page, /marks this change Applied or Not applied/, 'the page says recovery will mark it');
});

// Fails when: an unknown sentence still tells the person that rows holding the after values mean the change was applied (marker.rs:304; false for a no-op change or values someone else wrote).
test('MY-R3-WORDS-02: no unknown sentence says rows holding the after values mean it was applied; the advice says rows do not prove it either way', async () => {
  for (const id of [ids.A!, ids.B!, ids.D!]) {
    const st = await s.agent.call('status', { change_id: id });
    assert.equal(st.status, 'unknown', st.status_reason);
    assert.ok(!st.status_reason.includes(OLD_ADVICE), `the old advice: ${st.status_reason}`);
    assert.match(st.status_reason, /\bprove\b/i, `the advice says rows do not prove it: ${st.status_reason}`);
    assert.ok(!(await pageText(id)).includes(OLD_ADVICE), 'the old advice on the page');
  }
});

// Fails when: recovery's "not applied" claims what it cannot see ("The transaction did not commit"; "Nothing was written": false when someone deleted the marker and put the values back, M5-81).
test('MY-R3-WORDS-03: "not applied" decided by recovery with an attempt on record says what recovery saw, and neither "did not commit" nor "Nothing was written", on the page too', async () => {
  const st = await s.agent.call('status', { change_id: ids.C! });
  assert.equal(st.status, 'not applied', st.status_reason);
  assert.deepEqual(statuses(st), ['pending', 'approved', 'unknown', 'not applied']);
  assert.match(st.status_reason, /before/i, `the rows hold their values from before the change: ${st.status_reason}`);
  assert.match(st.status_reason, /chopmark\.applied holds no marker row/, st.status_reason);
  assert.doesNotMatch(st.status_reason, /did not commit/i, st.status_reason);
  assert.doesNotMatch(st.status_reason, /Nothing was written/i, st.status_reason);
  const page = await pageText(ids.C!);
  assert.doesNotMatch(page, /Nothing was written/, 'the page says Nothing was written');
  assert.doesNotMatch(page, /did not reach/i, 'the page says the commit did not reach the database');
});

// Fails when: a missing marker row that no one ever saw is described as one that "is gone (deleted, ...)" (fix2: marker.rs:421).
test('MY-R3-WORDS-04: no marker row ever known to exist: the sentence says chopmark.applied "holds no marker row", not that the row is gone or was deleted', async () => {
  const st = await s.agent.call('status', { change_id: ids.D! });
  assert.equal(st.status, 'unknown', st.status_reason);
  assert.match(st.status_reason, /holds no marker row/, st.status_reason);
  assert.doesNotMatch(st.status_reason, /\bis gone\b/, st.status_reason);
  assert.doesNotMatch(st.status_reason, /\bdeleted\b/, st.status_reason);
});

// Fails when: init's closing text still says a false "applied" needs a secret only Chopmark holds (M5-80) or that a deleted marker row alone gives "not applied" (M5-66), or omits the proxied-session (M5-23) and definer-view (M5-22) limits.
// Owner's decisions, rulings R12 and R13 (21 December 2026; audit M7): the M5-80 limit (a copied seal
// and written after values give "applied") is gone, since Chopmark never says "applied" from a marker
// row on MySQL now. Before R13 this case asked for the words "after values" of that limit; now it asks
// for R13's sentence that this build never takes a marker row as proof, and the RELOAD sentence.
test('MY-R3-WORDS-05 (R13): init\'s closing text states what is true of the seal and the M5-81 limit as NOTES does, and names the proxied session and the view defined as the writer', () => {
  const text = unwrapped(s.initOutput);
  assert.doesNotMatch(text, /needs a secret only Chopmark holds/, 'false since M5-80: a copied seal and written values give applied');
  assert.doesNotMatch(text, /delete a change's marker row, and Chopmark then says that change was not applied, even if it was/, 'false since fix2 (M5-66)');
  assert.ok(text.includes('This build never takes a marker row as proof on MySQL.'), 'R13: this build never takes a marker row as proof on MySQL');
  assert.ok(text.includes('An account with RELOAD can make COMMIT fail at will, with FLUSH TABLES WITH READ LOCK.'), 'R13: RELOAD makes the window at will');
  assert.doesNotMatch(text, /each needing a reply to COMMIT that was lost/, 'false since R12');
  assert.match(text, /before values/i, 'the limit of an account that puts the before values back (M5-81)');
  assert.match(text, /prox(y|ied)/i, 'the proxied-session limit (M5-23)');
  assert.match(text, /\bview\b/i, 'the view defined as the writer (M5-22)');
  assert.match(text, /definer|SET_ANY_DEFINER/i, 'the view defined as the writer (M5-22)');
});

/** Restarts serve expecting a refusal; returns what it printed (or null when it started). */
async function serveOutcome(): Promise<string | null> {
  try {
    await restartServe(s, SLOW);
    return null;
  } catch (error) {
    return String((error as Error).message);
  }
}

// Fails when: the refusal says the writer lacks UPDATE on columns a table-wide UPDATE covers (M5-75, grants.rs:343).
test('MY-R3-WORDS-06: serve\'s refusal of a table-wide UPDATE grant does not say the account lacks UPDATE on the columns', async () => {
  await s.db.exec(`REVOKE UPDATE (v, w) ON app.t2 FROM '${WRITER}'@'localhost'; GRANT UPDATE ON app.t2 TO '${WRITER}'@'localhost'`);
  try {
    const out = await serveOutcome();
    assert.ok(out !== null, 'serve started with a table-wide UPDATE grant');
    assert.match(out, /app\.t2/, out);
    assert.doesNotMatch(out, /lacks UPDATE on the columns/, `false: a table-wide UPDATE covers every column: ${out}`);
  } finally {
    await s.db.exec(`REVOKE UPDATE ON app.t2 FROM '${WRITER}'@'localhost'; GRANT UPDATE (v, w) ON app.t2 TO '${WRITER}'@'localhost'`);
    assert.equal(await serveOutcome(), null, 'serve starts once the grants are as init made them');
  }
});

// Fails when: after the REVOKE takes a table's last updatable column, serve refuses with no statement and no `init --replace` advice (M5-28).
test('MY-R3-WORDS-07: after a REVOKE that leaves a table no updatable column, serve\'s refusal gives the init --replace advice', async () => {
  await s.db.exec(`REVOKE UPDATE (v) ON app.t3 FROM '${WRITER}'@'localhost'`);
  try {
    const out = await serveOutcome();
    assert.ok(out !== null, 'serve started with no UPDATE on app.t3');
    assert.match(out, /init --replace/, out);
  } finally {
    await s.db.exec(`GRANT UPDATE (v) ON app.t3 TO '${WRITER}'@'localhost'`);
    assert.equal(await serveOutcome(), null);
  }
});

// Fails when: a column renamed only by case (MySQL's grant still applies to it) is called one the table no longer has (M5-28, grants.rs:440-448).
test('MY-R3-WORDS-08: a column renamed only by case is not called "no longer there"', async () => {
  await s.db.exec('ALTER TABLE app.t4 RENAME COLUMN v TO V');
  try {
    const out = await serveOutcome();
    if (out !== null) assert.doesNotMatch(out, /no longer/i, `the column is still there, renamed by case: ${out}`);
  } finally {
    await s.db.exec('ALTER TABLE app.t4 RENAME COLUMN V TO v');
    assert.equal(await serveOutcome(), null);
  }
});
