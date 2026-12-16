// Design section 24 (the review app), item 6 of slice 1: the change sheet. "Look at these
// first" lists every flag as a link to its cell, with two new kinds: a cell that becomes
// null or empty text, and a delete that cannot be undone. Patterns group rows by the
// same transitions across all changed columns (more than 20 fall back to per column); a
// pattern link shows its rows. Rows show as cards up to 3 rows, as a table above that
// and for inserts and deletes of up to 12 columns, switchable by a link, paged at 50.
// One token, in place, for what cannot be seen.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, price numeric(10,2), note text);
INSERT INTO customers SELECT g, CASE WHEN g % 10 = 0 THEN 'trial' ELSE 'free' END, 19.00, 'note ' || g FROM generate_series(1, 120) g;
CREATE TABLE refs (id serial PRIMARY KEY, code text);
INSERT INTO refs (code) VALUES ('a'), ('b');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers', 'public.refs'] });
});

after(async () => {
  await s?.stop();
});

/** The entries of "Look at these first": [data-flag, href, text]. */
function look(html: string): { flag: string; href: string; text: string }[] {
  const list = /<ol class="look">([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? '';
  return [...list.matchAll(/<li data-flag="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)].map((m) => ({
    flag: m[1]!,
    href: decodeHtml(/href="([^"]*)"/.exec(m[2]!)?.[1] ?? ''),
    text: decodeHtml(m[2]!.replace(/<[^>]*>/g, '')),
  }));
}

/** The element a fragment names must exist and take focus (tabindex -1). */
function assertTarget(html: string, href: string): void {
  const id = href.slice(href.indexOf('#') + 1);
  const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0];
  assert.ok(tag, `no element with id ${id}`);
  assert.match(tag, /tabindex="-1"/, `${id} does not take focus`);
}

test('look first: a cell that becomes null and one that becomes empty text are flagged, linked to their cells; the page never says nothing is flagged', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Clear two notes.',
    operations: [
      { key: { id: '1' }, set: { note: null } },
      { key: { id: '2' }, set: { note: '' } },
    ],
  });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /Nothing on this change is flagged/);
  const entries = look(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['null', 'empty']);
  assert.match(entries[0]!.text, /note of row 1 becomes null\./);
  assert.match(entries[1]!.text, /note of row 2 becomes empty text\./);
  for (const e of entries) assertTarget(page.html, e.href);
  assert.match(page.html, /<span class="meta">2 things to look at<\/span>/);
  // The null and the empty text are each the one token for what cannot be seen.
  assert.match(page.html, /<code class="null" data-null="true"><\/code>/);
  assert.match(page.html, /<code class="empty" data-text=""><\/code>/);
});

test('look first: one null cell says "1 thing to look at"; a plain change says nothing is flagged and what was checked', async () => {
  const one = await s.agent.call('propose', { table: 'public.customers', reason: 'Clear a note.', operations: [{ key: { id: '3' }, set: { note: null } }] });
  assert.match((await s.browser.open(one.change_id)).html, /<span class="meta">1 thing to look at<\/span>/);
  const plain = await s.agent.call('propose', { table: 'public.customers', reason: 'Upgrade.', operations: [{ key: { id: '4' }, set: { plan: 'pro' } }] });
  const page = await s.browser.open(plain.change_id);
  assert.equal(look(page.html).length, 0);
  assert.match(page.html, /Nothing on this change is flagged\./);
});

