// Design section 23.16: after two hands-on tests of the built program. The tests of S1,
// S2, S3 and S5 were written first and failed on the build the automated testers used.
//   S1  Extended statistics: the planner folds the constant parts of a statistics
//       object's expressions whenever it plans a query on the table, so a user function
//       there runs in every preview and apply, and in the key checks of the tables at the
//       other end of a key. Judged like an index expression, kept in the stored shape, and
//       refused on the marker tables. (Also in release 0.2.0, for updates.)
//   S2  constraint_exclusion = on makes the planner load and fold a key partner's CHECK
//       constraints: Chopmark fixes it off in its sessions.
//   S3  A domain's default changed while an insert's preview runs: the preview is refused.
//   S5  Names that print the same are told apart: shown quoted whenever they are not a
//       plain lower-case identifier, and what describe shows is what propose takes.
// And, written with the fixes:
//   S4  Schema changes Postgres does not hold back for a running write (a domain's
//       constraint, CREATE INDEX CONCURRENTLY): the change is refused or stale, and no row
//       is written. The code may run once before Chopmark notices; that is the known limit.
//   S6  Before and after that differ only in white space at their ends are said to.
//   S7  A date or time without a zone filled from the clock is said to be in UTC, with a
//       warning when the database's sessions start in another zone.
//   S8  Messages: an unknown field, an undo of rows already gone, the undo's heading, the
//       short undo sentence, the count of filled cells.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, decodeHtml, startServer, waitFor } from './helpers/chopmark.ts';
import { skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const ZW = '​';

// Statistics on expressions came with Postgres 14. Before 14 the three objects whose expressions
// call public.bump() are not made and their cases are skipped; the cases about a statistics
// object as such (added after the review, on a marker table) use one on plain columns there.
const NO_EXPRESSION_STATS = skipBefore(14, 'statistics on expressions');
/** The statement, from Postgres 14 on; nothing before. */
const onExpressions = (sql: string) => (NO_EXPRESSION_STATS ? '' : sql);

const SUPERUSER = `
CREATE SEQUENCE public.probe_seq;
GRANT USAGE, SELECT ON SEQUENCE public.probe_seq TO PUBLIC;
CREATE FUNCTION public.bump() RETURNS int LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN 1; END $$;
CREATE FUNCTION public.stamp() RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN RETURN 'stamp-' || nextval('public.probe_seq'); END $$;
CREATE FUNCTION public.audit_ok(text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SECURITY DEFINER SET search_path = pg_catalog
  AS $$ BEGIN PERFORM nextval('public.probe_seq'); RETURN true; END $$;
`;

const SCHEMA = `
CREATE TABLE stats_t (id integer PRIMARY KEY, a integer NOT NULL, b text);
INSERT INTO stats_t VALUES (1, 10, 'x'), (2, 20, 'y');
${onExpressions('CREATE STATISTICS stats_t_s ON (a + public.bump()), b FROM stats_t;')}
CREATE TABLE stats_parent (id integer PRIMARY KEY, label text);
INSERT INTO stats_parent VALUES (1, 'p1'), (2, 'p2');
${onExpressions('CREATE STATISTICS stats_parent_s ON (id + public.bump()), label FROM stats_parent;')}
CREATE TABLE stats_child (id integer PRIMARY KEY, parent_id integer REFERENCES stats_parent (id), note text);
INSERT INTO stats_child VALUES (1, 1, 'c1');
CREATE TABLE later_stats (id integer PRIMARY KEY, a integer NOT NULL, b text);
INSERT INTO later_stats VALUES (1, 10, 'x');
CREATE TABLE checked (id integer PRIMARY KEY, label text, CHECK (id > 0 OR public.bump() = 1));
INSERT INTO checked VALUES (1, 'a'), (2, 'b');
CREATE TABLE checker (id integer PRIMARY KEY, checked_id integer REFERENCES checked (id));
CREATE DOMAIN status_t AS text DEFAULT 'new';
CREATE TABLE customers (id integer PRIMARY KEY, name text);
INSERT INTO customers VALUES (1, 'a'), (2, 'b');
CREATE TABLE orders (id integer PRIMARY KEY, customer_id integer REFERENCES customers (id), status status_t);
CREATE SCHEMA "a.b";
CREATE SCHEMA a;
CREATE TABLE "a.b".c (id integer PRIMARY KEY, v text);
INSERT INTO "a.b".c VALUES (1, 'row of "a.b".c');
CREATE TABLE a."b.c" (id integer PRIMARY KEY, v text);
INSERT INTO a."b.c" VALUES (1, 'row of a."b.c"');
CREATE TABLE accounts (id integer PRIMARY KEY, role text, "role${ZW}" text);
INSERT INTO accounts VALUES (1, 'viewer', 'viewer');
CREATE TABLE "accounts " (id integer PRIMARY KEY, role text);
INSERT INTO "accounts " VALUES (1, 'viewer');
CREATE DOMAIN code_t AS text;
CREATE TABLE raced (id integer PRIMARY KEY, customer_id integer REFERENCES customers (id), code code_t);
INSERT INTO raced VALUES (1, 1, 'x1');
CREATE TABLE spaced (id integer PRIMARY KEY, body text);
INSERT INTO spaced VALUES (1, 'viewer'), (2, 'viewer');
CREATE TABLE stamped (id integer PRIMARY KEY, made timestamp DEFAULT now(), day date DEFAULT current_date, at timestamptz DEFAULT now(), note text);
CREATE SEQUENCE cached_seq CACHE 10;
CREATE TABLE cached (id integer PRIMARY KEY DEFAULT nextval('cached_seq'), body text);
ALTER SEQUENCE cached_seq OWNED BY cached.id;
INSERT INTO cached (body) VALUES ('one'), ('two');
CREATE TABLE plain (id integer PRIMARY KEY, v text, w text);
CREATE TABLE regions (id integer PRIMARY KEY, name text) PARTITION BY RANGE (id);
CREATE TABLE regions_low PARTITION OF regions FOR VALUES FROM (0) TO (100);
INSERT INTO regions VALUES (1, 'r1');
${onExpressions('CREATE STATISTICS regions_low_s ON (id + public.bump()), name FROM regions_low;')}
CREATE TABLE stores (id integer PRIMARY KEY, region_id integer REFERENCES regions (id), note text);
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: [
      'public.stats_t',
      'public.stats_parent',
      'public.stats_child',
      'public.later_stats',
      'public.checked',
      'public.checker',
      'public.customers',
      'public.orders',
      'public.accounts',
      'public.raced',
      'public.spaced',
      'public.stamped',
      'public.cached',
      'public.plain',
      'public.regions',
      'public.regions_low',
      'public.stores',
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
  return (await s.db.query("SELECT last_value::text || '/' || is_called::text AS v FROM public.probe_seq")).rows[0].v;
}

async function restart(): Promise<void> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
}

test('S1: a statistics object whose expression calls a user function makes the table unsupported, and it never runs', { skip: NO_EXPRESSION_STATS }, async () => {
  const before = await probe();
  const { isError, text } = await s.agent.raw('propose', { table: 'public.stats_t', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'changed' } }] });
  assert.equal(await probe(), before, `public.bump() ran in the preview, which answered: ${text.slice(0, 160)}`);
  assert.ok(isError, text);
  assert.match(text, /Table public\.stats_t is not supported: statistics stats_t_s runs public\.bump\(\), which is not built into Postgres/);
  const t = (await s.agent.call('describe', {})).tables.find((x: any) => x.table === 'public.stats_t');
  for (const action of ['update', 'insert', 'delete']) assert.equal(t.actions[action].possible, false, action);
  assert.match(t.actions.insert.reasons.join(' '), /statistics stats_t_s runs public\.bump\(\), which is not built into Postgres; what it does when a row is inserted/);
});

test('S1: the statistics of the table at the other end of a key count, as its indexes do', { skip: NO_EXPRESSION_STATS }, async () => {
  const before = await probe();
  const { isError, text } = await s.agent.raw('propose', { table: 'public.stats_child', reason: 'Add.', operations: [{ insert: { id: '2', parent_id: '2', note: 'c2' } }] });
  assert.equal(await probe(), before, `public.bump() ran in the key's check, which answered: ${text.slice(0, 160)}`);
  assert.ok(isError, text);
  assert.match(text, /\(statistics stats_parent_s of public\.stats_parent\) runs public\.bump\(\)/);
});

