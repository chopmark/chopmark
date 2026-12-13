// Design section 22.11: the preview locks the table before it looks. Another session
// holds an uncommitted CREATE TRIGGER on the table; the preview waits for its lock,
// the session commits, and only then does the preview take its snapshot, so it sees
// the trigger and refuses before any update runs. The witness is a sequence, whose
// value survives the preview's rollback.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one');
CREATE SEQUENCE witness;
CREATE FUNCTION bump() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval('public.witness'); RETURN NEW; END $$;
GRANT USAGE, UPDATE ON SEQUENCE witness TO PUBLIC;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.t'], serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' } });
});

after(async () => {
  await s?.stop();
});

test('lock first: a trigger committed while the preview waits for the table is seen, and never runs', async () => {
  const other = await s.cluster.connect('app');
  try {
    await other.query('BEGIN');
    await other.query('CREATE TRIGGER t_bump BEFORE UPDATE ON t FOR EACH ROW EXECUTE FUNCTION public.bump()');
    const proposal = s.agent.raw('propose', { table: 'public.t', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'uno' } }] });
    await waitFor('the preview to wait for the table', async () => {
      const r = await s.db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'chopmark preview' AND wait_event_type = 'Lock'");
      return r.rows[0].n > 0;
    });
    await other.query('COMMIT');
    const result = await proposal;
    assert.ok(result.isError, `the change was proposed: ${result.text.slice(0, 300)}`);
    assert.match(result.text, /trigger "t_bump" runs on update/);
    const witness = (await s.db.query('SELECT is_called::text AS called FROM witness')).rows[0].called;
    assert.equal(witness, 'false', 'the trigger ran in the preview');
  } finally {
    await other.query('ROLLBACK').catch(() => {});
    await other.query('DROP TRIGGER IF EXISTS t_bump ON t').catch(() => {});
    await other.end();
  }
});
