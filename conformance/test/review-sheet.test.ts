// Design section 24 (the review app), item 6 of slice 1: the change sheet. "Look at these
// first" lists every flag as a link to its cell, with two new kinds: a cell that becomes
// null or empty text, and a delete that cannot be undone. Patterns group rows by the
// same transitions across all changed columns (more than 20 fall back to per column), and
// are shown only when there are fewer patterns than rows; a pattern link shows its rows.
// Rows open as a table, except a change of at most 3 rows whose table would show more than
// 6 value columns, which opens as cards (design section 24.14, D5); switchable by a link,
// paged at 50. One token, in place, for what cannot be seen.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, price numeric(10,2), note text);
INSERT INTO customers SELECT g, CASE WHEN g % 10 = 0 THEN 'trial' ELSE 'free' END, 19.00, 'note ' || g FROM generate_series(1, 120) g;
CREATE TABLE refs (id serial PRIMARY KEY, code text);
INSERT INTO refs (code) VALUES ('a'), ('b');
CREATE TABLE wide (id integer PRIMARY KEY, c1 text, c2 text, c3 text, c4 text, c5 text, c6 text, c7 text);
INSERT INTO wide SELECT g, 'a', 'a', 'a', 'a', 'a', 'a', 'a' FROM generate_series(1, 12) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers', 'public.refs', 'public.wide'] });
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
  assert.doesNotMatch(page.html, /Nothing flagged/);
  assert.match(page.html, /<h2 id="look-h" tabindex="-1"><span class="sn" aria-hidden="true">1<\/span>Look at these first<\/h2>/);
  const entries = look(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['null', 'empty']);
  // The place is the first column; the words do not repeat it (design section 24.13, M6).
  assert.match(entries[0]!.text, /^row 1 · noteBecomes null\.→$/);
  assert.match(entries[1]!.text, /^row 2 · noteBecomes empty text\.→$/);
  for (const e of entries) assertTarget(page.html, e.href);
  assert.match(page.html, /<span class="meta">2 things to look at<\/span>/);
  // The null and the empty text are each the one token for what cannot be seen: in the
  // table, the default view (design section 24.14, D5), and in the cards.
  assert.match(page.html, /<code class="null a" data-null="true"><\/code>/);
  assert.match(page.html, /<code class="empty a" data-text=""><\/code>/);
  const cards = await s.browser.open(proposal.change_id, '?view=cards');
  assert.match(cards.html, /<code class="null" data-null="true"><\/code>/);
  assert.match(cards.html, /<code class="empty" data-text=""><\/code>/);
});

test('look first: one null cell says "1 thing to look at"; a plain change says "Checks", nothing is flagged and what was checked, for its action', async () => {
  const one = await s.agent.call('propose', { table: 'public.customers', reason: 'Clear a note.', operations: [{ key: { id: '3' }, set: { note: null } }] });
  assert.match((await s.browser.open(one.change_id)).html, /<span class="meta">1 thing to look at<\/span>/);
  // With nothing flagged the section is "Checks" (design section 24.15, S3), worded for the action.
  const checks = (html: string) => /<h2 id="look-h" tabindex="-1"><span class="sn" aria-hidden="true">1<\/span>([^<]*)<\/h2><\/div><div class="sbody"><p>([^<]*)<\/p><p class="help">([^<]*)<\/p>/.exec(html)?.slice(1);
  const plain = await s.agent.call('propose', { table: 'public.customers', reason: 'Upgrade.', operations: [{ key: { id: '4' }, set: { plan: 'pro' } }] });
  const page = await s.browser.open(plain.change_id);
  assert.equal(look(page.html).length, 0);
  assert.deepEqual(checks(page.html), ['Checks', 'Nothing flagged.', 'Checked the reason and 1 changed cell for hidden characters, mixed alphabets and values stored differently than asked.']);
  assert.doesNotMatch(page.html, /Look at these first|Nothing on this change is flagged/);
  const added = await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 500.', operations: [{ insert: { id: '500', plan: 'free', price: '1.00', note: 'new' } }] });
  assert.deepEqual(checks((await s.browser.open(added.change_id)).html), ['Checks', 'Nothing flagged.', 'Checked the reason and the 4 new cells for hidden characters, mixed alphabets and values stored differently than asked.']);
  const removed = await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 118.', operations: [{ delete: { id: '118' } }] });
  assert.deepEqual(checks((await s.browser.open(removed.change_id)).html), ['Checks', 'Nothing flagged.', 'Checked the reason and the 4 cells it deletes for hidden characters and mixed alphabets.']);
  for (const id of [plain.change_id, added.change_id, removed.change_id]) await s.browser.decide(id, 'reject', PASSPHRASE);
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
  // the value's text stays exact. In the table, the default view (design section 24.14, D5),
  // and in the cards.
  const cards = await s.browser.open(proposal.change_id, '?view=cards');
  for (const [html, side] of [[page.html, ' class="a"'], [cards.html, '']] as const) {
    assert.match(html, new RegExp(`<code data-text=""${side}>pro<span class="tok" data-u="U\\+200B"[^>]*><span class="vh">​</span></span></code>`));
    // A letter from another alphabet keeps its glyph in the dashed mark; its code point is in the flag line (design section 24.13, S2).
    assert.match(html, new RegExp(`<code data-text=""${side}>p<span class="tokg" title="a Cyrillic letter inside a Latin word">а</span>ypal</code>`));
  }
  assert.match(entries[1]!.text, /^row 6 · planpаypal mixes Latin and Cyrillic letters: the а is Cyrillic \(U\+0430\)\.→$/);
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
  const keys = [...filtered.html.matchAll(/<tr data-row="\d+" id="row-\d+"[^>]*><th scope="row" class="k" role="rowheader">([\s\S]*?)<\/th>/g)].map((m) => m[1]!.replace(/<[^>]*>/g, ''));
  assert.deepEqual(keys, ['10', '20', '30']);
});

