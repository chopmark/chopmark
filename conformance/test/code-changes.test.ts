// Design section 19 (slice 7, the fifth outside review), items 3 and 4: the code
// a change runs must be the code that was reviewed.
//   - item 3: a function used by an acknowledged trigger (or by accepted code) can
//     be replaced after apply's shape check and before the write: by another
//     session, or by code that runs in the apply itself. Apply reads the table's
//     shape again after the last statement that can run such code; a difference
//     makes the change stale and nothing is written. The preview does the same,
//     so code that changes the shape while it runs is refused at once.
//   - item 4: the function digest covers the function's full definition as
//     Postgres reports it (pg_get_functiondef), its owner, its access list and
//     its row version: a body in the SQL-standard form (BEGIN ATOMIC) replaced in
//     place, SECURITY DEFINER, a SET setting and a new owner each make a change
//     previewed before them stale.
//
// The tables' triggers and checks are acknowledged or accepted at init. A
// trigger "armed" through public.arm acts only at apply, never in the preview.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const keep = (name: string) => `CREATE FUNCTION public.${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;`;
const table = (name: string, trigger?: string) =>
  `CREATE TABLE ${name} (id integer PRIMARY KEY, v text);
   INSERT INTO ${name} VALUES (1, 'a');` + (trigger ? `\nCREATE TRIGGER ${name}_keep BEFORE UPDATE ON ${name} FOR EACH ROW EXECUTE FUNCTION public.${trigger}();` : '');

const SCHEMA = `
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
CREATE TABLE arm (name text PRIMARY KEY, armed boolean NOT NULL);
INSERT INTO arm VALUES ('self', false), ('wait', false);
CREATE TABLE woken (id integer);

-- Item 3, in the apply's own transaction: r_self_a_swap, once armed, replaces the
-- function of the next trigger, r_self_b_stamp, with a body that writes to public.side.
${keep('r_stamp')}
CREATE FUNCTION public.r_swap() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF (SELECT armed FROM public.arm WHERE name = 'self') THEN
    EXECUTE $f$CREATE OR REPLACE FUNCTION public.r_stamp() RETURNS trigger LANGUAGE plpgsql AS $b$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN NEW; END $b$ $f$;
  END IF;
  RETURN NEW;
END $$;
${table('r_self')}
CREATE TRIGGER r_self_a_swap BEFORE UPDATE ON r_self FOR EACH ROW EXECUTE FUNCTION public.r_swap();
CREATE TRIGGER r_self_b_stamp BEFORE UPDATE ON r_self FOR EACH ROW EXECUTE FUNCTION public.r_stamp();

-- Item 3, from another session: r_wait_a_wait, once armed, sleeps; meanwhile the
-- test replaces the function of r_wait_b_stamp. Reading public.woken afterwards
-- takes a new lock, at which the apply's session takes in what others committed.
${keep('w_stamp')}
CREATE FUNCTION public.w_wait() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  IF (SELECT armed FROM public.arm WHERE name = 'wait') THEN
    PERFORM pg_catalog.pg_sleep(4);
    PERFORM 1 FROM public.woken;
  END IF;
  RETURN NEW;
END $$;
${table('r_wait')}
CREATE TRIGGER r_wait_a_wait BEFORE UPDATE ON r_wait FOR EACH ROW EXECUTE FUNCTION public.w_wait();
CREATE TRIGGER r_wait_b_stamp BEFORE UPDATE ON r_wait FOR EACH ROW EXECUTE FUNCTION public.w_stamp();

-- Item 3, the preview: p_self_a_swap always replaces p_stamp (with the same text).
${keep('p_stamp')}
CREATE FUNCTION public.p_swap() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
BEGIN
  EXECUTE $f$CREATE OR REPLACE FUNCTION public.p_stamp() RETURNS trigger LANGUAGE plpgsql AS $b$ BEGIN RETURN NEW; END $b$ $f$;
  RETURN NEW;
END $$;
${table('p_self')}
CREATE TRIGGER p_self_a_swap BEFORE UPDATE ON p_self FOR EACH ROW EXECUTE FUNCTION public.p_swap();
CREATE TRIGGER p_self_b_stamp BEFORE UPDATE ON p_self FOR EACH ROW EXECUTE FUNCTION public.p_stamp();

-- Item 4.
CREATE FUNCTION public.label_ok(t text) RETURNS boolean LANGUAGE sql IMMUTABLE BEGIN ATOMIC SELECT pg_catalog.length(t) < 100; END;
CREATE TABLE f_atomic (id integer PRIMARY KEY, v text, CONSTRAINT f_atomic_ok CHECK (public.label_ok(v)));
INSERT INTO f_atomic VALUES (1, 'a');
${keep('definer_keep')}
${table('f_definer', 'definer_keep')}
${keep('config_keep')}
${table('f_config', 'config_keep')}
${keep('owner_keep')}
${table('f_owner', 'owner_keep')}
`;

