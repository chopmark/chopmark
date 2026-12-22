// The review pages on a MySQL install (engines plan 6.12; cases MY-PAGE-01 to MY-PAGE-07). The
// pages are the Postgres pages with the differences plan 6.12 names: a column MySQL sets by
// itself has its own words, the receipt has no transaction id, the Database page and the
// Technical details name MySQL, AUTO_INCREMENT stands where Postgres says "sequence", and
// tonight deletes and indexed columns are not possible, which the Database page says. The web
// rules (unlock, approve, reject, Origin, the agent token, the digest) are the same.
// Read over HTTP, as a browser without the script would.
//
// Bugs these catch: a page that draws a MySQL change with Postgres's words ("sequence", a
// "Transaction" row with an empty id, "Postgres" in Technical details); a self-updating column
// shown as an ordinary change the agent asked for, or not at all; a Database page that offers
// deletes or hides why a table is read only; web rules that a MySQL install skips; values on
// the page that are not escaped or not flagged.
//
// Assumptions: A12, A13, A15, A16, A17, A18, A19, A20, A22, A24, A25 (ASSUMPTIONS.md);
// A-E7, A-E8, A-E9 (E-assumptions).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, rawRequest } from '../helpers/chopmark.ts';
import { rowsAsText } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (
  id INT PRIMARY KEY,
  name VARCHAR(40) NOT NULL,
  plan VARCHAR(20) NOT NULL,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'Ada', 'free', '2026-01-01 00:00:00.000000'), (2, 'Grace', 'free', '2026-01-01 00:00:00.000000'), (3, 'Edsger', 'free', '2026-01-01 00:00:00.000000');
