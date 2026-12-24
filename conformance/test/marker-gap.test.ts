// Design section 22.11, after the third audit: init's check of an existing chopmark schema must
// still hold when init's SQL runs. init used to check once, before its questions and outside its
// transaction. Another role could then make the schema, or add a trigger, while init waited at
// "Type apply to run", and the trigger's function ran as the role running init. init must also
// refuse when a role other than the operator and Chopmark's own two holds a grant on the schema
// or on a marker table.
//
// The trigger function only calls nextval on a witness sequence (nextval survives a rollback) and
// writes one line to the server's log. The cases, PG-L1-01 to PG-L1-12, are listed in
// mysql/TESTCASES.md ("The third audit's leads").

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type pg from 'pg';
import { runCli, startCli, waitFor, type CliResult } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, createAppDatabase, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const PLANTER_PASSWORD = 'planter-password';
const AT_THE_PROMPT = 'Type apply to run';

const SUPERUSER = `
CREATE ROLE planter LOGIN PASSWORD '${PLANTER_PASSWORD}';
GRANT CREATE ON DATABASE app TO planter;
CREATE SEQUENCE public.witness;
GRANT USAGE, UPDATE ON SEQUENCE public.witness TO PUBLIC;
`;

const noteIn = (schema: string) => `
CREATE FUNCTION ${schema}.note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  RAISE LOG 'the planted trigger ran as %', current_user;
  PERFORM pg_catalog.nextval('public.witness');
  RETURN NEW;
END $$;`;

/** Case A: a schema of the planter's, with one marker table that the operator may use. */
const plantedFor = (operator: string) => `
BEGIN;
CREATE SCHEMA chopmark;
GRANT USAGE, CREATE ON SCHEMA chopmark TO ${operator} WITH GRANT OPTION;
CREATE TABLE chopmark.installation (
  only_row   pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (only_row),
  id         pg_catalog.text NOT NULL,
  created_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now()
);
${noteIn('chopmark')}
CREATE TRIGGER note BEFORE INSERT ON chopmark.installation FOR EACH ROW EXECUTE FUNCTION chopmark.note();
GRANT ALL ON chopmark.installation TO ${operator} WITH GRANT OPTION;
COMMIT;
`;

/** Case B: a trigger on the operator's own marker table, with a function in the planter's schema. */
const TRIGGER_ON_EXISTING = `
BEGIN;
CREATE SCHEMA planted;
${noteIn('planted')}
CREATE TRIGGER note BEFORE INSERT ON chopmark.installation FOR EACH ROW EXECUTE FUNCTION planted.note();
COMMIT;
`;

const GRANTS_FOR_TRIGGER = 'GRANT USAGE ON SCHEMA chopmark TO planter; GRANT TRIGGER ON chopmark.installation TO planter;';

interface Ground {
  cluster: Cluster;
  project: string;
  dir: string;
  appUrl: string;
  /** The cluster's superuser, in the application database. */
  db: pg.Client;
  planter: pg.Client;
  /** The role that runs init. */
  operator: pg.Client;
}

/** A fresh cluster for one case, as the roles and the marker tables belong to all of it. */
async function onFreshGround(run: (g: Ground) => Promise<void>): Promise<void> {
  const cluster = await startCluster();
  const open: pg.Client[] = [];
  try {
    const appUrl = await createAppDatabase(cluster, 'app', 'CREATE TABLE t (id integer PRIMARY KEY, v text);', SUPERUSER);
    const connect = async (user?: string, password?: string) => {
      const client = await cluster.connect('app', user, password);
      open.push(client);
      return client;
    };
    const project = join(cluster.dir, 'project');
    mkdirSync(project, { recursive: true });
    await run({
      cluster,
      project,
      dir: join(project, '.chopmark'),
      appUrl,
      db: await connect(),
      planter: await connect('planter', PLANTER_PASSWORD),
      operator: await connect(APP_OWNER, APP_OWNER_PASSWORD),
    });
  } finally {
    for (const client of open) await client.end().catch(() => {});
    cluster.stop();
  }
}

const initArgs = (g: Ground, ...extra: string[]) => ['init', '--dir', g.dir, '--tables', 'public.t', ...extra];
const initOptions = (g: Ground, url = g.appUrl) => ({ cwd: g.project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE } });

async function firstInit(g: Ground): Promise<void> {
  const result = await runCli(initArgs(g, '--apply'), initOptions(g));
  assert.equal(result.code, 0, `the first init failed:\n${result.stdout}\n${result.stderr}`);
  assert.equal(await witness(g), 'false', 'nothing is planted yet');
}

async function witness(g: Ground): Promise<string> {
  return (await g.db.query('SELECT is_called::text AS called FROM public.witness')).rows[0].called;
}