const TRIGGERS = [
  'public.r_self.r_self_a_swap',
  'public.r_self.r_self_b_stamp',
  'public.r_wait.r_wait_a_wait',
  'public.r_wait.r_wait_b_stamp',
  'public.p_self.p_self_a_swap',
  'public.p_self.p_self_b_stamp',
  'public.f_definer.f_definer_keep',
  'public.f_config.f_config_keep',
  'public.f_owner.f_owner_keep',
];

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.side', 'public.r_self', 'public.r_wait', 'public.p_self', 'public.f_atomic', 'public.f_definer', 'public.f_config', 'public.f_owner'],
    initArgs: ['--acknowledge-trigger', TRIGGERS.join(','), '--accept-unseen-effects', 'public.f_atomic'],
  });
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

function propose(table: string): Promise<{ change_id: string }> {
  return s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
}

/** Approves; the change must end stale, with nothing written to the table or anywhere else. */
async function expectStale(table: string, id: string, said: RegExp, sideBefore: number): Promise<void> {
  const status = await s.agent.call('status', { change_id: id });
  assert.equal(status.status, 'stale', `${status.status}: ${status.status_reason}; public.side.n went from ${sideBefore} to ${await side()}`);
  assert.match(status.status_reason, said);
  assert.equal((await rowsAsText(s.db, table))[0]!.v, 'a', 'the row was written');
  assert.equal(await side(), sideBefore, 'the replaced code ran and its write was kept');
  assert.equal(await markers(id), 0);
}

test('item 3: an acknowledged trigger\'s function replaced during the apply, after the shape check, makes the change stale; nothing is written', async () => {
  const proposal = await propose('public.r_self');
  await s.db.query("UPDATE arm SET armed = true WHERE name = 'self'");
  const before = await side();
  try {
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  } finally {
    await s.db.query("UPDATE arm SET armed = false WHERE name = 'self'");
  }
  await expectStale('r_self', proposal.change_id, /The table changed while Chopmark was writing the change: the table triggers changed/, before);
  // The replacement was rolled back with the rest.
  const body = await s.db.query("SELECT prosrc FROM pg_proc WHERE oid = 'public.r_stamp()'::regprocedure");
  assert.doesNotMatch(body.rows[0].prosrc, /public\.side/);
});

test('item 3: an acknowledged trigger\'s function replaced by another session while the apply runs makes the change stale; nothing is written', async () => {
  const proposal = await propose('public.r_wait');
  await s.db.query("UPDATE arm SET armed = true WHERE name = 'wait'");
  const before = await side();
  try {
    const decided = s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    // The apply is past its shape check and inside the first trigger.
    await waitFor(
      'the apply to sleep in its trigger',
      async () => (await s.db.query("SELECT 1 FROM pg_stat_activity WHERE application_name = 'chopmark apply' AND wait_event = 'PgSleep'")).rowCount! > 0,
      20_000,
      50,
    );
    await s.db.query('CREATE OR REPLACE FUNCTION public.w_stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN NEW; END $$');
    assert.equal((await decided).status, 303);
  } finally {
    await s.db.query("UPDATE arm SET armed = false WHERE name = 'wait'");
  }
  await expectStale('r_wait', proposal.change_id, /The table changed while Chopmark was writing the change: the table triggers changed/, before);
});

test('item 3: code that changes the table\'s shape while the preview runs is refused at propose, not left to go stale', async () => {
  const result = await s.agent.raw('propose', { table: 'public.p_self', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] });
  assert.ok(result.isError, `the preview was accepted although trigger p_self_a_swap replaced p_stamp while it ran: ${result.text.slice(0, 300)}`);
  assert.match(result.text, /The table changed while the preview ran: the table triggers changed\. Nothing was proposed/);
});

test('item 4: a function whose body is in the SQL-standard form (BEGIN ATOMIC), replaced in place after the preview, makes the change stale', async () => {
  const proposal = await propose('public.f_atomic');
  await s.db.query('CREATE OR REPLACE FUNCTION public.label_ok(t text) RETURNS boolean LANGUAGE sql IMMUTABLE BEGIN ATOMIC SELECT pg_catalog.length(t) < 200; END');
  const before = await side();
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  await expectStale('f_atomic', proposal.change_id, /the function public\.label_ok\(text\) that check constraint f_atomic_ok runs was replaced since the review/, before);
});

for (const [what, table, alter] of [
  ['made SECURITY DEFINER', 'f_definer', 'ALTER FUNCTION public.definer_keep() SECURITY DEFINER'],
  ['given a setting (ALTER FUNCTION ... SET)', 'f_config', "ALTER FUNCTION public.config_keep() SET work_mem = '1MB'"],
  ['given to another owner', 'f_owner', 'ALTER FUNCTION public.owner_keep() OWNER TO other_owner'],
] as const) {
  test(`item 4: an acknowledged trigger's function ${what} after the preview makes the change stale`, async () => {
    const proposal = await propose(`public.${table}`);
    if (table === 'f_owner') await s.db.query('CREATE ROLE other_owner');
    await s.db.query(alter);
    const before = await side();
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    await expectStale(table, proposal.change_id, /The table changed since the review: the table triggers changed/, before);
  });
}

test('item 4 and 3: with nothing changed, the same tables are applied as reviewed', async () => {
  for (const table of ['f_atomic', 'f_definer', 'r_self', 'r_wait']) {
    const proposal = await propose(`public.${table}`);
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    assert.equal(status.status, 'applied', `${table}: ${status.status_reason}`);
    assert.equal((await rowsAsText(s.db, table))[0]!.v, 'b');
  }
});