test('look first: a character that does not show, a mixed word, and a value stored differently are listed and linked; the token sits in place', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Values to look at.',
    operations: [
      { key: { id: '5' }, set: { plan: 'pro​' } },
      { key: { id: '6' }, set: { plan: 'pаypal' } },
      { key: { id: '7' }, set: { price: '19.999' } },
    ],
  });
  const page = await s.browser.open(proposal.change_id);
  const entries = look(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['unseen', 'mixed', 'asked']);
  assert.match(entries[0]!.text, /This text holds a character that does not show \(U\+200B\)\./);
  assert.match(entries[2]!.text, /The agent asked for 19\.999\. The database stores 20\.00\. Approving saves 20\.00\./);
  for (const e of entries) assertTarget(page.html, e.href);
  // In place: the hidden character is inside a token that holds the character itself, so
  // the value's text stays exact.
  assert.match(page.html, /<code data-text="">pro<span class="tok" data-u="U\+200B"[^>]*><span class="vh">​<\/span><\/span><\/code>/);
  assert.match(page.html, /<code data-text="">p<span class="tok" data-u="U\+0430"[^>]*><span class="vh">а<\/span><\/span>ypal<\/code>/);
});

test('look first: a delete that cannot be undone is listed first', async () => {
  // Inserting a row back would need the serial's number given back, which this sequence (CACHE 1, owned) allows;
  // so make the delete one Chopmark cannot undo by revoking inserts from the table.
  await s.db.query('ALTER SEQUENCE refs_id_seq CACHE 5');
  const del = await s.agent.call('propose', { table: 'public.refs', reason: 'Remove row 1.', operations: [{ delete: { id: '1' } }] });
  assert.match(del.message, /will not be able to undo/);
  const page = await s.browser.open(del.change_id);
  const entries = look(page.html);
  assert.equal(entries[0]!.flag, 'undo');
  assert.match(entries[0]!.text, /Chopmark will not be able to undo this delete: /);
  assertTarget(page.html, entries[0]!.href);
  assert.match(page.html, /These 1 row will be gone\.|This row will be gone\./);
  assert.match(page.html, /Chopmark cannot put it back\.|Chopmark cannot put them back\./);
});