CREATE TABLE accounts (id INT PRIMARY KEY, plan VARCHAR(20) NOT NULL, note VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO accounts VALUES (1, 'free', 'note 1'), (2, 'free', 'note 2'), (3, 'free', 'note 3'), (4, 'free', 'note 4'), (5, 'free', 'note 5'), (6, 'free', 'note 6');
CREATE TABLE notes (id INT AUTO_INCREMENT PRIMARY KEY, body VARCHAR(80) NOT NULL) ENGINE=InnoDB;
CREATE TABLE plain (id INT PRIMARY KEY, a VARCHAR(40), b VARCHAR(40), c VARCHAR(40), d VARCHAR(40)) ENGINE=InnoDB;
INSERT INTO plain VALUES (1, 'x', 'x', 'x', 'x');
CREATE TABLE coded (id INT PRIMARY KEY, code VARCHAR(10) NOT NULL, label VARCHAR(20), UNIQUE KEY code_u (code)) ENGINE=InnoDB;
INSERT INTO coded VALUES (1, 'A1', 'one');
CREATE TABLE legacy (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=MyISAM;
INSERT INTO legacy VALUES (1, 'x');
CREATE TABLE parts (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB PARTITION BY HASH (id) PARTITIONS 2;
INSERT INTO parts VALUES (1, 'x');
CREATE VIEW customer_names AS SELECT id, name FROM customers;
CREATE TABLE keyless (code VARCHAR(10) NOT NULL, v VARCHAR(20), UNIQUE KEY keyless_code (code)) ENGINE=InnoDB;
INSERT INTO keyless VALUES ('k', 'v');
`;
// The view customer_names stays in the database but is not given to init: init refuses a view by name
// (Addendum 4, R-7; A-R8-1), which MY-S-03 and MY-R5-VIEW-01 assert (tenth round, dispute D-1).
const TABLES = ['app.customers', 'app.accounts', 'app.notes', 'app.plain', 'app.coded', 'app.legacy', 'app.parts', 'app.keyless'];
const DELETES = 'Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.';
const LOCKED_REASON = 'The rows or this change were locked by another session (';

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES, serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '20' } });
});

after(async () => {
  await s?.stop();
});

/** The text a person reads: no script, style or markup, entities decoded, white space as single spaces. */
function visible(html: string): string {
  return decodeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/g, ' ')
      .replace(/<style[\s\S]*?<\/style>/g, ' ')
      .replace(/<[^>]+>/g, ''),
  ).replace(/\s+/g, ' ');
}

/** One table's row on the Database page. */
function databaseRow(html: string, table: string): string {
  const row = new RegExp(`<tr(?: class="ro")? data-table="${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">[\\s\\S]*?<\\/tr>`).exec(html)?.[0];
  assert.ok(row, `no row for ${table} on the Database page`);
  return row;
}

test('MY-PAGE-01: an update with a column MySQL sets by itself: its header, its note, the summary; after approval, no "Transaction" in the receipt, and Technical details name MySQL and the server', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'app.customers',
    reason: 'Move three customers to the pro plan.',
    operations: ['1', '2', '3'].map((id) => ({ key: { id }, set: { plan: 'pro' } })),
  });
  const html = (await s.browser.open(proposal.change_id)).html;
  const text = visible(html);
  assert.match(html, /<span class="ty">timestamp\(6\) · set by MySQL<\/span>/, 'the column header');
  assert.ok(text.includes('MySQL sets this whenever the row changes. The time shown is when the change was proposed, and Chopmark writes that same time.'), 'the cell note');
  assert.ok(text.includes('MySQL sets updated_at on all 3 rows'), 'the summary');
  // Each row's updated_at is a cell of the database's, not one the agent asked for.
  assert.equal((html.match(/data-col="updated_at" data-kind="database"/g) ?? []).length, 3);
  assert.doesNotMatch(html, /data-col="updated_at" data-kind="asked/);
  const previewed = proposal.rows.map((r: { cells: { column: string; after: string }[] }) => r.cells.find((c) => c.column === 'updated_at')!.after);
  assert.equal(previewed.length, 3);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  // The stored time is the previewed one (A25; FACT-AUTO-02).
  assert.deepEqual((await rowsAsText(s.db, 'app.customers')).map((r) => r.updated_at), previewed);
  const applied = (await s.browser.open(proposal.change_id)).html;
  assert.match(applied, /<h3 id="rcH">Applied\. 3 rows written\.<\/h3>/);
  assert.doesNotMatch(applied, /<dt>Transaction<\/dt>/, 'a Transaction row in the receipt');
  const uuid = (await s.db.value('SELECT @@server_uuid'))!;
  const details = visible(applied);
  assert.ok(details.includes('MySQL 26.10.0'), 'Technical details name the server');
  assert.ok(details.includes(uuid), 'Technical details give the server uuid');
  assert.doesNotMatch(details, /Postgres/);
});

test('MY-PAGE-02: the Database page names MySQL, gives every read-only reason, says deletes are not possible, and names a column that is part of an index', async () => {
  const r = await s.browser.get(s.browser.path('/database'));
  assert.equal(r.status, 200);
  const html = r.text;
  const text = visible(html);
  assert.ok(text.includes('MySQL 26.10.0'), 'the server');
  assert.doesNotMatch(text, /Postgres/);
  for (const [table, reason] of [
    ['app.legacy', /it is stored by MyISAM, which does not roll back/],
    ['app.parts', /partitioned/],
    ['app.keyless', /primary key/],
  ] as const) {
    const row = databaseRow(html, table);
    assert.match(row, /^<tr class="ro" /, `${table} is read only`);
    assert.match(visible(row), reason, table);
  }
  // A table that takes changes: update and insert, never delete, and the sentence that says why.
  // Ruling U8 of the page states (20 December 2026) changed where that sentence stands: it was
  // in every table's row; now the row says "no delete" in a short line and the sentence stands
  // once on the page.
  const customers = databaseRow(html, 'app.customers');
  assert.match(customers, /<span class="act update">/);
  assert.match(customers, /<span class="act insert">/);
  assert.doesNotMatch(customers, /<span class="act delete">/);
  assert.match(visible(customers), /\bdelete/i, `the row says the table takes no delete: ${visible(customers)}`);
  const why = DELETES.slice(DELETES.indexOf('Chopmark cannot see'), DELETES.indexOf(' to this one'));
  assert.ok(!visible(customers).includes(why), `the row repeats the long sentence: ${visible(customers)}`);
  assert.equal(text.split(why).length - 1, 1, 'the long sentence about deletes stands once on the page');
  // The unique column of app.coded cannot change; its other column can.
  const coded = visible(databaseRow(html, 'app.coded'));
  assert.match(coded, /\bcode\b[^.]*part of an index/i);
  assert.doesNotMatch(coded, /\blabel\b[^.]*part of an index/i);
});

test('MY-PAGE-03: an insert into an AUTO_INCREMENT table says AUTO_INCREMENT where Postgres says sequence, everywhere on the page and in the message', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Add a note.', operations: [{ insert: { body: 'hello' } }] });
  assert.match(proposal.message, /AUTO_INCREMENT/);
  assert.doesNotMatch(proposal.message, /sequence/);
  const html = (await s.browser.open(proposal.change_id)).html;
  assert.match(html, /<span class="ty">int · from AUTO_INCREMENT<\/span>/, 'the key column\'s header');
  assert.match(html, /<span class="pv">from AUTO_INCREMENT<\/span>/, 'the new row\'s key');
  const text = visible(html);
  assert.match(text, /AUTO_INCREMENT/);
  assert.doesNotMatch(text, /\bsequences?\b/i, 'the word sequence on a MySQL page');
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});

test('MY-PAGE-04: the web rules hold on a MySQL install: a locked browser sees nothing and cannot approve; a wrong Origin, the agent token and another change\'s digest are refused; reject and approve work with the passphrase', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Gate test reason 7731.', operations: [{ key: { id: '1' }, set: { plan: 'secret-plan-after' } }] });
  const other = await s.agent.call('propose', { table: 'app.accounts', reason: 'Another change.', operations: [{ key: { id: '2' }, set: { plan: 'pro' } }] });
  // Locked: nothing shows, and approving is refused.
  const locked = new Browser(s.port);
  const index = await locked.get('/');
  assert.match(index.text, /<form [^>]*action="\/unlock"/);
  const changePage = await locked.get(`/changes/${proposal.change_id}`);
  for (const word of ['Gate test reason 7731', 'secret-plan-after', proposal.digest]) {
    assert.ok(!index.text.includes(word) && !changePage.text.includes(word), `a locked page shows ${word}`);
  }
  assert.equal((await locked.get(`/changes/${proposal.change_id}.json`)).status, 403);
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(changePage.text)![1]!);
  assert.equal((await locked.post(`/changes/${proposal.change_id}/approve`, { csrf, digest: proposal.digest, passphrase: PASSPHRASE })).status, 403);
  // Unlocking with the agent's token, or from another origin, is refused.
  assert.equal((await locked.post('/unlock', { csrf, next: '/', passphrase: PASSPHRASE }, { Authorization: `Bearer ${s.token}` })).status, 403);
  assert.equal((await locked.post('/unlock', { csrf, next: '/', passphrase: PASSPHRASE }, { Origin: 'http://evil.example' })).status, 403);
  // Unlocked, a decision from another origin, or with another change's digest, is refused.
  const page = await s.browser.open(proposal.change_id, '?decide=approve');
  assert.equal((await s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }, { Origin: 'http://evil.example' })).status, 403);
  const wrong = await s.browser.post(s.browser.path(`/changes/${proposal.change_id}/approve`), { csrf: page.csrf, digest: other.digest, passphrase: PASSPHRASE });
  assert.equal(wrong.status, 409);
  assert.match(wrong.text, /This page showed a different version of the change\. Reload it and review again\./);
  const bare = await rawRequest(s.port, 'GET', `/changes/${proposal.change_id}.json`, { Host: `localhost:${s.port}` });
  assert.equal(bare.status, 403);
  assert.deepEqual([(await s.agent.call('status', { change_id: proposal.change_id })).status, (await s.agent.call('status', { change_id: other.change_id })).status], ['pending', 'pending']);
  assert.equal((await rowsAsText(s.db, 'app.accounts'))[0]!.plan, 'free');
  // With the passphrase: reject one with a message, approve the other.
  assert.equal((await s.browser.decide(other.change_id, 'reject', PASSPHRASE, { message: 'Not now.' })).status, 303);
  const rejected = await s.agent.call('status', { change_id: other.change_id });
  assert.deepEqual([rejected.status, rejected.person_message], ['rejected', 'Not now.']);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', 'not the passphrase')).status, 401);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'app.accounts')).slice(0, 2).map((r) => r.plan), ['secret-plan-after', 'free']);
});

test('MY-PAGE-05: a stale MySQL change: the row and the cells that moved are marked, and the message for the agent can be copied', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Move to pro.', operations: [{ key: { id: '3' }, set: { plan: 'pro' } }] });
  await s.db.exec("UPDATE app.accounts SET plan = 'changed behind back', note = 'changed​meanwhile' WHERE id = 3");
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale');
  assert.equal(status.status_reason, 'The row with primary key ["3"] changed since the review: column "plan" was "free" and is now "changed behind back". Nothing was written.');
  const html = (await s.browser.open(proposal.change_id)).html;
  assert.match(html, /<h3 id="bnH">Not applied\. Row <a class="link" href="#c-0-1">1<\/a> changed after the agent proposed this\.<\/h3>/);
  const tell = `Change ${proposal.change_id} was not applied. After you proposed it, row id 3 changed. Nothing was written. Read the current rows of app.accounts and propose again.`;
  assert.ok(html.includes(`<span id="tell">${tell}</span>`), 'the message for the agent');
  assert.ok(html.includes(`data-copy="${tell}" data-copy-label="Message for the agent"`), 'its Copy');
  assert.ok(html.includes('<tr class="r-stale" id="row-0">'), 'the row is marked');
  assert.equal((html.match(/data-changed="since"/g) ?? []).length, 2, 'the two cells that moved');
  assert.ok(html.includes('Now <code>changed behind back</code>, was <code>free</code> when proposed'));
  assert.match(html, /<span class="tok" data-u="U\+200B"/, 'the character that does not show is drawn as a token');
  assert.equal(changeFiles(s.dataDir).find((c) => c.id === proposal.change_id).staleRows.rows.length, 1);
});

test('MY-PAGE-06: rows locked: the change says so in its banner and Timeline, and the Inbox notes it', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.accounts', reason: 'Move to pro.', operations: [{ key: { id: '4' }, set: { plan: 'pro' } }] });
  const holder = await s.mysql.root();
  try {
    await holder.exec('START TRANSACTION');
    await holder.rows('SELECT * FROM app.accounts WHERE id = 4 FOR UPDATE');
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  } finally {
    await holder.exec('ROLLBACK');
    await holder.end();
  }
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied');
  assert.ok(status.status_reason.startsWith(LOCKED_REASON), status.status_reason);
  const html = (await s.browser.open(proposal.change_id)).html;
  assert.ok(html.includes('<h3 id="bnH">Not applied. The rows were locked by another session.</h3>'));
  assert.ok(html.includes('<b>You</b> approved, but the rows were locked by another session'));
  const list = (await s.browser.get(s.browser.path('/?pane=list'))).text;
  const item = new RegExp(`<a class="item" id="opt-${proposal.change_id}"[\\s\\S]*?</a>`).exec(list)?.[0];
  assert.ok(item, 'the change is in the Inbox');
  assert.match(item, /rows were locked/);
  assert.equal((await rowsAsText(s.db, 'app.accounts'))[3]!.plan, 'free');
});

/**
 * The flags of the cell whose new value is exactly this text, as [kind, value, words], read as
 * ../page-flags.test.ts reads them.
 */
function flagsAfter(html: string, text: string): string[][] {
  const flags: string[][] = [];
  let found = 0;
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  for (const td of html.matchAll(/<td class="c-chg([^"]*)" data-col="[^"]*" data-kind="[^"]*" id="(c-\d+-\d+)" tabindex="-1">([\s\S]*?)<\/td>/g)) {
    const after = /<span class="ins"><code data-text="" class="a">([\s\S]*?)<\/code><\/span>/.exec(td[3]!)?.[1];
    if (after === undefined || decodeHtml(after.replace(/<[^>]*>/g, '')) !== text) continue;
    found++;
    for (const row of panel.matchAll(/<div class="flag-row" data-flag="[^"]+">([\s\S]*?)<\/div>/g)) {
      if (!row[1]!.includes(`href="#${td[2]}" data-act="show">Show in table</a>`)) continue;
      assert.match(td[1]!, /\bflag\b/, `the cell ${td[2]} is marked flag`);
      const note = /<span class="note flag" data-(unseen|mixed)="([^"]*)">([\s\S]*)<\/span><\/span><a class="f-go/.exec(row[1]!);
      if (note) flags.push([note[1]!, note[2]!, decodeHtml(note[3]!.replace(/<[^>]*>/g, ''))]);
    }
  }
  // The cell itself must be on the page: an empty list for a cell not found would pass for "no flag".
  assert.equal(found, 1, `the changed cell holding ${JSON.stringify(text)} is on the page once`);
  return flags;
}

test('MY-PAGE-07: MySQL values are flagged on the page as Postgres values are: blank and unassigned format characters named, a word mixing Latin and Cyrillic flagged, a Cyrillic word not', async () => {
  const values = { a: 'blank⠀here￰', b: 'pаypal', c: 'привет мир', d: 'Αdmin' };
  const proposal = await s.agent.call('propose', { table: 'app.plain', reason: 'Values a person must look at closely.', operations: [{ key: { id: '1' }, set: values }] });
  // The values travel to the page as the server stored them (utf8mb4).
  for (const cell of proposal.rows[0].cells) assert.equal(cell.after, values[cell.column as keyof typeof values], cell.column);
  const { html } = await s.browser.open(proposal.change_id);
  const a = flagsAfter(html, values.a);
  assert.equal(a.length, 1, 'one flag after the blank characters');
  assert.deepEqual(a[0]!.slice(0, 2), ['unseen', 'U+2800 U+FFF0']);
  assert.match(a[0]![2]!, /do not show/);
  const b = flagsAfter(html, values.b);
  assert.equal(b.length, 1, 'one flag after the mixed word');
  assert.deepEqual(b[0]!.slice(0, 2), ['mixed', 'U+0430']);
  assert.equal(b[0]![2]!, `${values.b} mixes Latin and Cyrillic letters: the а is the Cyrillic letter U+0430.`);
  assert.match(html, /<td class="c-chg" data-col="c" data-kind="asked" id="c-0-3" tabindex="-1">[\s\S]*?<span class="ins"><code data-text="" class="a">привет мир<\/code><\/span>/);
  assert.deepEqual(flagsAfter(html, values.c), []);
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  assert.deepEqual([...panel.matchAll(/href="#(c-\d+-\d+)" data-act="show">/g)].map((m) => m[1]), ['c-0-1', 'c-0-2', 'c-0-4']);
  assert.deepEqual(flagsAfter(html, values.d)[0]!.slice(0, 2), ['mixed', 'U+0391']);
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});
