// Design section 23.15: after two outside reviews of the code of release 0.3.0. Each
// test of R1 to R5 was written first and failed on the build the reviews read.
//   R1  A default that is built in and immutable can still run code that is not, through
//       an intermediate type (a range's subtype comparison, here): every type in the
//       default must be built in, or the column's own.
//   R2  A sequence that fails the isolation rule is not read for an undo, and init
//       grants nothing on it: its position would tell about activity outside the
//       chosen tables.
//   R3  A sequence that caches more than one number per session is not trusted for a
//       number Chopmark did not draw itself (an undo of a delete).
//   R4  An undo of a delete inserts the rows in one statement: a parent whose key sorts
//       after its child's comes back too. Every insert's apply is one statement.
//   R5  An undo of a delete finds its rows by the deleted keys, a generated key included.
// And the rest of the round: R6 (what a trigger's condition calls counts only for its
// events), R7 (describe's insert notes), R9 (casts to a time type around a time default),
// R10 (a delete says before approval when Chopmark could not undo it), R11 (an identity
// added after init says to run init --replace).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SUPERUSER = `
CREATE SEQUENCE public.probe_seq;
GRANT USAGE, SELECT ON SEQUENCE public.probe_seq TO PUBLIC;
CREATE FUNCTION public.user_cmp(a int4, b int4) RETURNS int4 LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN btint4cmp(a, b); END $$;
CREATE OPERATOR CLASS public.user_int4_ops FOR TYPE int4 USING btree AS
  OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 public.user_cmp(int4, int4);
CREATE TYPE public.user_range AS RANGE (subtype = int4, subtype_opclass = public.user_int4_ops);
`;

const SCHEMA = `
CREATE TABLE ranged (id integer PRIMARY KEY, same boolean DEFAULT ('[1,2)'::public.user_range = '[1,3)'::public.user_range));
CREATE SEQUENCE shared_seq;
CREATE TABLE shared_a (id bigint PRIMARY KEY DEFAULT nextval('shared_seq'), v text);
ALTER SEQUENCE shared_seq OWNED BY shared_a.id;
CREATE TABLE shared_b (id bigint PRIMARY KEY DEFAULT nextval('shared_seq'));
INSERT INTO shared_a VALUES (5, 'by hand'), (6, 'by hand too');
CREATE SEQUENCE cached_seq CACHE 10;
CREATE TABLE cached (id bigint PRIMARY KEY DEFAULT nextval('cached_seq'), v text);
ALTER SEQUENCE cached_seq OWNED BY cached.id;
CREATE TABLE nodes (id integer PRIMARY KEY, parent_id integer REFERENCES nodes (id), v text);
INSERT INTO nodes VALUES (10, NULL, 'parent'), (2, 10, 'child'), (1, NULL, 'parent two'), (3, 1, 'child two');
CREATE TABLE items (a integer NOT NULL, b integer NOT NULL, id integer GENERATED ALWAYS AS (a + b) STORED PRIMARY KEY);
INSERT INTO items (a, b) VALUES (2, 3);
CREATE FUNCTION public.accept_condition() RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true';
CREATE FUNCTION public.keep_row() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
CREATE TABLE events (id integer PRIMARY KEY, v text);
INSERT INTO events VALUES (1, 'a');
CREATE TRIGGER update_only BEFORE UPDATE ON events FOR EACH ROW WHEN (public.accept_condition()) EXECUTE FUNCTION public.keep_row();
CREATE TABLE hidden (id integer PRIMARY KEY);
CREATE TABLE serial_key (id integer PRIMARY KEY, hidden_id serial REFERENCES hidden (id));
CREATE TABLE stamps (id integer PRIMARY KEY, a timestamp DEFAULT now(), b timestamp DEFAULT CURRENT_TIMESTAMP, c date DEFAULT now(), d timestamptz(0) DEFAULT now(), e timestamp(3) DEFAULT now());
CREATE TABLE stamps_refused (id integer PRIMARY KEY, as_text text DEFAULT now(), truncated date DEFAULT date_trunc('day', now()));
CREATE TABLE secret_codes (code text PRIMARY KEY);
INSERT INTO secret_codes VALUES ('x');
CREATE TABLE refs (id integer PRIMARY KEY, code text REFERENCES secret_codes (code));
INSERT INTO refs VALUES (1, 'x'), (2, NULL);
CREATE TABLE late_ident (id integer PRIMARY KEY, n integer NOT NULL, v text);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: [
      'public.ranged', 'public.shared_a', 'public.cached', 'public.nodes', 'public.items', 'public.events', 'public.serial_key', 'public.stamps',
      'public.stamps_refused', 'public.refs', 'public.late_ident',
    ],
  });
});