test('S1: the statistics of a partition of the table at the other end of a key count too', { skip: NO_EXPRESSION_STATS }, async () => {
  const before = await probe();
  const { isError, text } = await s.agent.raw('propose', { table: 'public.stores', reason: 'Add.', operations: [{ insert: { id: '1', region_id: '1' } }] });
  assert.equal(await probe(), before, `public.bump() ran in the key's check, which answered: ${text.slice(0, 160)}`);
  assert.ok(isError, text);
  assert.match(text, /statistics regions_low_s of public\.regions_low\) runs public\.bump\(\)/);
});

test('S1: a statistics object added after the review makes the change stale', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later_stats', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'changed' } }] });
  await s.db.query(NO_EXPRESSION_STATS ? 'CREATE STATISTICS later_stats_s ON a, b FROM later_stats' : 'CREATE STATISTICS later_stats_s ON (a + 1), b FROM later_stats');
  try {
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.match(status.status_reason, /statistics/);
    assert.equal((await rowsAsText(s.db, 'later_stats'))[0]!.b, 'x');
  } finally {
    await s.db.query('DROP STATISTICS later_stats_s');
  }
});

test('S1: statistics on the marker table stop the apply', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later_stats', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'marked' } }] });
  await s.db.query(
    NO_EXPRESSION_STATS
      ? 'CREATE STATISTICS chopmark.applied_s ON digest, approver FROM chopmark.applied'
      : 'CREATE STATISTICS chopmark.applied_s ON (length(digest) + public.bump()), approver FROM chopmark.applied',
  );
  // Design section 23.17, T4: checked from the catalogs before the marker tables are read,
  // so the function never runs.
  const before = await probe();
  try {
    const status = await approve(proposal.change_id);
    assert.equal(await probe(), before, `public.bump() ran before apply refused: ${status.status}: ${status.status_reason}`);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.match(status.status_reason, /chopmark\.applied has extended statistics \(chopmark\.applied_s\)/);
    assert.equal((await rowsAsText(s.db, 'later_stats'))[0]!.b, 'x');
  } finally {
    await s.db.query('DROP STATISTICS chopmark.applied_s');
  }
});