/** What was seen, for the report: the witness, who ran the trigger, how init ended and what it said last. */
async function observe(t: TestContext, g: Ground, result: CliResult, reached?: string): Promise<{ called: string; said: string }> {
  const called = await witness(g);
  const ranAs = [...readFileSync(g.cluster.logFile, 'utf8').matchAll(/the planted trigger ran as (\S+)/g)].map((m) => m[1]);
  const said = unwrapped(result.stdout + result.stderr);
  const end = result.stderr.trim().slice(0, 900) || result.stdout.trim().slice(-300);
  t.diagnostic(`${reached ? `apply prompt: ${reached}; ` : ''}witness sequence was called: ${called}; trigger ran as: ${ranAs.join(', ') || 'nobody'}; init exit ${result.code}: ${end}`);
  return { called, said };
}

/** True when one sentence or line of SQL names the role, the privilege and the object together. */
function namesGrant(said: string, privilege: string, object: RegExp): boolean {
  return said.split(/\.\s|;|\n/).some((part) => /\bplanter\b/.test(part) && new RegExp(`\\b${privilege}\\b`).test(part) && object.test(part));
}
const THE_SCHEMA = /schema "?chopmark"?/i;
const THE_INSTALLATION = /chopmark"?\."?installation/;
const THE_APPLIED = /chopmark"?\."?applied/;

for (const { id, who, name, url } of [
  { id: 'PG-L1-01', who: 'the database owner', name: APP_OWNER, url: (g: Ground) => g.appUrl },
  { id: 'PG-L1-02', who: 'a superuser', name: 'owner', url: (g: Ground) => g.cluster.ownerUrl('app') },
]) {
  test(`${id}: a chopmark schema that another role makes while init, run by ${who}, waits at the apply prompt is refused, and its trigger never runs`, async (t) => {
    await onFreshGround(async (g) => {
      const init = startCli(initArgs(g), initOptions(g, url(g)));
      assert.equal(await init.until(AT_THE_PROMPT), 'seen', 'init ended before it asked');
      await g.planter.query(plantedFor(name));
      init.type('apply');
      const { called, said } = await observe(t, g, await init.finish(), 'seen');
      assert.equal(called, 'false', `the planted trigger ran as ${name}, the role running init`);
      assert.ok(said.includes(`the schema "chopmark" is owned by "planter", not by "${name}"`), said);
      assert.equal((await g.db.query("SELECT count(*)::text AS n FROM pg_roles WHERE rolname = 'chopmark_reader'")).rows[0].n, '0', 'nothing was changed');
    });
  });
}

test('PG-L1-03: init --replace refuses, naming the grant, when another role holds USAGE on the schema and TRIGGER on chopmark.installation; a trigger it adds at the apply prompt never runs', async (t) => {
  await onFreshGround(async (g) => {
    await firstInit(g);
    await g.operator.query(GRANTS_FOR_TRIGGER);
    const init = startCli(initArgs(g, '--replace'), initOptions(g));
    // init may refuse the grants before it asks anything; the trigger is then never needed.
    const reached = await init.until(AT_THE_PROMPT);
    if (reached === 'seen') {
      await g.planter.query(TRIGGER_ON_EXISTING);
      init.type('apply');
    }
    const result = await init.finish();
    const { called, said } = await observe(t, g, result, reached);
    assert.equal(called, 'false', 'the added trigger ran as the role running init');
    assert.equal(result.code, 1, said);
    assert.ok(namesGrant(said, 'TRIGGER', THE_INSTALLATION), `the refusal does not name the grant of TRIGGER to planter: ${said}`);
  });
});

test('PG-L1-04: a grant and a trigger that both arrive while init --replace waits at the apply prompt are refused, naming the trigger, and it never runs', async (t) => {
  await onFreshGround(async (g) => {
    await firstInit(g);
    const init = startCli(initArgs(g, '--replace'), initOptions(g));
    assert.equal(await init.until(AT_THE_PROMPT), 'seen', 'init ended before it asked');
    await g.operator.query(GRANTS_FOR_TRIGGER);
    await g.planter.query(TRIGGER_ON_EXISTING);
    init.type('apply');
    const result = await init.finish();
    const { called, said } = await observe(t, g, result, 'seen');
    assert.equal(called, 'false', 'the added trigger ran as the role running init');
    assert.equal(result.code, 1, said);
    assert.match(said, /chopmark\.installation has triggers \(note\)/);
  });
});

