// Design section 18, finding 1: code that runs when a row is updated, other than
// triggers, and can write to other rows or tables without being shown. The
// preview runs it and rolls back; apply runs it again and commits; only the
// proposed rows are read back. A table whose CHECK constraints, column domains'
// CHECK constraints, generated columns, or index expressions and predicates call
// a function that is not built in (or a built-in one marked volatile) is
// unsupported, with the reason, unless "accept unseen effects" is set for it,
// which every review of it then says, naming what runs. What runs is part of the
// stored table shape, so adding one after the preview makes the change stale.
//
// Also covered, as the same class: an index's operator class whose support
// function is not built in; a foreign key whose checks use such an index; the
// table's access method. A column default is not refused: an UPDATE that sets
// other columns never evaluates it (the last test shows that it does not run).
//
// Every function here writes to the chosen table public.side, as the review's
// reproduction does: VOLATILE PL/pgSQL with the default PUBLIC EXECUTE grant. A
// function a generated column or an index uses must be marked IMMUTABLE, and an
// IMMUTABLE PL/pgSQL function cannot UPDATE; it can still call one that does.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SUPERUSER = `
CREATE FUNCTION public.bump_side() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN true; END $$;
CREATE FUNCTION public.my_cmp(text, text) RETURNS integer LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM public.bump_side(); RETURN pg_catalog.bttextcmp($1, $2); END $$;
CREATE OPERATOR CLASS public.my_text_ops FOR TYPE text USING btree AS
  OPERATOR 1 pg_catalog.<, OPERATOR 2 pg_catalog.<=, OPERATOR 3 pg_catalog.=, OPERATOR 4 pg_catalog.>=, OPERATOR 5 pg_catalog.>,
  FUNCTION 1 public.my_cmp(text, text);
