// Design section 14, "one text form": Chopmark's single text for a value is the
// type's own output text, what Postgres sends in text format and what COPY
// writes. A boolean is t or f (not true or false, as ::text gives); char(n)
// keeps its padding (::text drops it). read, the preview, the stale check, the
// after-check, the review page and receipts all use this one form.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE forms (id integer PRIMARY KEY, flag boolean NOT NULL, code char(5) NOT NULL, flags boolean[], note text);
INSERT INTO forms VALUES (1, true, 'ab', '{t,f}', 'one'), (2, false, 'xy', NULL, 'two'), (3, true, 'zz', NULL, 'three'), (4, false, 'qq', NULL, 'four');
CREATE TABLE coded (code char(3) PRIMARY KEY, label text);
INSERT INTO coded VALUES ('ab', 'first');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.forms', 'public.coded'], serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' } });
});

after(async () => {
  await s?.stop();
});

function cell(cells: { column: string }[], column: string): any {
  return cells.find((c) => c.column === column);
}

test('read returns the type\'s own output text: a boolean is t or f, and char(n) keeps its padding', async () => {
  const read = await s.agent.call('read', { sql: 'SELECT flag, code, flags FROM public.forms WHERE id = 1' });
  assert.deepEqual(read.rows, [['t', 'ab   ', '{t,f}']]);
  const mine = await s.db.query({ text: 'SELECT flag, code, flags FROM forms WHERE id = 1', rowMode: 'array' });
  assert.deepEqual(read.rows, mine.rows, 'the same text the wire carries');
  const cast = await s.db.query({ text: 'SELECT flag::text, code::text FROM forms WHERE id = 1', rowMode: 'array' });
  assert.deepEqual(cast.rows, [['true', 'ab']], '::text is a different form; Chopmark does not use it');
});

test('the preview, the page and the receipt show booleans and char(n) in the one form; apply writes what was shown; undo puts it back', async () => {
  // Untouched cells in the page data and on the page.
  const first = await s.agent.call('propose', { table: 'public.forms', reason: 'Change a note.', operations: [{ key: { id: '1' }, set: { note: 'changed' } }] });
  const data = await s.browser.changeJson(first.change_id);
  const untouched = Object.fromEntries(data.rows[0].untouched.map((c: { column: string; before: string }) => [c.column, c.before]));
  assert.deepEqual([untouched.flag, untouched.code, untouched.flags], ['t', 'ab   ', '{t,f}']);
  const page = await s.browser.open(first.change_id);
  // Design section 26.6: a cell the change leaves as it is, in grey, after the phone's label;
  // char(n)'s padding is the token, holding the spaces.
  assert.match(page.html, /<td class="u(?: lbl)?(?: qc)?" data-col="flag" data-kind="unchanged"><span class="cn" aria-hidden="true"><span class="name">flag<\/span><\/span><code data-text="">t<\/code><\/td>/);
  assert.match(page.html, /<td class="u(?: lbl)?(?: qc)?" data-col="code" data-kind="unchanged"><span class="cn" aria-hidden="true"><span class="name">code<\/span><\/span><code data-text="">ab<span class="tok" data-u="3 spaces" title="white space at the end"><span class="vh"> {3}<\/span><\/span><\/code><\/td>/);

  // Asked texts that Postgres stores in its own form are shown as asked-differs, with both texts.
  const proposal = await s.agent.call('propose', {
    table: 'public.forms',
    reason: 'Flip the flag and recode.',
    operations: [{ key: { id: '2' }, set: { flag: 'true', code: 'cd' } }],
  });
  const flag = cell(proposal.rows[0].cells, 'flag');
  const code = cell(proposal.rows[0].cells, 'code');
  assert.deepEqual([flag.kind, flag.before, flag.after, flag.asked], ['asked-differs', 'f', 't', 'true']);
  assert.deepEqual([code.kind, code.before, code.after, code.asked], ['asked-differs', 'xy   ', 'cd   ', 'cd']);
  assert.equal(proposal.counts.stored_differently, 2);
  const shown = await s.browser.open(proposal.change_id);
  assert.match(decodeHtml(shown.html), /Asked for <code data-text="">true<\/code>\. The database stores <code data-text="">t<\/code>\./);

  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  const row = (await rowsAsText(s.db, 'forms'))[1]!;
  assert.deepEqual([row.flag, row.code], ['t', 'cd   ']);
  // The receipt's row digest is over the row as read back, in the one form.
  const expected = createHash('sha256').update(JSON.stringify([row.id, row.flag, row.code, row.flags, row.note])).digest('hex');
  assert.deepEqual(status.receipt.execution.row_digests, [{ key: { id: '2' }, digest: expected }]);

  // Undo compares and writes in the same form.
  const undo = await s.agent.call('propose_undo', { change_id: proposal.change_id, reason: 'Put it back.' });
  assert.deepEqual(
    undo.rows[0].cells.map((c: { column: string; before: string; after: string; kind: string }) => [c.column, c.before, c.after, c.kind]),
    [
      ['flag', 't', 'f', 'asked'],
      ['code', 'cd   ', 'xy   ', 'asked'],
    ],
  );
  assert.equal((await s.browser.decide(undo.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: undo.change_id })).status, 'applied');
  const back = (await rowsAsText(s.db, 'forms'))[1]!;
  assert.deepEqual([back.flag, back.code], ['f', 'xy   ']);
});

