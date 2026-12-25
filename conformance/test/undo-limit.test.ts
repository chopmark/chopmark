// Rulings R-UNDO-1 to R-UNDO-3: an undo that the value limit would refuse is not promised.
//
// One change names at most 20,000 values, and the undo of a delete is a change like any other: it
// inserts every column of every deleted row that the database does not compute itself. A delete of
// 500 rows names 500 keys, and its undo 500 times the table's columns. Before this round a delete
// of 500 rows of 41 columns said "Undo puts them back as shown", the receipt offered the undo, and
// propose_undo was then refused: "This change names 20500 values ...".
//
// Wanted: such a change says from the start that Chopmark cannot undo it, and why, with both
// numbers, in propose's answer, in status, on the review page before approval and in the receipt.
// The count is propose_undo's own: a null counts, a generated column does not. At exactly the
// limit the undo is promised and works.
//
//   UNDO-L10-01  500 rows x 41 columns (20,500): said in propose's answer and in status;
//   UNDO-L10-02  the same change's page before approval;
//   UNDO-L10-03  the same change's receipt, status after it, and propose_undo, which agree;
//   UNDO-L10-04  500 x 41 with nulls in most cells: nulls count, so the same;
//   UNDO-L10-05  (control) 500 x 40 (20,000, exactly the limit): promised, and it works end to end;
//   UNDO-L10-06  (control) 500 x 40 and a generated column: it does not count, so promised, and works;
//   UNDO-L10-07  (control) 487 x 41 (19,967): the page's words are as they were, to the letter;
//   UNDO-L10-08  500 x 41 and a generated column: the sentence's number is 20,500, not 21,000;
//   UNDO-L10-09  with maxRows raised: an insert of 1,001 rows whose key is 20 columns the database fills
//                names 1,001 values, and its undo names 20,020 key values: the same is said of it.
//
// MySQL has no such gap: a delete is not possible there, the undo of an insert is not offered, and
// the undo of an update names as many values as the update did. mysql/undo-limit.test.ts shows it.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { decodeHtml } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

/** `columns` text columns besides the key. */
const texts = (columns: number, notNull = true): string => Array.from({ length: columns }, (_, i) => `c${i + 1} text${notNull ? " NOT NULL DEFAULT 'v'" : ''}`).join(', ');
const table = (name: string, columns: number, rows: number, extra = '', notNull = true): string => `
CREATE TABLE ${name} (id integer PRIMARY KEY, ${texts(columns - 1, notNull)}${extra});
INSERT INTO ${name} (id) SELECT g FROM pg_catalog.generate_series(1, ${rows}) g;
`;
const COMPUTED = ', twice integer GENERATED ALWAYS AS (id * 2) STORED';
const SCHEMA = [
  table('over41', 41, 500),
  table('nulls41', 41, 500, '', false),
  table('at40', 40, 500),
  table('at40gen', 40, 500, COMPUTED),
  table('over41gen', 41, 500, COMPUTED),
  table('under41', 41, 487),
].join('');
const TABLES = ['over41', 'nulls41', 'at40', 'at40gen', 'over41gen', 'under41'].map((t) => `public.${t}`);

let s: Scenario;
/** The change of UNDO-L10-01 to 03. */
let over: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: TABLES });
});

after(async () => {
  await s?.stop();
});

const deleteAll = (name: string, rows: number): Promise<any> =>
  s.agent.call('propose', { table: `public.${name}`, reason: 'Clear the rows.', operations: Array.from({ length: rows }, (_, i) => ({ delete: { id: String(i + 1) } })) });

/** A number as a person or a program writes it: 20500 or 20,500. */
const number = (n: number): string => String(n).replace(/(\d)(\d{3})$/, '$1,?$2');

/** One sentence that names both numbers, the undo's and the limit. */
function namesBoth(text: string, values: number): boolean {
  return text.split(/(?<=\.)\s+/).some((x) => new RegExp(`\\b${number(values)}\\b`).test(x) && /\b20,?000\b/.test(x));
}

/** What is wrong with a text that must say the delete cannot be undone, and why. */
function blocked(where: string, text: string, values: number): string[] {
  const out: string[] = [];
  if (!/Chopmark will not be able to undo this delete: /.test(text)) out.push(`${where} does not say that Chopmark will not be able to undo this delete`);
  if (!namesBoth(text, values)) out.push(`${where} has no sentence with both numbers, ${values} and 20,000`);
  return out;
}

