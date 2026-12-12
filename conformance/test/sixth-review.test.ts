// Design section 20 (slice 8, the sixth outside review), the items reachable
// from outside other than the review page's connections (those are in
// web-kept.test.ts):
//   - item 2: a function called in a trigger's WHEN condition runs when a row is
//     updated. It is found from the catalogs and counted when deciding support.
//     Since design section 21.1 any trigger that runs on update makes a table
//     unsupported, with or without a condition, and nothing can be acknowledged:
//     such tables are refused at propose, the condition never runs, and init and
//     the review page no longer speak of acknowledgements.
//   - item 4: the preview's check that the code which ran is the code it read
//     reads the shape on a fresh snapshot, so a function replaced by another
//     session while the preview runs makes the preview fail, not pass. The
//     function here is one of an extension (pg_trgm), in the shape of a supported
//     table; the preview waits on a row the test holds while another session
//     changes it.
//   - item 5: a chain of types deeper than the code search follows makes the
//     table unsupported, with that reason; an index on a partition of a
//     partitioned table that a foreign key references is searched too.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { startScenario, type Scenario } from './helpers/scenario.ts';

const COVERS = /covers whatever that code calls, now or later; calls made from inside a function are not tracked/;

// A chain the code search follows one step at a time: a CHECK calls f1, which
// returns domain d1, whose CHECK calls f2, which returns d2, and so on. Twelve
// steps reach the CHECK of d4 and the function it calls, f5; f5's domain d5 and
// the f6 its CHECK calls lie beyond, so before slice 8 the search never saw f6.
const CHAIN = 5;
const DEEP_CHAIN = [
  'CREATE FUNCTION public.f6(text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$ SELECT true $$;',
  ...Array.from({ length: CHAIN }, (_, k) => {
    const i = CHAIN - k;
    const inner = i === CHAIN ? `public.f${i + 1}(VALUE)` : `public.f${i + 1}(VALUE) IS NOT NULL`;
    return `CREATE DOMAIN d${i} AS text CHECK (${inner});
CREATE FUNCTION public.f${i}(text) RETURNS d${i} LANGUAGE sql IMMUTABLE AS $$ SELECT $1::d${i} $$;`;
  }),
].join('\n');

const SCHEMA = `
CREATE TABLE side (id integer PRIMARY KEY, n integer NOT NULL);
INSERT INTO side VALUES (1, 0);
CREATE FUNCTION public.gate(text) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$ BEGIN UPDATE public.side SET n = n + 1 WHERE id = 1; RETURN true; END $$;
CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE gated (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON gated FOR EACH ROW WHEN (public.gate(NEW.label)) EXECUTE FUNCTION public.touch();
INSERT INTO gated VALUES (1, 'a');
CREATE TABLE gated_ok (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON gated_ok FOR EACH ROW WHEN (public.gate(NEW.label)) EXECUTE FUNCTION public.touch();
INSERT INTO gated_ok VALUES (1, 'a');
CREATE TABLE plain_when (id integer PRIMARY KEY, label text);
CREATE TRIGGER touch BEFORE UPDATE ON plain_when FOR EACH ROW WHEN (OLD.label IS DISTINCT FROM NEW.label) EXECUTE FUNCTION public.touch();
INSERT INTO plain_when VALUES (1, 'a');
${DEEP_CHAIN}
CREATE TABLE deep (id integer PRIMARY KEY, label text CHECK (public.f1(label) IS NOT NULL));
INSERT INTO deep VALUES (1, 'a');
CREATE FUNCTION public.bump_imm(text) RETURNS text LANGUAGE sql IMMUTABLE AS $$ SELECT $1 $$;
CREATE TABLE parts (code text PRIMARY KEY, note text) PARTITION BY LIST (code);
CREATE TABLE parts_a PARTITION OF parts FOR VALUES IN ('a');
CREATE INDEX parts_a_expr ON parts_a (public.bump_imm(note));
INSERT INTO parts VALUES ('a', 'x');
CREATE TABLE parts_b PARTITION OF parts FOR VALUES IN ('b') PARTITION BY LIST (code);
CREATE TABLE parts_b1 PARTITION OF parts_b FOR VALUES IN ('b');
CREATE INDEX parts_b1_expr ON parts_b1 (public.bump_imm(note));
CREATE TABLE child (id integer PRIMARY KEY, code text REFERENCES parts (code), label text);
INSERT INTO child VALUES (1, 'a', 'one');
-- Item 4: a supported table whose stored shape holds an extension's functions.
CREATE TABLE timed (id integer PRIMARY KEY, label text);
CREATE INDEX timed_trgm ON timed USING gin (label public.gin_trgm_ops);
INSERT INTO timed VALUES (1, 'a');
CREATE TABLE codes (code text PRIMARY KEY, label text);
INSERT INTO codes VALUES ('a', 'one');
CREATE TABLE uses (code text REFERENCES codes (code), n integer) PARTITION BY LIST (n);
CREATE TABLE uses_1 PARTITION OF uses FOR VALUES IN (1);
CREATE INDEX uses_1_expr ON uses_1 (public.bump_imm(code));
`;

const SUPERUSER = 'CREATE EXTENSION pg_trgm; CREATE ROLE item4_owner;';
const EXTRACT = 'public.gin_extract_value_trgm(text, internal)';

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    superuserSchema: SUPERUSER,
    tables: ['public.side', 'public.gated', 'public.gated_ok', 'public.plain_when', 'public.deep', 'public.child', 'public.codes', 'public.timed'],
    serveEnv: { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '20000' },
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function table(name: string): any {
  return described.tables.find((t: { table: string }) => t.table === name);
}

