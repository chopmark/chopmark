// Rulings R6-UPGRADE-1, R6-DESCRIBE-1 and R6-DESCRIBE-2: what init, serve's start and describe say of
// the right to run pg_logical_emit_message, whose statement logical-message.test.ts pins.
//
// Three things were wrong. On Postgres 16 and earlier the REVOKE makes a later pg_upgrade to 17 stop:
// the function has another list of arguments there, and the dump names the old one. describe took what
// it said from an earlier look, so it still gave the statements after they had been run. And it always
// said "FROM PUBLIC", also when the reader had the right in another way, which that statement leaves.
//
//   UPG-R6-01   (Postgres 16 and earlier) one sentence says what to do before an upgrade, beside the
//               statements, in init, serve and describe. No upgrade is run here;
//   UPG-R6-02   (control, Postgres 17 and later) nothing is said of an upgrade;
//   DESC-R6-01  describe is true when it answers: after the REVOKE, and after the right is given back;
//   DESC-R6-02  the right comes from a grant to the reader itself: describe's statement names the
//               reader and not everyone, and run, it takes the right away;
//   DESC-R6-03  the right comes through a role the reader is a member of: the statement names it;
//   DESC-R6-04  (control) in both, serve's start names the right grantee, and never everyone;
//   DESC-R6-05  (control) in both, so does init --replace, or it takes the right away itself.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { PG_MAJOR } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, unwrapped, type Scenario } from './helpers/scenario.ts';

const NAME = 'pg_logical_emit_message';
const READER = 'chopmark_reader';
const OLD = Number(PG_MAJOR) <= 16;
let s: Scenario;
let forms: string[];

before(async () => {
  s = await startScenario({ schema: "CREATE TABLE accounts (id integer PRIMARY KEY, owner text NOT NULL); INSERT INTO accounts VALUES (1, 'one');", tables: ['public.accounts'] });
  forms = (await s.db.query("SELECT p.oid::pg_catalog.regprocedure::text AS f FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace", [NAME])).rows.map((r: { f: string }) => r.f);
  assert.ok(forms.length >= 2, forms.join(', '));
});

after(async () => {
  await s?.stop();
});

const everyone = async (verb: 'GRANT' | 'REVOKE'): Promise<void> => {
  for (const f of forms) await s.db.query(`${verb} EXECUTE ON FUNCTION ${f} ${verb === 'GRANT' ? 'TO' : 'FROM'} PUBLIC`);
};

/** The whole of describe's answer, as text. */
const described = async (): Promise<string> => JSON.stringify(await s.agent.call('describe', {})).replaceAll('\\"', '"');

/** The statements in a text that take a right to the function, or a membership, from someone. */
const revokes = (text: string): string[] => [...unwrapped(text).matchAll(/REVOKE [^;]*;/g)].map((m) => m[0]).filter((r) => r.includes(NAME) || /^REVOKE "?mid"? FROM/.test(r));

/** Whether the reader may run a form of the function. */
const may = async (): Promise<boolean> =>
  Number((await s.db.query("SELECT count(*) AS n FROM pg_catalog.pg_proc p WHERE p.proname = $1 AND p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace AND pg_catalog.has_function_privilege($2, p.oid, 'EXECUTE')", [NAME, READER])).rows[0].n) > 0;

/** What a text lacks of the sentence on an upgrade. */
function upgradeLacks(where: string, text: string): string[] {
  const flat = unwrapped(text).replace(/\s+/g, ' ');
  const at = flat.search(/\bupgrad/i);
  if (at < 0) return [`${where} says nothing of an upgrade`];
  const near = flat.slice(Math.max(0, at - 300), at + 600);
  const out: string[] = [];
  if (!/\b17\b/.test(near)) out.push(`${where} does not name Postgres 17`);
  if (!/\b(grant|give)\b[^.]*\b(back|again)\b/i.test(near)) out.push(`${where} does not say to grant the right back first`);
  if (!/\bfails?\b|\bstops?\b/i.test(near)) out.push(`${where} does not say that the upgrade fails otherwise`);
  if (!/\b(again|afterwards|after)\b/i.test(near)) out.push(`${where} does not say to take the right away again afterwards`);
  return out;
}

test('UPG-R6-01: beside the REVOKE, init, serve and describe say what to do before an upgrade to Postgres 17', { skip: !OLD && `the sentence is for Postgres 16 and earlier; this is ${PG_MAJOR}` }, async () => {
  assert.deepEqual([...upgradeLacks('init', s.initOutput), ...upgradeLacks('serve', s.server.output()), ...upgradeLacks('describe', await described())], []);
});

test('UPG-R6-02 (control): on Postgres 17 and later nothing is said of an upgrade', { skip: OLD && `the sentence is wanted on Postgres ${PG_MAJOR}` }, async () => {
  for (const [where, text] of [['init', s.initOutput], ['serve', s.server.output()], ['describe', await described()]] as const) {
    assert.ok(text.includes(NAME), `${where} reports the right`);
    assert.doesNotMatch(text, /\bupgrad/i, where);
  }
});