test('S1: statistics on chopmark.installation stop the apply before it is read (design section 23.17, T4)', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.later_stats', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'marked' } }] });
  await s.db.query(
    NO_EXPRESSION_STATS
      ? 'CREATE STATISTICS chopmark.installation_s ON id, created_at FROM chopmark.installation'
      : 'CREATE STATISTICS chopmark.installation_s ON (length(id) + public.bump()), created_at FROM chopmark.installation',
  );
  const before = await probe();
  try {
    const status = await approve(proposal.change_id);
    assert.equal(await probe(), before, `public.bump() ran before apply refused: ${status.status}: ${status.status_reason}`);
    assert.equal(status.status, 'not applied', status.status_reason);
    assert.match(status.status_reason, /chopmark\.installation has extended statistics \(chopmark\.installation_s\)/);
    // A preview does not read chopmark.installation either.
    const said = await s.agent.refusal('propose', { table: 'public.later_stats', reason: 'Change b.', operations: [{ key: { id: '1' }, set: { b: 'again' } }] });
    assert.match(said, /Chopmark will not read its marker tables: .*chopmark\.installation has extended statistics/);
    assert.equal(await probe(), before, 'public.bump() ran in the preview');
  } finally {
    await s.db.query('DROP STATISTICS chopmark.installation_s');
  }
});

test('S2: with constraint_exclusion on for the database, a key\'s check does not fold the other table\'s CHECK constraints', async () => {
  await s.db.query('ALTER DATABASE app SET constraint_exclusion = on');
  try {
    const before = await probe();
    const { isError, text } = await s.agent.raw('propose', { table: 'public.checker', reason: 'Add.', operations: [{ insert: { id: '1', checked_id: '1' } }] });
    assert.equal(await probe(), before, `public.bump() in public.checked's CHECK ran in the key's check, which answered: ${text.slice(0, 160)}`);
    assert.ok(!isError, text);
  } finally {
    await s.db.query('ALTER DATABASE app RESET constraint_exclusion');
  }
});

