// Design section 23, D2: support is decided per action. A trigger stops only the
// action it fires on. init grants the writer INSERT and DELETE only where the table
// supports them, and --actions narrows that; the configuration records what was
// granted, and the privilege check expects exactly that. A table set up by release
// 0.2 has UPDATE only: an insert or a delete is refused, saying to run init --replace.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, reportOf, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE stamped (id integer PRIMARY KEY, v text);
INSERT INTO stamped VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_insert BEFORE INSERT ON stamped FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE kept (id integer PRIMARY KEY, v text);
INSERT INTO kept VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_delete AFTER DELETE ON kept FOR EACH STATEMENT EXECUTE FUNCTION noop();
CREATE TABLE touched (id integer PRIMARY KEY, v text);
INSERT INTO touched VALUES (1, 'a'), (2, 'b');
CREATE TRIGGER on_update BEFORE UPDATE ON touched FOR EACH ROW EXECUTE FUNCTION noop();
CREATE TABLE narrow (id integer PRIMARY KEY, v text, made timestamptz DEFAULT now());
INSERT INTO narrow VALUES (1, 'a'), (2, 'b');
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.stamped', 'public.kept', 'public.touched', 'public.narrow'] });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  return described.tables.find((t: any) => t.table === name);
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('actions: a trigger stops only the action it fires on, in describe and at propose', async () => {
  const stamped = table('public.stamped');
  assert.deepEqual([stamped.actions.update.possible, stamped.actions.insert.possible, stamped.actions.delete.possible], [true, false, true]);
  assert.match(stamped.actions.insert.reasons[0], /trigger "on_insert" runs on insert \(a row trigger\); changing a table with a trigger that runs on insert is not supported in this release/);
  const insert = await s.agent.refusal('propose', { table: 'public.stamped', reason: 'Add.', operations: [{ insert: { id: '3', v: 'c' } }] });
  assert.match(insert, /^Rows cannot be inserted into public\.stamped: trigger "on_insert" runs on insert/);
  const kept = table('public.kept');
  assert.deepEqual([kept.actions.update.possible, kept.actions.insert.possible, kept.actions.delete.possible], [true, true, false]);
  const del = await s.agent.refusal('propose', { table: 'public.kept', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(del, /^Rows cannot be deleted from public\.kept: trigger "on_delete" runs on delete \(a statement-level trigger\)/);
  // A trigger on update: updates refused as in release 0.2; inserts and deletes go through.
  const touched = table('public.touched');
  assert.equal(touched.supported, false, 'supported says whether the table can be updated, as before');
  assert.deepEqual([touched.actions.insert.possible, touched.actions.delete.possible], [true, true]);
  const add = await s.agent.call('propose', { table: 'public.touched', reason: 'Add.', operations: [{ insert: { id: '3', v: 'c' } }] });
  assert.equal((await approve(add.change_id)).status, 'applied');
  const remove = await s.agent.call('propose', { table: 'public.touched', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.equal((await approve(remove.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'touched')).map((r) => r.id),
    ['2', '3'],
  );
});

test('actions: a trigger on insert added after an insert\'s review makes it stale, and the trigger never runs', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.narrow', reason: 'Add.', operations: [{ insert: { id: '30', v: 'x' } }] });
  await s.db.query('CREATE SEQUENCE fired; CREATE FUNCTION count_it() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM nextval(\'public.fired\'); RETURN NEW; END $$');
  await s.db.query('CREATE TRIGGER late_insert BEFORE INSERT ON narrow FOR EACH ROW EXECUTE FUNCTION count_it()');
  try {
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /The table changed since the review: the table triggers changed/);
    assert.equal((await s.db.query('SELECT is_called::text AS c FROM fired')).rows[0].c, 'false', 'the trigger ran');
    assert.ok(!(await rowsAsText(s.db, 'narrow')).some((r) => r.id === '30'));
  } finally {
    await s.db.query('DROP TRIGGER late_insert ON narrow; DROP FUNCTION count_it(); DROP SEQUENCE fired');
  }
});

test('actions: init reports each table per action and grants only what each supports', async () => {
  assert.equal(reportOf(s.initOutput, 'public.stamped').status, 'update, delete');
  assert.match(reportOf(s.initOutput, 'public.stamped').text, /^No insert: /);
  assert.deepEqual(reportOf(s.initOutput, 'public.narrow'), { status: 'update, insert, delete', text: '' });
  const made = table('public.narrow').columns.find((c: any) => c.name === 'made');
  assert.equal(made.insert, 'left out, the database sets the time when the change is proposed');
  assert.match(s.initOutput, /GRANT SELECT, UPDATE, DELETE ON TABLE "public"\."stamped" TO "chopmark_writer"/);
  assert.match(s.initOutput, /GRANT SELECT, UPDATE, INSERT ON TABLE "public"\."kept" TO "chopmark_writer"/);
  assert.match(unwrapped(s.initOutput), /Only changing the table itself lifts what it does not support; init cannot\./);
  const config = JSON.parse(readFileSync(join(s.dataDir, 'config.json'), 'utf8'));
  const recorded = Object.fromEntries(config.tables.map((t: any) => [t.name, t.actions]));
  assert.deepEqual(recorded, { stamped: ['update', 'delete'], kept: ['update', 'insert'], touched: ['insert', 'delete'], narrow: ['update', 'insert', 'delete'] });
  const grants = await s.db.query(
    "SELECT has_table_privilege('chopmark_writer', 'stamped', 'INSERT')::text AS stamped_insert, has_table_privilege('chopmark_writer', 'touched', 'UPDATE')::text AS touched_update",
  );
  assert.deepEqual(grants.rows[0], { stamped_insert: 'false', touched_update: 'false' });
});

test('actions: a grant Chopmark did not make for an action is refused by the privilege check', async () => {
  await s.db.query('GRANT INSERT ON stamped TO chopmark_writer');
  try {
    const said = await s.agent.refusal('propose', { table: 'public.narrow', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'z' } }] });
    assert.match(said, /chopmark_writer can INSERT on public\.stamped through a grant Chopmark did not make/);
    assert.match(said, /REVOKE INSERT ON TABLE "public"\."stamped" FROM "chopmark_writer";/);
  } finally {
    await s.db.query('REVOKE INSERT ON stamped FROM chopmark_writer');
  }
});

