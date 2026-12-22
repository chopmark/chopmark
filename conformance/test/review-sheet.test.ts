// Design sections 24 and 26.6 (the review app): a change's sheet. The flagged values list
// every flag of a cell, the reason and the names, each as a link to where it is, with two
// kinds that are not about hidden text: a cell that becomes null or empty text. A delete that
// cannot be undone says so in its facts. The rows are one table for any number of rows (on a
// phone the stylesheet draws it as cards), with "Changed columns only" and pages of 50 as
// links; when every row makes the same change, one line says so. One token, in place, for
// what cannot be seen. The patterns list and the cards view of design section 24 were
// removed by design section 26 (26.1); their tests are rewritten around the nearest fact.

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
CREATE TABLE big (id integer PRIMARY KEY, v text);
INSERT INTO big SELECT g, 'a' FROM generate_series(1, 500) g;
CREATE TABLE longcols (id integer PRIMARY KEY, customer_billing_adjustment_reason_a text, customer_billing_adjustment_reason_b text);
INSERT INTO longcols VALUES (1, 'x', 'y');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers', 'public.refs', 'public.wide', 'public.big', 'public.longcols'] });
});

after(async () => {
  await s?.stop();
});

/** Markup as text: tags removed, entities decoded. */
function text(markup: string): string {
  return decodeHtml(markup.replace(/<[^>]*>/g, ''));
}

/** The rows of the flagged values panel: its data-flag, where (as text), what (as text and as markup), and its link. */
function flagged(html: string): { flag: string; where: string; what: string; markup: string; href: string }[] {
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  return [...panel.matchAll(/<div class="flag-row" data-flag="([^"]+)">([\s\S]*?)<\/div>/g)].map((m) => {
    const body = m[2]!;
    const open = '<span class="f-where">';
    const between = '</span><span class="f-what">';
    assert.ok(body.startsWith(open), `a flag row starts with where it is: ${body.slice(0, 80)}`);
    const whereEnd = body.indexOf(between);
    const go = body.indexOf('<a class="f-go');
    const markup = body.slice(whereEnd + between.length, go >= 0 ? go : body.length).replace(/<\/span>$/, '');
    return {
      flag: m[1]!,
      where: text(body.slice(open.length, whereEnd)),
      what: text(markup),
      markup,
      href: decodeHtml(/<a class="f-go link hit" href="([^"]*)" data-act="show">Show in table<\/a>/.exec(body)?.[1] ?? ''),
    };
  });
}

/** What the "Checked" fact says, as markup. */
function checked(html: string): string | undefined {
  return /<div class="fact"><div class="fact-l[^"]*">(?:<svg[\s\S]*?<\/svg>)?Checked<\/div><div class="fact-v[^"]*">([\s\S]*?)<\/div><\/div>/.exec(html)?.[1];
}

/** The rows table, whole. */
function rowsTable(html: string): string {
  const table = /<table class="diff[^"]*"[\s\S]*?<\/table>/.exec(html)?.[0];
  assert.ok(table, 'no rows table');
  return table;
}

/** The number of body rows in the rows table. */
function rowCount(html: string): number {
  return (rowsTable(html).match(/<tr class="[^"]*" id="row-\d+">/g) ?? []).length;
}

/**
 * Under "Changed columns only" (fix round 1, audit M4): a column is hidden whole or not at
 * all, and no hidden cell is the key, changed, flagged or moved since.
 */
function assertOnlyHidesQuiet(html: string, what: string): void {
  const cells = [...rowsTable(html).matchAll(/<t[dh]\b([^>]*)>/g)].map((m) => m[1]!);
  const classes = (a: string) => /class="([^"]*)"/.exec(a)?.[1]?.split(' ') ?? [];
  const hidden = new Set<string>();
  const shown = new Set<string>();
  for (const a of cells) {
    const col = /data-col="([^"]*)"/.exec(a)?.[1];
    if (col !== undefined) (classes(a).includes('qc') ? hidden : shown).add(col);
  }
  assert.ok(hidden.size > 0, `${what}: a column is hidden`);
  for (const col of hidden) assert.ok(!shown.has(col), `${what}: the column ${col} is hidden in part`);
  for (const a of cells) {
    const c = classes(a);
    if (c.includes('qc')) assert.ok(!c.some((x) => ['k', 'c-chg', 'flag', 'c-stale'].includes(x)), `${what}: a hidden cell is the key, changed, flagged or moved: <t${a}>`);
  }
}

/** The element a fragment names must exist and take focus (tabindex -1). */
function assertTarget(html: string, href: string): void {
  const id = href.slice(href.indexOf('#') + 1);
  const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(html)?.[0];
  assert.ok(tag, `no element with id ${id}`);
  assert.match(tag, /tabindex="-1"/, `${id} does not take focus`);
}

const title = (html: string) => /<title>([\s\S]*?)<\/title>/.exec(html)![1]!;