test('S3: a domain default changed while an insert\'s preview runs refuses the preview', async () => {
  const app = await s.cluster.connect('app');
  const migration = await s.cluster.connect('app');
  try {
    await app.query('BEGIN');
    await app.query('SELECT * FROM customers WHERE id = 1 FOR UPDATE');
    const proposal = s.agent.raw('propose', {
      table: 'public.orders',
      reason: 'Two new orders.',
      operations: [{ insert: { id: '10', customer_id: '1' } }, { insert: { id: '11', customer_id: '2' } }],
    });
    // The preview's first row waits on the key's check of customer 1.
    await waitFor('the preview to wait on the row lock', async () => {
      const r = await s.db.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'chopmark preview' AND wait_event_type = 'Lock'");
      return r.rowCount! > 0;
    });
    await migration.query('ALTER DOMAIN status_t SET DEFAULT public.stamp()');
    await app.query('COMMIT');
    const { isError, text } = await proposal;
    assert.ok(isError, `the preview was accepted with the new default: ${text.slice(0, 400)}`);
    assert.match(text, /The table's defaults changed while the preview ran: column "status"/);
    assert.equal((await rowsAsText(s.db, 'orders')).length, 0);
  } finally {
    await migration.query('ALTER DOMAIN status_t SET DEFAULT \'new\'').catch(() => {});
    await app.end();
    await migration.end();
  }
});

test('S5: names that print the same are told apart, and what describe shows is what propose takes', async () => {
  // Choose the three tables that --tables cannot name, as init does when they are chosen by
  // number: recorded in the configuration, with the grants init makes.
  const path = join(s.dataDir, 'config.json');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const all = ['update', 'insert', 'delete'];
  config.tables.push({ schema: 'a.b', name: 'c', actions: all }, { schema: 'a', name: 'b.c', actions: all }, { schema: 'public', name: 'accounts ', actions: all });
  await s.agent.close().catch(() => {});
  await s.server.stop();
  writeFileSync(path, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  await s.db.query(`
    GRANT USAGE ON SCHEMA "a.b", a TO chopmark_reader, chopmark_writer;
    GRANT SELECT ON "a.b".c, a."b.c", public."accounts " TO chopmark_reader;
    GRANT SELECT, UPDATE, INSERT, DELETE ON "a.b".c, a."b.c", public."accounts " TO chopmark_writer;
  `);
  await restart();
  const shown: string[] = (await s.agent.call('describe', {})).tables.map((t: any) => t.table);
  for (const want of ['public.accounts', '"a.b".c', 'a."b.c"', 'public."accounts "']) assert.ok(shown.includes(want), `describe shows ${JSON.stringify(shown)}`);
  assert.equal(new Set(shown).size, shown.length, `two tables print the same: ${JSON.stringify(shown)}`);
  for (const [table, value] of [['"a.b".c', 'row of "a.b".c'], ['a."b.c"', 'row of a."b.c"']] as const) {
    const proposal = await s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
    assert.equal(proposal.table, table);
    assert.equal(proposal.rows[0].cells.find((c: any) => c.column === 'v').before, value, 'the proposal reached another table');
    const page = await s.browser.open(proposal.change_id);
    assert.equal(decodeHtml(/<title>([\s\S]*?)<\/title>/.exec(page.html)![1]!).includes(table), true, 'title');
    // Design section 26.6: the change's title, the pane's h2, names the table as describe does.
    assert.ok(decodeHtml(/<h2 class="d-title"[^>]*>([\s\S]*?)<\/h2>/.exec(page.html)![1]!.replace(/<[^>]*>/g, '')).endsWith(` ${table}`), 'the title of the change');
    await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
  }
  const spaced = await s.agent.call('propose', { table: 'public."accounts "', reason: 'Promote.', operations: [{ key: { id: '1' }, set: { role: 'admin' } }] });
  assert.equal(spaced.table, 'public."accounts "');
  await s.browser.decide(spaced.change_id, 'reject', PASSPHRASE);
  // A column whose name holds a character that does not show is shown quoted, and flagged.
  const hidden = await s.agent.call('propose', { table: 'public.accounts', reason: 'Promote.', operations: [{ key: { id: '1' }, set: { [`role${ZW}`]: 'admin' } }] });
  assert.equal(hidden.rows[0].cells.find((c: any) => c.kind === 'asked').column, `"role${ZW}"`);
  const page = await s.browser.open(hidden.change_id);
  // Design section 26.6: the column's header names it, quoted, with the hidden character as the
  // token, in place; the name is listed with the flagged values, with a link to the header.
  const header = new RegExp(`<th scope="col" class="hc" id="(h-\\d+)" tabindex="-1" data-col="role${ZW}" title="&quot;role&lt;U\\+200B&gt;&quot;"><span class="th-n">([\\s\\S]*?)</span><span class="ty">`).exec(page.html);
  assert.ok(header, 'the column has its header');
  const name = `<span class="name">&quot;role<span class="tok" data-u="U+200B" title="a character that does not show"><span class="vh">${ZW}</span></span>&quot;</span>`;
  assert.equal(header[2], name);
  const flag = /<div class="flag-row" data-flag="unseen"><span class="f-where">Column <b>([\s\S]*?)<\/b><\/span><span class="f-what">([\s\S]*?)<\/span><a class="f-go link hit" href="#([^"]+)" data-act="show">/.exec(page.html);
  assert.ok(flag, 'the column name is flagged');
  assert.equal(flag[1], name);
  assert.match(flag[2]!, /^<b>Hidden characters\.<\/b> <span class="note flag" data-unseen="U\+200B">This name holds a character that does not show/);
  assert.equal(flag[3], header[1], 'the flag links to the column');
  await s.browser.decide(hidden.change_id, 'reject', PASSPHRASE);
});

