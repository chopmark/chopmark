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
 * The flags of the cell whose new value is exactly this text, as [kind, value, words]. The
 * value holds the token for what cannot be seen (with the characters themselves inside it),
 * and a letter from another alphabet is drawn as itself in the same dashed mark (`tokg`).
 * Since design section 26.6 the cell is marked `flag` and its notes are in the flagged
 * values, each a link to the cell; a code point named in a note is the token too, kept with
 * its brackets (`nw`).
 */
function flagsAfter(html: string, text: string): string[][] {
  const flags: string[][] = [];
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  for (const td of html.matchAll(/<td class="c-chg([^"]*)" data-col="[^"]*" data-kind="[^"]*" id="(c-\d+-\d+)" tabindex="-1">([\s\S]*?)<\/td>/g)) {
    const after = /<span class="ins"><code data-text="" class="a">([\s\S]*?)<\/code><\/span>/.exec(td[3]!)?.[1];
    if (after === undefined || decodeHtml(after.replace(/<[^>]*>/g, '')) !== text) continue;
    for (const row of panel.matchAll(/<div class="flag-row" data-flag="[^"]+">([\s\S]*?)<\/div>/g)) {
      if (!row[1]!.includes(`href="#${td[2]}" data-act="show">Show in table</a>`)) continue;
      assert.match(td[1]!, /\bflag\b/, `the cell ${td[2]} is marked flag`);
      const note = /<span class="note flag" data-(unseen|mixed)="([^"]*)">([\s\S]*)<\/span><\/span><a class="f-go/.exec(row[1]!);
      if (note) flags.push([note[1]!, note[2]!, decodeHtml(note[3]!.replace(/<[^>]*>/g, ''))]);
    }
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
  // The notes are in the flagged values, each a link to its cell (design section 26.6).
  const { html } = await s.browser.open(proposal.change_id);
  const a = flagsAfter(html, values.a);
  assert.ok(a.length > 0, 'no flag after the blank characters');
  assert.deepEqual(a[0]!.slice(0, 2), ['unseen', 'U+2800 U+FFF0']);
  assert.match(a[0]![2]!, /do not show/);
  const b = flagsAfter(html, values.b);
  assert.ok(b.length > 0, 'no flag after the mixed word');
  assert.deepEqual(b[0]!.slice(0, 2), ['mixed', 'U+0430']);
  // No bracket or comma around a chip (design section 26.14, craft S6).
  assert.equal(b[0]![2]!, `${values.b} mixes Latin and Cyrillic letters: the \u0430 is the Cyrillic letter U+0430.`);
  // The Cyrillic word is not flagged: its cell is there, as itself, and the flagged values hold
  // the other three only (fix round 1, audit E23: an empty list proved nothing alone).
  assert.match(html, /<td class="c-chg" data-col="c" data-kind="asked" id="c-0-3" tabindex="-1">[\s\S]*?<span class="ins"><code data-text="" class="a">привет мир<\/code><\/span>/);
  assert.deepEqual(flagsAfter(html, values.c), []);
  const panel = /<section class="flags" aria-labelledby="flH">([\s\S]*?)<\/section>/.exec(html)?.[1] ?? '';
  assert.deepEqual([...panel.matchAll(/href="#(c-\d+-\d+)" data-act="show">/g)].map((m) => m[1]), ['c-0-1', 'c-0-2', 'c-0-4']);
  assert.deepEqual(flagsAfter(html, values.d)[0]!.slice(0, 2), ['mixed', 'U+0391']);
});