test('flagged values: a cell that becomes null and one that becomes empty text are flagged, linked to their cells; the page never says nothing is flagged', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Clear two notes.',
    operations: [
      { key: { id: '1' }, set: { note: null } },
      { key: { id: '2' }, set: { note: '' } },
    ],
  });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /Nothing flagged|No hidden characters or look-alike letters/);
  assert.match(page.html, /<section class="flags" aria-labelledby="flH"><div class="flags-h"><svg [^>]*>[\s\S]*?<\/svg><h3 id="flH" tabindex="-1">2 flagged values<\/h3><span>They may be fine\. Check each one before you approve\.<\/span><\/div>/);
  const entries = flagged(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['null', 'empty']);
  // The place, then the words, which do not repeat it (design section 24.13, M6).
  assert.deepEqual(
    entries.map((e) => [e.where, e.what]),
    [
      ['Row 1 · note', 'Becomes null: the current value is removed and nothing replaces it.'],
      ['Row 2 · note', 'Becomes empty text: a value with no characters. It is not missing; it is blank.'],
    ],
  );
  assert.deepEqual(entries.map((e) => e.href), ['#c-0-3', '#c-1-3']);
  for (const e of entries) assertTarget(page.html, e.href);
  // The count, in the facts (a link to the list) and in the decision bar.
  assert.equal(checked(page.html), '<a class="link" href="#flH">2 flagged values</a>');
  assert.match(page.html, /<b>2 flagged values\.<\/b> One transaction, exactly as shown\./);
  // The null and the empty text are each the one token for what cannot be seen, in the table.
  assert.match(page.html, /<code class="null a" data-null="true"><\/code>/);
  assert.match(page.html, /<code class="empty a" data-text=""><\/code>/);
  // The cards view is gone (design section 26.1): on a phone the stylesheet draws the cards from
  // this same table, so its cells are the values both show. An address that asks for cards is ignored.
  const cards = await s.browser.open(proposal.change_id, '?view=cards');
  assert.equal(rowsTable(cards.html), rowsTable(page.html));
});

test('flagged values: one null cell says "1 flagged value"; a plain change says what was checked and that nothing was found, for its action', async () => {
  const one = await s.agent.call('propose', { table: 'public.customers', reason: 'Clear a note.', operations: [{ key: { id: '3' }, set: { note: null } }] });
  const onePage = (await s.browser.open(one.change_id)).html;
  assert.match(onePage, /<h3 id="flH" tabindex="-1">1 flagged value<\/h3>/);
  assert.equal(checked(onePage), '<a class="link" href="#flH">1 flagged value</a>');
  // With nothing flagged there is no list; the "Checked" fact says what was checked, worded for
  // the action (design sections 24.15, S3, and 26.6).
  const plain = await s.agent.call('propose', { table: 'public.customers', reason: 'Upgrade.', operations: [{ key: { id: '4' }, set: { plan: 'pro' } }] });
  const page = await s.browser.open(plain.change_id);
  assert.equal(flagged(page.html).length, 0);
  // The detail pane only: the Inbox beside it counts the flags of the other changes. It must be
  // found, or the check below proves nothing (fix round 1, audit E18).
  const at = page.html.indexOf('<section class="detail-pane"');
  assert.ok(at >= 0, 'no detail pane');
  const pane = page.html.slice(at);
  assert.match(pane, /<table class="diff"/, 'the pane holds the rows');
  assert.doesNotMatch(pane, /<section class="flags"|flagged value|Nothing on this change is flagged/);
  assert.equal(checked(page.html), 'No hidden characters or look-alike letters in 1 changed cell');
  assert.match(page.html, /One transaction, exactly as shown\. Asks for your passphrase\./);
  const added = await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 500.', operations: [{ insert: { id: '500', plan: 'free', price: '1.00', note: 'new' } }] });
  assert.equal(checked((await s.browser.open(added.change_id)).html), 'No hidden characters or look-alike letters in the 4 values the agent gave');
  const removed = await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 118.', operations: [{ delete: { id: '118' } }] });
  assert.equal(checked((await s.browser.open(removed.change_id)).html), 'No hidden characters or look-alike letters in the 4 values it deletes');
  for (const id of [plain.change_id, added.change_id, removed.change_id]) await s.browser.decide(id, 'reject', PASSPHRASE);
});

test('flagged values: a character that does not show, a mixed word, and a value stored differently are listed and linked; the token sits in place', async () => {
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
  const entries = flagged(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['unseen', 'mixed', 'asked']);
  assert.deepEqual(entries.map((e) => e.where), ['Row 1 · plan', 'Row 2 · plan', 'Row 3 · price']);
  // No bracket around a chip (design section 26.14, craft S6).
  assert.equal(entries[0]!.what, 'Hidden characters. This text holds a character that does not show: U+200B.');
  assert.equal(entries[2]!.what, 'Stored differently. Asked for 19.999. The database stores 20.00.');
  for (const e of entries) assertTarget(page.html, e.href);
  // In place: the hidden character is inside a token that holds the character itself, so
  // the value's text stays exact. The cards on a phone are drawn from this same table (design
  // section 26.1), so there is no second rendering to check.
  assert.match(page.html, /<code data-text="" class="a">pro<span class="tok" data-u="U\+200B"[^>]*><span class="vh">​<\/span><\/span><\/code>/);
  // A letter from another alphabet keeps its glyph in the dashed mark; its code point is in the flag line (design section 24.13, S2).
  assert.match(page.html, /<code data-text="" class="a">p<span class="tokg" title="a Cyrillic letter inside a Latin word">а<\/span>ypal<\/code>/);
  // No bracket or comma around a chip (design section 26.14, craft S6).
  assert.equal(entries[1]!.what, 'Mixes alphabets. pаypal mixes Latin and Cyrillic letters: the а is the Cyrillic letter U+0430.');
  assert.match(entries[1]!.markup, /<code>p<span class="tokg" title="a Cyrillic letter inside a Latin word">а<\/span>ypal<\/code>/);
});