async function waitingOnLock(application: string): Promise<void> {
  await waitFor(`${application} to wait on a lock`, async () => {
    const r = await s.db.query("SELECT 1 FROM pg_stat_activity WHERE application_name = $1 AND wait_event_type = 'Lock'", [application]);
    return r.rowCount! > 0;
  });
}

test('S4: a domain constraint added while an insert\'s preview waits: refused, and no row written', async (t) => {
  const app = await s.cluster.connect('app');
  const migration = await s.cluster.connect('app');
  const rowsBefore = await rowsAsText(s.db, 'raced');
  try {
    await app.query('BEGIN');
    await app.query('SELECT * FROM customers WHERE id = 1 FOR UPDATE');
    const proposal = s.agent.raw('propose', {
      table: 'public.raced',
      reason: 'Two rows.',
      operations: [{ insert: { id: '10', customer_id: '1', code: 'a' } }, { insert: { id: '11', customer_id: '2', code: 'b' } }],
    });
    await waitingOnLock('chopmark preview');
    await migration.query('ALTER DOMAIN code_t ADD CONSTRAINT code_audit CHECK (public.audit_ok(VALUE)) NOT VALID');
    await app.query('COMMIT');
    const { isError, text } = await proposal;
    t.diagnostic(`preview: ${text.slice(0, 300)}; ${await probe()}`);
    assert.ok(isError, `the preview was accepted: ${text.slice(0, 300)}`);
    assert.match(text, /changed while the preview ran|not supported|cannot be inserted/);
    assert.deepEqual(await rowsAsText(s.db, 'raced'), rowsBefore);
  } finally {
    await migration.query('ALTER DOMAIN code_t DROP CONSTRAINT IF EXISTS code_audit').catch(() => {});
    await app.query('ROLLBACK').catch(() => {});
    await app.end();
    await migration.end();
  }
});