test('PG-L1-05: a trigger still uncommitted when init --replace runs its SQL, and committed while init waits for the table, never runs', async (t) => {
  await onFreshGround(async (g) => {
    await firstInit(g);
    const init = startCli(initArgs(g, '--replace'), initOptions(g));
    assert.equal(await init.until(AT_THE_PROMPT), 'seen', 'init ended before it asked');
    // The superuser's session adds it, so no grant is there for init to refuse: only a lock taken
    // on the marker table before the check can keep this trigger from the INSERT.
    await g.db.query(TRIGGER_ON_EXISTING.replace('COMMIT;', ''));
    init.type('apply');
    const waited = await waitFor('init to wait for the marker table, or to end', async () => {
      if (init.ended()) return 'ended';
      const { rows } = await g.operator.query("SELECT 1 FROM pg_locks WHERE NOT granted AND relation = 'chopmark.installation'::regclass");
      return rows.length > 0 ? 'waited' : undefined;
    });
    await g.db.query('COMMIT');
    const result = await init.finish();
    t.diagnostic(`while the trigger was uncommitted, init: ${waited}`);
    const { called, said } = await observe(t, g, result, 'seen');
    assert.equal(called, 'false', 'the trigger committed after the check ran as the role running init');
    assert.equal(result.code, 1, said);
    assert.match(said, THE_INSTALLATION);
  });
});

test('PG-L1-06 (control): a trigger added to chopmark.installation before init --replace starts is refused by name, and never runs', async (t) => {
  await onFreshGround(async (g) => {
    await firstInit(g);
    await g.db.query(TRIGGER_ON_EXISTING);
    const result = await runCli(initArgs(g, '--replace', '--apply'), initOptions(g));
    const { called, said } = await observe(t, g, result);
    assert.equal(called, 'false', 'the trigger ran as the role running init');
    assert.equal(result.code, 1, said);
    assert.match(said, /chopmark\.installation has triggers \(note\)/);
  });
});

/** Gives planter one grant at a time, runs init --replace, and says what was wrong; then none is left and init runs. */
async function eachGrantRefused(t: TestContext, grants: { privilege: string; on: string; object: RegExp }[]): Promise<void> {
  await onFreshGround(async (g) => {
    await firstInit(g);
    const problems: string[] = [];
    for (const { privilege, on, object } of grants) {
      const kept = readFileSync(join(g.dir, 'config.json'), 'utf8');
      await g.operator.query(`GRANT ${privilege} ON ${on} TO planter`);
      const result = await runCli(initArgs(g, '--replace', '--apply'), initOptions(g));
      const said = unwrapped(result.stdout + result.stderr);
      const named = namesGrant(said, privilege.replace(/ .*/, ''), object);
      t.diagnostic(`GRANT ${privilege} ON ${on}: init exit ${result.code}; grant named: ${named}`);
      if (result.code !== 1) problems.push(`GRANT ${privilege} ON ${on} TO planter: init ended with ${result.code}, not 1`);
      else if (!named) problems.push(`GRANT ${privilege} ON ${on} TO planter: the refusal does not name it: ${said}`);
      else if (readFileSync(join(g.dir, 'config.json'), 'utf8') !== kept) problems.push(`GRANT ${privilege} ON ${on} TO planter: init refused but changed config.json`);
      await g.operator.query(`REVOKE ${privilege} ON ${on} FROM planter`);
    }
    const clean = await runCli(initArgs(g, '--replace', '--apply'), initOptions(g));
    assert.equal(clean.code, 0, `with no such grant left, init must run:\n${clean.stdout}\n${clean.stderr}`);
    assert.deepEqual(problems, []);
  });
}

test('PG-L1-07: init --replace refuses each grant another role holds on the schema or a marker table, naming the grant', async (t) => {
  await eachGrantRefused(t, [
    { privilege: 'USAGE', on: 'SCHEMA chopmark', object: THE_SCHEMA },
    { privilege: 'CREATE', on: 'SCHEMA chopmark', object: THE_SCHEMA },
    { privilege: 'SELECT', on: 'chopmark.applied', object: THE_APPLIED },
    { privilege: 'INSERT', on: 'chopmark.applied', object: THE_APPLIED },
    { privilege: 'TRIGGER', on: 'chopmark.installation', object: THE_INSTALLATION },
  ]);
});

test('PG-L1-08: init --replace refuses a grant another role holds on one column of a marker table, naming the grant', async (t) => {
  await eachGrantRefused(t, [{ privilege: 'UPDATE (id)', on: 'chopmark.installation', object: THE_INSTALLATION }]);
});