test('flagged values: a delete that cannot be undone says so in its facts, before the rows, and in the Inbox', async () => {
  // Inserting a row back would need the serial's number given back, which this sequence (CACHE 1, owned) allows;
  // so make the delete one Chopmark cannot undo by caching the sequence's numbers.
  await s.db.query('ALTER SEQUENCE refs_id_seq CACHE 5');
  const del = await s.agent.call('propose', { table: 'public.refs', reason: 'Remove row 1.', operations: [{ delete: { id: '1' } }] });
  assert.match(del.message, /will not be able to undo/);
  const page = await s.browser.open(del.change_id);
  // The facts say it in the warning style, and the flagged values name it first (design section
  // 26.14, C7: the old pages' "Look at these first" did); the bar says it again.
  const undo = /<div class="fact"><div class="fact-l warn"><svg [^>]*>[\s\S]*?<\/svg>If you need them back<\/div><div class="fact-v plain warn"><span data-undo="none">([\s\S]*?)<\/span><\/div><\/div>/.exec(page.html);
  assert.ok(undo, 'the facts say the delete cannot be undone');
  assert.match(decodeHtml(undo[1]!), /^Chopmark will not be able to undo this delete: .+\.$/);
  assert.equal(flagged(page.html)[0]?.flag, 'undo', 'listed first with the flagged values');
  assert.match(page.html, /<b>Cannot be undone\.<\/b> One transaction, exactly as shown\./, 'and in the bar');
  assert.ok(page.html.indexOf('data-undo="none"') < page.html.indexOf('<section class="sec" id="rows"'), 'said before the rows');
  assert.match(page.html, /<p class="d-sub">Removes 1 row\. Nothing else changes\.<\/p>/);
  // The Inbox says it beside the change, before it is opened.
  const item = new RegExp(`<a class="item" id="opt-${del.change_id}"[^>]*>[\\s\\S]*?</a>`).exec(page.html)?.[0] ?? '';
  assert.match(item, /<span class="chip warn"><svg [^>]*>[\s\S]*?<\/svg>Cannot be undone<\/span>/);
});