test('patterns: rows are grouped by the same transitions across the changed columns, flagged first, then by ascending count; a pattern link shows its rows', async () => {
  // 25 rows: ids 10, 20 and 30 are trial; 11 gets a hidden character; the other 21 are free.
  const operations = [];
  for (let id = 10; id < 35; id++) operations.push({ key: { id: String(id) }, set: { plan: id === 11 ? 'pro​' : 'pro', price: '20.00' } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Move to pro at 20.00.', operations });
  const page = await s.browser.open(proposal.change_id);
  const list = /<ol class="pat">([\s\S]*?)<\/ol>/.exec(page.html)?.[1] ?? '';
  const patterns = [...list.matchAll(/<li data-pattern="([^"]+)" data-rows="(\d+)"( data-flagged="true")?>/g)].map((m) => [m[1], Number(m[2]), Boolean(m[3])]);
  assert.deepEqual(patterns, [
    ['r0', 1, true],
    ['r1', 3, false],
    ['r2', 21, false],
  ]);
  assert.match(page.html, /<span class="meta">3 patterns, 25 rows<\/span>/);
  assert.match(page.html, /Open a pattern to read its rows\. The rows are what you approve\./);
  const href = decodeHtml(/<li data-pattern="r1"[^>]*><a href="([^"]*)"/.exec(list)?.[1] ?? '');
  assert.match(href, /\?pattern=r1#rows-h$/);
  const filtered = await s.browser.open(proposal.change_id, href.slice(href.indexOf('?'), href.indexOf('#')));
  const showing = /<p class="showing">([\s\S]*?)<\/p>/.exec(filtered.html)?.[1] ?? '';
  assert.match(showing, /^Showing 3 of 25 rows: /);
  assert.match(showing, /Show all 25<\/a>$/);
  assert.match(showing, /<code class="b">trial<\/code>/);
  assert.match(showing, /<code class="a">20\.00<\/code>/);
  assert.match(filtered.html, /Show all 25<\/a>/);
  const keys = [...filtered.html.matchAll(/<tr data-row="\d+" id="row-\d+"[^>]*><th scope="row" class="k">([\s\S]*?)<\/th>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ''));
  assert.deepEqual(keys, ['10', '20', '30']);
});

test('patterns: more than 20 distinct patterns are said to be too many and grouped per column', async () => {
  const operations = [];
  for (let id = 40; id < 62; id++) operations.push({ key: { id: String(id) }, set: { note: `distinct ${id}` } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Distinct notes.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /22 different patterns, too many to list\. Grouped per column instead\./);
  assert.match(page.html, /<li data-pattern="c3-0" data-rows="1"/);
});

test('rows: up to 3 rows show as cards, more as a table paged at 50; the view switches by a link; inserts and deletes of up to 12 columns show as a table', async () => {
  const small = await s.agent.call('propose', { table: 'public.customers', reason: 'Small.', operations: [{ key: { id: '70' }, set: { plan: 'pro' } }] });
  const smallPage = await s.browser.open(small.change_id);
  assert.match(smallPage.html, /<div class="card row" data-row="0" data-action="update" id="row-0">/);
  assert.match(smallPage.html, /<nav class="tabs" aria-label="Show the rows as"><a href="\.\.\/changes\/[0-9a-f-]+\?view=cards#rows-h" aria-current="true">Cards<\/a><a href="\.\.\/changes\/[0-9a-f-]+\?view=table#rows-h">Table<\/a><\/nav>/);
  const asTable = await s.browser.open(small.change_id, '?view=table');
  assert.match(asTable.html, /<table class="dt upd" aria-labelledby="rows-h">/);

  const operations = [];
  for (let id = 1; id <= 60; id++) operations.push({ key: { id: String(id) }, set: { price: '21.00' } });
  const big = await s.agent.call('propose', { table: 'public.customers', reason: 'Price to 21.00.', operations });
  const first = await s.browser.open(big.change_id);
  assert.match(first.html, /<table class="dt upd" aria-labelledby="rows-h">/);
  assert.match(first.html, /Rows 1 to 50 of 60/);
  assert.equal((first.html.match(/<tr data-row="\d+"/g) ?? []).length, 50);
  assert.match(first.html, /<span class="btn sm" aria-disabled="true">Previous<\/span><a class="btn sm" href="\.\.\/changes\/[0-9a-f-]+\?page=2#rows-h">Next<\/a>/);
  // Every changed cell keeps the words Before and After in its markup.
  assert.match(first.html, /<td class="cell num" data-col="price" data-kind="asked" id="c-0-2" tabindex="-1"><span class="cn"><span class="name">price<\/span><\/span><span class="side">Before<\/span><code data-text="" class="b">19\.00<\/code><span class="ag"><span class="arr" aria-hidden="true">→<\/span><span class="side">After<\/span><code data-text="" class="a">21\.00<\/code><\/span><\/td>/);
  const second = await s.browser.open(big.change_id, '?page=2');
  assert.match(second.html, /Rows 51 to 60 of 60/);
  assert.equal((second.html.match(/<tr data-row="\d+"/g) ?? []).length, 10);
  const cards = await s.browser.open(big.change_id, '?view=cards&page=2');
  assert.equal((cards.html.match(/<div class="card row"/g) ?? []).length, 10);
  assert.match(cards.html, /Approve: update 60 rows/);
  assert.match(cards.html, /50 of the 60 rows are not on this page\./);

  const del = await s.agent.call('propose', { table: 'public.customers', reason: 'Remove two.', operations: [{ delete: { id: '119' } }, { delete: { id: '120' } }] });
  const delPage = await s.browser.open(del.change_id, '?decide=reject');
  assert.match(delPage.html, /<table class="dt del" aria-labelledby="rows-h">/);
  // The key heads every body row, in delete tables too (revision 2, A6).
  assert.match(delPage.html, /<th scope="row" class="k"><span class="pm" aria-hidden="true">−<\/span><span class="vh">Row to delete: <\/span><span id="c-0-0" tabindex="-1"><code>119<\/code><\/span><\/th>/);
  assert.match(delPage.html, /<td class="before" data-col="plan" data-kind="deleted" data-label="Before"[^>]*><span class="cn"><span class="name">plan<\/span><\/span><span class="side">Before<\/span><code data-text="">free<\/code><\/td>/);
});
