// Design section 23: inserts. The previewed row is the row that is stored (D3): apply
// runs no default again, but inserts every column that is not generated with the
// reviewed text, a sequence's number and a preview's time included, and compares
// every cell after. Which defaults may run in a preview (A1, A2), sequences (A3), keys
// out of reach (A4, A6), deferred constraints and row counts (A5), generated and
// identity columns (A8), and the review page (D8, A9).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, changeFiles, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (
  id serial PRIMARY KEY,
  body text NOT NULL,
  code char(4),
  tags char(3)[],
  words text[],
  amount numeric(10,2) DEFAULT 1.5,
  state text DEFAULT 'new',
  ref uuid DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  body_length integer GENERATED ALWAYS AS (length(body)) STORED
);
CREATE TABLE things (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, label text);
CREATE TABLE plain (id integer PRIMARY KEY, v text);
INSERT INTO plain VALUES (1, 'a');
CREATE TABLE secrets (code text PRIMARY KEY);
INSERT INTO secrets VALUES ('known');
CREATE TABLE links (id integer PRIMARY KEY, secret_code text REFERENCES secrets (code), plain_id integer REFERENCES plain (id), note text);
CREATE TABLE links_default (id integer PRIMARY KEY, secret_code text DEFAULT 'known' REFERENCES secrets (code));
CREATE TABLE deferred_kids (id integer PRIMARY KEY, plain_id integer REFERENCES plain (id) DEFERRABLE INITIALLY DEFERRED);
CREATE TABLE tree (id integer PRIMARY KEY, up integer REFERENCES tree (id), v text);
INSERT INTO tree VALUES (1, NULL, 'root');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.notes', 'public.things', 'public.plain', 'public.links', 'public.links_default', 'public.deferred_kids', 'public.tree'],
  });
});

after(async () => {
  await s?.stop();
});

/** The detail pane, which must be on the page. */
function pane(html: string): string {
  const at = html.indexOf('<section class="detail-pane"');
  assert.ok(at >= 0, 'no detail pane');
  return html.slice(at);
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('insert: the previewed row is the row stored, sequence number, defaults and the preview time included', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.notes',
    reason: 'Add a note.',
    operations: [{ insert: { body: 'hello', code: 'ab', tags: '{a,bc,NULL,"x y"}', words: '{"","NULL","\\"q\\"","a,b"}', amount: '2.005' } }],
  });
  assert.equal(proposal.action, 'insert');
  assert.match(proposal.message, /took numbers from the table's own sequence/);
  assert.equal(proposal.rows.length, 1);
  const cells: Record<string, any> = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
  assert.ok(!('before' in cells.body), 'a new row has no before');
  assert.equal(cells.body.kind, 'asked');
  assert.equal(cells.amount.kind, 'asked-differs');
  assert.equal(cells.amount.after, '2.01');
  assert.equal(cells.code.after, 'ab  ', 'char(n) keeps its padding');
  assert.equal(cells.id.kind, 'database');
  assert.equal(cells.id.filled, 'sequence');
  assert.equal(cells.created_at.filled, 'time');
  assert.equal(cells.ref.filled, 'uuid');
  assert.equal(cells.state.filled, 'default');
  assert.equal(cells.body_length.filled, 'generated');
  assert.equal(cells.body_length.after, '5');
  // Nothing was written by the preview, though the sequence moved on.
  assert.equal((await rowsAsText(s.db, 'notes')).length, 0);
  // The review page states the action first, shows a new row, and names the count on the button.
  // Design section 26.6: the title is the pane's h2, Chopmark's summary follows; the new row is
  // marked and headed by its key, which the sequence gave.
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="insert">Insert 1 row into <span class="mono"><span class="name">public\.<wbr>notes<\/span><\/span><\/h2><p class="d-sub">Adds 1 new row\. Nothing else changes\.<\/p>/);
  assert.match(page.html, /<tr class="r-ins" id="row-0"><td class="g"><span aria-hidden="true">\+<\/span><span class="vh">new row 1<\/span><\/td><th scope="row" class="k r" data-col="id" id="c-0-0" tabindex="-1"><svg [^>]*>[\s\S]*?<\/svg><code data-text="">\d+<\/code> <span class="pv">from sequence<\/span><\/th>/);
  // The time the database set is flagged in its cell and listed with the flagged values.
  assert.match(page.html, /<td class="flag" data-col="created_at" data-kind="database" id="c-0-8" tabindex="-1">/);
  assert.match(page.html, /<div class="flag-row" data-flag="time">[\s\S]*?data-filled="time">Not asked: the database set it when the change was proposed\. Approving stores this same text, not the time of approval\.<\/span>[\s\S]*?href="#c-0-8" data-act="show">/);
  // What the database fills is said in the column's header and in the facts.
  assert.match(page.html, /<th scope="col" class="k r" id="h-0" tabindex="-1" data-col="id" title="id"><span class="th-n"><svg [^>]*>[\s\S]*?<\/svg><span class="name">id<\/span><\/span><span class="ty">integer · from sequence<\/span><\/th>/);
  assert.match(page.html, /<div class="fact-l">Filled in by the database<\/div><div class="fact-v chips"><span class="chip col still"><span class="ct"><span class="name">id<\/span><\/span><span class="n">from sequence<\/span><\/span>/);
  assert.match(page.html, /data-sequence="true"/);
  assert.match(page.html, /data-act="approve" data-keys="A">Approve 1 row </);
  assert.match((await s.browser.open(proposal.change_id, '?decide=approve')).html, /<button type="submit" class="btn lg primary">Write 1 row <kbd aria-hidden="true">↵<\/kbd><\/button>/);
  // A new row has no before side (the stylesheet, which names those classes, aside). The pane
  // must be found and hold the new row, or the check proves nothing (fix round 1, audit E18).
  assert.match(pane(page.html), /<tr class="r-ins" id="row-0">/);
  assert.doesNotMatch(pane(page.html), /class="del"|dv-old|lv-old/);
  // Approved a moment later, the stored row is byte for byte the reviewed one.
  await new Promise((r) => setTimeout(r, 30));
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  const stored = (await rowsAsText(s.db, 'notes'))[0]!;
  for (const c of proposal.rows[0].cells) assert.equal(stored[c.column], c.after, `column ${c.column}`);
});

