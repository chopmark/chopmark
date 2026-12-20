// Rulings C4, C5, C6 and C10 (Addendum 3 of P3-rulings-postgres-13-15.md; audit findings P3A-4,
// P3A-5b, P3A-5c and P3A-10): what init says about who else can change Chopmark's roles, and three
// of its refusals and notes. Written by the test author before the build.
//
//   PG-C4-01  On Postgres 14 and 15 init lists the other roles that can change Chopmark's roles: a
//             role with CREATEROLE, a superuser, and a member of a CREATEROLE role that has no
//             CREATEROLE itself; not the operator, not an ordinary role; one sentence says what they
//             can do (set the roles' passwords). From 16 on there is no such list.
//   PG-C5-01  existing roles of which one is a superuser, or a replication role: the paragraph under
//             "To fix" says to drop the roles or choose another prefix, and does not say "Connect as"
//   PG-C6-01  the schema "chopmark" exists and the operator may not use it: init says so in a
//             problem sentence of its own that names the schema, says that nothing was changed, and
//             shows no raw "permission denied for schema" error; nothing was changed
//   PG-C10-01 On Postgres 14 and 15, the operator made a member of the writer by hand: init says so
//             and gives REVOKE "<writer>" FROM "<operator>"; once; init still succeeds, and the
//             statement, run by the operator, ends the membership. From 16 on, where Postgres makes
//             the operator a member, init gives no such statement.
//
// The roles of PG-C4-01 are made for the whole cluster, so every init here sees them. Their names
// bracket the operator's (aa_creator < app_owner < mm_dev < zz_super), so a list in name order that
// held the operator would hold it between them.
//
// Before the build: PG-C4-01 and PG-C10-01 fail on 14 and 15 and pass from 16 on (what they ask
// there is what the build does now); PG-C5-01 and PG-C6-01 fail on every version.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { runCli, type CliResult } from './helpers/chopmark.ts';
import { APP_OWNER, APP_OWNER_PASSWORD, PG_MAJOR, createAppDatabase, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id integer PRIMARY KEY, v text);
INSERT INTO t VALUES (1, 'one');
`;

/** Before 16 a role with CREATEROLE may change any role that is neither a superuser nor a replication role (ruling P3-2). */
const BEFORE_16 = PG_MAJOR < 16;

const CREATOR = 'aa_creator';
const SUPER = 'zz_super';
const MEMBER = 'mm_dev';
const ORDINARY = 'nn_plain';
const LISTED = [CREATOR, MEMBER, SUPER];
const PLAIN = 'plain_op';
const PLAIN_PASSWORD = 'plain-op-password';

let cluster: Cluster;
let su: pg.Client;
let project: string;

before(async () => {
  cluster = await startCluster();
  su = await cluster.connect();
  await su.query(`
    CREATE ROLE ${CREATOR} NOLOGIN CREATEROLE;
    CREATE ROLE ${SUPER} NOLOGIN SUPERUSER;
    CREATE ROLE ${MEMBER} LOGIN NOINHERIT PASSWORD 'mm-dev-password';
    GRANT ${CREATOR} TO ${MEMBER};
    CREATE ROLE ${ORDINARY} LOGIN PASSWORD 'nn-plain-password';
    CREATE ROLE ${PLAIN} LOGIN PASSWORD '${PLAIN_PASSWORD}';
    CREATE ROLE squatter NOLOGIN;
  `);
  project = join(cluster.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await su?.end().catch(() => {});
  cluster?.stop();
});

function init(url: string, prefix: string, extra: string[] = []): Promise<CliResult> {
  return runCli(['init', '--dir', join(project, prefix), '--role-prefix', prefix, '--tables', 'public.t', '--apply', ...extra], {
    cwd: project,
    env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
}

const said = (result: CliResult) => unwrapped(result.stdout + result.stderr);

/** The sentences of a text (wrapped lines joined): split after a full stop followed by space. */
const sentences = (text: string) => text.split(/(?<=\.)\s+/);

/** The paragraphs of an output (lines with no blank line between them), wrapped lines joined. */
const paragraphs = (output: string) => output.split(/\n[ \t]*\n/).map((p) => unwrapped(p));

/** The paragraph under "To fix", wrapped lines joined: every line after the heading up to the next line at column 0. */
function fixParagraph(output: string): string {
  const lines = output.split('\n');
  const at = lines.findIndex((l) => l.trim() === 'To fix');
  if (at < 0) return '';
  const rest: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (/^\S/.test(line)) break;
    rest.push(line);
  }
  return unwrapped(rest.join('\n')).trim();
}

/** Every role of the cluster and every schema of a database: what init would add to. */
async function rolesAndSchemas(database: string): Promise<string> {
  const c = await cluster.connect(database);
  try {
    const roles = await c.query('SELECT rolname::text FROM pg_catalog.pg_roles ORDER BY 1');
    const schemas = await c.query('SELECT nspname::text FROM pg_catalog.pg_namespace ORDER BY 1');
    return JSON.stringify({ roles: roles.rows.map((r) => r.rolname), schemas: schemas.rows.map((r) => r.nspname) });
  } finally {
    await c.end();
  }
}

const word = (name: string) => new RegExp(`(?<![\\w$])${name}(?![\\w$])`);

test('PG-C4-01 (C4): on Postgres 14 and 15 init lists the other roles that can change Chopmark\'s roles (CREATEROLE, superuser, member of a CREATEROLE role), not the operator or an ordinary role, with one sentence on what they can do; from 16 on, no such list', async () => {
  const url = await createAppDatabase(cluster, 'listdb', SCHEMA);
  const result = await init(url, 'list');
  assert.equal(result.code, 0, said(result));
  const text = said(result);
  if (!BEFORE_16) {
    const named = [...LISTED, ORDINARY].filter((r) => word(r).test(text));
    assert.deepEqual(named, [], `Postgres ${PG_MAJOR}: init lists roles that can change Chopmark's roles; that list is for 14 and 15 (ruling C4):\n${text}`);
    return;
  }
  const problems: string[] = [];
  for (const role of LISTED) if (!word(role).test(text)) problems.push(`${role} is not listed`);
  if (word(ORDINARY).test(text)) problems.push(`${ORDINARY}, an ordinary role, is named`);
  // The list: from the first listed role named to the last one. The operator is not in it.
  const at = LISTED.map((r) => text.search(word(r))).filter((i) => i >= 0);
  if (at.length > 0) {
    const first = Math.min(...at);
    const last = Math.max(...LISTED.map((r) => {
      const all = [...text.matchAll(new RegExp(word(r).source, 'g'))];
      return all.length > 0 ? all[all.length - 1]!.index! + r.length : -1;
    }));
    const list = text.slice(first, last);
    if (word(APP_OWNER).test(list)) problems.push(`the operator, ${APP_OWNER}, is in the list: ${JSON.stringify(list)}`);
    // One sentence says what they can do: set the roles' passwords (among other things). It stands
    // in the paragraph of the list or the one before it.
    const parts = paragraphs(result.stdout + result.stderr);
    const i = parts.findIndex((p) => LISTED.some((r) => word(r).test(p)));
    const near = parts.slice(Math.max(0, i - 1), i + 1).join('\n');
    if (!/password/i.test(near)) problems.push(`no sentence beside the list says what those roles can do (set the roles' passwords): ${JSON.stringify(near)}`);
  }
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said:\n${result.stdout}${result.stderr}`);
});

for (const [prefix, attribute, kind] of [
  ['csup', 'SUPERUSER', 'a superuser'],
  ['crepl', 'REPLICATION', 'a replication role'],
] as const) {
  test(`PG-C5-01 (C5): an existing role that is ${kind}: "To fix" says to drop the roles or choose another prefix, and does not say "Connect as"`, async () => {
    const database = `${prefix}db`;
    const url = await createAppDatabase(cluster, database, SCHEMA);
    // The reader, as only a superuser can make it; the writer as the operator makes it, so the
    // only problems are the reader's, and no other user could change it into a role Chopmark runs as.
    await su.query(`CREATE ROLE ${prefix}_reader LOGIN ${attribute}`);
    const operator = await cluster.connect(database, APP_OWNER, APP_OWNER_PASSWORD);
    try {
      await operator.query(`CREATE ROLE ${prefix}_writer LOGIN`);
    } finally {
      await operator.end();
    }
    const before = await rolesAndSchemas(database);
    const result = await init(url, prefix);
    const text = said(result);
    assert.equal(result.code, 1, text);
    assert.match(text, /Nothing was changed\./);
    const fix = fixParagraph(result.stdout + result.stderr);
    assert.notEqual(fix, '', `no paragraph under "To fix":\n${result.stdout}${result.stderr}`);
    assert.doesNotMatch(fix, /connect as/i, `"To fix" tells the person to connect as another user, though none could fix this: ${fix}`);
    assert.match(fix, /\bdrop\b/i, `"To fix" does not say to drop the roles: ${fix}`);
    assert.match(fix, /prefix/i, `"To fix" does not say to choose another prefix: ${fix}`);
    assert.equal(await rolesAndSchemas(database), before, 'a role or a schema was made');
  });
}

for (const [what, prepare, operatorUrl, operator] of [
  [
    'an operator without CREATEROLE, on a database where another operator set Chopmark up',
    async (database: string, url: string) => {
      const first = await init(url, `${database}_first`);
      assert.equal(first.code, 0, `the other operator's init failed:\n${said(first)}`);
      await su.query(`GRANT CONNECT ON DATABASE ${database} TO ${PLAIN}`);
      const owner = await cluster.connect(database);
      try {
        await owner.query(`GRANT SELECT ON t TO ${PLAIN}`);
      } finally {
        await owner.end();
      }
    },
    (database: string) => cluster.url(PLAIN, PLAIN_PASSWORD, database),
    PLAIN,
  ],
  [
    'an operator with CREATEROLE, where another role owns the schema "chopmark" and gave it nothing',
    async (database: string) => {
      const owner = await cluster.connect(database);
      try {
        await owner.query('CREATE SCHEMA chopmark AUTHORIZATION squatter');
      } finally {
        await owner.end();
      }
    },
    (database: string) => cluster.url(APP_OWNER, APP_OWNER_PASSWORD, database),
    APP_OWNER,
  ],
] as const) {
  test(`PG-C6-01 (C6): the schema "chopmark" exists and the operator may not use it (${what}): a problem sentence of its own names the schema; nothing was changed; no raw server error`, async () => {
    const database = operator === PLAIN ? 'usedb' : 'squatdb';
    const url = await createAppDatabase(cluster, database, SCHEMA);
    await prepare(database, url);
    const c = await cluster.connect(database);
    try {
      const usable = await c.query(`SELECT pg_catalog.has_schema_privilege($1, 'chopmark', 'USAGE') AS u`, [operator]);
      assert.equal(usable.rows[0].u, 'f', 'the state the case is about: the operator may not use the schema "chopmark"');
    } finally {
      await c.end();
    }
    const before = await rolesAndSchemas(database);
    const result = await init(operatorUrl(database), `${database}_second`);
    const text = said(result);
    assert.equal(result.code, 1, text);
    assert.doesNotMatch(text, /permission denied for schema/i, `a raw server error is shown:\n${text}`);
    assert.doesNotMatch(text, /SQLSTATE 42501/, `a raw server error is shown:\n${text}`);
    const own = sentences(text).filter((s) => /schema "?chopmark"?/.test(s) && word(operator).test(s) && /\b(use|usage)\b/i.test(s));
    assert.ok(own.length > 0, `no sentence says that ${operator} may not use the schema "chopmark":\n${text}`);
    assert.match(text, /Nothing was changed\./, text);
    assert.notEqual(fixParagraph(result.stdout + result.stderr), '', `no paragraph under "To fix" says what to do:\n${text}`);
    assert.equal(await rolesAndSchemas(database), before, 'a role or a schema was made');
    assert.equal(existsSync(join(project, `${database}_second`, 'config.json')), false, 'init wrote a configuration');
  });
}