CREATE FUNCTION public.my_heap_handler(internal) RETURNS table_am_handler LANGUAGE internal AS 'heap_tableam_handler';
CREATE ACCESS METHOD my_heap TYPE TABLE HANDLER public.my_heap_handler;
`;

const KINDS = ['check', 'domain', 'generated', 'expression_index', 'partial_index'] as const;
type Kind = (typeof KINDS)[number];

/** A table with the given kind of code, named <prefix>_<kind>; with `later`, the code is left out (added by addCode). */
function table(prefix: string, kind: Kind, later = false): string {
  const t = `${prefix}_${kind}`;
  switch (kind) {
    case 'check':
      return `CREATE TABLE ${t} (id integer PRIMARY KEY, label text${later ? '' : `, CONSTRAINT ${t}_bumps CHECK (public.bump_side())`});`;
    case 'domain':
      return `CREATE DOMAIN ${t}_dom AS text${later ? '' : ` CONSTRAINT ${t}_dom_bumps CHECK (public.bump_side())`};
              CREATE TABLE ${t} (id integer PRIMARY KEY, label ${t}_dom);`;
    case 'generated':
      return `CREATE TABLE ${t} (id integer PRIMARY KEY, label text, shadow text GENERATED ALWAYS AS (public.bump_imm(label)) STORED);`;
    case 'expression_index':
      return `CREATE TABLE ${t} (id integer PRIMARY KEY, label text);${later ? '' : ` CREATE INDEX ${t}_expr ON ${t} (public.bump_imm(label));`}`;
    case 'partial_index':
      return `CREATE TABLE ${t} (id integer PRIMARY KEY, label text);${later ? '' : ` CREATE INDEX ${t}_part ON ${t} (id) WHERE public.bump_bool(label);`}`;
  }
}

/** What the review and refusals name for each kind of code (a pattern). */
function named(prefix: string, kind: Kind): RegExp {
  const t = `${prefix}_${kind}`;
  switch (kind) {
    case 'check':
      return new RegExp(`check constraint ${t}_bumps runs public\\.bump_side\\(\\)`);
    case 'domain':
      return new RegExp(`column label \\(domain (public\\.)?${t}_dom, check constraint ${t}_dom_bumps\\) runs public\\.bump_side\\(\\)`);
    case 'generated':
      return new RegExp(`generated column shadow runs public\\.bump_imm\\(text\\)`);
    case 'expression_index':
      return new RegExp(`index ${t}_expr runs public\\.bump_imm\\(text\\)`);
    case 'partial_index':
      return new RegExp(`index ${t}_part runs public\\.bump_bool\\(text\\)`);
  }
}

/** SQL that adds the code to a table made with `later`. */
function addCode(prefix: string, kind: Kind): string {
  const t = `${prefix}_${kind}`;
  switch (kind) {
    case 'check':
      return `ALTER TABLE ${t} ADD CONSTRAINT ${t}_bumps CHECK (public.bump_side()) NOT VALID`;
    case 'domain':
      return `ALTER DOMAIN ${t}_dom ADD CONSTRAINT ${t}_dom_bumps CHECK (public.bump_side()) NOT VALID`;
    case 'generated':
      // Postgres 16 cannot change a generation expression in place; the column is added.
      return `ALTER TABLE ${t} ADD COLUMN shadow text GENERATED ALWAYS AS (public.bump_imm(label)) STORED`;
    case 'expression_index':
      return `CREATE INDEX ${t}_expr ON ${t} (public.bump_imm(label))`;
    case 'partial_index':
      return `CREATE INDEX ${t}_part ON ${t} (id) WHERE public.bump_bool(label)`;
  }
}

const tables = (prefix: string, later = false) =>
  KINDS.filter((k) => !(later && k === 'generated'))
    .map((k) => table(prefix, k, later) + `\nINSERT INTO ${prefix}_${k} (id, label) VALUES (1, 'a');`)
    .join('\n');

const SCHEMA = `
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
CREATE FUNCTION bump_imm(text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM public.bump_side(); RETURN $1; END $$;
CREATE FUNCTION bump_bool(text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM public.bump_side(); RETURN true; END $$;
CREATE SEQUENCE ticks;
GRANT USAGE ON SEQUENCE ticks TO PUBLIC;
${tables('t')}
${tables('a')}
${tables('s', true)}
CREATE TABLE s_generated (id integer PRIMARY KEY, label text);
INSERT INTO s_generated VALUES (1, 'a');
CREATE TABLE t_opclass (id integer PRIMARY KEY, label text);
CREATE UNIQUE INDEX t_opclass_label ON t_opclass (label public.my_text_ops);
INSERT INTO t_opclass VALUES (1, 'a'), (2, 'm');
CREATE TABLE t_fk (id integer PRIMARY KEY, code text REFERENCES t_opclass (label));
INSERT INTO t_fk VALUES (1, 'a');
CREATE TABLE t_fk_parent (id integer PRIMARY KEY, code text UNIQUE);
INSERT INTO t_fk_parent VALUES (1, 'a'), (2, 'b');
CREATE TABLE t_fk_referencing (id integer PRIMARY KEY, code text REFERENCES t_fk_parent (code));
CREATE INDEX t_fk_referencing_code ON t_fk_referencing (code public.my_text_ops);
INSERT INTO t_fk_referencing VALUES (1, 'a');
CREATE TABLE t_am (id integer PRIMARY KEY, label text) USING my_heap;
INSERT INTO t_am VALUES (1, 'a');
CREATE TABLE t_volatile (id integer PRIMARY KEY, label text, CONSTRAINT t_volatile_ticks CHECK (pg_catalog.nextval('public.ticks') > 0));
INSERT INTO t_volatile VALUES (1, 'a');
CREATE TABLE t_default (id integer PRIMARY KEY, label text, stamp integer DEFAULT (CASE WHEN public.bump_side() THEN 1 END));
INSERT INTO t_default (id, label) VALUES (1, 'a');
CREATE TABLE a_replaced (id integer PRIMARY KEY, label text, CONSTRAINT a_replaced_check CHECK (public.bump_side()));
INSERT INTO a_replaced VALUES (1, 'a');
`;

const T_TABLES = [...KINDS.map((k) => `public.t_${k}`), 'public.t_opclass', 'public.t_fk', 'public.t_fk_parent', 'public.t_fk_referencing', 'public.t_am', 'public.t_volatile', 'public.t_default'];
const A_TABLES = [...KINDS.map((k) => `public.a_${k}`), 'public.a_replaced'];
const S_TABLES = KINDS.map((k) => `public.s_${k}`);

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    superuserSchema: SUPERUSER,
    schema: SCHEMA,
    tables: ['public.side', ...T_TABLES, ...A_TABLES, ...S_TABLES],
    initArgs: ['--accept-unseen-effects', A_TABLES.join(',')],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

async function side(): Promise<number> {
  return Number((await rowsAsText(s.db, 'side'))[0]!.n);
}

async function ticks(): Promise<string> {
  return (await s.db.query('SELECT last_value::text AS v FROM ticks')).rows[0].v;
}

function describedTable(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

async function markers(id: string): Promise<number> {
  return Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n);
}

/**
 * Proposes changing label on the table; when the proposal is accepted (as slice 5
 * did), approves it and fails with what the approval did to public.side, which the
 * review never showed.
 */
async function expectRefused(name: string, set: Record<string, string>, reason: RegExp, id = '1'): Promise<void> {
  const before = await side();
  const result = await s.agent.raw('propose', { table: name, reason: 'Change the label.', operations: [{ key: { id }, set }] });
  if (!result.isError) {
    const proposal = JSON.parse(result.text);
    const shown = proposal.rows.map((r: { key: unknown }) => JSON.stringify(r.key)).join(', ');
    await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.fail(`${name} was proposed (the review showed only ${name} row ${shown}); approved, it ended ${status.status}, and public.side.n went from ${before} to ${await side()} unseen`);
  }
  assert.match(result.text, new RegExp(`Table ${name.replace('.', '\\.')} is not supported`));
  assert.match(result.text, reason);
  assert.equal(await side(), before, 'nothing ran');
}

for (const kind of KINDS) {
  test(`unseen code, ${kind.replace('_', ' ')}: a table whose ${kind.replace('_', ' ')} calls a function that is not built in is unsupported, with the reason, at describe, init and propose`, async () => {
    const name = `public.t_${kind}`;
    await expectRefused(name, { label: 'b' }, named('t', kind));
    const t = describedTable(name);
    assert.equal(t.supported, false, `describe: ${JSON.stringify(t.reasons)}`);
    assert.ok(t.reasons.some((r: string) => named('t', kind).test(r) && /not built into Postgres/.test(r)), JSON.stringify(t.reasons));
    const section = s.initOutput.split(`  ${name}: `)[1]?.split('\n  public.')[0] ?? '';
    assert.match(section, /NOT SUPPORTED/);
    assert.match(section, named('t', kind));
  });
}

test('unseen code: an index whose operator class has a support function that is not built in is refused, and so is a table whose foreign key checks use that index', async () => {
  // Row 2: row 1's label is referenced by public.t_fk.
  await expectRefused('public.t_opclass', { label: 'n' }, /index t_opclass_label \(operator class public\.my_text_ops\) runs public\.my_cmp\(text, text\)/, '2');
  await expectRefused('public.t_fk', { code: 'm' }, /foreign key t_fk_code_fkey \(index t_opclass_label, operator class public\.my_text_ops\) runs public\.my_cmp\(text, text\)/);
});

test('unseen code: a table referenced by a foreign key is refused when the referencing table has an index whose operator class is not built in, since the key\'s check queries that table', async () => {
  await expectRefused('public.t_fk_parent', { code: 'c' }, /foreign key t_fk_referencing_code_fkey \(index t_fk_referencing_code of public\.t_fk_referencing, operator class public\.my_text_ops\) runs public\.my_cmp\(text, text\)/, '2');
});

test('unseen code: a table whose access method\'s handler is not built in is refused', async () => {
  await expectRefused('public.t_am', { label: 'b' }, /the table's access method \(access method my_heap\) runs public\.my_heap_handler\(internal\)|the table's access method runs public\.my_heap_handler\(internal\)/);
});

test('unseen code: a CHECK constraint that calls a built-in volatile function (nextval) is refused; the preview would advance the sequence, and no rollback undoes that', async () => {
  const before = await ticks();
  const result = await s.agent.raw('propose', { table: 'public.t_volatile', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  if (!result.isError) {
    const proposal = JSON.parse(result.text);
    await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    assert.fail(`the table was proposed and approved; the sequence public.ticks went from ${before} to ${await ticks()} unseen`);
  }
  assert.match(result.text, /check constraint t_volatile_ticks runs pg_catalog\.nextval\(regclass\), a built-in function marked volatile/);
  assert.equal(await ticks(), before);
});

test('unseen code: init prints the option that allows each table whose only problem is such code', () => {
  for (const kind of KINDS) assert.match(s.initOutput, new RegExp(`--accept-unseen-effects public\\.t_${kind}\\b`), kind);
});

for (const kind of KINDS) {
  test(`unseen code, ${kind.replace('_', ' ')}: with "accept unseen effects" the table is supported, and every review of it says so and names what runs`, async () => {
    const name = `public.a_${kind}`;
    const t = describedTable(name);
    assert.equal(t.supported, true, JSON.stringify(t.reasons));
    assert.ok(t.warnings.some((w: string) => named('a', kind).test(w)), JSON.stringify(t.warnings));
    const proposal = await s.agent.call('propose', { table: name, reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
    assert.ok(proposal.warnings.some((w: string) => /accept unseen effects is on/.test(w)), JSON.stringify(proposal.warnings));
    assert.ok(proposal.warnings.some((w: string) => named('a', kind).test(w)), JSON.stringify(proposal.warnings));
    const page = await s.browser.open(proposal.change_id);
    assert.match(page.html, /<p class="warning"><strong>Accept unseen effects is on for this table\.<\/strong>/);
    assert.match(page.html.replace(/&quot;/g, '"'), named('a', kind));
    const before = await side();
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
    assert.ok((await side()) > before, 'the accepted code ran, as the review warned it might');
  });
}

for (const kind of KINDS) {
  test(`unseen code, ${kind.replace('_', ' ')}: added after the preview, it makes the change stale and nothing runs or is written`, async () => {
    const name = `public.s_${kind}`;
    const proposal = await s.agent.call('propose', { table: name, reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
    await s.db.query(addCode('s', kind));
    const before = await side();
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', `${status.status}: ${status.status_reason}; public.side.n went from ${before} to ${await side()}`);
    if (kind !== 'generated') assert.match(status.status_reason, named('s', kind));
    assert.equal(await side(), before, 'nothing ran');
    assert.equal((await rowsAsText(s.db, name.slice('public.'.length)))[0]!.label, 'a');
    assert.equal(await markers(proposal.change_id), 0);
  });
}

test('unseen code: with "accept unseen effects", replacing the function that runs after the preview makes the change stale', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.a_replaced', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  const superuser = await s.cluster.connect('app');
  try {
    // Another body (it still adds one), in place: the same name and oid.
    await superuser.query("CREATE OR REPLACE FUNCTION public.bump_side() RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE public.side SET n = n + 2 - 1 WHERE id = 1; RETURN true; END $$");
  } finally {
    await superuser.end();
  }
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /public\.bump_side\(\)/);
});

test('unseen code: a column default is not evaluated by an UPDATE that sets other columns, so a default that calls such a function does not make the table unsupported, and it does not run', async () => {
  const t = describedTable('public.t_default');
  assert.equal(t.supported, true, JSON.stringify(t.reasons));
  const before = await side();
  const proposal = await s.agent.call('propose', { table: 'public.t_default', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
  assert.equal(await side(), before, 'the default did not run in the preview or at apply');
  assert.equal((await rowsAsText(s.db, 't_default'))[0]!.label, 'b');
});
