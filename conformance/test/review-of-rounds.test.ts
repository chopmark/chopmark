// Design section 23.17: after an automated outside review of both fix rounds. It read
// the source of 23.15 and 23.16 and traced nine gaps without running anything. The tests
// of T1, T2, T5 and T6 were written first and run against the build it read.
//   T1  A default computed over a type that is not built in (an enum array) can reach that
//       type's own code through Postgres's type cache: such a default runs only when it
//       is a single constant, and a type's default operator classes are judged.
//   T2  The partition key of a partitioned table at the other end of a key: every type
//       its expressions and columns name must be built in.
//   T4  Statistics put on a marker table do not run before apply refuses.
//   T5  A table name that is one table's shown name and another's exact name is refused.
//   T6  An undo carries the record's exact column names.
//   T7  Names on the page keep their spaces.
//   T8  Statistics objects are compared by schema and name, both ways.
//   T9  A domain default changed and changed back while an insert's preview runs.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SUPERUSER = `
CREATE SEQUENCE public.probe_seq;
GRANT USAGE, SELECT ON SEQUENCE public.probe_seq TO PUBLIC;
CREATE FUNCTION public.bump() RETURNS int LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN 1; END $$;
CREATE FUNCTION public.stamp() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN RETURN 'stamp-' || nextval('public.probe_seq'); END $$;
-- An enum whose default operator class compares with a user function.
CREATE TYPE public.mood AS ENUM ('a', 'b', 'c');
CREATE FUNCTION public.mood_eq(x public.mood, y public.mood) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN x::text = y::text; END $$;
CREATE FUNCTION public.mood_cmp(x public.mood, y public.mood) RETURNS int4 LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN CASE WHEN x < y THEN -1 WHEN x > y THEN 1 ELSE 0 END; END $$;
CREATE OPERATOR public.= (LEFTARG = public.mood, RIGHTARG = public.mood, FUNCTION = public.mood_eq);
CREATE OPERATOR CLASS public.mood_ops DEFAULT FOR TYPE public.mood USING btree AS
  OPERATOR 3 public.= (public.mood, public.mood), FUNCTION 1 public.mood_cmp(public.mood, public.mood);
-- A plain enum, with Postgres's own comparison.
CREATE TYPE public.plain_mood AS ENUM ('a', 'b', 'c');
-- A range type whose subtype compares with a user function.
CREATE FUNCTION public.user_cmp(a int4, b int4) RETURNS int4 LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN btint4cmp(a, b); END $$;
CREATE OPERATOR CLASS public.user_int4_ops FOR TYPE int4 USING btree AS
  OPERATOR 1 <, OPERATOR 2 <=, OPERATOR 3 =, OPERATOR 4 >=, OPERATOR 5 >, FUNCTION 1 public.user_cmp(int4, int4);
CREATE TYPE public.user_range AS RANGE (subtype = int4, subtype_opclass = public.user_int4_ops);
`;

const SCHEMA = `
CREATE TABLE moods (id integer PRIMARY KEY, m public.mood[] DEFAULT array_remove('{a,b}'::public.mood[], 'a'::public.mood), note text);
CREATE TABLE plain_moods (id integer PRIMARY KEY, m public.plain_mood[] DEFAULT array_remove('{a,b}'::public.plain_mood[], 'a'::public.plain_mood),
                          n public.plain_mood DEFAULT 'b', note text);
CREATE TABLE hubs (id integer PRIMARY KEY, label text);
INSERT INTO hubs VALUES (1, 'one'), (2, 'two');
CREATE TABLE spokes (id integer NOT NULL, lo integer NOT NULL, hub_id integer REFERENCES hubs (id))
  PARTITION BY RANGE ((lo + (public.user_range(1, 2) = public.user_range(1, 3))::integer));
