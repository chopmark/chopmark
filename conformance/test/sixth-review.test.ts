// Design section 20 (slice 8, the sixth outside review), the items reachable
// from outside other than the review page's connections (those are in
// web-kept.test.ts):
//   - item 2: a function called in a trigger's WHEN condition runs when a row is
//     updated. It is found from the catalogs, counted when deciding support (like
//     code in a CHECK constraint), and is part of the stored shape, so replacing
//     it after the preview makes the change stale. Code called from inside a
//     function's body cannot be listed from the catalogs; init, the review page
//     and the documents say that an acknowledgement covers whatever that code
//     calls, now or later.
//   - item 4: the preview's check that the code which ran is the code it read
//     reads the shape on a fresh snapshot, so a function replaced by another
//     session while the preview runs makes the preview fail, not pass.
//   - item 5: a chain of types deeper than the code search follows makes the
//     table unsupported, with that reason; an index on a partition of a
//     partitioned table that a foreign key references is searched too.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const COVERS = /covers whatever that code calls, now or later; calls made from inside a function are not tracked/;

// A chain the code search follows one step at a time: a CHECK calls f1, which
// returns domain d1, whose CHECK calls f2, which returns d2, and so on. Twelve
// steps reach the CHECK of d4 and the function it calls, f5; f5's domain d5 and
// the f6 its CHECK calls lie beyond, so before slice 8 the search never saw f6.
const CHAIN = 5;
const DEEP_CHAIN = [
  'CREATE FUNCTION public.f6(text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT true $$;',
  ...Array.from({ length: CHAIN }, (_, k) => {
    const i = CHAIN - k;
    const inner = i === CHAIN ? `public.f${i + 1}(VALUE)` : `public.f${i + 1}(VALUE) IS NOT NULL`;
    return `CREATE DOMAIN d${i} AS text CHECK (${inner});
CREATE FUNCTION public.f${i}(text) RETURNS d${i} LANGUAGE sql IMMUTABLE AS $$ SELECT $1::d${i} $$;`;
  }),
].join('\n');

const SCHEMA = `
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
CREATE FUNCTION public.gate(text) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN true; END $$;
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE gated (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON gated FOR EACH ROW WHEN (public.gate(NEW.label)) EXECUTE FUNCTION public.touch();
INSERT INTO gated VALUES (1, 'a');
CREATE TABLE gated_ok (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON gated_ok FOR EACH ROW WHEN (public.gate(NEW.label)) EXECUTE FUNCTION public.touch();
INSERT INTO gated_ok VALUES (1, 'a');
CREATE TABLE plain_when (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON plain_when FOR EACH ROW WHEN (OLD.label IS DISTINCT FROM NEW.label) EXECUTE FUNCTION public.touch();
INSERT INTO plain_when VALUES (1, 'a');
${DEEP_CHAIN}
CREATE TABLE deep (id integer PRIMARY KEY, label text CHECK (public.f1(label) IS NOT NULL));
INSERT INTO deep VALUES (1, 'a');
CREATE FUNCTION public.bump_imm(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE TABLE parts (code text PRIMARY KEY, note text) PARTITION BY LIST (code);
CREATE TABLE parts_a PARTITION OF parts FOR VALUES IN ('a');
CREATE INDEX parts_a_expr ON parts_a (public.bump_imm(note));
INSERT INTO parts VALUES ('a', 'x');
CREATE TABLE parts_b PARTITION OF parts FOR VALUES IN ('b') PARTITION BY LIST (code);
CREATE TABLE parts_b1 PARTITION OF parts_b FOR VALUES IN ('b');
CREATE INDEX parts_b1_expr ON parts_b1 (public.bump_imm(note));
CREATE TABLE child (id integer PRIMARY KEY, code text REFERENCES parts (code), label text);
INSERT INTO child VALUES (1, 'a', 'one');
-- Item 4: trigger a_wait sleeps, then trigger b_work runs; b_work's function is
-- replaced by another session while a_wait sleeps, so the new code is what runs.
CREATE FUNCTION public.wait_a_moment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.pg_sleep(1.5); RETURN NEW; END $$;
CREATE FUNCTION public.work() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE timed (id integer PRIMARY KEY, label text);
CREATE TRIGGER a_wait BEFORE UPDATE ON timed FOR EACH ROW EXECUTE FUNCTION public.wait_a_moment();
CREATE TRIGGER b_work BEFORE UPDATE ON timed FOR EACH ROW EXECUTE FUNCTION public.work();
INSERT INTO timed VALUES (1, 'a');
CREATE TABLE codes (code text PRIMARY KEY, label text);
INSERT INTO codes VALUES ('a', 'one');
CREATE TABLE uses (code text REFERENCES codes (code), n integer) PARTITION BY LIST (n);
CREATE TABLE uses_1 PARTITION OF uses FOR VALUES IN (1);
CREATE INDEX uses_1_expr ON uses_1 (public.bump_imm(code));
`;

