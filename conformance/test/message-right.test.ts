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
//
// Round seven (rulings R7-REVOKE-1 and R7-UPGRADE-1). A role that holds the right with grant option can
// give it on, and a REVOKE that a superuser runs takes back only what the function's owner gave: it ran
// without an error, and the right stayed. Postgres 15 to 18 all refuse "GRANTED BY <another role>" for a
// superuser too ("grantor must be current user"); what takes such a grant back is the REVOKE run as the
// role that gave it. So the cases run what Chopmark prints, in one session, and ask only for the result.
//
//   REVOKE-R7-01  everyone has the right from another role than the owner: run by a superuser, what
//                 describe gives takes it away, and describe no longer reports it;
//   REVOKE-R7-02  the reader has it from another role: the same;
//   REVOKE-R7-03  several sources at once, from the owner and from others, one with an odd name: the same;
//   REVOKE-R7-04  serve's start and init give the same statements as describe for such a grant;
//   REVOKE-R7-05  (control) the owner's own grants: what is given works, and changes no other right;
//   REVOKE-R7-06  the reader has it with grant option and gave it on, to everyone and to another role: what
//                 is given runs in its order, and takes it from all of them, as it says;
//   UPG-R7-01     (Postgres 16 and earlier) before an upgrade everyone gets the right back, and every
//                 separate grant of the function goes: one left makes the upgrade fail too. No upgrade is
//                 run here.
//
// Round eight (ruling R8-GRANTOR-1). A role that gave the right on and was made a superuser since acts as
// the function's owner, so the REVOKE run as that role changes nothing, and says nothing. Of what was
// tried on Postgres 15 to 18, three things take its grant back: the REVOKE while the role is no
// superuser for a moment; the REVOKE run as a new role that is a member of it, which changes no role that
// was there; and the function handed to that role and back. The first, run by that role itself, leaves it
// without the attribute, or fails.
//
//   REVOKE-R8-01  everyone has the right from such a role: Chopmark says why its grant is another case,
//                 and what it gives, run by a superuser, takes the right away, or it gives no statement;
//   REVOKE-R8-02  the reader has it from such a role: the same;
//   REVOKE-R8-03  the same run by that role itself: it stays a superuser;
//   REVOKE-R8-04  serve's start and init say it too, and give the same statements.
//   REVOKE-R8-05  the role that gave the right has lost its grant option: neither its own REVOKE nor that
//                 of a member of it takes the right away, and Chopmark names the role and gives no
//                 statement; with the option back, and the role a member of the function's owner as
//                 well, what is given works. Added with the fix.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { connectAgent, runCli, startServer } from './helpers/chopmark.ts';
import { PG_BIN, PG_MAJOR } from './helpers/cluster.ts';
import { PASSPHRASE, startScenario, tokenFrom, unwrapped, type Scenario } from './helpers/scenario.ts';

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

// DESC-R6-05 leaves serve stopped, and init --replace makes a new token.
async function serving(): Promise<string> {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.token = tokenFrom(s.projectDir);
  s.agent = await connectAgent(s.server.base, s.token);
  return s.server.output();
}

/** What describe gives to run, each as it stands. */
async function given(): Promise<string[]> {
  const find = (value: any): any => (value && typeof value === 'object' ? (value.messages_a_read_can_send ?? Object.values(value).map(find).find(Boolean)) : undefined);
  return find(await s.agent.call('describe', {}))?.statements ?? [];
}

const quoted = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** Gives `role` the right with grant option, and lets it give the right to `grantee`. */
async function throughAnother(role: string, form: string, grantee: string): Promise<void> {
  await s.db.query(`CREATE ROLE ${quoted(role)}`);
  await s.db.query(`GRANT EXECUTE ON FUNCTION ${form} TO ${quoted(role)} WITH GRANT OPTION`);
  await s.db.query(`SET ROLE ${quoted(role)}`);
  try {
    await s.db.query(`GRANT EXECUTE ON FUNCTION ${form} TO ${grantee}`);
  } finally {
    await s.db.query('RESET ROLE');
  }
}

/** Runs `work` with the right given only as `give` says, and puts the server's own grants back. */
async function only(give: () => Promise<void>, roles: string[], work: () => Promise<void>): Promise<void> {
  await everyone('REVOKE');
  try {
    await give();
    assert.equal(await may(), true, 'the premise: the reader has the right');
    await work();
  } finally {
    await s.db.query('RESET ROLE');
    for (const f of forms) {
      for (const role of roles) await s.db.query(`REVOKE ALL ON FUNCTION ${f} FROM ${quoted(role)} CASCADE`);
      await s.db.query(`REVOKE ALL ON FUNCTION ${f} FROM ${READER}`);
    }
    for (const role of roles) await s.db.query(`DROP ROLE ${quoted(role)}`);
    await everyone('GRANT');
  }
}

