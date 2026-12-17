// Design section 18, finding 2: whether a change was applied is read from
// chopmark.applied, so it and chopmark.installation must be ordinary, permanent,
// logged tables with the columns and constraints init made, and no triggers,
// rules or row security. An unlogged marker table is emptied by a crash while
// the change it records survives, and recovery would then say "not applied".
// init (also init --replace, which used to accept an existing table as it
// was), every serve start, and apply (under a lock on the marker table) check
// it; any difference refuses. Recovery is in marker-crash.test.ts.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, startServer } from './helpers/chopmark.ts';
import { freePort } from './helpers/cluster.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO notes SELECT g, 'label ' || g FROM generate_series(1, 12) g;
CREATE FUNCTION marks_noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
`;

let s: Scenario;
let second: string;
let secondPort: number;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'] });
  // A second data directory for the same database, with no serve running on it.
  second = join(s.projectDir, 'second');
  secondPort = await freePort();
  const result = await initSecond();
  assert.equal(result.code, 0, result.stdout + result.stderr);
});

after(async () => {
  await s?.stop();
});

function initSecond(replace = false) {
  return runCli(['init', '--dir', second, '--role-prefix', 'second', '--tables', 'public.notes', '--port', String(secondPort), '--apply', ...(replace ? ['--replace'] : [])], {
    cwd: s.projectDir,
    env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

async function superuser(sql: string): Promise<void> {
  const db = await s.cluster.connect('app');
  try {
    await db.query(sql);
  } finally {
    await db.end();
  }
}

const ALTERATIONS: { name: string; alter: string; undo: string; said: RegExp }[] = [
  { name: 'chopmark.applied made unlogged', alter: 'ALTER TABLE chopmark.applied SET UNLOGGED', undo: 'ALTER TABLE chopmark.applied SET LOGGED', said: /chopmark\.applied is unlogged/ },
  { name: 'chopmark.installation made unlogged', alter: 'ALTER TABLE chopmark.installation SET UNLOGGED', undo: 'ALTER TABLE chopmark.installation SET LOGGED', said: /chopmark\.installation is unlogged/ },
  {
    name: 'a trigger on chopmark.applied',
    alter: 'CREATE TRIGGER audit_marks AFTER INSERT ON chopmark.applied FOR EACH ROW EXECUTE FUNCTION public.marks_noop()',
    undo: 'DROP TRIGGER audit_marks ON chopmark.applied',
    said: /chopmark\.applied has triggers \(audit_marks\)/,
  },
  {
    name: 'a rule on chopmark.applied',
    alter: 'CREATE RULE keep_quiet AS ON INSERT TO chopmark.applied DO ALSO NOTIFY marks',
    undo: 'DROP RULE keep_quiet ON chopmark.applied',
    said: /chopmark\.applied has rules \(keep_quiet\)/,
  },
  {
    name: 'row-level security on chopmark.applied',
    alter: 'ALTER TABLE chopmark.applied ENABLE ROW LEVEL SECURITY',
    undo: 'ALTER TABLE chopmark.applied DISABLE ROW LEVEL SECURITY',
    said: /chopmark\.applied has row-level security enabled/,
  },
  { name: 'a column added to chopmark.applied', alter: 'ALTER TABLE chopmark.applied ADD COLUMN note text', undo: 'ALTER TABLE chopmark.applied DROP COLUMN note', said: /chopmark\.applied has a column Chopmark did not make: note/ },
  {
    name: 'the default of chopmark.applied.xact_id changed',
    alter: "ALTER TABLE chopmark.applied ALTER COLUMN xact_id SET DEFAULT '1'::xid8",
    undo: 'ALTER TABLE chopmark.applied ALTER COLUMN xact_id SET DEFAULT pg_catalog.pg_current_xact_id()',
    said: /column xact_id of chopmark\.applied is "xid8 not null default '1'::xid8", not "xid8 not null default pg_current_xact_id\(\)"/,
  },
];

let row = 0;
for (const a of ALTERATIONS) {
  test(`marker table, ${a.name}: init --replace, serve start and apply each refuse, saying so; nothing is written`, async () => {
    row++;
    const id = String(row);
    const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Relabel a note.', operations: [{ key: { id }, set: { label: 'changed' } }] });
    await superuser(a.alter);
    try {
      const replaced = await initSecond(true);
      assert.equal(replaced.code, 1, `init --replace accepted it:\n${replaced.stdout}`);
      assert.match(unwrapped(replaced.stdout + replaced.stderr), a.said);
      // Design section 22.11: init checks what exists before it runs any SQL on it.
      assert.match(unwrapped(replaced.stdout + replaced.stderr), /init will not run anything on it/);
      assert.match(unwrapped(replaced.stdout + replaced.stderr), /Nothing was changed\.\n\nTo fix Drop it, or choose another database\./);

      const started = await startServer({ cwd: s.projectDir, dir: second, port: secondPort }).then(
        (server) => server,
        (error: Error) => error,
      );
      if (!(started instanceof Error)) {
        await started.stop();
        assert.fail('serve started on it');
      }
      assert.match(unwrapped(started.message), a.said);

      assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
      const status = await s.agent.call('status', { change_id: proposal.change_id });
      assert.equal(status.status, 'not applied', `${status.status}: ${status.status_reason}`);
      assert.match(status.status_reason, a.said);
      assert.equal((await rowsAsText(s.db, 'notes')).find((r) => r.id === id)!.label, `label ${id}`);
    } finally {
      await superuser(a.undo);
    }
  });
}

test('marker table: as init made it again, init --replace, serve and apply work', async () => {
  const replaced = await initSecond(true);
  assert.equal(replaced.code, 0, replaced.stdout + replaced.stderr);
  const server = await startServer({ cwd: s.projectDir, dir: second, port: secondPort });
  await server.stop();
  row++;
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(row) }, set: { label: 'changed' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
});
