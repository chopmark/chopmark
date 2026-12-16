// Design section 22.7: characters that do not show, and mixed scripts, on the
// review page. What does not show comes from Unicode's own data (tables made by
// tools/unicode-tables.py). A word that mixes Latin with Cyrillic or Greek letters
// is flagged too. A word wholly in another alphabet is not.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, a text, b text, c text, d text);
INSERT INTO notes VALUES (1, 'x', 'x', 'x', 'x');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'] });
});

after(async () => {
  await s?.stop();
});

/**
 * The flags that follow the cell holding exactly this text, as [kind, value]. Since design
 * section 24 the value holds the token for what cannot be seen (with the characters
 * themselves inside it), a flagged cell has the word Flagged before its notes, and a code
 * point named in a note is the token too.
 */
function flagsAfter(html: string, text: string): string[][] {
  const flags: string[][] = [];
  const pattern = /<code data-text="">((?:[^<]|<span class="tok"[^>]*><span class="vh">[^<]*<\/span><\/span>)*)<\/code>(?:<span class="fw">Flagged<\/span>)?((?:<span class="note flag" data-(?:unseen|mixed)="[^"]*">(?:[^<]|<span class="tok">[^<]*<\/span>)*<\/span>)*)/g;
  for (const m of html.matchAll(pattern)) {
    if (decodeHtml(m[1]!.replace(/<[^>]*>/g, '')) !== text) continue;
    for (const f of m[2]!.matchAll(/data-(unseen|mixed)="([^"]*)">([^<]*)</g)) flags.push([f[1]!, f[2]!, f[3]!]);
  }
  return flags;
}

test('page flags: blank and unassigned format characters are named; a word mixing Latin and Cyrillic is flagged; a Cyrillic word is not', async () => {
  const values = {
    a: 'blank⠀here￰',
    b: 'pаypal',
    c: 'привет мир',
    d: 'Αdmin',
  };
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Values a person must look at closely.', operations: [{ key: { id: '1' }, set: values }] });
  const { html } = await s.browser.open(proposal.change_id);
  const a = flagsAfter(html, values.a);
  assert.ok(a.length > 0, 'no flag after the blank characters');
  assert.deepEqual(a[0]!.slice(0, 2), ['unseen', 'U+2800 U+FFF0']);
  assert.match(a[0]![2]!, /do not show/);
  const b = flagsAfter(html, values.b);
  assert.ok(b.length > 0, 'no flag after the mixed word');
  assert.deepEqual(b[0]!.slice(0, 2), ['mixed', 'U+0430']);
  assert.match(b[0]![2]!, /mixes letters from two alphabets/);
  assert.deepEqual(flagsAfter(html, values.c), []);
  assert.deepEqual(flagsAfter(html, values.d)[0]!.slice(0, 2), ['mixed', 'U+0391']);
});