after(async () => {
  await s?.stop();
});

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

async function probe(): Promise<string> {
  return (await s.db.query('SELECT last_value::text || \'/\' || is_called::text AS v FROM public.probe_seq')).rows[0].v;
}

async function deleted(table: string, keys: string[]): Promise<string> {
  const proposal = await s.agent.call('propose', { table, reason: 'Remove.', operations: keys.map((id) => ({ delete: { id } })) });
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  return proposal.change_id;
}

test('R1: a default that reaches a user comparison through a range type never runs; the agent must give the column', async () => {
  const before = await probe();
  const { isError, text: said } = await s.agent.raw('propose', { table: 'public.ranged', reason: 'Add.', operations: [{ insert: { id: '1' } }] });
  assert.equal(await probe(), before, `public.user_cmp() ran in the preview, which answered: ${said.slice(0, 200)}`);
  assert.ok(isError, said);
  assert.match(said, /Operation 1: column "same" cannot be left to the database: its default holds a value of the type public\.user_range, which is not built into Postgres/);
  assert.equal(await probe(), before, 'public.user_cmp() ran in the preview');
  const given = await s.agent.call('propose', { table: 'public.ranged', reason: 'Add.', operations: [{ insert: { id: '1', same: 'f' } }] });
  assert.equal(given.status, 'pending');
  assert.equal(await probe(), before, 'public.user_cmp() ran');
});

test('R2: init grants nothing on a sequence another default shares, and an undo never reads where it stands', async () => {
  const grant = await s.db.query("SELECT has_sequence_privilege('chopmark_writer', 'shared_seq', 'SELECT')::text AS g");
  assert.equal(grant.rows[0].g, 'false', 'init granted SELECT on a shared sequence');
  const config = JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
  assert.deepEqual(config.tables.find((t: any) => t.name === 'shared_a').sequences ?? [], []);
  const id = await deleted('public.shared_a', ['5']);
  // Another table's default draws from the sequence; where it stands must not matter.
  await s.db.query("SELECT setval('shared_seq', 100)");
  const said = await s.agent.refusal('propose_undo', { change_id: id, reason: 'Put it back.' });
  assert.match(said, /Operation 1: column "id" cannot be given back: its sequence "public"\."shared_seq" is used by another default in the database/);
});

test('R3: a number Chopmark did not draw is not given back to a sequence that caches more than one number', async () => {
  // Another session draws one number: it now holds 2 to 10 in its cache, and the
  // sequence's last value says 10.
  await s.db.query("SELECT nextval('cached_seq')");
  await s.db.query("INSERT INTO cached VALUES (5, 'by hand')");
  const id = await deleted('public.cached', ['5']);
  const said = await s.agent.refusal('propose_undo', { change_id: id, reason: 'Put it back.' });
  assert.match(said, /Operation 1: column "id" cannot be given back: its sequence "public"\."cached_seq" caches 10 numbers at a time/);
  // An insert's own number is drawn by Chopmark's preview: not affected.
  const add = await s.agent.call('propose', { table: 'public.cached', reason: 'Add.', operations: [{ insert: { v: 'new' } }] });
  assert.equal((await approve(add.change_id)).status, 'applied');
});

test('R4: an undo of a delete brings back a parent whose key sorts after its child, in one statement', async () => {
  const id = await deleted('public.nodes', ['2', '10']);
  const undo = await s.agent.call('propose_undo', { change_id: id, reason: 'Put them back.' });
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'nodes')).map((r) => `${r.id}:${r.parent_id ?? ''}`),
    ['1:', '2:10', '3:1', '10:'],
  );
});