test('patterns: more than 20 distinct patterns are said to be too many and grouped per column', async () => {
  // 24 rows, 22 patterns: fewer patterns than rows, so the list summarises (design section
  // 24.14, D8). Rows 62 and 63 take the notes of rows 60 and 61, from the same text before.
  await s.db.query("UPDATE customers SET note = 'same' WHERE id BETWEEN 40 AND 63");
  const operations = [];
  for (let id = 40; id < 64; id++) operations.push({ key: { id: String(id) }, set: { note: `distinct ${id < 62 ? id : id - 2}` } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Distinct notes.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /22 different patterns, too many to list\. Grouped per column instead\./);
  assert.match(page.html, /<li data-pattern="c3-0" data-rows="1"/);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

test('patterns: shown only when there are fewer patterns than rows; a flag is still in the rows and in Look at these first', async () => {
  // Design section 24.14, D8: five rows, each its own pattern, one with a character that does not show.
  const operations = [];
  for (let id = 90; id < 95; id++) operations.push({ key: { id: String(id) }, set: { plan: id === 92 ? 'pro​' : `plan ${id}` } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Five plans.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /class="patterns"|<ol class="pat">|>Patterns /, 'the list would repeat the rows');
  const entries = look(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['unseen']);
  assert.equal(entries[0]!.href, '#c-2-1');
  assertTarget(page.html, entries[0]!.href);
  assert.match(page.html, /<td class="cell flag" data-col="plan" data-kind="asked" id="c-2-1" tabindex="-1" role="cell">/);
  assert.match(page.html, /<span class="vh">Row 92, flag<\/span><\/th><td class="flag" colspan="1" role="cell"><div class="sub"><p><span class="fw">Flagged<\/span><span class="name">plan<\/span><span class="note flag" data-unseen="U\+200B">/);
  // An address that names a pattern shows every row, under the plain title.
  const asked = await s.browser.open(proposal.change_id, '?pattern=r0');
  assert.doesNotMatch(asked.html, /class="showing"/);
  assert.equal(/<title>([\s\S]*?)<\/title>/.exec(asked.html)![1], /<title>([\s\S]*?)<\/title>/.exec(page.html)![1]);
  assert.equal((asked.html.match(/<tr data-row="\d+"/g) ?? []).length, 5);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

test('rows: the table is the default for any number of rows, cards for at most 3 rows of more than 6 value columns; the address wins; links keep the view; paged at 50', async () => {
  // Design section 24.14, D5.
  const title = (html: string) => /<title>([\s\S]*?)<\/title>/.exec(html)![1]!;
  const small = await s.agent.call('propose', { table: 'public.customers', reason: 'Small.', operations: [{ key: { id: '70' }, set: { plan: 'pro' } }] });
  const smallPage = await s.browser.open(small.change_id);
  // Named apart from its section and its scroll region (design section 24.13, AR9), with its roles (AR7).
  assert.match(smallPage.html, /<div class="region" role="region" aria-label="Rows, scrolls sideways" tabindex="0"><table class="dt upd" aria-label="Rows 1 to 1 of 1" role="table">/);
  // The tabs: Table, then Cards.
  assert.match(smallPage.html, /<nav class="tabs" aria-label="Show the rows as"><a href="\.\.\/changes\/[0-9a-f-]+\?view=table#rows-h" aria-current="true">Table<\/a><a href="\.\.\/changes\/[0-9a-f-]+\?view=cards#rows-h">Cards<\/a><\/nav>/);
  assert.doesNotMatch(title(smallPage.html), / view/, 'the default view is not named in the title');
  // "before → after" once, in the section's meta; each header says its type only (design section 24.15, S6).
  assert.match(smallPage.html, /<h2 id="rows-h" tabindex="-1"><span class="sn" aria-hidden="true">2<\/span>Rows<\/h2><span class="meta">1 row <span class="dot" aria-hidden="true">·<\/span> before → after<\/span>/);
  assert.equal((smallPage.html.match(/before → after/g) ?? []).length, 1);
  assert.match(smallPage.html, /<th scope="col" role="columnheader"><span class="name">plan<\/span><span class="hl2"><span class="type">text<\/span><\/span><\/th>/);
  const asCards = await s.browser.open(small.change_id, '?view=cards');
  assert.match(asCards.html, /<div class="card row" data-row="0" data-action="update" id="row-0">/);
  assert.match(title(asCards.html), /, cards view · Chopmark$/);
  // The Decide tabs keep a view the address chose; from the default they add none.
  assert.match(asCards.html, /\?decide=reject&amp;view=cards#decide-h">Reject<\/a>/);
  assert.match(smallPage.html, /\?decide=reject#decide-h">Reject<\/a>/);
  assert.equal(title((await s.browser.open(small.change_id, '?view=table')).html), title(smallPage.html), 'the default asked for is the same page');

  // The exception, both sides of it: a change of at most 3 rows whose table would show more
  // than 6 value columns opens as cards; 6 columns, or 4 rows, open as the table.
  const set = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i + 1}`, 'b']));
  const wide = async (ids: number[], n: number) =>
    (await s.agent.call('propose', { table: 'public.wide', reason: 'Wide.', operations: ids.map((id) => ({ key: { id: String(id) }, set: set(n) })) })).change_id;
  const insert = (await s.agent.call('propose', { table: 'public.wide', reason: 'Add.', operations: [{ insert: { id: '20', ...set(7) } }] })).change_id;
  const remove = (await s.agent.call('propose', { table: 'public.wide', reason: 'Remove.', operations: [{ delete: { id: '11' } }] })).change_id;
  for (const [id, view, what] of [
    [await wide([1, 2, 3], 7), 'cards', '3 rows, 7 columns'],
    [await wide([4, 5, 6], 6), 'table', '3 rows, 6 columns'],
    [await wide([7, 8, 9, 10], 7), 'table', '4 rows, 7 columns'],
    [insert, 'cards', 'an insert of 7 columns'],
    [remove, 'cards', 'a delete of 7 columns'],
  ] as const) {
    const other = view === 'table' ? 'cards' : 'table';
    const page = await s.browser.open(id);
    assert.match(page.html, new RegExp(`\\?view=${view}#rows-h" aria-current="true">`), `${what}: opens as ${view}`);
    assert.match(page.html, view === 'table' ? /<table class="dt / : /<div class="card row"/, what);
    assert.doesNotMatch(title(page.html), / view/, what);
    const chosen = await s.browser.open(id, `?view=${other}`);
    assert.match(chosen.html, new RegExp(`\\?view=${other}#rows-h" aria-current="true">`), `${what}: the address wins`);
    assert.match(chosen.html, other === 'table' ? /<table class="dt / : /<div class="card row"/, what);
    assert.match(title(chosen.html), new RegExp(`, ${other} view · Chopmark$`), what);
    assert.match(chosen.html, new RegExp(`\\?decide=reject&amp;view=${other}#decide-h">Reject</a>`), `${what}: the Decide tab keeps the view`);
    await s.browser.decide(id, 'reject', PASSPHRASE);
  }

  const operations = [];
  for (let id = 1; id <= 60; id++) operations.push({ key: { id: String(id) }, set: { price: '21.00' } });
  const big = await s.agent.call('propose', { table: 'public.customers', reason: 'Price to 21.00.', operations });
  const first = await s.browser.open(big.change_id);
  assert.match(first.html, /<table class="dt upd" aria-label="Rows 1 to 50 of 60" role="table">/);
  // One pattern of every row: nothing to open, so the page does not ask (design section 24.15, M4).
  assert.match(first.html, /<h3 class="sub-h">Pattern <span class="meta">all 60 rows<\/span><\/h3><p class="help">Every row makes this one change\.<\/p>/);
  assert.doesNotMatch(first.html, /Open a pattern/);
  assert.match(first.html, /Rows 1 to 50 of 60/);
  assert.equal((first.html.match(/<tr data-row="\d+"/g) ?? []).length, 50);
  assert.match(first.html, /<span class="btn sm" aria-disabled="true">Previous<\/span><a class="btn sm" href="\.\.\/changes\/[0-9a-f-]+\?page=2#rows-h">Next<\/a>/);
  // Every changed cell keeps the words Before and After in its markup.
  assert.match(first.html, /<td class="cell num" data-col="price" data-kind="asked" id="c-0-2" tabindex="-1" role="cell"><span class="cn"><span class="name">price<\/span><\/span><span class="side">Before<\/span><code data-text="" class="b">19\.00<\/code><span class="ag"><span class="arr" aria-hidden="true">→<\/span><span class="side">After<\/span><code data-text="" class="a">21\.00<\/code><\/span><\/td>/);
  const second = await s.browser.open(big.change_id, '?page=2');
  assert.match(second.html, /Rows 51 to 60 of 60/);
  assert.equal((second.html.match(/<tr data-row="\d+"/g) ?? []).length, 10);
  // Paging keeps a view the address chose (design section 24.14, D5).
  const cardsFirst = await s.browser.open(big.change_id, '?view=cards');
  assert.match(cardsFirst.html, /<a class="btn sm" href="\.\.\/changes\/[0-9a-f-]+\?view=cards&amp;page=2#rows-h">Next<\/a>/);
  const cards = await s.browser.open(big.change_id, '?view=cards&page=2');
  assert.equal((cards.html.match(/<div class="card row"/g) ?? []).length, 10);
  assert.match(cards.html, /<a class="btn sm" href="\.\.\/changes\/[0-9a-f-]+\?view=cards#rows-h">Previous<\/a>/);
  assert.match(cards.html, /Approve: update 60 rows/);
  assert.match(cards.html, /50 of the 60 rows are not on this page\./);
  // The cards' header row is seen on the first card of the page and kept for screen readers
  // on the others; the widths are classes, never a style attribute (design section 24.14, S3).
  const head = '<th scope="col" class="c1" role="columnheader">Column</th><th scope="col" role="columnheader">Before</th><th scope="col" role="columnheader">After</th></tr></thead>';
  const cols = '<colgroup><col class="cw-n"><col class="cw-v"><col class="cw-v"></colgroup>';
  assert.equal(cards.html.split(`${cols}<thead><tr role="row">${head}`).length - 1, 1, 'the header seen once');
  assert.equal(cards.html.split(`${cols}<thead><tr class="vh" role="row">${head}`).length - 1, 9, 'and kept for screen readers on the other 9');
  assert.ok(cards.html.indexOf('<thead><tr role="row">') < cards.html.indexOf('<thead><tr class="vh"'), 'on the first card');
  assert.doesNotMatch(cards.html, / style=/);

  const del = await s.agent.call('propose', { table: 'public.customers', reason: 'Remove two.', operations: [{ delete: { id: '119' } }, { delete: { id: '120' } }] });
  const delPage = await s.browser.open(del.change_id, '?decide=reject');
  assert.match(delPage.html, /<table class="dt del" aria-label="Rows 1 to 2 of 2" role="table">/);
  // The key heads every body row, in delete tables too (revision 2, A6).
  assert.match(delPage.html, /<th scope="row" class="k" role="rowheader"><span class="pm" aria-hidden="true">−<\/span><span class="vh">Row to delete: <\/span><span id="c-0-0" tabindex="-1"><code>119<\/code><\/span><\/th>/);
  assert.match(delPage.html, /<td class="before" data-col="plan" data-kind="deleted" data-label="Before"[^>]*><span class="cn"><span class="name">plan<\/span><\/span><span class="side">Before<\/span><code data-text="">free<\/code><\/td>/);
});

test('rows: a value over 32 characters stacks and wraps inside 40; a shorter one, and every column name, stays on one line', async () => {
  // Design section 24.15, M1: the server marks the cell; the stylesheet does the rest.
  const over = 'a note of exactly thirty-three ch';
  const at = 'a note of exactly thirty-two chs';
  assert.equal(over.length, 33);
  assert.equal(at.length, 32);
  const update = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Two notes.',
    operations: [
      { key: { id: '100' }, set: { note: over } },
      { key: { id: '101' }, set: { note: at } },
    ],
  });
  const page = (await s.browser.open(update.change_id)).html;
  assert.match(page, /<td class="cell stk pstk" data-col="note" data-kind="asked" id="c-0-3"/);
  assert.match(page, /<td class="cell pstk" data-col="note" data-kind="asked" id="c-1-3"/);
  const insert = await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 501.', operations: [{ insert: { id: '501', plan: 'free', note: over } }] });
  const added = (await s.browser.open(insert.change_id)).html;
  assert.match(added, /<td class="after stk" data-col="note" data-kind="asked"/);
  assert.match(added, /<td class="after" data-col="plan" data-kind="asked"/);
  // The stylesheet: no column takes the slack, a generated filler does; values and names stay on one line.
  const style = /<style>([\s\S]*?)<\/style>/.exec(page)![1]!;
  assert.ok(!style.includes('.dt tr>:last-child{width:100%}'), 'no real column is stretched');
  assert.ok(style.includes('\n.dt tr::after{content:"";display:table-cell;width:100%;border-bottom:1px solid var(--row)}\n'), 'the filler');
  assert.ok(style.includes('\n.dt td code,.dt th code,.dt thead .name{white-space:pre;overflow-wrap:normal}\n'), 'one line');
  assert.ok(style.includes('\n.dt td.stk code{white-space:pre-wrap;overflow-wrap:break-word}\n'), 'a long value wraps at word boundaries');
  assert.ok(style.includes('{display:block;width:40ch}'), 'inside 40 characters');
  for (const id of [update.change_id, insert.change_id]) await s.browser.decide(id, 'reject', PASSPHRASE);
});

test('long values: folded after 120 characters in the rows, cut in the patterns, never when something marked is in the fold; the whole value is still the cell', async () => {
  // Design section 24.13, M2 and rule 4. Rows 80 to 84 get a 300-character note; row 85 the
  // same with a character that does not show at 200, so it is flagged and shown whole.
  const long = 'n'.repeat(300);
  const marked = `${'m'.repeat(200)}\u200b${'m'.repeat(99)}`;
  // The same note before, so the six rows make two patterns, fewer than the rows (design
  // section 24.14, D8).
  await s.db.query("UPDATE customers SET note = 'same' WHERE id BETWEEN 80 AND 85");
  const operations = [];
  for (let id = 80; id < 85; id++) operations.push({ key: { id: String(id) }, set: { note: long } });
  operations.push({ key: { id: '85' }, set: { note: marked } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Long notes.', operations });
  const page = await s.browser.open(proposal.change_id);
  // The rows: the first 120, an ellipsis, then the whole value in a disclosure, as the cell's
  // exact text. Open, the disclosure says "Show less", and the stylesheet hides the first part
  // (design section 24.15, M3).
  assert.equal((page.html.match(/<code class="cut a">n{120}<span class="ell" aria-hidden="true">…<\/span><\/code><details class="more"><summary class="disc"><span class="dbox" aria-hidden="true"><\/span><span class="o">Show all 300 characters<\/span><span class="c">Show less<\/span><\/summary><div class="disc-body"><code data-text="" class="a">n{300}<\/code><\/div><\/details>/g) ?? []).length, 5);
  // A long value's cell stacks, so it wraps inside 40 characters (design section 24.15, M1).
  assert.equal((page.html.match(/<td class="cell stk pstk" data-col="note" data-kind="asked"/g) ?? []).length, 5);
  assert.doesNotMatch(page.html, /<code class="cut a">m/, 'the flagged value is not folded');
  assert.match(page.html, /<code data-text="" class="a">m{200}<span class="tok" data-u="U\+200B"[^>]*><span class="vh">\u200b<\/span><\/span>m{99}<\/code>/);
  // The patterns: a cut side says its length; the flagged one is whole.
  const list = /<ol class="pat">([\s\S]*?)<\/ol>/.exec(page.html)?.[1] ?? '';
  assert.match(list, /<code class="a">n{120}<span class="ell" aria-hidden="true">…<\/span><\/code><span class="len">300 characters<\/span>/);
  assert.match(list, /m{200}<span class="tok" data-u="U\+200B"/);
  assert.doesNotMatch(list, /n{121}/, 'no more than 120 characters of a side in the patterns');
  // The cards view folds the same.
  const cards = await s.browser.open(proposal.change_id, '?view=cards');
  assert.equal((cards.html.match(/Show all 300 characters<\/span><span class="c">Show less<\/span><\/summary>/g) ?? []).length, 5);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});
