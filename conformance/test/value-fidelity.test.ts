// Design section 24.12: after an outside review of slice 1. Every value is shown as
// Postgres's own text: white space inside a value (two spaces, a line break) is kept on
// the page in every view, a carriage return stays one, and what the flags say about a
// value covers both its sides. A flag on a primary-key value links to a target that exists.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text);
INSERT INTO notes SELECT g, 'a b' FROM generate_series(1, 9) g;
CREATE TABLE tags (code text PRIMARY KEY, label text);
INSERT INTO tags VALUES ('pro' || chr(8203), 'hidden'), ('plain', 'shown');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes', 'public.tags'] });
});

after(async () => {
  await s?.stop();
});

/** The texts of the code elements of a page, as a browser reads them (tags inside removed). */
function codeTexts(html: string): string[] {
  return [...html.matchAll(/<code\b[^>]*>((?:[^<]|<span class="tok"[^>]*><span class="vh">[^<]*<\/span><\/span>)*)<\/code>/g)].map((m) => decodeHtml(m[1]!.replace(/<[^>]*>/g, '')));
}

/** The stylesheet of a page. */
function stylesheet(html: string): string {
  return /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
}

test('white space inside a value is kept: two spaces and a line break are shown as they are, in cards and in the table', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.notes',
    reason: 'Spaces and a line break.',
    operations: [
      { key: { id: '1' }, set: { body: 'a  b' } },
      { key: { id: '2' }, set: { body: 'a\nb' } },
    ],
  });
  for (const view of ['?view=cards', '?view=table']) {
    const page = await s.browser.open(proposal.change_id, view);
    const texts = codeTexts(page.html);
    assert.ok(texts.includes('a  b'), `${view}: the two spaces are in the markup`);
    assert.ok(texts.includes('a\nb'), `${view}: the line break is in the markup`);
    // Every code element keeps its white space, whatever view or width (design section 24.12).
    const css = stylesheet(page.html);
    assert.match(css, /(^|\}|\n)code,\.v,\.name\{white-space:pre-wrap;overflow-wrap:anywhere\}/);
  }
  // In the table, a value with a line break stacks: before on one line, after on the next.
  const table = await s.browser.open(proposal.change_id, '?view=table');
  assert.match(table.html, /<td class="cell stk pstk" data-col="body" data-kind="asked" id="c-1-1"/);
});

test('a hidden character on the before side is listed in Look at these first, as the cell says', async () => {
  await s.db.query(`UPDATE notes SET body = 'pro' || chr(8203) WHERE id = 3`);
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Clean it.', operations: [{ key: { id: '3' }, set: { body: 'pro' } }] });
  const page = await s.browser.open(proposal.change_id);
  assert.doesNotMatch(page.html, /Nothing on this change is flagged/);
  const look = /<ol class="look">([\s\S]*?)<\/ol>/.exec(page.html)?.[1] ?? '';
  assert.match(look, /<li data-flag="unseen">/);
  assert.match(decodeHtml(look.replace(/<[^>]*>/g, '')), /The text before holds a character that does not show \(U\+200B\)\./);
  // The cell says the same, once.
  assert.equal((page.html.match(/data-unseen="U\+200B"/g) ?? []).length, 1);
});

test('a flag on a primary-key value of a deleted or inserted row links to a target that exists, in the table and in the cards', async () => {
  const del = await s.agent.call('propose', { table: 'public.tags', reason: 'Remove it.', operations: [{ delete: { code: 'pro​' } }] });
  for (const view of ['', '?view=cards']) {
    const page = await s.browser.open(del.change_id, view);
    const look = /<ol class="look">([\s\S]*?)<\/ol>/.exec(page.html)?.[1] ?? '';
    const hrefs = [...look.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]!).filter((h) => h.startsWith('c-'));
    assert.ok(hrefs.length > 0, `${view}: the key's flag is listed`);
    for (const id of hrefs) {
      const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${id}"[^>]*>`).exec(page.html)?.[0];
      assert.ok(tag, `${view}: no element with id ${id}`);
      assert.match(tag, /tabindex="-1"/);
    }
  }
});

test('a carriage return inside a value stays one: it is written as a character reference, so the parser keeps it', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'A carriage return.', operations: [{ key: { id: '4' }, set: { body: 'a\rb' } }] });
  for (const view of ['?view=cards', '?view=table']) {
    const page = await s.browser.open(proposal.change_id, view);
    assert.ok(!page.html.includes('\r'), `${view}: no literal carriage return in the markup`);
    assert.ok(codeTexts(page.html).includes('a\rb'), `${view}: the value's text is exact`);
  }
  const json = await s.browser.changeJson(proposal.change_id);
  assert.equal(json.rows[0].changed[0].after, 'a\rb');
});