test('PG-C10-01 (C10): on Postgres 14 and 15, the operator made a member of the writer by hand: init says so once with REVOKE "<writer>" FROM "<operator>", and still succeeds; from 16 on, no such statement', async () => {
  const url = await createAppDatabase(cluster, 'memdb', SCHEMA);
  const first = await init(url, 'opm');
  assert.equal(first.code, 0, said(first));
  if (BEFORE_16) await su.query(`GRANT opm_writer TO ${APP_OWNER}`);
  const replaced = await init(url, 'opm', ['--replace']);
  const text = said(replaced);
  assert.equal(replaced.code, 0, text);
  const revoke = (role: string) => new RegExp(`REVOKE\\s+"?${role}"?\\s+FROM\\s+"?${APP_OWNER}"?`, 'g');
  if (!BEFORE_16) {
    assert.doesNotMatch(text, revoke('opm_(?:reader|writer)'), `Postgres ${PG_MAJOR} made the operator a member; init must not ask to revoke it:\n${text}`);
    return;
  }
  const problems: string[] = [];
  const statements = [...text.matchAll(revoke('opm_writer'))];
  if (statements.length !== 1) problems.push(`init gives REVOKE "opm_writer" FROM "${APP_OWNER}" ${statements.length} times, not once`);
  if (revoke('opm_reader').test(text)) problems.push(`init asks to revoke a membership in opm_reader, which ${APP_OWNER} does not have`);
  if (!sentences(text).some((s) => word(APP_OWNER).test(s) && word('opm_writer').test(s) && /member/i.test(s))) problems.push(`no sentence says that ${APP_OWNER} is a member of opm_writer`);
  // The statement, run by the operator, ends the membership.
  const statement = statements[0]?.[0];
  if (statement) {
    const operator = await cluster.connect('memdb', APP_OWNER, APP_OWNER_PASSWORD);
    try {
      await operator.query(statement);
    } catch (error) {
      problems.push(`${statement}, run by ${APP_OWNER}, failed: ${String(error)}`);
    } finally {
      await operator.end();
    }
    const left = await su.query(
      `SELECT 1 FROM pg_catalog.pg_auth_members am JOIN pg_catalog.pg_roles r ON r.oid = am.roleid JOIN pg_catalog.pg_roles m ON m.oid = am.member WHERE r.rolname = 'opm_writer' AND m.rolname = $1`,
      [APP_OWNER],
    );
    if ((left.rowCount ?? 0) > 0) problems.push(`after ${statement}, ${APP_OWNER} is still a member of opm_writer`);
  }
  assert.deepEqual(problems, [], `${problems.join('\n')}\n\ninit said:\n${replaced.stdout}${replaced.stderr}`);
});