test('S4: a domain constraint added while an update\'s apply waits: not applied, and the row as it was', async (t) => {
  const app = await s.cluster.connect('app');
  const migration = await s.cluster.connect('app');
  try {
    const proposal = await s.agent.call('propose', { table: 'public.raced', reason: 'Recode.', operations: [{ key: { id: '1' }, set: { code: 'x2' } }] });
    await app.query('BEGIN');
    await app.query('SELECT * FROM raced WHERE id = 1 FOR UPDATE');
    const decided = s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    await waitingOnLock('chopmark apply');
    await migration.query('ALTER DOMAIN code_t ADD CONSTRAINT code_audit CHECK (public.audit_ok(VALUE)) NOT VALID');
    await app.query('COMMIT');
    assert.equal((await decided).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    t.diagnostic(`apply: ${status.status}: ${status.status_reason}; ${await probe()}`);
    assert.ok(['stale', 'not applied'].includes(status.status), `${status.status}: ${status.status_reason}`);
    assert.equal((await rowsAsText(s.db, 'raced'))[0]!.code, 'x1');
  } finally {
    await migration.query('ALTER DOMAIN code_t DROP CONSTRAINT IF EXISTS code_audit').catch(() => {});
    await app.query('ROLLBACK').catch(() => {});
    await app.end();
    await migration.end();
  }
});

test('S4: an index built concurrently while an insert\'s preview waits: refused or stale, and no row written', async (t) => {
  const app = await s.cluster.connect('app');
  const migration = await s.cluster.connect('app');
  const blocker = await s.cluster.connect('app');
  const rowsBefore = await rowsAsText(s.db, 'raced');
  let cic: Promise<string> | undefined;
  try {
    // A session that holds the table keeps the index build parked after its first step.
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE raced IN ROW EXCLUSIVE MODE');
    await app.query('BEGIN');
    await app.query('SELECT * FROM customers WHERE id = 1 FOR UPDATE');
    const proposal = s.agent.raw('propose', {
      table: 'public.raced',
      reason: 'Two rows.',
      operations: [{ insert: { id: '20', customer_id: '1', code: 'a' } }, { insert: { id: '21', customer_id: '2', code: 'b' } }],
    });
    await waitingOnLock('chopmark preview');
    await migration.query("SET application_name = 'migration'");
    cic = migration.query('CREATE INDEX CONCURRENTLY raced_code_salted ON raced ((code || public.bump()::text))').then(
      () => 'done',
      (e: Error) => `failed: ${e.message}`,
    );
    await waitingOnLock('migration');
    await app.query('COMMIT');
    const { isError, text } = await proposal;
    t.diagnostic(`preview: ${text.slice(0, 300)}; ${await probe()}`);
    if (isError) {
      assert.match(text, /changed while the preview ran|not supported|cannot be inserted/);
    } else {
      // Not seen in the preview: the apply sees it.
      await blocker.query('COMMIT');
      await cic;
      const id = JSON.parse(text).change_id;
      assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
      const status = await s.agent.call('status', { change_id: id });
      t.diagnostic(`apply: ${status.status}: ${status.status_reason}; ${await probe()}`);
      assert.ok(['stale', 'not applied'].includes(status.status), `${status.status}: ${status.status_reason}`);
    }
    assert.deepEqual(await rowsAsText(s.db, 'raced'), rowsBefore);
  } finally {
    await app.query('ROLLBACK').catch(() => {});
    await blocker.query('ROLLBACK').catch(() => {});
    if (cic) await cic;
    await migration.query('DROP INDEX IF EXISTS raced_code_salted').catch(() => {});
    await app.end();
    await migration.end();
    await blocker.end();
  }
});

test('S6: before and after that differ only in white space at their ends say so on the page', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.spaced',
    reason: 'Pad.',
    operations: [{ key: { id: '1' }, set: { body: 'viewer ' } }, { key: { id: '2' }, set: { body: 'admin' } }],
  });
  const page = await s.browser.open(proposal.change_id);
  const spaces = page.html.match(/data-space="edge">[^<]*/g) ?? [];
  assert.equal(spaces.length, 1, page.html);
  assert.match(spaces[0]!, /Before and after differ only in white space at the end/);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});