const PROMISE = /<div class="fact"><div class="fact-l">If you need them back<\/div><div class="fact-v plain">Undo puts them back as shown: your agent proposes it from (the|this) receipt, and you approve it\. Not once their keys are used again, or after \d+ days?\.<\/div><\/div>/;

/** The visible words of a page, without scripts and styles. */
function words(html: string): string {
  return decodeHtml(html.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
}

/** What is wrong with a page of a delete that cannot be undone. */
function pageBlocked(where: string, html: string, values: number): string[] {
  const out: string[] = [];
  const fact = /<span data-undo="none">([\s\S]*?)<\/span>/.exec(html);
  if (PROMISE.test(html) || /Undo puts them back/.test(html)) out.push(`${where} promises an undo`);
  if (!fact) out.push(`${where} does not say, where it says how the rows come back, that they cannot`);
  else out.push(...blocked(where, words(fact[1]!), values));
  return out;
}

async function approve(id: string): Promise<void> {
  const response = await s.browser.decide(id, 'approve', PASSPHRASE);
  assert.equal(response.status, 303, response.text.slice(0, 300));
  assert.equal((await s.agent.call('status', { change_id: id })).status, 'applied');
}

/** The rows of a table as one digest, in key order. */
async function digest(name: string): Promise<string> {
  const r = await s.db.query(`SELECT count(*) || ' ' || coalesce(md5(string_agg(t::text, E'\\n' ORDER BY id)), '') AS d FROM public.${name} t`);
  return r.rows[0].d;
}

/** A delete whose undo is promised: said nowhere that it cannot be undone, and the undo works. */
async function promisedAndWorks(name: string, rows: number): Promise<void> {
  const was = await digest(name);
  const del = await deleteAll(name, rows);
  assert.doesNotMatch(del.message, /will not be able to undo/);
  assert.ok(!('undo_note' in (await s.browser.changeJson(del.change_id))));
  assert.match((await s.browser.open(del.change_id)).html, PROMISE);
  await approve(del.change_id);
  assert.match((await s.browser.open(del.change_id)).html, PROMISE);
  const undo = await s.agent.call('propose_undo', { change_id: del.change_id, reason: 'Put them back.' });
  await approve(undo.change_id);
  assert.equal(await digest(name), was, 'every row is back as it was');
}

test('UNDO-L10-01: a delete whose undo would name 20,500 values: propose\'s answer and status say that Chopmark cannot undo it, with both numbers', async () => {
  over = await deleteAll('over41', 500);
  const status = await s.agent.call('status', { change_id: over.change_id });
  const view = await s.browser.changeJson(over.change_id);
  assert.deepEqual([...blocked('propose\'s answer', over.message, 20_500), ...(namesBoth(JSON.stringify(status), 20_500) ? [] : ['status does not name both numbers']), ...(namesBoth(String(view.undo_note), 20_500) ? [] : ['the change\'s JSON has no undo_note with both numbers'])], []);
});

test('UNDO-L10-02: the same delete\'s review page says it before approval, and promises no undo', async () => {
  over ??= await deleteAll('over41', 500);
  const page = await s.browser.open(over.change_id);
  const problems = pageBlocked('the review page', page.html, 20_500);
  if (!/<b>Cannot be undone\.<\/b>/.test(page.html)) problems.push('the bar with the buttons does not say "Cannot be undone."');
  assert.deepEqual(problems, []);
});

test('UNDO-L10-03: the same delete\'s receipt and status say it after approval, and propose_undo is refused for the same reason', async () => {
  over ??= await deleteAll('over41', 500);
  await approve(over.change_id);
  const page = await s.browser.open(over.change_id);
  const problems = pageBlocked('the receipt', page.html, 20_500);
  const status = await s.agent.call('status', { change_id: over.change_id });
  if (!namesBoth(JSON.stringify(status), 20_500)) problems.push('status after the apply does not name both numbers');
  const refused = await s.agent.refusal('propose_undo', { change_id: over.change_id, reason: 'Put them back.' });
  if (!namesBoth(refused, 20_500)) problems.push(`propose_undo's refusal does not name both numbers: ${refused.slice(0, 300)}`);
  assert.deepEqual(problems, []);
});

test('UNDO-L10-04: nulls count: 500 rows of 41 columns, 40 of them null, cannot be undone either, and the page says so', async () => {
  const del = await deleteAll('nulls41', 500);
  const problems = [...blocked('propose\'s answer', del.message, 20_500), ...pageBlocked('the review page', (await s.browser.open(del.change_id)).html, 20_500)];
  await approve(del.change_id);
  const refused = await s.agent.refusal('propose_undo', { change_id: del.change_id, reason: 'Put them back.' });
  if (!namesBoth(refused, 20_500)) problems.push(`propose_undo counts something else: ${refused.slice(0, 300)}`);
  assert.deepEqual(problems, []);
});

test('UNDO-L10-05 (control): exactly 20,000 values: the undo is promised, and it puts every row back', async () => {
  await promisedAndWorks('at40', 500);
});

test('UNDO-L10-06 (control): a generated column does not count: 500 rows of 40 columns and a generated one are promised an undo, and it works', async () => {
  await promisedAndWorks('at40gen', 500);
});

test('UNDO-L10-07 (control): under the limit, 19,967 values: the page says what it said before, and no note is added', async () => {
  const del = await deleteAll('under41', 487);
  assert.doesNotMatch(del.message, /undo this delete|20,?000/);
  const page = await s.browser.open(del.change_id);
  assert.match(page.html, PROMISE);
  assert.doesNotMatch(page.html, /Cannot be undone/);
  assert.ok(!('undo_note' in (await s.browser.changeJson(del.change_id))));
});

test('UNDO-L10-08: a generated column is left out of the number too: 20,500, as propose_undo counts, not 21,000', async () => {
  const del = await deleteAll('over41gen', 500);
  const problems = blocked('propose\'s answer', del.message, 20_500);
  if (/\b21,?000\b/.test(del.message)) problems.push('the generated column was counted');
  await approve(del.change_id);
  const refused = await s.agent.refusal('propose_undo', { change_id: del.change_id, reason: 'Put them back.' });
  if (!namesBoth(refused, 20_500)) problems.push(`propose_undo counts something else: ${refused.slice(0, 300)}`);
  assert.deepEqual(problems, []);
});

test('UNDO-L10-09: with maxRows raised, an insert whose undo would name 20,020 key values says so in propose\'s answer, in status, on the page and in the receipt, and propose_undo is refused for the same reason', async () => {
  const keys = Array.from({ length: 20 }, (_, i) => `k${i + 1}`);
  const wide = await startScenario({
    schema: `CREATE TABLE keyed (${keys.map((k) => `${k} uuid DEFAULT gen_random_uuid()`).join(', ')}, v text NOT NULL, PRIMARY KEY (${keys.join(', ')}));`,
    tables: ['public.keyed'],
    serveEnv: { CHOPMARK_LIMIT_MAX_ROWS: '1001' },
  });
  try {
    const propose = (rows: number): Promise<any> => wide.agent.call('propose', { table: 'public.keyed', reason: 'Add the rows.', operations: Array.from({ length: rows }, () => ({ insert: { v: 'x' } })) });
    const problems: string[] = [];
    const says = (where: string, text: string): void => {
      if (!/Chopmark will not be able to undo this insert: /.test(text) || !namesBoth(text, 20_020)) problems.push(`${where} does not say that this insert cannot be undone, with both numbers`);
    };
    const insert = await propose(1_001);
    says('propose\'s answer', insert.message);
    says('status', JSON.stringify(await wide.agent.call('status', { change_id: insert.change_id })));
    const before = await wide.browser.open(insert.change_id);
    says('the review page', words(before.html));
    if (!/<b>Cannot be undone\.<\/b>/.test(before.html)) problems.push('the bar with the buttons does not say "Cannot be undone."');
    assert.equal((await wide.browser.decide(insert.change_id, 'approve', PASSPHRASE)).status, 303);
    says('status after the apply', JSON.stringify(await wide.agent.call('status', { change_id: insert.change_id })));
    const receipt = await wide.browser.open(insert.change_id);
    says('the receipt', words(receipt.html));
    if (/To reverse this/.test(receipt.html)) problems.push('the receipt offers the undo');
    const refused = await wide.agent.refusal('propose_undo', { change_id: insert.change_id, reason: 'Take them out.' });
    if (!namesBoth(refused, 20_020)) problems.push(`propose_undo's refusal does not name both numbers: ${refused.slice(0, 300)}`);
    // One row fewer: 20,000, the limit. Promised, as before.
    const fits = await propose(1_000);
    if (/not be able to undo/.test(fits.message)) problems.push('an insert whose undo names exactly 20,000 values is said not to be undoable');
    assert.deepEqual(problems, []);
  } finally {
    await wide.stop();
  }
});