test('insert: the agent cannot give a serial or an identity column; left out, the database fills it', async () => {
  const serial = await s.agent.refusal('propose', { table: 'public.notes', reason: 'Pick an id.', operations: [{ insert: { id: '999', body: 'x' } }] });
  assert.match(serial, /Operation 1: column "id" cannot be given: it takes numbers from a sequence \(its default calls nextval of "public"\."notes_id_seq"\)/);
  const identity = await s.agent.refusal('propose', { table: 'public.things', reason: 'Pick an id.', operations: [{ insert: { id: '5', label: 'x' } }] });
  assert.match(identity, /column "id" cannot be given: it takes numbers from a sequence \(it is an identity column/);
  const proposal = await s.agent.call('propose', { table: 'public.things', reason: 'Add two.', operations: [{ insert: { label: 'one' } }, { insert: { label: 'two' } }] });
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(
    (await rowsAsText(s.db, 'things')).map((r) => r.label),
    ['one', 'two'],
  );
});

test('insert: a column of a key to a table the agent was not given must be null; one with a default must be given as null (A4)', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.links', reason: 'Probe.', operations: [{ insert: { id: '1', secret_code: 'known' } }] });
  assert.match(said, /Operation 1: column "secret_code" must be null in an inserted row: it is part of the foreign key "links_secret_code_fkey", which points to public\.secrets, a table the agent was not given/);
  assert.doesNotMatch(said, /violates/);
  const left = await s.agent.refusal('propose', { table: 'public.links_default', reason: 'Probe.', operations: [{ insert: { id: '1' } }] });
  assert.match(left, /column "secret_code" must be given as null: it is part of the foreign key "links_default_secret_code_fkey"/);
  const ok = await s.agent.call('propose', { table: 'public.links', reason: 'A link to a chosen row.', operations: [{ insert: { id: '1', secret_code: null, plain_id: '1', note: 'x' } }] });
  assert.equal((await approve(ok.change_id)).status, 'applied');
  const described = await s.agent.call('describe', {});
  const links = described.tables.find((t: any) => t.table === 'public.links');
  assert.match(links.columns.find((c: any) => c.name === 'secret_code').insert, /must be null in an inserted row/);
  assert.equal(links.actions.insert.possible, true);
});

test('insert: a key to a chosen table is checked in the preview, a deferred one too (A5)', async () => {
  const missing = await s.agent.refusal('propose', { table: 'public.links', reason: 'A missing parent.', operations: [{ insert: { id: '2', plain_id: '77' } }] });
  assert.match(missing, /The database refused the change in the preview: .*violates foreign key constraint "links_plain_id_fkey"/);
  const deferred = await s.agent.refusal('propose', { table: 'public.deferred_kids', reason: 'A missing parent.', operations: [{ insert: { id: '1', plain_id: '77' } }] });
  assert.match(deferred, /The database refused the change in the preview: .*violates foreign key constraint "deferred_kids_plain_id_fkey"/);
});