/** Runs what describe gives, in order, in one session of a superuser. What is wrong afterwards. */
async function runWhatIsGiven(): Promise<string[]> {
  const statements = await given();
  if (!statements.length) return ['describe gives nothing to run'];
  const problems: string[] = [];
  const session = await s.cluster.connect('app');
  try {
    const user = async (): Promise<string> => (await session.query('SELECT current_user::text AS u')).rows[0].u;
    const me = await user();
    for (const sql of statements) await session.query(sql).catch((error: Error) => problems.push(`${sql} fails: ${error.message}`));
    if ((await user()) !== me) problems.push('the session is left as another role');
  } finally {
    await session.end();
  }
  if (await may()) problems.push(`the reader still has the right after ${statements.join(' ')}`);
  const left = await given();
  if (left.length) problems.push(`describe still gives ${left.join(' ')}`);
  return problems;
}

test('REVOKE-R7-01: everyone has the right from a role that is not the owner: what describe gives, run by a superuser, takes it away', async () => {
  await serving();
  await only(() => throughAnother('helper', forms[0]!, 'PUBLIC'), ['helper'], async () => assert.deepEqual(await runWhatIsGiven(), []));
});

test('REVOKE-R7-02: the reader has the right from a role that is not the owner: the same', async () => {
  await only(() => throughAnother('helper', forms[0]!, READER), ['helper'], async () => assert.deepEqual(await runWhatIsGiven(), []));
});

test('REVOKE-R7-03: the right comes from several grants at once, the owner\'s and others\', one role with an odd name: every one is taken back', async () => {
  const odd = 'odd  "helper"; x';
  await only(
    async () => {
      await everyone('GRANT');
      await throughAnother('helper', forms[0]!, 'PUBLIC');
      await throughAnother(odd, forms[1]!, READER);
      await s.db.query(`GRANT EXECUTE ON FUNCTION ${forms[0]} TO ${READER}`);
    },
    ['helper', odd],
    async () => assert.deepEqual(await runWhatIsGiven(), []),
  );
});

test('REVOKE-R7-04: serve\'s start and init give the statements that describe gives for a grant another role made', async () => {
  const problems: string[] = [];
  await only(() => throughAnother('helper', forms[0]!, 'PUBLIC'), ['helper'], async () => {
    const served = await serving();
    const statements = await given();
    if (!statements.some((sql) => /helper/.test(sql))) problems.push(`describe names no other role: ${statements.join(' ')}`);
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const init = await runCli(['init', '--dir', s.dataDir, '--tables', 'public.accounts', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply', '--replace'], {
      cwd: s.projectDir,
      env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
    });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const flat = (text: string): string => unwrapped(text).replace(/\s+/g, ' ');
    for (const [where, text] of [['serve', served], ['init', init.stdout + init.stderr]] as const) {
      for (const sql of statements) if (!flat(text).includes(flat(sql))) problems.push(`${where} does not give: ${sql}`);
    }
  });
  await serving();
  assert.deepEqual(problems, []);
});

test('REVOKE-R7-05 (control): for the owner\'s own grants what describe gives works, and another role keeps its grant', async () => {
  await only(
    async () => {
      await everyone('GRANT');
      await s.db.query('CREATE ROLE program');
      await s.db.query(`GRANT EXECUTE ON FUNCTION ${forms[0]} TO program`);
    },
    ['program'],
    async () => {
      assert.deepEqual(await runWhatIsGiven(), []);
      assert.equal((await s.db.query('SELECT pg_catalog.has_function_privilege($1, $2::pg_catalog.regprocedure, $3) AS has', ['program', forms[0], 'EXECUTE'])).rows[0].has, 't');
    },
  );
});

test('REVOKE-R7-06: the reader gave the right on, to everyone and to another role: what describe gives works in its order, and it says that the other role loses the right too', async () => {
  await only(
    async () => {
      await s.db.query('CREATE ROLE program');
      await s.db.query(`GRANT EXECUTE ON FUNCTION ${forms[0]} TO ${READER} WITH GRANT OPTION`);
      await s.db.query(`SET ROLE ${READER}`);
      await s.db.query(`GRANT EXECUTE ON FUNCTION ${forms[0]} TO PUBLIC, program`);
      await s.db.query('RESET ROLE');
    },
    ['program'],
    async () => {
      assert.match(await described(), /CASCADE also takes the right from the roles it was given on to/);
      assert.deepEqual(await runWhatIsGiven(), []);
    },
  );
});