test('R4: a parent whose key sorts first comes back too (control)', async () => {
  const id = await deleted('public.nodes', ['1', '3']);
  const undo = await s.agent.call('propose_undo', { change_id: id, reason: 'Put them back.' });
  assert.equal((await approve(undo.change_id)).status, 'applied');
  const back = (await rowsAsText(s.db, 'nodes')).map((r) => r.id);
  assert.ok(back.includes('1') && back.includes('3'), JSON.stringify(back));
});

test('R4: an agent\'s insert of a parent and then a child with a smaller key is applied in one statement', async () => {
  const add = await s.agent.call('propose', {
    table: 'public.nodes',
    reason: 'Add a parent and its child.',
    operations: [{ insert: { id: '20', parent_id: null, v: 'parent three' } }, { insert: { id: '15', parent_id: '20', v: 'child three' } }],
  });
  assert.equal((await approve(add.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'nodes')).find((r) => r.id === '15')!.parent_id, '20');
});

test('R5: an undo of a delete finds its row by the deleted key, a generated key included', async () => {
  const id = await deleted('public.items', ['5']);
  const undo = await s.agent.call('propose_undo', { change_id: id, reason: 'Put it back.' });
  assert.deepEqual(undo.rows.map((r: any) => r.key.id), ['5']);
  assert.equal((await approve(undo.change_id)).status, 'applied');
  assert.deepEqual(await rowsAsText(s.db, 'items'), [{ a: '2', b: '3', id: '5' }]);
});

function described(all: any, table: string): any {
  return all.tables.find((t: any) => t.table === table);
}

test('R6: what an update trigger\'s condition calls stops updates only; inserts and deletes go through', async () => {
  const events = described(await s.agent.call('describe', {}), 'public.events');
  assert.equal(events.actions.update.possible, false);
  assert.ok(events.actions.update.reasons.some((r: string) => /the condition of trigger update_only runs public\.accept_condition\(\)/.test(r)), JSON.stringify(events.actions.update.reasons));
  assert.deepEqual([events.actions.insert.possible, events.actions.delete.possible], [true, true], JSON.stringify(events.actions));
  const add = await s.agent.call('propose', { table: 'public.events', reason: 'Add.', operations: [{ insert: { id: '2', v: 'b' } }] });
  assert.equal((await approve(add.change_id)).status, 'applied');
});

test('R7: a column fed by a sequence in a key to a table not given makes the table not insertable, and describe gives no insert notes then', async () => {
  const t = described(await s.agent.call('describe', {}), 'public.serial_key');
  assert.equal(t.actions.insert.possible, false);
  assert.match(t.actions.insert.reasons[0], /column "hidden_id" is fed by a sequence and part of the foreign key "serial_key_hidden_id_fkey", which points to public\.hidden, a table the agent was not given/);
  assert.ok(t.columns.every((c: any) => !('insert' in c)), JSON.stringify(t.columns));
  const said = await s.agent.refusal('propose', { table: 'public.serial_key', reason: 'Add.', operations: [{ insert: { id: '1' } }] });
  assert.match(said, /^Rows cannot be inserted into public\.serial_key: column "hidden_id" is fed by a sequence/);
});

test('R9: a cast to a date or time type around a time default runs, and the stored row is the reviewed one', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.stamps', reason: 'Add.', operations: [{ insert: { id: '1' } }] });
  const filled = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c.filled ?? c.kind]));
  assert.deepEqual(filled, { id: 'asked', a: 'time', b: 'time', c: 'time', d: 'time', e: 'time' });
  const d = proposal.rows[0].cells.find((c: any) => c.column === 'd').after;
  assert.match(d, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\+00$/, 'timestamptz(0) keeps no fraction');
  await new Promise((r) => setTimeout(r, 1100));
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  const stored = (await rowsAsText(s.db, 'stamps'))[0]!;
  for (const c of proposal.rows[0].cells) assert.equal(stored[c.column], c.after, `column ${c.column}`);
});