const SUPERUSER = 'CREATE ROLE item4_owner;';

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: ['public.side', 'public.gated', 'public.gated_ok', 'public.plain_when', 'public.deep', 'public.child', 'public.codes', 'public.timed'],
    initArgs: ['--acknowledge-trigger', 'public.gated.touch,public.gated_ok.touch,public.plain_when.touch,public.timed.a_wait,public.timed.b_work', '--accept-unseen-effects', 'public.gated_ok,public.deep'],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

async function side(): Promise<number> {
  return Number((await s.db.query('SELECT n FROM side WHERE id = 1')).rows[0].n);
}

test('item 2: a function in an acknowledged trigger\'s WHEN condition is counted: the table is unsupported without "accept unseen effects", and the reason names it', async () => {
  const t = table('public.gated');
  assert.equal(t.supported, false, 'the table is supported although public.gate() runs unseen on every update');
  assert.match(JSON.stringify(t.reasons), /the condition of trigger touch runs public\.gate\(text\)/);
  assert.match(s.initOutput, /--accept-unseen-effects public\.gated\b/);
  const before = await side();
  const result = await s.agent.raw('propose', { table: 'public.gated', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  assert.equal(result.isError, true, result.text);
  assert.equal(await side(), before, 'the preview ran public.gate()');
});

test('item 2: a WHEN condition of built-in operators only is not counted', () => {
  const t = table('public.plain_when');
  assert.equal(t.supported, true, JSON.stringify(t.reasons));
});

test('item 2: with "accept unseen effects", the WHEN function is in the stored shape: replacing it after the preview makes the change stale', async () => {
  assert.equal(table('public.gated_ok').supported, true, JSON.stringify(table('public.gated_ok').reasons));
  const proposal = await s.agent.call('propose', { table: 'public.gated_ok', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /the condition of trigger touch runs public\.gate\(text\)/);
  assert.match(page.html, COVERS);
  const superuser = await s.cluster.connect('app');
  try {
    await superuser.query("CREATE OR REPLACE FUNCTION public.gate(text) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE public.side SET n = n + 100 WHERE id = 1; RETURN true; END $$");
  } finally {
    await superuser.end();
  }
  const before = await side();
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', `${status.status}: ${status.status_reason}; public.side.n went from ${before} to ${await side()}`);
  assert.match(status.status_reason, /public\.gate\(text\)/);
  assert.equal(await side(), before, 'the replaced function ran');
});

test('item 2: init and the review page say what an acknowledgement covers', async () => {
  assert.match(s.initOutput, COVERS);
  const proposal = await s.agent.call('propose', { table: 'public.plain_when', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /acknowledged at init: touch/i);
  assert.match(page.html, COVERS);
});

/** Proposes a change to public.timed and, while trigger a_wait sleeps, runs `sql` in another session. */
async function proposeWhile(sql: string): Promise<{ isError: boolean; text: string }> {
  const proposing = s.agent.raw('propose', { table: 'public.timed', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  await new Promise((r) => setTimeout(r, 500));
  const other = await s.cluster.connect('app');
  try {
    await other.query(sql);
  } finally {
    await other.end();
  }
  return proposing;
}

test('item 4: a function replaced in place by another session while the preview runs refuses the preview', async () => {
  const result = await proposeWhile("CREATE OR REPLACE FUNCTION public.work() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN NEW.label := NEW.label || '!'; RETURN NEW; END $$");
  assert.equal(result.isError, true, `the preview was accepted: ${result.text.slice(0, 300)}`);
  assert.match(result.text, /The table changed while the preview ran: the table triggers changed/);
});

test('item 4: a SECURITY DEFINER trigger function given another owner by another session while the preview runs refuses the preview; the second shape read is on a fresh snapshot', async () => {
  const result = await proposeWhile('ALTER FUNCTION public.work() OWNER TO item4_owner');
  assert.equal(result.isError, true, `the preview was accepted with the owner it read first, not the one the function had when the preview ended: ${result.text.slice(0, 300)}`);
  assert.match(result.text, /The table changed while the preview ran: the table triggers changed/);
});

test('item 5: a chain deeper than the code search follows makes the table unsupported, with that reason, even with "accept unseen effects"', () => {
  const t = table('public.deep');
  assert.equal(t.supported, false, `the table is supported, and public.f6(text) was never searched: ${JSON.stringify(t.warnings)}`);
  assert.match(JSON.stringify(t.reasons), /the search for code that runs when a row is updated stopped at its limit of 12 steps/);
});

test('item 5: an index on a partition of a referenced partitioned table is searched, and its code is named', () => {
  const t = table('public.child');
  assert.equal(t.supported, false, 'the index parts_a_expr on a partition of public.parts was not seen');
  assert.match(JSON.stringify(t.reasons), /index parts_a_expr of public\.parts_a/);
  assert.match(JSON.stringify(t.reasons), /index parts_b1_expr of public\.parts_b1/);
  // The other way: a partitioned table that references the chosen one.
  const codes = table('public.codes');
  assert.equal(codes.supported, false, 'the index uses_1_expr on a partition of public.uses was not seen');
  assert.match(JSON.stringify(codes.reasons), /index uses_1_expr of public\.uses_1/);
});
