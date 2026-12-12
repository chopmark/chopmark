// Section 4, which tables are supported: decided from the catalogs, reported by
// init and describe, and enforced at propose. Promise 7: it says no clearly.
//
// Design section 21.1 (launch scope 0.1): a table with any trigger that can fire
// on UPDATE (row, statement or constraint, enabled or not) cannot be changed, and
// nothing overrides that. init prints the reason and no command that would make
// the table supported. A trigger added after init stops the next change at
// propose; one added after the preview makes the change stale at apply.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE FUNCTION noop_statement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE FUNCTION bump_side() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN NEW; END $$;
CREATE TABLE row_trigger (id integer PRIMARY KEY, v text);
INSERT INTO row_trigger VALUES (1, 'x');
CREATE TRIGGER audit_row BEFORE UPDATE ON row_trigger FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE stmt_trigger (id integer PRIMARY KEY, v text);
INSERT INTO stmt_trigger VALUES (1, 'x');
CREATE TRIGGER after_statement AFTER UPDATE ON stmt_trigger FOR EACH STATEMENT EXECUTE FUNCTION noop_statement();
CREATE TABLE constraint_trigger (id integer PRIMARY KEY, v text);
INSERT INTO constraint_trigger VALUES (1, 'x');
CREATE CONSTRAINT TRIGGER checked_later AFTER UPDATE ON constraint_trigger DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE disabled_trigger (id integer PRIMARY KEY, v text);
INSERT INTO disabled_trigger VALUES (1, 'x');
CREATE TRIGGER asleep BEFORE UPDATE ON disabled_trigger FOR EACH ROW EXECUTE FUNCTION noop();
ALTER TABLE disabled_trigger DISABLE TRIGGER asleep;
CREATE TABLE with_auto (id integer PRIMARY KEY, v text, updated_at timestamptz NOT NULL DEFAULT '2026-01-01 00:00:00+00');
INSERT INTO with_auto VALUES (1, 'x', '2026-01-01 00:00:00+00');
CREATE TRIGGER set_updated_at BEFORE UPDATE ON with_auto FOR EACH ROW EXECUTE FUNCTION touch();
CREATE TABLE insert_only (id integer PRIMARY KEY, v text);
INSERT INTO insert_only VALUES (1, 'x');
CREATE TRIGGER on_insert BEFORE INSERT ON insert_only FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE parent (id integer PRIMARY KEY, code text UNIQUE, v text);
INSERT INTO parent VALUES (1, 'p1', 'x');
CREATE TABLE child (id integer PRIMARY KEY, parent_code text REFERENCES parent (code) ON UPDATE CASCADE);
INSERT INTO child VALUES (1, 'p1');
CREATE VIEW a_view AS SELECT id, v FROM with_auto;
CREATE TABLE later_trigger (id integer PRIMARY KEY, v text);
INSERT INTO later_trigger VALUES (1, 'x'), (2, 'x');
`;

const TABLES = [
  'public.no_pk',
  'public.with_rls',
  'public.with_rule',
  'public.odd_type',
  'public.side',
  'public.row_trigger',
  'public.stmt_trigger',
  'public.constraint_trigger',
  'public.disabled_trigger',
  'public.with_auto',
  'public.insert_only',
  'public.parent',
  'public.a_view',
  'public.later_trigger',
];

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: TABLES });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

const NOT_IN_THIS_RELEASE = 'changing a table with a trigger that runs on update is not supported in this release';

const UNSUPPORTED: [string, RegExp][] = [
  ['public.no_pk', /it has no primary key/],
  ['public.with_rls', /row-level security is enabled on it/],
  ['public.with_rule', /it has rules \(notify_on_update\)/],
  ['public.odd_type', /column "ratio": type double precision is not one whose text form Chopmark has validated/],
  ['public.a_view', /it is a view/],
  ['public.row_trigger', new RegExp(`trigger "audit_row" runs on update \\(a row trigger\\); ${NOT_IN_THIS_RELEASE}`)],
  ['public.stmt_trigger', new RegExp(`trigger "after_statement" runs on update \\(a statement-level trigger\\); ${NOT_IN_THIS_RELEASE}`)],
  ['public.constraint_trigger', new RegExp(`trigger "checked_later" runs on update \\(a constraint trigger\\); ${NOT_IN_THIS_RELEASE}`)],
  ['public.disabled_trigger', new RegExp(`trigger "asleep" runs on update \\(a row trigger\\); ${NOT_IN_THIS_RELEASE}`)],
  ['public.with_auto', new RegExp(`trigger "set_updated_at" runs on update \\(a row trigger\\); ${NOT_IN_THIS_RELEASE}`)],
];

for (const [name, reason] of UNSUPPORTED) {
  test(`unsupported table ${name}: refused with its reason at describe and at propose; the agent can still read it`, async () => {
    const t = table(name);
    assert.equal(t.supported, false);
    assert.ok(t.reasons.some((r: string) => reason.test(r)), `describe reasons: ${JSON.stringify(t.reasons)}`);
    const refusal = await s.agent.refusal('propose', { table: name, reason: 'Try anyway.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
    assert.match(refusal, new RegExp(`Table ${name.replace('.', '\\.')} is not supported`));
    assert.match(refusal, reason);
    // (Row-level security with no policy shows the reader no row; the read still runs.)
    const read = await s.agent.call('read', { sql: `SELECT v FROM ${name} ORDER BY 1 LIMIT 1` });
    assert.deepEqual(read.rows, name === 'public.with_rls' ? [] : [['x']]);
  });
}

test('init reported every unsupported table with its reason, and printed no option or command that would make one supported', () => {
  for (const [name, reason] of UNSUPPORTED) {
    const section = s.initOutput.split(`  ${name}: `)[1]?.split('\n  public.')[0] ?? '';
    assert.match(section, /NOT SUPPORTED/, `init output for ${name}`);
    assert.match(section, reason, `init reason for ${name}`);
  }
  assert.match(s.initOutput, /Some tables are not supported: the agent can read them, but Chopmark will refuse changes to them\. No option of init changes that/);
  for (const gone of ['--acknowledge-trigger', '--automatic', '--accept-unseen-effects', 'init --replace', 'acknowledge', 'automatic']) {
    assert.ok(!s.initOutput.includes(gone), `init printed ${gone}:\n${s.initOutput}`);
  }
});

test('describe says nothing of acknowledged triggers, automatic columns or unseen effects', () => {
  for (const t of described.tables) {
    for (const gone of ['acknowledged_triggers', 'accept_unseen_effects', 'warnings']) assert.ok(!(gone in t), `${t.table} has ${gone}`);
  }
  assert.ok(!table('public.with_auto').columns.some((c: { note?: string }) => /automatic/.test(c.note ?? '')));
});

test('a trigger on insert only does not fire on update, so it does not count', async () => {
  assert.equal(table('public.insert_only').supported, true, JSON.stringify(table('public.insert_only').reasons));
  const proposal = await s.agent.call('propose', { table: 'public.insert_only', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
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
  assert.ok(!('warnings' in ok), 'propose returned warnings');
});

test('a table not given to Chopmark cannot be changed, and Chopmark says so', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.child', reason: 'Try anyway.', operations: [{ key: { id: '1' }, set: { parent_code: 'p1' } }] });
  assert.match(refusal, /Table "public\.child" was not given to Chopmark/);
});

test('a trigger added after the preview makes the change stale at apply; the trigger never runs and nothing is written', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later_trigger', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  await s.db.query('CREATE TRIGGER bump_side BEFORE UPDATE ON later_trigger FOR EACH ROW EXECUTE FUNCTION bump_side()');
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /the table triggers changed|trigger "bump_side" runs on update/);
    assert.equal((await rowsAsText(s.db, 'later_trigger'))[0]!.v, 'x');
    assert.equal((await rowsAsText(s.db, 'side'))[0]!.n, '0', 'the trigger ran');
    // And the next proposal is refused at propose, before any preview runs.
    const refusal = await s.agent.refusal('propose', { table: 'public.later_trigger', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'y' } }] });
    assert.match(refusal, new RegExp(`trigger "bump_side" runs on update \\(a row trigger\\); ${NOT_IN_THIS_RELEASE}`));
    assert.equal((await rowsAsText(s.db, 'side'))[0]!.n, '0', 'the trigger ran in a preview');
  } finally {
    await s.db.query('DROP TRIGGER bump_side ON later_trigger');
  }
});

test('a trigger added after init is refused at propose: the rules of init hold at every proposal', async () => {
  await s.db.query('CREATE TRIGGER audit_later AFTER UPDATE ON later_trigger FOR EACH STATEMENT EXECUTE FUNCTION noop_statement()');
  try {
    const refusal = await s.agent.refusal('propose', { table: 'public.later_trigger', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] });
    assert.match(refusal, /Table public\.later_trigger is not supported/);
    assert.match(refusal, new RegExp(`trigger "audit_later" runs on update \\(a statement-level trigger\\); ${NOT_IN_THIS_RELEASE}`));
  } finally {
    await s.db.query('DROP TRIGGER audit_later ON later_trigger');
  }
  // With the trigger gone, the table can be changed again.
  const proposal = await s.agent.call('propose', { table: 'public.later_trigger', reason: 'Change v.', operations: [{ key: { id: '2' }, set: { v: 'z' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
});

test('a change an earlier version previewed under the removed rules is never applied: approved, it ends stale, saying why, and nothing is written', async () => {
  for (const [field, value, said] of [
    ['acknowledgedTriggers', ['audit_row'], /acknowledged triggers \(audit_row\)/],
    ['automaticColumns', ['v'], /automatic columns \(v\)/],
    ['acceptUnseenEffects', true, /accept unseen effects/],
  ] as const) {
    const proposal = await s.agent.call('propose', { table: 'public.insert_only', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: `by ${field}` } }] });
    // The record as an earlier build wrote it: the same change, with what its rules allowed.
    const path = join(s.dataDir, 'changes', `${proposal.change_id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    for (const gone of ['acknowledgedTriggers', 'automaticColumns', 'acceptUnseenEffects']) assert.ok(!(gone in record), `a new record holds ${gone}`);
    record[field] = value;
    writeFileSync(path, JSON.stringify(record, null, 2));
    const before = (await rowsAsText(s.db, 'insert_only'))[0]!.v;
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /This change was previewed by an earlier version of Chopmark under rules that are not supported in this release/);
    assert.match(status.status_reason, said);
    assert.equal((await rowsAsText(s.db, 'insert_only'))[0]!.v, before, 'the change was written');
    assert.equal((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [proposal.change_id])).rows[0].n, '0');
  }
});