/** What a text lacks of the steps before an upgrade: the right back to everyone, and no other grant left. */
function stepsLack(where: string, text: string): string[] {
  const flat = unwrapped(text).replace(/\s+/g, ' ');
  const at = flat.search(/\bupgrad/i);
  if (at < 0) return [`${where} says nothing of an upgrade`];
  const near = flat.slice(Math.max(0, at - 300), at + 700);
  const out: string[] = [];
  if (!/\b(grant|give)\b[^.]*\b(everyone|PUBLIC)\b[^.]*\bback\b|\b(grant|give)\b[^.]*\bback\b[^.]*\b(everyone|PUBLIC)\b/i.test(near)) out.push(`${where} does not say to give the right back to everyone`);
  if (!/\b(take away|take back|remove|revoke)\b[^.]*\b(every|each|all|any)\b[^.]*\bgrants?\b/i.test(near)) out.push(`${where} does not say to take away every separate grant of the function`);
  if (!/\b(run|take)\b[^.]*\bagain\b/i.test(near)) out.push(`${where} does not say to run what Chopmark gives again afterwards`);
  return out;
}

test('UPG-R7-01: before an upgrade to Postgres 17, init, serve and describe say to give everyone the right back and to take away every separate grant', { skip: !OLD && `the sentence is for Postgres 16 and earlier; this is ${PG_MAJOR}` }, async () => {
  assert.deepEqual([...stepsLack('init', s.initOutput), ...stepsLack('serve', s.server.output()), ...stepsLack('describe', await described())], []);
});

/** Whether a text says that a role which gave the right is a superuser now. */
const saysSuperuser = (text: string): boolean =>
  unwrapped(text).replace(/\s+/g, ' ').split(/(?<=[.:;]) /).some((x) => /\b(is|are|became|been made|was made|were made|has become)\b[^.]*\bsuperusers?\b/i.test(x) && /\b(grant|gave|given|right|REVOKE)\b/i.test(x));

/** Every role, and who is a member of whom. */
const roles = async (): Promise<string> =>
  JSON.stringify([
    (await s.db.query('SELECT rolname, rolsuper, rolcanlogin FROM pg_catalog.pg_roles ORDER BY 1')).rows,
    (await s.db.query('SELECT roleid::pg_catalog.regrole::text AS role, member::pg_catalog.regrole::text AS member FROM pg_catalog.pg_auth_members ORDER BY 1, 2')).rows,
  ]);

/** Runs `work` while the right comes from "helper", a superuser since it gave the right to `grantee`. */
const fromSuperuser = (grantee: string, work: () => Promise<void>): Promise<void> =>
  only(
    async () => {
      await throughAnother('helper', forms[0]!, grantee);
      await s.db.query('ALTER ROLE helper SUPERUSER');
    },
    ['helper'],
    async () => {
      try {
        await work();
      } finally {
        // As a plain role again it can take its own grant back, and be dropped.
        await s.db.query('ALTER ROLE helper NOSUPERUSER');
        await s.db.query(`GRANT EXECUTE ON FUNCTION ${forms[0]} TO helper WITH GRANT OPTION`);
        await s.db.query('SET ROLE helper');
        await s.db.query(`REVOKE EXECUTE ON FUNCTION ${forms[0]} FROM PUBLIC, ${READER}`);
        await s.db.query('RESET ROLE');
      }
    },
  );

/** What is wrong with what describe says and gives for such a grant, run by a superuser: the server's own, or `as`. */
async function superuserGrant(as?: string): Promise<string[]> {
  const problems = saysSuperuser(await described()) ? [] : ['describe does not say that the role which gave the right is a superuser now'];
  const statements = await given();
  if (!statements.length) return problems;
  const before = await roles();
  // With psql, as a person would: each statement by itself, and on after an error.
  const user = "SELECT 'now ' || current_user;";
  const ran = spawnSync(join(PG_BIN, 'psql'), ['-X', '-q', '-A', '-t', '-d', s.cluster.ownerUrl('app')], { encoding: 'utf8', timeout: 20_000, input: [...(as ? [`SET SESSION AUTHORIZATION ${quoted(as)};`] : []), user, ...statements, user, ''].join('\n') });
  const errors = ran.stderr.trim() ? [`what is given fails: ${ran.stderr.trim()}`] : [];
  const users = [...ran.stdout.matchAll(/^now (.*)$/gm)].map((m) => m[1]);
  if (users.length !== 2 || users[0] !== users[1]) problems.push(`the session is left as another role: ${users.join(', ')}`);
  if ((await roles()) !== before) problems.push(`the roles are not as they were: ${await roles()}`);
  // Run by the role itself, an error that changes nothing is an answer too: it is not silent.
  if (as && errors.length) return problems;
  problems.push(...errors);
  if (await may()) problems.push(`the reader still has the right after ${statements.join(' ')}`);
  else if ((await given()).length) problems.push('describe still gives statements');
  return problems;
}