for (const zone of ['Asia/Kolkata', 'UTC']) {
  test(`S7: a date or time without a zone filled from the clock is in UTC, said everywhere (database in ${zone})`, async () => {
    await s.db.query(`ALTER DATABASE app SET TimeZone = '${zone}'`);
    try {
      const warning = /sessions of this database start in the time zone Asia\/Kolkata, so the application's own rows may hold local time there/;
      const check = (text: string, where: string) => {
        if (zone === 'UTC') assert.doesNotMatch(text, /Warning/, where);
        else assert.match(text, warning, where);
      };
      const described = (await s.agent.call('describe', {})).tables.find((t: any) => t.table === 'public.stamped');
      const notes = Object.fromEntries(described.columns.map((c: any) => [c.name, c.insert ?? '']));
      for (const c of ['made', 'day']) {
        assert.match(notes[c], /in UTC: the column has no time zone/, c);
        check(notes[c], `describe ${c}`);
      }
      assert.doesNotMatch(notes.at, /UTC/);
      const id = zone === 'UTC' ? '2' : '1';
      const proposal = await s.agent.call('propose', { table: 'public.stamped', reason: 'Stamp.', operations: [{ insert: { id, note: 'n' } }] });
      assert.match(proposal.message, /Columns made, day were filled with the time in UTC, since the column has no time zone\./);
      check(proposal.message, 'propose message');
      const cells = Object.fromEntries(proposal.rows[0].cells.map((c: any) => [c.column, c]));
      assert.match(cells.made.note, /the time is in UTC/);
      check(cells.made.note, 'cell note');
      assert.doesNotMatch(cells.at.note, /UTC/);
      const page = await s.browser.open(proposal.change_id);
      assert.equal((page.html.match(/data-utc="true"/g) ?? []).length, 2);
      assert.equal((page.html.match(/data-zone="warning"/g) ?? []).length, zone === 'UTC' ? 0 : 2);
      // The insert is still allowed, and stores the text shown.
      assert.equal((await approve(proposal.change_id)).status, 'applied');
      const row = (await rowsAsText(s.db, 'stamped')).find((r) => r.id === id)!;
      assert.equal(row.made, cells.made.after);
    } finally {
      await s.db.query('ALTER DATABASE app RESET TimeZone');
    }
  });
}

test('S8: an unknown field inside an operation is refused by name', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.plain', reason: 'Add.', operations: [{ insert: { id: '1', v: 'a' }, comment: 'set w too' }] });
  assert.match(said, /Operation 1 has the field "comment", which Chopmark does not know/);
  assert.equal((await rowsAsText(s.db, 'plain')).length, 0);
});

test('S8: an undo of an insert whose rows are gone says so; an undo page says what it undoes', async () => {
  const insert = await s.agent.call('propose', { table: 'public.plain', reason: 'Add.', operations: [{ insert: { id: '5', v: 'a' } }] });
  const page = await s.browser.open(insert.change_id);
  // w was left null: not counted as filled with a value.
  assert.match(page.html, /<dt>Filled by the database with a value<\/dt><dd>0<\/dd>/);
  assert.equal((await approve(insert.change_id)).status, 'applied');
  const undo = await s.agent.call('propose_undo', { change_id: insert.change_id, reason: 'Take it back.' });
  const undoPage = await s.browser.open(undo.change_id);
  // Design section 26.6: the title says what the undo does, to which table; Chopmark's summary
  // under it says what it undoes, with a link to that change's record.
  assert.match(undoPage.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="delete">Delete 1 row from <span class="mono"><span class="name">public\.<wbr>plain<\/span><\/span><\/h2>/);
  assert.match(undoPage.html, new RegExp(`<p class="d-sub undo-of">Undo of <a class="link" href="${s.browser.prefix}/changes/${insert.change_id}\\?in=history">${insert.change_id.slice(0, 8)}</a>: deletes the rows it inserted\\. Nothing else changes\\.</p>`));
  assert.equal((await approve(undo.change_id)).status, 'applied');
  const said = await s.agent.refusal('propose_undo', { change_id: insert.change_id, reason: 'Again.' });
  assert.match(said, /Stale: the row with primary key \["5"\] that the change inserted is no longer in public\.plain; it was deleted since, perhaps by an undo already\./);
});

test('S8: a delete Chopmark could not undo: one short sentence on the page, the full one for the agent', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.cached', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(proposal.message, /Chopmark will not be able to undo this delete: column "id" of the row with primary key \["1"\] holds a number from a sequence, which an undo cannot give back: its sequence/);
  const page = await s.browser.open(proposal.change_id);
  const note = /<span data-undo="none">([^<]*)<\/span>/.exec(page.html)?.[1] ?? '';
  assert.equal(decodeHtml(note), 'Chopmark will not be able to undo this delete: column id of public.cached takes numbers from a sequence that cannot give them back.');
  const view = await s.browser.changeJson(proposal.change_id);
  assert.match(view.undo_note, /caches 10 numbers at a time/);
  await s.browser.decide(proposal.change_id, 'reject', PASSPHRASE);
});