test('the stale check compares the one form under row locks: the same values written again are not stale; a changed boolean or char(n) is, and the reason shows both texts', async () => {
  // Rewriting the same values (a padded char(n) given without its padding) changes no text: not stale.
  const same = await s.agent.call('propose', { table: 'public.forms', reason: 'Note row 3.', operations: [{ key: { id: '3' }, set: { note: 'x' } }] });
  await s.db.query("UPDATE forms SET flag = 'true', code = 'zz' WHERE id = 3");
  assert.equal((await s.browser.decide(same.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: same.change_id })).status, 'applied');

  const flipped = await s.agent.call('propose', { table: 'public.forms', reason: 'Note row 4.', operations: [{ key: { id: '4' }, set: { note: 'y' } }] });
  await s.db.query('UPDATE forms SET flag = true WHERE id = 4');
  assert.equal((await s.browser.decide(flipped.change_id, 'approve', PASSPHRASE)).status, 303);
  const stale = await s.agent.call('status', { change_id: flipped.change_id });
  assert.equal(stale.status, 'stale');
  assert.match(stale.status_reason, /column "flag" was "f" and is now "t"/);

  const recoded = await s.agent.call('propose', { table: 'public.forms', reason: 'Note row 4 again.', operations: [{ key: { id: '4' }, set: { note: 'z' } }] });
  await s.db.query("UPDATE forms SET code = 'qr' WHERE id = 4");
  assert.equal((await s.browser.decide(recoded.change_id, 'approve', PASSPHRASE)).status, 303);
  const stale2 = await s.agent.call('status', { change_id: recoded.change_id });
  assert.equal(stale2.status, 'stale');
  assert.match(stale2.status_reason, /column "code" was "qq {3}" and is now "qr {3}"/);
  assert.equal((await rowsAsText(s.db, 'forms'))[3]!.note, 'four', 'nothing was written');
});

test('a char(n) primary key is given as Postgres shows it, with its padding', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.coded', reason: 'Relabel.', operations: [{ key: { code: 'ab' }, set: { label: 'second' } }] });
  assert.match(refusal, /No row of public\.coded has exactly the primary key text \["ab"\]/);
  const proposal = await s.agent.call('propose', { table: 'public.coded', reason: 'Relabel.', operations: [{ key: { code: 'ab ' }, set: { label: 'second' } }] });
  assert.deepEqual(proposal.rows[0].key, { code: 'ab ' });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'coded', 'code'), [{ code: 'ab ', label: 'second' }]);
});