async function side(): Promise<number> {
  return Number((await s.db.query('SELECT n FROM side WHERE id = 1')).rows[0].n);
}

test('item 2: a function in a trigger\'s WHEN condition is counted and named, and the table is refused at propose; the function never runs', async () => {
  for (const name of ['public.gated', 'public.gated_ok']) {
    const t = table(name);
    assert.equal(t.supported, false, `${name} is supported although public.gate() runs on every update`);
    assert.match(JSON.stringify(t.reasons), /the condition of trigger touch runs public\.gate\(text\)/);
    assert.match(JSON.stringify(t.reasons), /trigger \\"touch\\" runs on update \(a row trigger\); changing a table with a trigger that runs on update is not supported in this release/);
    const before = await side();
    const result = await s.agent.raw('propose', { table: name, reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
    assert.equal(result.isError, true, result.text);
    assert.equal(await side(), before, 'the preview ran public.gate()');
  }
  assert.doesNotMatch(s.initOutput, /--accept-unseen-effects/);
});

test('item 2: a WHEN condition of built-in operators only is not counted as code, but the trigger still makes the table unsupported', () => {
  const t = table('public.plain_when');
  assert.equal(t.supported, false);
  assert.deepEqual(t.reasons, ['trigger "touch" runs on update (a row trigger); changing a table with a trigger that runs on update is not supported in this release']);
});

test('item 2: init no longer says what an acknowledgement covers, since nothing can be acknowledged', () => {
  assert.doesNotMatch(s.initOutput, COVERS);
  assert.doesNotMatch(s.initOutput, /acknowledg/i);
});

/** Proposes a change to public.timed and, while the preview waits on the row the test holds, runs `sql` in another session. */
async function proposeWhile(sql: string): Promise<{ isError: boolean; text: string }> {
  const watcher = await s.cluster.connect('app');
  try {
    await s.db.query('BEGIN');
    await s.db.query('SELECT * FROM timed WHERE id = 1 FOR UPDATE');
    const proposing = s.agent.raw('propose', { table: 'public.timed', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
    await waitFor('the preview to wait on the row', async () => {
      const r = await watcher.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'chopmark preview'");
      return r.rows[0].n === '1';
    });
    await watcher.query(sql);
    await s.db.query('COMMIT');
    return await proposing;
  } finally {
    await s.db.query('ROLLBACK').catch(() => {});
    await watcher.end();
  }
}

/** The trigram function as it was (another row version, the same definition). */
async function restore(): Promise<void> {
  const superuser = (await s.db.query('SELECT current_user AS u')).rows[0].u;
  await s.db.query(`ALTER FUNCTION ${EXTRACT} OWNER TO "${superuser}"`);
}

test('item 4: a function in the stored shape replaced in place by another session while the preview runs refuses the preview', async () => {
  try {
    const result = await proposeWhile(`CREATE OR REPLACE FUNCTION ${EXTRACT} RETURNS internal AS '$libdir/pg_trgm', 'gin_extract_value_trgm' LANGUAGE C IMMUTABLE STRICT PARALLEL SAFE`);
    assert.equal(result.isError, true, `the preview was accepted: ${result.text.slice(0, 300)}`);
    assert.match(result.text, /The table changed while the preview ran: .*gin_extract_value_trgm/);
  } finally {
    await restore();
  }
});

test('item 4: a function in the stored shape given another owner by another session while the preview runs refuses the preview; the second shape read is on a fresh snapshot', async () => {
  try {
    const result = await proposeWhile(`ALTER FUNCTION ${EXTRACT} OWNER TO item4_owner`);
    assert.equal(result.isError, true, `the preview was accepted with the owner it read first, not the one the function had when the preview ended: ${result.text.slice(0, 300)}`);
    assert.match(result.text, /The table changed while the preview ran: .*gin_extract_value_trgm/);
  } finally {
    await restore();
  }
  // As it was, the table is previewed as usual.
  const proposal = await s.agent.call('propose', { table: 'public.timed', reason: 'Change the label.', operations: [{ key: { id: '1' }, set: { label: 'b' } }] });
  assert.equal(proposal.status, 'pending');
});

test('item 5: a chain deeper than the code search follows makes the table unsupported, with that reason', () => {
  const t = table('public.deep');
  assert.equal(t.supported, false, `the table is supported, and public.f6(text) was never searched: ${JSON.stringify(t.reasons)}`);
  assert.match(JSON.stringify(t.reasons), /the search for code that runs when a row is updated stopped at its limit of 12 steps/);
});

test('item 5: an index on a partition of a referenced partitioned table is searched, and its code is named', () => {
  const t = table('public.child');
  assert.equal(t.supported, false, 'the index parts_a_expr on a partition of public.parts was not seen');
  assert.match(JSON.stringify(t.reasons), /index parts_a_expr of public\.parts_a/);
  assert.match(JSON.stringify(t.reasons), /index parts_b1_expr of public\.parts_b1/);
  // The other way: a partitioned table that references the chosen one.
  const codes = table('public.codes');
  assert.equal(codes.supported, false, 'the index uses_1_expr on a partition of public.uses was not seen');
  assert.match(JSON.stringify(codes.reasons), /index uses_1_expr of public\.uses_1/);
});