CREATE TABLE spokes_low PARTITION OF spokes FOR VALUES FROM (0) TO (1000);
INSERT INTO spokes VALUES (1, 5, 1);
CREATE TABLE "A" (id integer PRIMARY KEY, v text);
INSERT INTO "A" VALUES (1, 'row of A');
CREATE TABLE """A""" (id integer PRIMARY KEY, v text);
INSERT INTO """A""" VALUES (1, 'row of "A"');
CREATE TABLE twins (id integer PRIMARY KEY, "A" text, """A""" text);
INSERT INTO twins VALUES (1, 'upper', 'quoted'), (2, 'upper 2', 'quoted 2');
CREATE TABLE "two  spaces" (id integer PRIMARY KEY, "a b" text, "a  b" text);
INSERT INTO "two  spaces" VALUES (1, 'x', 'y');
CREATE TABLE measured (id integer PRIMARY KEY, a integer NOT NULL, b text);
INSERT INTO measured VALUES (1, 10, 'x');
CREATE SCHEMA other;
CREATE STATISTICS public.measured_s ON a, b FROM measured;
CREATE STATISTICS other.measured_s ON a, b FROM measured;
CREATE DOMAIN status_t AS text DEFAULT 'new';
CREATE TABLE customers (id integer PRIMARY KEY, name text);
INSERT INTO customers VALUES (1, 'a'), (2, 'b');
CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customers (id), status status_t);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: [
      'public.moods',
      'public.plain_moods',
      'public.hubs',
      'public.spokes',
      'public.spokes_low',
      'public.A',
      'public."A"',
      'public.twins',
      'public.two  spaces',
      'public.measured',
      'public.customers',
      'public.orders',
    ],
  });
});

after(async () => {
  await s?.stop();
});