test('insert: a parent and its child in one change are inserted in the order given', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.tree',
    reason: 'Add a branch.',
    operations: [{ insert: { id: '2', up: '1', v: 'branch' } }, { insert: { id: '3', up: '2', v: 'leaf' } }],
  });
  assert.deepEqual(
    proposal.rows.map((r: any) => r.key.id),
    ['2', '3'],
  );
  assert.equal((await approve(proposal.change_id)).status, 'applied');
});

test('insert: a row with a reviewed key inserted by another session before the apply makes the change stale', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.plain', reason: 'Add one.', operations: [{ insert: { id: '50', v: 'mine' } }] });
  await s.db.query("INSERT INTO plain VALUES (50, 'theirs')");
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /A row with primary key \["50"\] exists already/);
  assert.equal((await rowsAsText(s.db, 'plain')).find((r) => r.id === '50')!.v, 'theirs');
});

test('insert: a sequence moved back behind a reviewed number makes the change stale (A3)', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Add a note.', operations: [{ insert: { body: 'later' } }] });
  const id = proposal.rows[0].key.id;
  await s.db.query("SELECT setval('notes_id_seq', 1, false)");
  try {
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, new RegExp(`The sequence "public"\\."notes_id_seq" of column "id" does not stand at or past "${id}"`));
    assert.ok(!(await rowsAsText(s.db, 'notes')).some((r) => r.id === id));
  } finally {
    await s.db.query("SELECT setval('notes_id_seq', (SELECT max(id) FROM notes) + 100)");
  }
});

test('insert: the record keeps the action, and an inserted row has no before image', () => {
  const record = changeFiles(s.dataDir).find((c) => c.action === 'insert' && c.table.name === 'notes');
  assert.ok(record);
  assert.ok(!('before' in record.rows[0]), 'no before image');
  assert.ok(record.rows[0].filled.created_at === 'time');
  assert.ok('insert' in record.operations[0]);
});

test('insert: one action per change; a mix is refused before anything runs', async () => {
  const said = await s.agent.refusal('propose', {
    table: 'public.plain',
    reason: 'Mixed.',
    operations: [{ key: { id: '1' }, set: { v: 'b' } }, { insert: { id: '60', v: 'x' } }],
  });
  assert.equal(said, 'Every operation of one change must be the same action: operation 1 is an update and operation 2 is an insert. Propose them as separate changes.');
  const both = await s.agent.refusal('propose', { table: 'public.plain', reason: 'Both.', operations: [{ insert: { id: '61' }, delete: { id: '1' } }] });
  assert.match(both, /Operation 1 mixes the forms of an update, an insert and a delete/);
});

test('update: a column the database changes (a generated one) is flagged in its cell and listed with the flagged values, never shown as an ordinary change (fix round 1, audit E2)', async () => {
  await s.db.query("INSERT INTO notes (id, body) VALUES (900, 'abc')");
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'A longer body.', operations: [{ key: { id: '900' }, set: { body: 'abcdefgh' } }] });
  const page = await s.browser.open(proposal.change_id);
  // body_length is the tenth column; it goes from 3 to 8, which nobody asked for.
  const cell = /<td class="c-chg flag[^"]*" data-col="body_length" data-kind="database" id="c-0-9" tabindex="-1">([\s\S]*?)<\/td>/.exec(page.html)?.[1];
  assert.ok(cell, 'the cell is marked as changed by the database and flagged');
  assert.match(cell, /<code data-text="" class="b">3<\/code>[\s\S]*<code data-text="" class="a">8<\/code>/);
  const row = /<div class="flag-row" data-flag="database">([\s\S]*?)<\/div>/.exec(page.html)?.[1];
  assert.ok(row, 'listed with the flagged values');
  assert.match(row, /<span class="f-where">Row 1 · [\s\S]*?<span class="name">body_length<\/span>[\s\S]*?<\/span><span class="f-what"><b>Changed by the database\.<\/b> <span class="note flag" data-database="true">Not asked: changed by the database\.<\/span><\/span><a class="f-go link hit" href="#c-0-9"/);
  assert.match(page.html, /<dt>Changed by the database<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(page.html, /No hidden characters or look-alike letters/);
  // "Changed columns only", on by default for this wide table, never hides it.
  const header = /<th scope="col"[^>]*data-col="body_length"[^>]*>/.exec(page.html)?.[0];
  assert.ok(header && !/\bqc\b/.test(header), header);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'pending');
  assert.equal((await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE)).status, 303);
});