test('R9: a cast to text, or a function that is not a cast, around now() does not run', async () => {
  const text = await s.agent.refusal('propose', { table: 'public.stamps_refused', reason: 'Add.', operations: [{ insert: { id: '1', truncated: '2026-01-01' } }] });
  assert.match(text, /column "as_text" cannot be left to the database: its default holds an expression of a kind Chopmark does not run in a preview \(COERCEVIAIO\)/);
  const truncated = await s.agent.refusal('propose', { table: 'public.stamps_refused', reason: 'Add.', operations: [{ insert: { id: '1', as_text: 'x' } }] });
  assert.match(truncated, /column "truncated" cannot be left to the database: its default calls pg_catalog\.(date|date_trunc)\([^)]*\), which is not immutable/);
});

test('R10: a delete that Chopmark could not undo says so before approval, in propose, the view and the page', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.refs', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  const said = /Chopmark will not be able to undo this delete: column "code" of the row with primary key \["1"\] holds a value, and an inserted row must hold null there: it is part of the foreign key "refs_code_fkey", which points to public\.secret_codes, a table the agent was not given/;
  assert.match(proposal.message, said);
  assert.match((await s.browser.changeJson(proposal.change_id)).undo_note, /^column "code" of the row with primary key \["1"\] holds a value/);
  const page = await s.browser.open(proposal.change_id);
  // The page says it in one short sentence; the agent and the view keep the full one (design section 23.16, S8).
  // Design section 26: it is in the facts, where a delete says how to get its rows back, and
  // the Inbox marks the change "Cannot be undone" (interface section 2).
  assert.match(page.html, /<div class="fact"><div class="fact-l warn"><svg [^>]*>[\s\S]*?<\/svg>If you need them back<\/div><div class="fact-v plain warn"><span data-undo="none">Chopmark will not be able to undo this delete: column code of public\.refs holds a value that a new row cannot hold\.<\/span><\/div><\/div>/);
  assert.match(new RegExp(`<a class="item" id="opt-${proposal.change_id}"[^>]*>[\\s\\S]*?</a>`).exec(page.html)![0], /<span class="chip warn"><svg [^>]*>[\s\S]*?<\/svg>Cannot be undone<\/span>/);
  // Not a refusal: the delete is applied.
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  // A number from a sequence another default shares cannot be given back either (R2).
  const shared = await s.agent.call('propose', { table: 'public.shared_a', reason: 'Remove.', operations: [{ delete: { id: '6' } }] });
  assert.match(shared.message, /Chopmark will not be able to undo this delete: column "id" of the row with primary key \["6"\] holds a number from a sequence, which an undo cannot give back: its sequence "public"\."shared_seq" is used by another default/);
  // A delete that can be undone says nothing of the kind.
  const plain = await s.agent.call('propose', { table: 'public.refs', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
  assert.doesNotMatch(plain.message, /will not be able to undo/);
  assert.ok(!('undo_note' in (await s.browser.changeJson(plain.change_id))));
});

test('R11: an identity column added after init: apply and propose say to run init --replace', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.late_ident', reason: 'Add.', operations: [{ insert: { id: '1', n: '7', v: 'x' } }] });
  await s.db.query('ALTER TABLE late_ident ALTER COLUMN n ADD GENERATED BY DEFAULT AS IDENTITY');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /Column "n" takes numbers from the sequence "public"\."late_ident_n_seq", and init did not grant Chopmark's writer role what it needs on it .* run chopmark init --replace/);
  const said = await s.agent.refusal('propose', { table: 'public.late_ident', reason: 'Add.', operations: [{ insert: { id: '2', v: 'y' } }] });
  assert.match(said, /^Operation 1: column "n" takes numbers from the sequence "public"\."late_ident_n_seq", and init did not grant .*run chopmark init --replace \(with the same --dir\)\. Nothing was proposed\.$/);
  assert.equal((await rowsAsText(s.db, 'late_ident')).length, 0);
});