async function probe(): Promise<string> {
  return (await s.db.query("SELECT last_value::text || '/' || is_called::text AS v FROM public.probe_seq")).rows[0].v;
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('T1: a default computed over an enum array does not reach the enum\'s own comparison', async (t) => {
  const before = await probe();
  const { isError, text } = await s.agent.raw('propose', { table: 'public.moods', reason: 'Add.', operations: [{ insert: { id: '1', note: 'n' } }] });
  t.diagnostic(text.slice(0, 400));
  assert.equal(await probe(), before, `public.mood_eq() ran in the preview, which answered: ${text.slice(0, 200)}`);
  assert.ok(isError, text);
  assert.match(text, /mood/);
});

test('T1: a default computed over a type that is not built in runs only when it is a single constant', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.plain_moods', reason: 'Add.', operations: [{ insert: { id: '1', note: 'n' } }] });
  assert.match(
    said,
    /Operation 1: column "m" cannot be left to the database: its default computes a value of the type public\.plain_mood(\[\])?, which is not built into Postgres; only a constant of such a type runs in a preview/,
  );
  // A constant of the column's own type runs; the column computed over it is given.
  const proposal = await s.agent.call('propose', { table: 'public.plain_moods', reason: 'Add.', operations: [{ insert: { id: '2', m: '{b}', note: 'n' } }] });
  assert.equal(proposal.rows[0].cells.find((c: any) => c.column === 'n').after, 'b');
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

test('T2: the partition key of a partitioned table at the other end of a key, over a range type whose comparison is a user function', async () => {
  const before = await probe();
  const { isError, text } = await s.agent.raw('propose', { table: 'public.hubs', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
  assert.equal(await probe(), before, `public.user_cmp() ran in the key's check, which answered: ${text.slice(0, 200)}`);
  assert.ok(isError, text);
  assert.match(text, /\(the partition key of public\.spokes\) works on the type public\.user_range, which is not built into Postgres/);
  assert.equal((await rowsAsText(s.db, 'hubs')).length, 2);
});

test('T5: a table name that is one table\'s shown name and another\'s exact name is refused, naming both', async () => {
  const shown: string[] = (await s.agent.call('describe', {})).tables.map((t: any) => t.table);
  assert.ok(shown.includes('public."A"') && shown.includes('public."""A"""'), JSON.stringify(shown));
  const said = await s.agent.refusal('propose', { table: 'public."A"', reason: 'Change.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
  assert.match(said, /public\."A"/);
  assert.match(said, /public\."""A"""/);
  assert.match(said, /Chopmark will not guess/);
  // Named as describe shows it, each reaches its own table.
  const quoted = await s.agent.call('propose', { table: 'public."""A"""', reason: 'Change.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
  assert.equal(quoted.rows[0].cells.find((c: any) => c.kind === 'asked').before, 'row of "A"');
  await s.browser.decide(quoted.change_id, 'reject', PASSPHRASE);
});

test('T6: an applied update and an applied delete on a table with columns A and "A" can be undone', async () => {
  const update = await s.agent.call('propose', { table: 'public.twins', reason: 'Change the quoted one.', operations: [{ key: { id: '1' }, set: { '"""A"""': 'changed' } }] });
  assert.equal((await approve(update.change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'twins'))[0]!['"A"'], 'changed');
  const undo = await s.agent.raw('propose_undo', { change_id: update.change_id, reason: 'Put it back.' });
  assert.ok(!undo.isError, `the undo was refused: ${undo.text}`);
  assert.equal((await approve(JSON.parse(undo.text).change_id)).status, 'applied');
  assert.equal((await rowsAsText(s.db, 'twins'))[0]!['"A"'], 'quoted');

  const del = await s.agent.call('propose', { table: 'public.twins', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
  assert.ok(!/will not be able to undo/.test(del.message), del.message);
  assert.equal((await approve(del.change_id)).status, 'applied');
  const back = await s.agent.raw('propose_undo', { change_id: del.change_id, reason: 'Put it back.' });
  assert.ok(!back.isError, `the undo of the delete was refused: ${back.text}`);
  assert.equal((await approve(JSON.parse(back.text).change_id)).status, 'applied');
  assert.deepEqual((await rowsAsText(s.db, 'twins'))[1], { id: '2', A: 'upper 2', '"A"': 'quoted 2' });
});

test('T9: a domain default changed and changed back while an insert\'s preview runs refuses the preview', async () => {
  const app1 = await s.cluster.connect('app');
  const app2 = await s.cluster.connect('app');
  const migration = await s.cluster.connect('app');
  try {
    const pid2 = (await app2.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    // The same statement sets the default and puts it back, so the stored tree is the
    // same text both times, the position of the literal included.
    const RESTORE = "ALTER DOMAIN status_t SET DEFAULT 'new'";
    await migration.query(RESTORE);
    await app1.query('BEGIN');
    await app1.query('SELECT * FROM customers WHERE id = 1 FOR UPDATE');
    await app2.query('BEGIN');
    await app2.query('SELECT * FROM customers WHERE id = 2 FOR UPDATE');
    const proposal = s.agent.raw('propose', {
      table: 'public.orders',
      reason: 'Two new orders.',
      operations: [{ insert: { id: '10', customer_id: '1' } }, { insert: { id: '11', customer_id: '2' } }],
    });
    const blocked = async (by: number | null) =>
      waitFor(`the preview to wait${by ? ' on the second row' : ''}`, async () => {
        const r = await s.db.query(
          "SELECT pg_blocking_pids(pid) AS b FROM pg_stat_activity WHERE application_name = 'chopmark preview' AND wait_event_type = 'Lock'",
        );
        return r.rows.some((row: any) => (by === null ? row.b.length > 0 : row.b.includes(by)));
      });
    // The first row waits on customer 1; its default was taken already.
    await blocked(null);
    await migration.query('ALTER DOMAIN status_t SET DEFAULT public.stamp()');
    await app1.query('COMMIT');
    // The second row took its default from public.stamp(), and waits on customer 2.
    await blocked(pid2);
    await migration.query(RESTORE);
    await app2.query('COMMIT');
    const { isError, text } = await proposal;
    assert.ok(isError, `the preview was accepted, with a default that is not the column's: ${text.slice(0, 600)}`);
    assert.match(text, /The table's defaults changed while the preview ran: column "status"/);
    assert.equal((await rowsAsText(s.db, 'orders')).length, 0);
  } finally {
    await migration.query("ALTER DOMAIN status_t SET DEFAULT 'new'").catch(() => {});
    await app1.query('ROLLBACK').catch(() => {});
    await app2.query('ROLLBACK').catch(() => {});
    await app1.end();
    await app2.end();
    await migration.end();
  }
});

test('T7: names that differ only in the number of spaces keep their spaces on the page', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public."two  spaces"',
    reason: 'Change both.',
    operations: [{ key: { id: '1' }, set: { '"a b"': 'x2', '"a  b"': 'y2' } }],
  });
  const page = await s.browser.open(proposal.change_id);
  // A name keeps its spaces: in every name element, on one line in a list item, and wrapping in
  // a header, where it is never cut (design section 26.14, C9).
  const style = /<style>([\s\S]*?)<\/style>/.exec(page.html)![1]!;
  assert.match(style, /(?:^|\n)code,\.v,\.name\{white-space:pre-wrap;overflow-wrap:anywhere\}/);
  const onOneLine = style.split('\n').find((rule) => rule.split('{')[0]!.split(',').includes('.i-tbl .name'));
  assert.ok(onOneLine?.endsWith('{white-space:pre}'), 'a list item keeps a name\'s spaces on one line');
  assert.ok(!style.split('\n').some((rule) => rule.split('{')[0]!.split(',').includes('.th-n .name') && /white-space:(?:pre|nowrap)[;}]/.test(rule)), 'a header keeps a name\'s spaces and wraps it');
  // Design section 26.6: each column's header names it; the title, Technical details and the
  // summary name the table and the columns; the key heads the row.
  assert.match(page.html, /<th scope="col" class="hc" id="h-1" tabindex="-1" data-col="a b" title="&quot;a b&quot;"><span class="th-n"><span class="name">&quot;a b&quot;<\/span><\/span>/);
  assert.match(page.html, /<th scope="col" class="hc" id="h-2" tabindex="-1" data-col="a  b" title="&quot;a  b&quot;"><span class="th-n"><span class="name">&quot;a  b&quot;<\/span><\/span>/);
  assert.match(page.html, /<span class="cn" aria-hidden="true"><span class="name">&quot;a  b&quot;<\/span><\/span>/);
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="update">Update 1 row in <span class="mono"><span class="name">public\.<wbr>&quot;two  spaces&quot;<\/span><\/span><\/h2>/);
  assert.match(page.html, /<dt>Table<\/dt><dd><span class="name">public\.&quot;two  spaces&quot;<\/span><\/dd>/);
  assert.match(page.html, /<p class="d-sub">Changes <b class="mono"><span class="name">&quot;a b&quot;<\/span><\/b> and <b class="mono"><span class="name">&quot;a  b&quot;<\/span><\/b>\. Nothing else changes\.<\/p>/);
  // The list item's table, with its whole name in the title too (accessibility F8).
  assert.match(page.html, /<span class="i-tbl" title="public\.&quot;two  spaces&quot;"><span class="name">public\.&quot;two  spaces&quot;<\/span><\/span>/);
  assert.match(page.html, /<tr class="" id="row-0"><td class="g">1<\/td><th scope="row" class="k r" data-col="id"><svg [^>]*>[\s\S]*?<\/svg><code data-text="">1<\/code><\/th>/);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
  // The sentence a delete that cannot be undone says names its table and columns in plain
  // text, in the element marked data-undo; design section 24 kept its white space with
  // \`.name,[data-undo]{white-space:pre-wrap}\`. The stylesheet of design section 26 has no rule
  // for it, so two spaces in a name there would show as one.
  assert.ok(style.split('\n').some((rule) => /(?:^|,)\s*(?:\.fact-v )?\[data-undo(?:="none")?\](?:,|\{)/.test(rule) && /white-space:pre(?:-wrap)?[;}]/.test(rule)), 'the undo sentence keeps the spaces of the names it holds');
});

test('T8: a statistics object removed after the review is seen when another of the same name in another schema stays', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.measured', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'y' } }] });
  await s.db.query('DROP STATISTICS other.measured_s');
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'stale', `${status.status}: ${status.status_reason}`);
  assert.match(status.status_reason, /the statistics object other\.measured_s was removed since the review/);
  assert.equal((await rowsAsText(s.db, 'measured'))[0]!.b, 'x');
});