test('rows: every row is in the table, in the order proposed; the summary says which columns change on how many rows; a flagged row is linked from the flagged values', async () => {
  // 25 rows: ids 10, 20 and 30 are trial; 11 gets a hidden character; the other 21 are free.
  // The patterns list, which grouped these rows by transition and linked to each group, was
  // removed by design section 26 (26.1); its order (flagged first, then by count) and its
  // filter by pattern have no equivalent. The rows themselves are all in the one table.
  const operations = [];
  for (let id = 10; id < 35; id++) operations.push({ key: { id: String(id) }, set: { plan: id === 11 ? 'pro​' : 'pro', price: '20.00' } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Move to pro at 20.00.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /<ol class="pat">|\?pattern=/);
  assert.match(page.html, /<p class="d-sub">Changes <b class="mono"><span class="name">plan<\/span><\/b> and <b class="mono"><span class="name">price<\/span><\/b> on all 25 rows\. Nothing else changes\.<\/p>/);
  // Not every row makes the same change, so the table does not say so.
  assert.doesNotMatch(page.html, /<div class="same">/);
  const keys = [...rowsTable(page.html).matchAll(/<tr class="[^"]*" id="row-(\d+)"><td class="g">(\d+)<\/td><th scope="row" class="k r" data-col="id"><svg [\s\S]*?<\/svg><code data-text="">(\d+)<\/code><\/th>/g)].map((m) => [Number(m[1]), Number(m[2]), Number(m[3])]);
  assert.deepEqual(keys, Array.from({ length: 25 }, (_, r) => [r, r + 1, r + 10]));
  // The three trial rows show their own before.
  for (const r of [0, 10, 20]) {
    assert.match(page.html, new RegExp(`id="c-${r}-1" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">plan</span></span><div class="dv-inline"><span class="vh">plan: was </span><span class="del"><code data-text="" class="b">trial</code></span>`));
  }
  const entries = flagged(page.html);
  assert.deepEqual(entries.map((e) => [e.flag, e.where, e.href]), [['unseen', 'Row 2 · plan', '#c-1-1']]);
  assertTarget(page.html, entries[0]!.href);
});

test('rows: many distinct values are each shown in their row; the summary still says it in one sentence', async () => {
  // 24 rows, 22 distinct notes. The patterns list said there were too many patterns and grouped
  // them per column; with the list removed (design section 26.1) that has no equivalent. Rows 62
  // and 63 take the notes of rows 60 and 61, from the same text before.
  await s.db.query("UPDATE customers SET note = 'same' WHERE id BETWEEN 40 AND 63");
  const operations = [];
  for (let id = 40; id < 64; id++) operations.push({ key: { id: String(id) }, set: { note: `distinct ${id < 62 ? id : id - 2}` } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Distinct notes.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<p class="d-sub">Changes <b class="mono"><span class="name">note<\/span><\/b> on all 24 rows\. Nothing else changes\.<\/p>/);
  assert.doesNotMatch(page.html, /<div class="same">|too many to list/);
  assert.equal(rowCount(page.html), 24);
  for (let r = 0; r < 24; r++) {
    const id = 40 + r;
    assert.match(page.html, new RegExp(`id="c-${r}-3" tabindex="-1">(?:(?!</td>)[\\s\\S])*<code data-text="" class="a">distinct ${id < 62 ? id : id - 2}</code>`));
  }
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

test('rows: no list repeats the rows; a flag is still in the rows and in the flagged values; an address that names a pattern shows every row', async () => {
  // Design section 24.14, D8: five rows, each with its own value, one with a character that does not show.
  const operations = [];
  for (let id = 90; id < 95; id++) operations.push({ key: { id: String(id) }, set: { plan: id === 92 ? 'pro​' : `plan ${id}` } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Five plans.', operations });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /class="patterns"|<ol class="pat">|>Patterns |<div class="same">/, 'nothing would repeat the rows');
  const entries = flagged(page.html);
  assert.deepEqual(entries.map((e) => e.flag), ['unseen']);
  assert.equal(entries[0]!.href, '#c-2-1');
  assertTarget(page.html, entries[0]!.href);
  assert.match(page.html, /<td class="c-chg flag" data-col="plan" data-kind="asked" id="c-2-1" tabindex="-1">/);
  // The flag's words name the row and the column, and its note is the cell's (interface section 2).
  assert.equal(entries[0]!.where, 'Row 3 · plan');
  assert.match(entries[0]!.markup, /^<b>Hidden characters\.<\/b> <span class="note flag" data-unseen="U\+200B">This text holds a character that does not show/);
  // An address that names a pattern is ignored: every row, under the plain title.
  const asked = await s.browser.open(proposal.change_id, '?pattern=r0');
  assert.doesNotMatch(asked.html, /class="showing"/);
  assert.equal(title(asked.html), title(page.html));
  assert.equal(rowCount(asked.html), 5);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

test('rows: one table for any number of rows and columns, named apart from its region; "Changed columns only" and the pages are links that keep each other and the bar\'s mode; paged at 50', async () => {
  const small = await s.agent.call('propose', { table: 'public.customers', reason: 'Small.', operations: [{ key: { id: '70' }, set: { plan: 'pro' } }] });
  const smallPage = await s.browser.open(small.change_id);
  // Named apart from its section and its scroll region (design section 24.13, AR9).
  assert.match(smallPage.html, /<section class="sec" id="rows" aria-labelledby="rowsH"><div class="sec-h"><h3 id="rowsH" tabindex="-1">Rows<\/h3>/);
  assert.match(smallPage.html, /<div class="tw" role="region" aria-label="Changed rows in public\.customers, scrolls sideways" tabindex="0"><table class="diff" aria-label="Changed rows in public\.customers">/);
  // Before, after and unchanged are said once, in the legend; each header says its name and
  // its type only (design section 24.15, S6).
  assert.equal((smallPage.html.match(/<span class="legend" aria-hidden="true">/g) ?? []).length, 1);
  assert.match(smallPage.html, /<span class="legend" aria-hidden="true"><i><span class="lg del"><span>−<\/span><s>abc<\/s><\/span>before<\/i><i><span class="lg ins"><span>\+<\/span><span>abc<\/span><\/span>after<\/i><i><span class="lg keep">abc<\/span>unchanged<\/i><\/span>/);
  assert.match(smallPage.html, /<th scope="col" class="hc" id="h-1" tabindex="-1" data-col="plan" title="plan"><span class="th-n"><span class="name">plan<\/span><\/span><span class="ty">text<\/span><\/th>/);
  // On a phone the stylesheet draws each row as a card from this table (design section 26.1);
  // each cell carries its column's name for that, hidden from a screen reader, which has the header.
  assert.match(smallPage.html, /<td class="c-chg" data-col="plan" data-kind="asked" id="c-0-1" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">plan<\/span><\/span><div class="dv-inline">/);
  // The views an address could choose went with the cards view (design section 26.1): ?view= is
  // ignored, the title names no view, and the table is the same.
  for (const q of ['?view=cards', '?view=table']) {
    const other = await s.browser.open(small.change_id, q);
    assert.equal(title(other.html), title(smallPage.html), q);
    assert.equal(rowsTable(other.html), rowsTable(smallPage.html), q);
  }
  assert.doesNotMatch(title(smallPage.html), / view/);
  // "Changed columns only" is a link (it works without the script) that reads as a pressed
  // button; the title stays, and the bar's links keep it. From the default they add nothing.
  const id = small.change_id;
  assert.ok(smallPage.html.includes(`<a class="toggle" href="${s.browser.prefix}/changes/${id}?cols=changed#rowsH" role="button" data-act="only" aria-pressed="false" data-on="${s.browser.prefix}/changes/${id}?cols=changed" data-off="${s.browser.prefix}/changes/${id}"><span class="sw"></span>Changed columns only</a>`));
  assert.ok(smallPage.html.includes(`href="${s.browser.prefix}/changes/${id}?decide=reject" data-act="reject"`));
  const only = await s.browser.open(id, '?cols=changed');
  assert.match(only.html, /<div class="tw only" role="region"/);
  assert.ok(only.html.includes(`<a class="toggle" href="${s.browser.prefix}/changes/${id}#rowsH" role="button" data-act="only" aria-pressed="true" data-on="${s.browser.prefix}/changes/${id}?cols=changed" data-off="${s.browser.prefix}/changes/${id}">`));
  // It really hides the unchanged columns (design section 26.14): they are marked, the
  // stylesheet hides what is marked, and a line says what is hidden. Never the key or the
  // changed column.
  assert.ok(only.html.includes(`<span>Showing the changed column and the key. 2 unchanged columns hidden <span class="sep" aria-hidden="true">·</span> <a class="link hit" href="${s.browser.prefix}/changes/${id}#rowsH" data-act="only" data-to="all">Show all</a></span></p>`));
  assert.match(only.html, /<th scope="col" class="r u qc" id="h-2" tabindex="-1" data-col="price"/);
  assert.match(only.html, /<th scope="col" class="u qc" id="h-3" tabindex="-1" data-col="note"/);
  assert.match(only.html, /<th scope="col" class="k r" id="h-0" tabindex="-1" data-col="id"/);
  assert.match(only.html, /<th scope="col" class="hc" id="h-1" tabindex="-1" data-col="plan"/);
  assert.ok(/<style>[\s\S]*\.tw\.only \.qc\{display:none\}/.test(only.html), 'the stylesheet hides the marked columns');
  assertOnlyHidesQuiet(only.html, 'one changed column');
  assert.ok(smallPage.html.includes('<p class="colnote cols" id="colsLine" hidden>'), 'the line is there, hidden, while every column shows');
  assert.equal(title(only.html), title(smallPage.html));
  assert.ok(only.html.includes(`href="${s.browser.prefix}/changes/${id}?decide=reject&amp;cols=changed" data-act="reject"`), 'the bar keeps the columns asked for');

  // Every change opens as the table: the cards of design section 24.14, D5 (at most 3 rows of
  // more than 6 value columns) are gone. More than 6 columns make the table as wide as its
  // content, and it scrolls sideways. "Changed columns only" shows when it has a column to hide.
  const set = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`c${i + 1}`, 'b']));
  const wide = async (ids: number[], n: number) =>
    (await s.agent.call('propose', { table: 'public.wide', reason: 'Wide.', operations: ids.map((id) => ({ key: { id: String(id) }, set: set(n) })) })).change_id;
  const insert = (await s.agent.call('propose', { table: 'public.wide', reason: 'Add.', operations: [{ insert: { id: '20', ...set(7) } }] })).change_id;
  const remove = (await s.agent.call('propose', { table: 'public.wide', reason: 'Remove.', operations: [{ delete: { id: '11' } }] })).change_id;
  for (const [change, label, toggle, what] of [
    [await wide([1, 2, 3], 7), 'Changed rows', false, '3 rows, 7 columns'],
    [await wide([4, 5, 6], 6), 'Changed rows', true, '3 rows, 6 columns'],
    [await wide([7, 8, 9, 10], 7), 'Changed rows', false, '4 rows, 7 columns'],
    [insert, 'New rows', false, 'an insert of 7 columns'],
    [remove, 'Rows to delete', false, 'a delete of 7 columns'],
  ] as const) {
    const page = await s.browser.open(change);
    assert.ok(page.html.includes(`<div class="tw" role="region" aria-label="${label} in public.wide, scrolls sideways" tabindex="0"><table class="diff wide" aria-label="${label} in public.wide">`), what);
    assert.doesNotMatch(page.html, /class="card/, what);
    assert.equal(page.html.includes('data-act="only"'), toggle, `${what}: Changed columns only`);
    const asked = await s.browser.open(change, '?view=cards');
    assert.equal(title(asked.html), title(page.html), `${what}: the address cannot ask for cards`);
    assert.equal(rowsTable(asked.html), rowsTable(page.html), what);
    await s.browser.decide(change, 'reject', PASSPHRASE);
  }

  const operations = [];
  for (let id = 1; id <= 60; id++) operations.push({ key: { id: String(id) }, set: { price: '21.00' } });
  const big = await s.agent.call('propose', { table: 'public.customers', reason: 'Price to 21.00.', operations });
  const first = await s.browser.open(big.change_id);
  assert.match(first.html, /<table class="diff" aria-label="Changed rows 1 to 50 of 60 in public\.customers">/);
  // Every row makes this one change: one line says so above the rows, and nothing asks the
  // person to open anything (design section 24.15, M4).
  assert.match(first.html, /<div class="same"><svg [^>]*>[\s\S]*?<\/svg><div><b>All 60 rows make the same change\.<\/b><p><span class="name">price<\/span> <span class="del"><code>19\.00<\/code><\/span> <span aria-hidden="true">→<\/span><span class="vh">to<\/span> <span class="ins"><code>21\.00<\/code><\/span>\. No other column changes\.<\/p><\/div><\/div>/);
  assert.doesNotMatch(first.html, /Open a pattern/);
  assert.match(first.html, /<nav class="pager" aria-label="Pages of rows"><span>Rows 1 to 50 of 60<\/span>/);
  assert.equal(rowCount(first.html), 50);
  // Previous is off on the first page; the pages and Next are links.
  const pages = (html: string) => /<span class="pages">([\s\S]*?)<\/span><\/nav>/.exec(html)?.[1] ?? '';
  const bigId = big.change_id;
  assert.match(pages(first.html), /^<span class="pg" aria-hidden="true"><svg [\s\S]*?<\/svg><\/span>/);
  assert.ok(pages(first.html).includes(`<a class="pg" href="${s.browser.prefix}/changes/${bigId}#rowsH" aria-label="Page 1" aria-current="page">1</a><a class="pg" href="${s.browser.prefix}/changes/${bigId}?page=2#rowsH" aria-label="Page 2">2</a><a class="pg" href="${s.browser.prefix}/changes/${bigId}?page=2#rowsH" aria-label="Next page">`));
  // Every changed cell says "price: was 19.00, now 21.00" to a screen reader; the values are
  // the exact text of their code elements.
  assert.match(first.html, /<td class="c-chg r" data-col="price" data-kind="asked" id="c-0-2" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">price<\/span><\/span><div class="dv-inline"><span class="vh">price: was <\/span><span class="del"><code data-text="" class="b">19\.00<\/code><\/span><span class="arr" aria-hidden="true">→<\/span><span class="vh">, now <\/span><span class="ins"><code data-text="" class="a">21\.00<\/code><\/span><\/div><\/td>/);
  const second = await s.browser.open(bigId, '?page=2');
  assert.match(second.html, /<span>Rows 51 to 60 of 60<\/span>/);
  assert.match(second.html, /<table class="diff" aria-label="Changed rows 51 to 60 of 60 in public\.customers">/);
  assert.equal(rowCount(second.html), 10);
  // Paging keeps "Changed columns only", and turning it off keeps the page.
  const onlyFirst = await s.browser.open(bigId, '?cols=changed');
  assert.ok(onlyFirst.html.includes(`<a class="pg" href="${s.browser.prefix}/changes/${bigId}?page=2&amp;cols=changed#rowsH" aria-label="Next page">`));
  const onlySecond = await s.browser.open(bigId, '?page=2&cols=changed');
  assert.equal(rowCount(onlySecond.html), 10);
  assertOnlyHidesQuiet(onlyFirst.html, 'sixty rows, the first page');
  assertOnlyHidesQuiet(onlySecond.html, 'sixty rows, the second page');
  assert.ok(onlySecond.html.includes(`<a class="pg" href="${s.browser.prefix}/changes/${bigId}?cols=changed#rowsH" aria-label="Previous page">`));
  assert.ok(onlySecond.html.includes(`<a class="toggle" href="${s.browser.prefix}/changes/${bigId}?page=2#rowsH" role="button" data-act="only" aria-pressed="true" data-on="${s.browser.prefix}/changes/${bigId}?page=2&amp;cols=changed" data-off="${s.browser.prefix}/changes/${bigId}?page=2">`));
  // What is approved is every row, not only the rows on this page; the rows and the bar say how
  // many are not on this page, as the old Decide section did (design section 26.14, C4).
  assert.ok(first.html.includes('<p class="off-page">10 of the 60 rows are not on this page.</p>'));
  assert.ok(first.html.includes('One transaction. 10 of the 60 rows are not on this page. Asks for your passphrase.'));
  assert.ok(onlySecond.html.includes('<p class="off-page">50 of the 60 rows are not on this page.</p>'));
  assert.doesNotMatch(first.html, /exactly as shown/);
  assert.match(onlySecond.html, /data-act="approve"[^>]*>Approve 60 rows </);
  assert.ok(onlySecond.html.includes(`href="${s.browser.prefix}/changes/${bigId}?decide=approve&amp;page=2&amp;cols=changed" data-act="approve"`), 'the bar keeps the page and the columns');
  // The cards' header rows of design section 24.14, S3 are gone with the cards; widths are
  // still classes, never a style attribute.
  assert.doesNotMatch(onlySecond.html, / style=/);

  const del = await s.agent.call('propose', { table: 'public.customers', reason: 'Remove two.', operations: [{ delete: { id: '119' } }, { delete: { id: '120' } }] });
  const delPage = await s.browser.open(del.change_id, '?decide=reject');
  assert.match(delPage.html, /<table class="diff" aria-label="Rows to delete in public\.customers">/);
  // The key heads every body row, in delete tables too (revision 2, A6), after the row's mark.
  assert.match(delPage.html, /<tr class="r-del" id="row-0"><td class="g"><span aria-hidden="true">−<\/span><span class="vh">row to delete 1<\/span><\/td><th scope="row" class="k r" data-col="id" id="c-0-0" tabindex="-1"><svg class="i sm kk"[^>]*>[\s\S]*?<\/svg><code data-text="">119<\/code><\/th>/);
  assert.match(delPage.html, /<td class="" data-col="plan" data-kind="deleted" id="c-0-1" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">plan<\/span><\/span><code data-text="">free<\/code><\/td>/);
});

test('rows: a value over 32 characters stacks, before above after, and wraps inside 440 pixels; a shorter one, and every column name, stays on one line', async () => {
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
  assert.match(page, /<td class="c-chg" data-col="note" data-kind="asked" id="c-0-3" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">note<\/span><\/span><div class="cv-pair stacked"><div class="dv dv-old"><span class="sg" aria-hidden="true">−<\/span><span class="vh">note: was <\/span><span class="del"><code data-text="" class="b">note 100<\/code><\/span><\/div><div class="dv dv-new"><span class="sg" aria-hidden="true">\+<\/span><span class="vh">, now <\/span><span class="ins"><code data-text="" class="a">a note of exactly thirty-three ch<\/code><\/span><\/div><\/div><\/td>/);
  assert.match(page, /<td class="c-chg" data-col="note" data-kind="asked" id="c-1-3" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">note<\/span><\/span><div class="dv-inline">/);
  const insert = await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 501.', operations: [{ insert: { id: '501', plan: 'free', note: over } }] });
  const added = (await s.browser.open(insert.change_id)).html;
  assert.match(added, /<td class="" data-col="note" data-kind="asked" id="c-0-3" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">note<\/span><\/span><span class="cv-b"><code data-text="">a note of exactly thirty-three ch<\/code><\/span><\/td>/);
  assert.match(added, /<td class="" data-col="plan" data-kind="asked" id="c-0-1" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">plan<\/span><\/span><code data-text="">free<\/code><\/td>/);
  // The stylesheet: values and names stay on one line; a stacked or long value wraps, inside
  // 440 pixels (design section 26.2 replaced the 40 characters of section 24.15). The filler
  // column of section 24 is gone: the table is as wide as its pane, or as its content when wide,
  // and the stylesheet's own unit tests hold its layout (design section 26.2).
  const style = /<style>([\s\S]*?)<\/style>/.exec(page)![1]!;
  assert.ok(style.includes('\n.diff td code,.diff th code{white-space:pre;overflow-wrap:normal}\n'), 'a value on one line');
  assert.ok(/\n\.diff td,\.diff tbody th\{[^}]*white-space:nowrap[^}]*\}\n/.test(style), 'a cell on one line');
  assert.ok(/\n\.diff thead th\{[^}]*white-space:nowrap[^}]*\}\n/.test(style), 'a header on one line');
  // A column name keeps its spaces and wraps; it is never cut (design section 26.14, C9).
  assert.ok(style.includes('\ncode,.v,.name{white-space:pre-wrap;overflow-wrap:anywhere}\n'), 'a name keeps its spaces and wraps');
  assert.ok(!style.split('\n').some((rule) => rule.split('{')[0]!.split(',').includes('.th-n .name') && /white-space:(?:pre|nowrap)[;}]/.test(rule)), 'no rule keeps a column name on one line');
  assert.ok(style.includes('\n.diff th .th-n{display:block;max-width:28ch;overflow-wrap:anywhere}\n'), 'a header name wraps at 28 characters, never cut');
  assert.ok(style.includes('\n.diff td .cv-b code,.diff td .dv-old code,.diff td .dv-new code,.diff td .lv-t code,.diff td .dv-now code,.diff td.gone-cell code{white-space:pre-wrap;overflow-wrap:anywhere}\n'), 'a long value wraps');
  assert.ok(style.includes('\n.cv-pair.stacked{min-width:160px;max-width:440px}\n'), 'a stacked pair, inside 440 pixels');
  assert.ok(style.includes('\n.diff .cv-b{display:block;white-space:normal;min-width:160px;max-width:440px;overflow-wrap:anywhere}\n'), 'a long new value, inside 440 pixels');
  for (const id of [update.change_id, insert.change_id]) await s.browser.decide(id, 'reject', PASSPHRASE);
});

test('long values: folded after 120 characters in the rows, cut in the one line that says every row makes the same change, never when something marked is in the fold; the whole value is still the cell', async () => {
  // Design section 24.13, M2 and rule 4. Rows 80 to 84 get a 300-character note; row 85 the
  // same with a character that does not show at 200, so it is flagged and shown whole.
  const long = 'n'.repeat(300);
  const marked = `${'m'.repeat(200)}​${'m'.repeat(99)}`;
  await s.db.query("UPDATE customers SET note = 'same' WHERE id BETWEEN 80 AND 89");
  const operations = [];
  for (let id = 80; id < 85; id++) operations.push({ key: { id: String(id) }, set: { note: long } });
  operations.push({ key: { id: '85' }, set: { note: marked } });
  const proposal = await s.agent.call('propose', { table: 'public.customers', reason: 'Long notes.', operations });
  const page = await s.browser.open(proposal.change_id);
  // The rows: the first 120, an ellipsis, then the whole value in a disclosure, as the cell's
  // exact text. Open, the disclosure says "Show less", and the stylesheet hides the first part
  // (design section 24.15, M3).
  assert.equal((page.html.match(/<code class="cut a">n{120}<span class="ell" aria-hidden="true">…<\/span><\/code><details class="more"><summary class="disc"><span class="dbox" aria-hidden="true"><\/span><span class="o">Show all 300 characters<\/span><span class="c">Show less<\/span><\/summary><div class="disc-body"><code data-text="" class="a">n{300}<\/code><\/div><\/details>/g) ?? []).length, 5);
  // A folded value's cell shows Before and After in two boxes, each with its length (design section 26.6).
  assert.equal((page.html.match(/<td class="c-chg long" data-col="note" data-kind="asked" id="c-\d-3" tabindex="-1">/g) ?? []).length, 5);
  // The flagged value is in its boxes too, shown whole (design section 26.14, craft S14): six Before boxes.
  assert.equal((page.html.match(/<div class="lv lv-old" role="group" aria-label="Before"><div class="lv-h"><span class="sg" aria-hidden="true">−<\/span>Before<span class="len">· 4 characters<\/span><\/div>/g) ?? []).length, 6);
  assert.equal((page.html.match(/<td class="c-chg flag long" data-col="note" data-kind="asked" id="c-\d-3" tabindex="-1">/g) ?? []).length, 1);
  assert.match(page.html, /<div class="lv lv-new" role="group" aria-label="After"><div class="lv-h"><span class="sg" aria-hidden="true">\+<\/span>After<span class="len">· 300 characters<\/span><\/div><div class="lv-t"><span class="vh">note, after: <\/span><code data-text="" class="a">m{200}/);
  assert.equal((page.html.match(/<div class="lv lv-new" role="group" aria-label="After"><div class="lv-h"><span class="sg" aria-hidden="true">\+<\/span>After<span class="len">· 300 characters<\/span><\/div><div class="lv-t"><span class="vh">note, after: <\/span><code class="cut a">/g) ?? []).length, 5);
  assert.doesNotMatch(page.html, /<code class="cut a">m/, 'the flagged value is not folded');
  assert.match(page.html, /<code data-text="" class="a">m{200}<span class="tok" data-u="U\+200B"[^>]*><span class="vh">​<\/span><\/span>m{99}<\/code>/);
  // The patterns list that cut a long side is gone (design section 26.1); its nearest is the one
  // line that says every row makes the same change, which cuts the same way.
  assert.doesNotMatch(page.html, /<div class="same">/, 'these rows do not all make the same change');
  const same = await s.agent.call('propose', { table: 'public.customers', reason: 'Two long notes.', operations: [86, 87].map((id) => ({ key: { id: String(id) }, set: { note: long } })) });
  const samePage = await s.browser.open(same.change_id);
  const line = /<div class="same">([\s\S]*?)<\/div><\/div>/.exec(samePage.html)?.[1] ?? '';
  assert.match(line, /<b>All 2 rows make the same change\.<\/b>/);
  assert.match(line, /<span class="ins"><code>n{120}<span class="ell" aria-hidden="true">…<\/span><\/code><span class="len">300 characters<\/span><\/span>/);
  assert.doesNotMatch(line, /n{121}/, 'no more than 120 characters of a side in the line');
  const sameMarked = await s.agent.call('propose', { table: 'public.customers', reason: 'Two marked notes.', operations: [88, 89].map((id) => ({ key: { id: String(id) }, set: { note: marked } })) });
  const markedLine = /<div class="same">([\s\S]*?)<\/div><\/div>/.exec((await s.browser.open(sameMarked.change_id)).html)?.[1] ?? '';
  assert.match(markedLine, /<span class="ins"><code>m{200}<span class="tok" data-u="U\+200B"[^>]*><span class="vh">​<\/span><\/span>m{99}<\/code><\/span>/, 'a flagged value is whole in the line');
  // The cards view, which folded the same, is gone; on a phone the cards are this table (design section 26.1).
  for (const id of [proposal.change_id, same.change_id, sameMarked.change_id]) await s.browser.decide(id, 'reject', PASSPHRASE);
});

test('rows: with 500 rows every page of rows is reachable from the pager, page 2 holds rows 51 to 100, and a page past the last shows the last (fix round 1, audit M5)', async () => {
  const operations = [];
  for (let id = 1; id <= 500; id++) operations.push({ key: { id: String(id) }, set: { v: 'b' } });
  const big = (await s.agent.call('propose', { table: 'public.big', reason: 'Every row.', operations })).change_id;
  // Follow the pager's own links from the first page until no new page is found.
  const seen = new Set<number>();
  const todo: [number, string][] = [[1, s.browser.path(`/changes/${big}`)]];
  while (todo.length > 0) {
    const [n, path] = todo.pop()!;
    if (seen.has(n)) continue;
    seen.add(n);
    const html = (await s.browser.get(path)).text;
    assert.ok(html.includes(`aria-label="Page ${n}" aria-current="page">${n}</a>`), `page ${n} is the current one`);
    const nav = /<nav class="pager" aria-label="Pages of rows">[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    for (const m of nav.matchAll(/<a class="pg" href="([^"]+)#rowsH" aria-label="Page (\d+)"/g)) todo.push([Number(m[2]), decodeHtml(m[1]!)]);
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 'every page, through the pager with its ellipses');
  const keys = (html: string) => [...rowsTable(html).matchAll(/<th scope="row" class="k[^"]*"[^>]*>(?:<svg[\s\S]*?<\/svg>)?<code data-text="">(\d+)<\/code>/g)].map((m) => Number(m[1]));
  assert.deepEqual(keys((await s.browser.open(big, '?page=2')).html), Array.from({ length: 50 }, (_, i) => 51 + i));
  const past = (await s.browser.open(big, '?page=999')).html;
  assert.match(past, /<span>Rows 451 to 500 of 500<\/span>/);
  assert.match(past, /aria-label="Page 10" aria-current="page">10<\/a>/);
  assert.deepEqual(keys(past), Array.from({ length: 50 }, (_, i) => 451 + i));
  await s.browser.decide(big, 'reject', PASSPHRASE);
});

test('long values stay exact wherever they fold, and rows alike only in their first 120 characters are not one change; column names alike for 28 characters are both whole (fix round 1, audit M6, M7 and M16)', async () => {
  const long = (c: string) => c.repeat(300);
  await s.db.query(`UPDATE customers SET note = '${long('q')}' WHERE id IN (90, 92)`);
  await s.db.query(`UPDATE customers SET note = '${long('r')}' WHERE id = 91`);
  const codes = (html: string) => [...html.matchAll(/<code\b[^>]*>([^<]*)<\/code>/g)].map((m) => decodeHtml(m[1]!));
  // A cell the change leaves (90), the Before box of a folded pair (91), a new row's value and a
  // deleted row's value (92): each is in the page whole, in a code element of its own.
  const update = (await s.agent.call('propose', { table: 'public.customers', reason: 'Long ones.', operations: [{ key: { id: '90' }, set: { plan: 'pro' } }, { key: { id: '91' }, set: { note: 'short' } }] })).change_id;
  const updated = (await s.browser.open(update, '?cols=all')).html;
  assert.ok(codes(updated).includes(long('q')), 'the unchanged long value, whole');
  assert.ok(codes(updated).includes(long('r')), 'the Before box, whole');
  assert.match(updated, /<div class="lv lv-old" role="group" aria-label="Before"><div class="lv-h"><span class="sg" aria-hidden="true">−<\/span>Before<span class="len">· 300 characters<\/span><\/div>/);
  const insert = (await s.agent.call('propose', { table: 'public.customers', reason: 'A long new one.', operations: [{ insert: { id: '600', plan: 'free', note: long('n') } }] })).change_id;
  assert.ok(codes((await s.browser.open(insert)).html).includes(long('n')), 'the new long value, whole');
  const remove = (await s.agent.call('propose', { table: 'public.customers', reason: 'A long old one.', operations: [{ delete: { id: '92' } }] })).change_id;
  assert.ok(codes((await s.browser.open(remove)).html).includes(long('q')), 'the deleted long value, whole');
  // Two rows whose new values differ only after character 120: not "the same change".
  const alike = (await s.agent.call('propose', { table: 'public.customers', reason: 'Alike.', operations: [{ key: { id: '93' }, set: { note: `${'a'.repeat(130)}X` } }, { key: { id: '94' }, set: { note: `${'a'.repeat(130)}Y` } }] })).change_id;
  const alikePage = (await s.browser.open(alike)).html;
  assert.doesNotMatch(alikePage, /<div class="same">/, 'rows alike only in their first 120 characters');
  assert.equal((alikePage.match(/Differs from character 131/g) ?? []).length, 0, 'each row differs from its own before, early');
  // Two column names the same for their first 28 characters: each header holds its whole name,
  // and the stylesheet wraps a header's name, never cuts it (design section 26.14, C9).
  const cols = (await s.agent.call('propose', { table: 'public.longcols', reason: 'Both.', operations: [{ key: { id: '1' }, set: { customer_billing_adjustment_reason_a: 'x2', customer_billing_adjustment_reason_b: 'y2' } }] })).change_id;
  const colsPage = (await s.browser.open(cols)).html;
  for (const name of ['customer_billing_adjustment_reason_a', 'customer_billing_adjustment_reason_b']) {
    assert.ok(colsPage.includes(`data-col="${name}" title="${name}"><span class="th-n"><span class="name">${name}</span></span>`), name);
  }
  assert.ok(colsPage.includes('\n.diff th .th-n{display:block;max-width:28ch;overflow-wrap:anywhere}\n'), 'the name wraps at 28 characters');
  for (const id of [update, insert, remove, alike, cols]) await s.browser.decide(id, 'reject', PASSPHRASE);
});
