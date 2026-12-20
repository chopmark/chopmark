// Design section 19 (slice 7, the fifth outside review), items 3 and 4: the code
// a change runs must be the code that was reviewed.
//   - item 3: a function in the table's stored shape can be replaced after
//     apply's shape check and before the write, by another session. Apply reads
//     the table's shape again after the last statement that can run code; a
//     difference makes the change stale and nothing is written.
//   - item 4: the function digest covers the function's full definition as
//     Postgres reports it (pg_get_functiondef), its owner, its access list and
//     its row version: SECURITY DEFINER, a SET setting and a new owner each make
//     a change previewed before them stale.
//
// Design section 21.1: the tables these items were first shown on, with triggers
// or with a CHECK constraint that calls a user function, can no longer be
// changed: they are refused at propose, and nothing runs. The functions in the
// shape of a supported table are those of an extension, written in C and owned by
// a superuser (design section 19): here pg_trgm's, which the test, as superuser,
// changes from another session.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { skipBefore } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

// Function bodies in the SQL-standard form (BEGIN ATOMIC) came with Postgres 14: before 14
// the table f_atomic is not made, and its case is skipped.
const NO_ATOMIC = skipBefore(14, 'function bodies in the SQL-standard form');
const ATOMIC = `
CREATE FUNCTION public.label_ok(t text) RETURNS boolean LANGUAGE sql IMMUTABLE BEGIN ATOMIC SELECT pg_catalog.length(t) < 100; END;
CREATE TABLE f_atomic (id integer PRIMARY KEY, v text, CONSTRAINT f_atomic_ok CHECK (public.label_ok(v)));
INSERT INTO f_atomic VALUES (1, 'a');
`;

const keep = (name: string) => `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN NEW; END $$;`;
const table = (name: string, trigger: string) =>
  `CREATE TABLE ${name} (id integer PRIMARY KEY, v text);
   INSERT INTO ${name} VALUES (1, 'a');
   CREATE TRIGGER ${name}_keep BEFORE UPDATE ON ${name} FOR EACH ROW EXECUTE FUNCTION public.${trigger}();`;

const SUPERUSER = `
CREATE EXTENSION pg_trgm;
CREATE ROLE item_owner;
`;

const SCHEMA = `
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
${keep('r_stamp')}
${table('r_self', 'r_stamp')}
${keep('w_stamp')}
${table('r_wait', 'w_stamp')}
${keep('definer_keep')}
${table('f_definer', 'definer_keep')}
${NO_ATOMIC ? '' : ATOMIC}
CREATE TABLE docs (id integer PRIMARY KEY, v text);
CREATE INDEX docs_trgm ON docs USING gin (v public.gin_trgm_ops);
INSERT INTO docs SELECT g, 'a' FROM generate_series(1, 8) g;
`;

const EXTRACT = 'public.gin_extract_value_trgm(text, internal)';

let s: Scenario;
let superuserName: string;

before(async () => {
  s = await startScenario({
    superuserSchema: SUPERUSER,
    schema: SCHEMA,
    tables: ['public.side', 'public.r_self', 'public.r_wait', 'public.f_definer', ...(NO_ATOMIC ? [] : ['public.f_atomic']), 'public.docs'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
  superuserName = (await s.db.query('SELECT current_user AS u')).rows[0].u;
});

after(async () => {
  await s?.stop();
});

async function side(): Promise<number> {
  return Number((await rowsAsText(s.db, 'side'))[0]!.n);
}

async function markers(id: string): Promise<number> {
  return Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n);
}

function propose(table: string, id = '1'): Promise<{ change_id: string }> {
  return s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id }, set: { v: 'b' } }] });
}

/** The trigram function as it was before a test changed it (another row version, the same definition). */
async function restore(): Promise<void> {
  await s.db.query(`ALTER FUNCTION ${EXTRACT} RESET ALL`);
  await s.db.query(`ALTER FUNCTION ${EXTRACT} SECURITY INVOKER`);
  await s.db.query(`ALTER FUNCTION ${EXTRACT} OWNER TO "${superuserName}"`);
}

/** The change ended stale, with nothing written to the row or anywhere else. */
async function expectStale(table: string, rowId: string, id: string, said: RegExp, sideBefore: number): Promise<void> {
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'stale', `${status.status}: ${status.status_reason}`);
  assert.match(status.status_reason, said);
  assert.equal((await rowsAsText(s.db, table)).find((r) => r.id === rowId)!.v, 'a', 'the row was written');
  assert.equal(await side(), sideBefore);
  assert.equal(await markers(id), 0);
}

test('section 21.1: the tables whose trigger functions items 3 and 4 replaced are refused at propose, and no trigger runs', async () => {
  const before = await side();
  for (const name of ['r_self', 'r_wait', 'f_definer']) {
    const refusal = await s.agent.refusal('propose', { table: `public.${name}`, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
    assert.match(refusal, new RegExp(`Table public\\.${name} is not supported: trigger "${name}_keep" runs on update \\(a row trigger\\); changing a table with a trigger that runs on update is not supported in this release`));
    assert.equal((await rowsAsText(s.db, name))[0]!.v, 'a');
  }
  assert.equal(await side(), before, 'a trigger ran');
});

test('section 21.1: a table whose CHECK constraint calls a user function (a body in the SQL-standard form) is refused at propose', { skip: NO_ATOMIC }, async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.f_atomic', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  assert.match(refusal, /check constraint f_atomic_ok runs public\.label_ok\(text\), which is not built into Postgres; what it does when a row is updated is not seen in the preview, so changing this table is not supported in this release/);
});

test('item 3: a function in the stored shape given another owner by another session while the apply runs makes the change stale; nothing is written', async () => {
  const proposal = await propose('public.docs', '1');
  const before = await side();
  const watcher = await s.cluster.connect('app');
  try {
    // Hold the row, so that the apply stops after its first shape check, waiting for it.
    await s.db.query('BEGIN');
    await s.db.query('SELECT * FROM docs WHERE id = 1 FOR UPDATE');
    const decided = s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    await waitFor('the apply to wait on the row', async () => {
      const r = await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'chopmark apply'");
      return r.rows[0].n === '1';
    });
    await watcher.query(`ALTER FUNCTION ${EXTRACT} OWNER TO item_owner`);
    await s.db.query('COMMIT');
    assert.equal((await decided).status, 303);
    await expectStale('docs', '1', proposal.change_id, /The table changed while Chopmark was writing the change: .*gin_extract_value_trgm/, before);
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await watcher.end();
    await restore();
  }
});

for (const [what, alter, rowId] of [
  ['made SECURITY DEFINER', `ALTER FUNCTION ${EXTRACT} SECURITY DEFINER`, '2'],
  ['given a setting (ALTER FUNCTION ... SET)', `ALTER FUNCTION ${EXTRACT} SET work_mem = '1MB'`, '3'],
  ['given to another owner', `ALTER FUNCTION ${EXTRACT} OWNER TO item_owner`, '4'],
] as const) {
  test(`item 4: a function in the stored shape ${what} after the preview makes the change stale`, async () => {
    const proposal = await propose('public.docs', rowId);
    await s.db.query(alter);
    const before = await side();
    try {
      assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      await expectStale('docs', rowId, proposal.change_id, /The table changed since the review: .*gin_extract_value_trgm/, before);
    } finally {
      await restore();
    }
  });
}

test('item 4 and 3: with nothing changed, the table is applied as reviewed', async () => {
  const proposal = await propose('public.docs', '5');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal((await rowsAsText(s.db, 'docs')).find((r) => r.id === '5')!.v, 'b');
});
