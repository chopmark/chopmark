// Section 4, which tables are supported: decided from the catalogs, reported by
// init and describe, and enforced at propose. Promise 7: it says no clearly.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE no_pk (id integer, v text);
INSERT INTO no_pk VALUES (1, 'x');
CREATE TABLE with_rls (id integer PRIMARY KEY, v text);
INSERT INTO with_rls VALUES (1, 'x');
ALTER TABLE with_rls ENABLE ROW LEVEL SECURITY;
CREATE TABLE with_rule (id integer PRIMARY KEY, v text);
INSERT INTO with_rule VALUES (1, 'x');
CREATE RULE notify_on_update AS ON UPDATE TO with_rule DO ALSO NOTIFY with_rule_changed;
CREATE TABLE odd_type (id integer PRIMARY KEY, ratio double precision, v text);
INSERT INTO odd_type VALUES (1, 0.1, 'x');
CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE FUNCTION noop_statement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
CREATE TABLE unacked (id integer PRIMARY KEY, v text);
INSERT INTO unacked VALUES (1, 'x');
CREATE TRIGGER audit_row BEFORE UPDATE ON unacked FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE stmt_trigger (id integer PRIMARY KEY, v text);
INSERT INTO stmt_trigger VALUES (1, 'x');
CREATE TRIGGER after_statement AFTER UPDATE ON stmt_trigger FOR EACH STATEMENT EXECUTE FUNCTION noop_statement();
CREATE TABLE parent (id integer PRIMARY KEY, code text UNIQUE, v text);
INSERT INTO parent VALUES (1, 'p1', 'x');
CREATE TABLE child (id integer PRIMARY KEY, parent_code text REFERENCES parent (code) ON UPDATE CASCADE);
INSERT INTO child VALUES (1, 'p1');
CREATE TABLE with_auto (id integer PRIMARY KEY, v text, updated_at timestamptz NOT NULL DEFAULT '2026-01-01 00:00:00+00');
INSERT INTO with_auto VALUES (1, 'x', '2026-01-01 00:00:00+00');
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON with_auto FOR EACH ROW EXECUTE FUNCTION touch();
CREATE TABLE undeclared_auto (id integer PRIMARY KEY, v text, updated_at timestamptz NOT NULL DEFAULT '2026-01-01 00:00:00+00');
INSERT INTO undeclared_auto VALUES (1, 'x', '2026-01-01 00:00:00+00');
CREATE TRIGGER set_updated_at BEFORE UPDATE ON undeclared_auto FOR EACH ROW EXECUTE FUNCTION touch();
CREATE VIEW a_view AS SELECT id, v FROM with_auto;
CREATE TABLE accepted_stmt (id integer PRIMARY KEY, v text);
INSERT INTO accepted_stmt VALUES (1, 'x');
CREATE TRIGGER after_statement AFTER UPDATE ON accepted_stmt FOR EACH STATEMENT EXECUTE FUNCTION noop_statement();
`;

const TABLES = [
  'public.no_pk',
  'public.with_rls',
  'public.with_rule',
  'public.odd_type',
  'public.unacked',
  'public.stmt_trigger',
  'public.parent',
  'public.with_auto',
  'public.undeclared_auto',
  'public.a_view',
  'public.accepted_stmt',
];

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: TABLES,
    initArgs: [
      '--acknowledge-trigger',
      'public.with_auto.set_updated_at,public.undeclared_auto.set_updated_at',
      '--automatic',
      'public.with_auto.updated_at',
      '--accept-unseen-effects',
      'public.accepted_stmt',
    ],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

const UNSUPPORTED: [string, RegExp][] = [
  ['public.no_pk', /it has no primary key/],
  ['public.with_rls', /row-level security is enabled on it/],
  ['public.with_rule', /it has rules \(notify_on_update\)/],
  ['public.odd_type', /column "ratio": type double precision is not one whose text form Chopmark has validated/],
  ['public.unacked', /trigger "audit_row" runs on update and has not been acknowledged at init/],
  ['public.stmt_trigger', /trigger "after_statement" is a statement-level trigger; its effects are not seen in the preview/],
  ['public.a_view', /it is a view/],
];

for (const [name, reason] of UNSUPPORTED) {
  test(`unsupported table ${name}: refused with its reason at describe and at propose`, async () => {
    const t = table(name);
    assert.equal(t.supported, false);
    assert.ok(t.reasons.some((r: string) => reason.test(r)), `describe reasons: ${JSON.stringify(t.reasons)}`);
    const refusal = await s.agent.refusal('propose', { table: name, reason: 'Try anyway.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
    assert.match(refusal, new RegExp(`Table ${name.replace('.', '\\.')} is not supported`));
    assert.match(refusal, reason);
  });
}

test('init reported every unsupported table with its reason', () => {
  for (const [name, reason] of UNSUPPORTED) {
    const section = s.initOutput.split(`  ${name}: `)[1]?.split('\n  public.')[0] ?? '';
    assert.match(section, /NOT SUPPORTED/, `init output for ${name}`);
    assert.match(section, reason, `init reason for ${name}`);
  }
});

test('foreign key with ON UPDATE CASCADE: the referenced column is refused at describe and at propose; other columns can change', async () => {
  const parent = table('public.parent');
  assert.equal(parent.supported, true);
  const code = parent.columns.find((c: { name: string }) => c.name === 'code');
  assert.equal(code.changeable, false);
  assert.match(code.note, /referenced by public\.child .* with ON UPDATE CASCADE/);
  const refusal = await s.agent.refusal('propose', { table: 'public.parent', reason: 'Rename the code.', operations: [{ key: { id: '1' }, set: { code: 'p2' } }] });
  assert.match(refusal, /column "code" cannot be changed: it is referenced by public\.child/);
  const ok = await s.agent.call('propose', { table: 'public.parent', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  assert.equal(ok.status, 'pending');
});

test('automatic column and acknowledged trigger: the change applies, and the review marks the column as set by the database', async () => {
  const t = table('public.with_auto');
  assert.equal(t.supported, true);
  assert.deepEqual(t.acknowledged_triggers, ['set_updated_at']);
  const updatedAt = t.columns.find((c: { name: string }) => c.name === 'updated_at');
  assert.equal(updatedAt.changeable, false);

  const proposal = await s.agent.call('propose', { table: 'public.with_auto', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const auto = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'updated_at');
  assert.equal(auto.kind, 'automatic');
  assert.equal(auto.note, 'set by the database at write time');
  assert.equal(auto.before, '2026-01-01 00:00:00+00');
  assert.notEqual(auto.after, auto.before);
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<tr data-col="updated_at" data-kind="automatic">[\s\S]*?Set by the database at write time\./);

  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied');
  const row = (await rowsAsText(s.db, 'with_auto'))[0]!;
  assert.equal(row.v, 'y');
  assert.notEqual(row.updated_at, '2026-01-01 00:00:00+00');
  // After applying, the review also shows the text the database actually wrote.
  const applied = await s.browser.changeJson(proposal.change_id);
  assert.equal(applied.rows[0].changed.find((c: { column: string }) => c.column === 'updated_at').written, row.updated_at);

  const refusal = await s.agent.refusal('propose', { table: 'public.with_auto', reason: 'Set it by hand.', operations: [{ key: { id: '1' }, set: { updated_at: '2020-01-01 00:00:00+00' } }] });
  assert.match(refusal, /column "updated_at" is set by the database at write time/);
});

test('a trigger that sets a column the developer did not declare automatic: apply sees a different result than reviewed and writes nothing', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.undeclared_auto', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const cell = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'updated_at');
  assert.equal(cell.kind, 'database');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied');
  assert.match(status.status_reason, /different result than the review showed: row \["1"\], column "updated_at"/);
  assert.deepEqual(await rowsAsText(s.db, 'undeclared_auto'), [{ id: '1', v: 'x', updated_at: '2026-01-01 00:00:00+00' }]);
});

test('a table not given to Chopmark cannot be changed, and Chopmark says so', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.child', reason: 'Try anyway.', operations: [{ key: { id: '1' }, set: { parent_code: 'p1' } }] });
  assert.match(refusal, /Table "public\.child" was not given to Chopmark/);
});

test('init suggests possible automatic columns for a table whose trigger may set them', () => {
  assert.match(s.initOutput, /possible automatic columns \(set by a trigger on every update\?\): --automatic public\.undeclared_auto\.updated_at/);
});

test('accept unseen effects: a table with a statement-level trigger becomes supported, and every review of it says so', async () => {
  const t = table('public.accepted_stmt');
  assert.equal(t.supported, true);
  assert.equal(t.accept_unseen_effects, true);
  assert.ok(t.warnings.some((w: string) => /accept unseen effects is on/.test(w)));
  const proposal = await s.agent.call('propose', { table: 'public.accepted_stmt', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  assert.match(proposal.warnings[0], /accept unseen effects is on for this table/);
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<p class="warning"><strong>Accept unseen effects is on for this table\.<\/strong>/);
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
});