test('actions: --actions narrows what init grants, and an action it left out is refused with the way to grant it', async () => {
  const dir = join(s.projectDir, 'narrowed');
  const port = await freePort();
  const init = await runCli(
    ['init', '--dir', dir, '--tables', 'public.narrow', '--role-prefix', 'narrowed', '--actions', 'update', '--port', String(port), '--approver', 'test reviewer', '--apply'],
    { cwd: s.projectDir, env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE } },
  );
  assert.equal(init.code, 0, init.stdout + init.stderr);
  assert.deepEqual(reportOf(init.stdout, 'public.narrow'), { status: 'update', text: 'Left out by --actions: insert, delete' });
  assert.match(init.stdout, /GRANT SELECT, UPDATE ON TABLE "public"\."narrow" TO "narrowed_writer"/);
  const token = /\n {2}Header\n {4}Authorization: Bearer ([A-Za-z0-9_-]{43})\n/.exec(init.stdout)![1]!;
  const server = await startServer({ cwd: s.projectDir, dir, port });
  const agent = await connectAgent(server.base, token);
  try {
    const narrow = (await agent.call('describe', {})).tables[0];
    assert.equal(narrow.actions.insert.possible, false);
    // No insert notes when the agent cannot insert (design section 23.15, R7).
    assert.ok(narrow.columns.every((c: any) => !('insert' in c)), JSON.stringify(narrow.columns));
    assert.match(narrow.actions.insert.reasons[0], /^init did not grant Chopmark's writer role INSERT on public\.narrow \(the table did not support it when init ran, or --actions left it out\), so it may not insert into public\.narrow\. To grant it, run chopmark init --replace/);
    const said = await agent.refusal('propose', { table: 'public.narrow', reason: 'Remove.', operations: [{ delete: { id: '2' } }] });
    assert.match(said, /^init did not grant Chopmark's writer role DELETE on public\.narrow/);
    assert.match(server.output(), /\nTables for the agent\n {2}public\.narrow {3}update\n +No insert: init did not grant/);
  } finally {
    await agent.close();
    await server.stop();
  }
});

test('actions: --actions takes only update, insert and delete', async () => {
  for (const [value, said] of [
    ['upsert', /--actions takes update, insert and delete, separated by commas; "upsert" is not one of them\./],
    ['insert,insert', /--actions names insert twice\./],
  ] as const) {
    const result = await runCli(['init', '--actions', value], { cwd: s.projectDir });
    assert.equal(result.code, 2);
    assert.match(unwrapped(result.stderr), said);
  }
});

test('actions: a configuration release 0.2 wrote takes updates only; an insert or delete says to run init --replace', async () => {
  const path = join(s.dataDir, 'config.json');
  const now = readFileSync(path, 'utf8');
  const config = JSON.parse(now);
  // Release 0.2 recorded each table by its schema and name only, and granted UPDATE only.
  config.tables = config.tables.map((t: any) => ({ schema: t.schema, name: t.name }));
  await s.agent.close().catch(() => {});
  await s.server.stop();
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  try {
    // The grants this release made are more than such a configuration records: refused.
    await assert.rejects(startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port }), (e: Error) => /chopmark_writer can DELETE, INSERT on public\.touched through a grant Chopmark did not make/.test(unwrapped(e.message)));
    // As release 0.2 left the database: no INSERT or DELETE for the writer.
    await s.db.query('REVOKE INSERT, DELETE ON stamped, kept, touched, narrow FROM chopmark_writer');
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
    s.agent = await connectAgent(s.server.base, s.token);
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
    const said = await s.agent.refusal('propose', { table: 'public.narrow', reason: 'Add.', operations: [{ insert: { id: '9', v: 'x' } }] });
    assert.equal(
      said,
      'Chopmark was set up for public.narrow by an earlier version, which granted its writer role updates only, so it may not insert into public.narrow. To grant it, run chopmark init --replace (with the same --dir). Nothing was proposed.',
    );
    const update = await s.agent.call('propose', { table: 'public.narrow', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
    assert.equal((await approve(update.change_id)).status, 'applied');
  } finally {
    await s.agent.close().catch(() => {});
    await s.server.stop();
    writeFileSync(path, now, { mode: 0o600 });
    await s.db.query('GRANT DELETE ON stamped TO chopmark_writer; GRANT INSERT ON kept TO chopmark_writer; GRANT INSERT, DELETE ON touched, narrow TO chopmark_writer');
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
    s.agent = await connectAgent(s.server.base, s.token);
    s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  }
});