test('REVOKE-R8-01: everyone has the right from a role that is a superuser now: Chopmark says so, and gives no statement that does nothing', async () => {
  await serving();
  await fromSuperuser('PUBLIC', async () => assert.deepEqual(await superuserGrant(), []));
});

test('REVOKE-R8-02: the reader has the right from a role that is a superuser now: the same', async () => {
  await fromSuperuser(READER, async () => assert.deepEqual(await superuserGrant(), []));
});

test('REVOKE-R8-03: run by that role itself, what is given leaves it a superuser, and does not do nothing in silence', async () => {
  await fromSuperuser('PUBLIC', async () => assert.deepEqual(await superuserGrant('helper'), []));
});

test('REVOKE-R8-04: serve\'s start and init say it too, and give the statements that describe gives', async () => {
  const problems: string[] = [];
  await fromSuperuser('PUBLIC', async () => {
    const served = await serving();
    const statements = await given();
    await s.agent.close().catch(() => {});
    await s.server.stop();
    const init = await runCli(['init', '--dir', s.dataDir, '--tables', 'public.accounts', '--port', String(s.port), '--approver', 'test reviewer', '--client', 'claude', '--client-config', join(s.projectDir, '.mcp.json'), '--apply', '--replace'], {
      cwd: s.projectDir,
      env: { CHOPMARK_DATABASE_URL: s.appUrl, CHOPMARK_PASSPHRASE: PASSPHRASE },
    });
    assert.equal(init.code, 0, init.stdout + init.stderr);
    const flat = (text: string): string => unwrapped(text).replace(/\s+/g, ' ');
    for (const [where, text] of [['serve', served], ['init', init.stdout + init.stderr]] as const) {
      if (!saysSuperuser(text)) problems.push(`${where} does not say that the role which gave the right is a superuser now`);
      for (const sql of statements) if (!flat(text).includes(flat(sql))) problems.push(`${where} does not give: ${sql}`);
    }
  });
  await serving();
  assert.deepEqual(problems, []);
});

test('REVOKE-R8-05: a grant that no role can take back: Chopmark names the role that made it, and gives no statement until one can', async () => {
  const form = forms[0]!;
  const owner = quoted((await s.db.query('SELECT pg_catalog.pg_get_userbyid(p.proowner)::text AS o FROM pg_catalog.pg_proc p WHERE p.oid = $1::pg_catalog.regprocedure', [form])).rows[0].o);
  const revoke = `REVOKE EXECUTE ON FUNCTION ${form} FROM PUBLIC`;
  const problems: string[] = [];
  await fromSuperuser('PUBLIC', async () => {
    await s.db.query(`REVOKE ALL ON FUNCTION ${form} FROM helper CASCADE`);
    const text = await described();
    const statements = await given();
    if (statements.length) problems.push(`describe gives ${statements.join(' ')}`);
    if (!/no SQL for what helper gave/.test(text)) problems.push('describe does not say that it gives no SQL, or for whose grant');
    if (/with the SQL below/.test(text)) problems.push('describe promises SQL');
    // The premise: what Chopmark prints in the other cases would leave the right.
    for (const sql of [`SET ROLE helper; ${revoke}; RESET ROLE`, `BEGIN; CREATE ROLE other; GRANT helper TO other; SET LOCAL ROLE other; ${revoke}; RESET ROLE; DROP ROLE other; COMMIT`]) {
      await s.db.query(sql).catch(() => s.db.query('ROLLBACK'));
      await s.db.query('RESET ROLE');
      assert.equal(await may(), true, `the premise: the right stays after ${sql}`);
    }
    await s.db.query(`GRANT EXECUTE ON FUNCTION ${form} TO helper WITH GRANT OPTION`);
    await s.db.query(`GRANT ${owner} TO helper`);
    try {
      if (!(await given()).length) problems.push('with the option back describe still gives nothing');
      problems.push(...(await superuserGrant()));
    } finally {
      await s.db.query(`REVOKE ${owner} FROM helper`);
    }
  });
  assert.deepEqual(problems, []);
});
