// Design section 22.11: init checks a chopmark schema and marker tables that
// existed before it, before it runs any statement that reads or writes them.
// Another role made the schema and a chopmark.installation table with an INSERT
// trigger. init must refuse before its SQL runs, so the trigger's function never
// runs as the role running init. The witness is a sequence: nextval survives a
// rollback.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { APP_OWNER, createAppDatabase, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const PLANTED = `
CREATE ROLE planter NOLOGIN;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
CREATE SCHEMA chopmark AUTHORIZATION planter;
GRANT USAGE, CREATE ON SCHEMA chopmark TO ${APP_OWNER} WITH GRANT OPTION;
SET ROLE planter;
CREATE TABLE chopmark.installation (
  only_row   pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (only_row),
  id         pg_catalog.text NOT NULL,
  created_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now()
);
CREATE FUNCTION chopmark.note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_catalog.nextval('public.witness'); RETURN NEW; END $$;
CREATE TRIGGER note BEFORE INSERT ON chopmark.installation FOR EACH ROW EXECUTE FUNCTION chopmark.note();
GRANT ALL ON chopmark.installation TO ${APP_OWNER} WITH GRANT OPTION;
RESET ROLE;
`;

let cluster: Cluster;
let appUrl: string;

before(async () => {
  cluster = await startCluster();
  appUrl = await createAppDatabase(cluster, 'app', 'CREATE TABLE t (id integer PRIMARY KEY, v text);', PLANTED);
});

after(() => {
  cluster?.stop();
});

test('existing marker tables: init refuses a schema and table another role made, before any of its SQL runs', async () => {
  const project = join(cluster.dir, 'project');
  const result = await runCli(['init', '--dir', join(project, '.chopmark'), '--tables', 'public.t', '--apply'], {
    cwd: cluster.dir,
    env: { CHOPMARK_DATABASE_URL: appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  const db = await cluster.connect('app');
  try {
    const witness = (await db.query('SELECT is_called::text AS called FROM public.witness')).rows[0].called;
    assert.equal(witness, 'false', 'the planted trigger ran as the role running init');
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = unwrapped(result.stdout + result.stderr);
    assert.match(said, /the schema "chopmark" is owned by "planter", not by "app_owner"/);
    assert.match(said, /chopmark\.installation has triggers \(note\)/);
    assert.match(said, /Drop it, or choose another database/);
    assert.doesNotMatch(said, /DROP TRIGGER/);
    assert.equal((await db.query("SELECT count(*)::text AS n FROM pg_roles WHERE rolname = 'chopmark_reader'")).rows[0].n, '0');
  } finally {
    await db.end();
  }
});