test("PG-L1-09: a first init refuses, naming the grant, when the operator's default privileges give another role rights on the marker tables", async (t) => {
  await onFreshGround(async (g) => {
    await g.operator.query('ALTER DEFAULT PRIVILEGES GRANT TRIGGER ON TABLES TO planter');
    const result = await runCli(initArgs(g, '--apply'), initOptions(g));
    const { said } = await observe(t, g, result);
    const held = (await g.db.query("SELECT coalesce(has_table_privilege('planter', to_regclass('chopmark.installation'), 'TRIGGER'), false)::text AS held")).rows[0].held;
    t.diagnostic(`planter holds TRIGGER on chopmark.installation after init: ${held}`);
    assert.equal(result.code, 1, `init accepted the grant; planter holds TRIGGER on chopmark.installation: ${held}`);
    assert.ok(namesGrant(said, 'TRIGGER', /chopmark"?\."?(installation|applied)/), said);
    assert.equal(held, 'false', 'the SQL was rolled back');
  });
});

test("PG-L1-10: the refusal of a read-only right from the operator's default privileges says that the REVOKE it offers also changes other tables", async (t) => {
  await onFreshGround(async (g) => {
    await g.operator.query('ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO planter');
    const result = await runCli(initArgs(g, '--apply'), initOptions(g));
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = result.stderr.replace(/\s+/g, ' ');
    t.diagnostic(said);
    assert.ok(namesGrant(said, 'SELECT', /chopmark"?\."?(installation|applied)/), said);
    const offered = /ALTER DEFAULT PRIVILEGES [^;]*;/g;
    assert.match(said, offered, 'the refusal offers the statement');
    // The wording is open: one sentence, outside the SQL, on other tables or on tables made later.
    const warned = said
      .replace(offered, '. ')
      .split(/[.:]\s/)
      .some((part) => /\b(other|future|later|new|every|all|any)\b[^.]*\btables?\b|\btables?\b[^.]*\b(later|from now on|in (the )?future|elsewhere)\b/i.test(part) && !/holds a right/.test(part));
    assert.ok(warned, `nothing says that the REVOKE also takes the default away for other tables: ${said}`);
  });
});

/** The sentences of a refusal, without the SQL it offers. */
function sentencesOf(said: string): string[] {
  return said.replace(/\b(ALTER DEFAULT PRIVILEGES|REVOKE [A-Z, ]+ ON) [^;]*;/g, '. ').split(/[.:]\s/);
}

test('PG-L1-11: when the REVOKEs offered change a default on schemas and a default on tables, the refusal says what each also changes', async (t) => {
  await onFreshGround(async (g) => {
    await g.operator.query('ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO planter; CREATE SCHEMA chopmark; ALTER DEFAULT PRIVILEGES IN SCHEMA chopmark GRANT SELECT ON TABLES TO planter');
    const result = await runCli(initArgs(g, '--apply'), initOptions(g));
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = result.stderr.replace(/\s+/g, ' ');
    t.diagnostic(said);
    assert.match(said, /ALTER DEFAULT PRIVILEGES [^;]* ON SCHEMAS FROM/);
    assert.match(said, /ALTER DEFAULT PRIVILEGES [^;]* ON TABLES FROM/);
    // The wording is open: outside the SQL, on other or later schemas, and on other or later tables.
    const warns = (noun: string) =>
      sentencesOf(said).some((part) => new RegExp(`\\b${noun}\\b`, 'i').test(part) && /\b(other|future|later|new|every|from now on)\b/i.test(part) && !/holds a right/.test(part));
    assert.ok(warns('schemas?'), `nothing says what the REVOKE of the default on schemas also changes: ${said}`);
    assert.ok(warns('tables?'), `nothing says what the REVOKE of the default on tables also changes: ${said}`);
  });
});

test('PG-L1-12: when the REVOKE offered has CASCADE, the refusal says that it also takes away what that role granted to others', async (t) => {
  await onFreshGround(async (g) => {
    await firstInit(g);
    // A role named as another installation's writer may read chopmark.applied, so init accepts its right.
    await g.db.query('CREATE ROLE other_writer');
    await g.operator.query('GRANT USAGE ON SCHEMA chopmark TO planter; GRANT SELECT ON chopmark.applied TO planter WITH GRANT OPTION');
    await g.planter.query('GRANT SELECT ON chopmark.applied TO other_writer');
    const result = await runCli(initArgs(g, '--replace', '--apply'), initOptions(g));
    assert.equal(result.code, 1, result.stdout + result.stderr);
    const said = result.stderr.replace(/\s+/g, ' ');
    t.diagnostic(said);
    assert.match(said, /REVOKE [^;]* FROM "?planter"? CASCADE;/, 'the refusal offers the statement');
    const warned = sentencesOf(said).some((part) => /\b(others?|passed|granted|gave|given)\b/i.test(part) && /\b(tak(e|es|en|ing)|remov\w+|revok\w+|los(e|es|t))\b/i.test(part));
    assert.ok(warned, `nothing says that the CASCADE also takes away what planter granted to others: ${said}`);
  });
});