test('DESC-R6-01: describe is true when it answers: right after the REVOKE it no longer gives the statements, and gives them again once the right is back', async () => {
  const problems: string[] = [];
  assert.equal(revokes(await described()).length, forms.length);
  await everyone('REVOKE');
  try {
    assert.equal(await may(), false);
    if ((await described()).includes(NAME)) problems.push('describe still reports a right the reader does not have any more');
  } finally {
    await everyone('GRANT');
  }
  if (revokes(await described()).length !== forms.length) problems.push('describe does not report the right the reader has again');
  assert.deepEqual(problems, []);
});

interface Way {
  what: string;
  give: string[];
  take: string[];
  /** A statement that takes the right from whom it comes from. */
  right: RegExp;
}

// Chopmark's roles do not inherit, so a membership alone gives the reader nothing: the second way needs INHERIT too.
const ways = (): Way[] => [
  { what: 'a grant to the reader itself', give: [`GRANT EXECUTE ON FUNCTION ${forms[0]} TO ${READER}`], take: [`REVOKE EXECUTE ON FUNCTION ${forms[0]} FROM ${READER}`], right: new RegExp(`FROM "?${READER}"?;$`) },
  { what: 'a role the reader is a member of', give: [`ALTER ROLE ${READER} INHERIT`, 'CREATE ROLE mid', `GRANT EXECUTE ON FUNCTION ${forms[0]} TO mid`, `GRANT mid TO ${READER}`], take: [`REVOKE EXECUTE ON FUNCTION ${forms[0]} FROM mid`, `REVOKE mid FROM ${READER}`, 'DROP ROLE mid', `ALTER ROLE ${READER} NOINHERIT`], right: /FROM "?mid"?;$|^REVOKE "?mid"? FROM/ },
];

/** Runs `work` while everyone has no right to the function and the reader has it in this way. */
async function having(way: Way, work: () => Promise<void>): Promise<void> {
  await everyone('REVOKE');
  try {
    for (const sql of way.give) await s.db.query(sql);
    assert.equal(await may(), true, 'the premise: the reader has the right');
    await work();
  } finally {
    // Some may be gone already: a statement that Chopmark gave was run.
    for (const sql of way.take) await s.db.query(sql);
    await everyone('GRANT');
  }
}

/** What is wrong with the statements of a text, for a right that comes in this way. */
function wrongGrantee(where: string, text: string, way: Way): string[] {
  const given = revokes(text);
  const out: string[] = [];
  if (!given.some((r) => way.right.test(r))) out.push(`${where}: no statement names where the right comes from (${way.what}); it gives: ${given.join(' ') || 'none'}`);
  if (given.some((r) => r.includes(NAME) && /FROM PUBLIC/.test(r))) out.push(`${where}: a statement takes from everyone a right that everyone does not have`);
  return out;
}

for (const [i, id] of ['DESC-R6-02', 'DESC-R6-03'].entries()) {
  test(`${id}: the right comes from ${i === 0 ? 'a grant to the reader itself' : 'a role the reader is a member of'}: describe's statement names it, and run by the superuser it takes the right away`, async () => {
    const way = ways()[i]!;
    await having(way, async () => {
      // Another agent call may refuse here; describe answers, or its refusal holds the statement.
      const text = JSON.stringify(await s.agent.raw('describe', {})).replaceAll('\\', '');
      assert.deepEqual(wrongGrantee('describe', text, way), []);
      for (const sql of revokes(text).filter((r) => way.right.test(r))) await s.db.query(sql);
      assert.equal(await may(), false, 'the reader still has the right');
    });
  });
}

test('DESC-R6-04 (control): serve\'s start names where the right comes from, and never everyone', async () => {
  const problems: string[] = [];
  for (const way of ways()) {
    await having(way, async () => {
      await s.agent.close().catch(() => {});
      await s.server.stop();
      let said: string;
      try {
        const server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
        said = server.output();
        await server.stop();
      } catch (error) {
        said = String(error);
      }
      problems.push(...wrongGrantee('serve', said, way));
    });
  }
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  assert.deepEqual(problems, []);
});

test('DESC-R6-05 (control): init --replace names where the right comes from, and never everyone, or has taken the right away itself', async () => {
  const problems: string[] = [];
  // init does not replace what a running serve uses. The last case: nothing starts it again.
  await s.agent.close().catch(() => {});
  await s.server.stop();
  for (const way of ways()) {
    await having(way, async () => {
      const init = await runCli(['init', '--dir', s.dataDir, '--tables', 'public.accounts', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply', '--replace'], {
        cwd: s.projectDir,
        env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
      });
      if (await may()) problems.push(...wrongGrantee('init', init.stdout + init.stderr, way));
      else if (revokes(init.stdout + init.stderr).some((r) => r.includes(NAME) && /FROM PUBLIC/.test(r))) problems.push('init: a statement for a right the reader does not have');
    });
  }
  assert.deepEqual(problems, []);
});
