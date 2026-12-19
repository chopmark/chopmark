// M6-rulings.md, Addendum 4, ruling R-7 (after fix round 4; the builder's dispute R-7): on MySQL a
// view is not read. The narrow read's rules bound what one read of a table may cost; a view's
// definition can hold any function, join or aggregate and shows tables init did not choose, so no
// rule bounds a read of it.
//   - init refuses a view by name, with a sentence that says why, and grants nothing on it;
//   - serve refuses to start on an installation whose chosen object is now a view;
//   - a read never sends a statement that names a view.
//
//   MY-R5-VIEW-01  init given a view (updatable, with an aggregate, beside a table): refused by
//                  name with the reason; no account, no grant, no configuration; the table alone is taken;
//   MY-R5-VIEW-02  a chosen table replaced by a view while serve is down: serve refuses to start,
//                  naming the object and saying it is a view;
//   MY-R5-VIEW-03  a chosen table replaced by a view under a running serve: every read of it is
//                  refused saying so, nothing of the table behind it is shown, and no statement of
//                  the reader's names the view as an object (not even to take its metadata lock);
//   MY-R5-VIEW-04  nothing is written through a view in a chosen table's place (an updatable view):
//                  propose is refused, the table behind it is unchanged.
//
// Assumptions (ASSUMPTIONS.md, "Eighth round"): A-R8-1 (what "init refuses" looks like), A-R8-2
// ("names a view": as an object after FROM or JOIN; a catalog read that holds the name as a text
// does not count).
//
// On chopmark-fix4: -01 and -02 are red (init lists a view as "nothing", serve starts), -03 is red
// (the read's first statement, the touch, names the view), -04 is green.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, waitFor } from '../helpers/chopmark.ts';
import { generalLogOf, rowsAsText } from './helpers/inspect.ts';
import { statementsOf, within } from './helpers/narrow.ts';
import { READER, restartServe, runInit, serveRefuses, startMysqlScenario, unwrapped, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'one'), (2, 'two');
CREATE TABLE u (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO u VALUES (1, 'u-one'), (2, 'u-two');
CREATE TABLE secret (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO secret VALUES (7, 'not chosen');
CREATE VIEW v_plain AS SELECT id, v FROM t;
CREATE VIEW v_agg AS SELECT COUNT(*) AS n FROM t;
CREATE VIEW v_secret AS SELECT id, v FROM secret;
`;
const ENV = { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };
/** The ruling's reason, as facts: Chopmark cannot bound what a view computes, or which tables it shows. */
const WHY = /bound|comput|which tables|what (it|a view) (shows|reads)/i;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.t', 'app.u'], serveEnv: ENV });
});

after(async () => {
  await s?.stop();
});

const read = (sql: string) => within(30_000, `an answer to ${sql.slice(0, 50)}`, s.agent.raw('read', { sql }));

/** Privileges any account holds on these objects of `app` by name (table and column level). */
async function grantsOn(names: string[]): Promise<string[][]> {
  const list = names.map((n) => `'${n}'`).join(', ');
  return s.db.rows(
    `SELECT User, Table_name FROM mysql.tables_priv WHERE Db = 'app' AND Table_name IN (${list}) UNION ALL SELECT User, Table_name FROM mysql.columns_priv WHERE Db = 'app' AND Table_name IN (${list})`,
  );
}

// Fails when: init takes a view as a chosen object (fix4 lists it as "nothing" and goes on), grants on it, or refuses it without naming it, saying it is a view, and saying why.
test('MY-R5-VIEW-01 (R-7): init given a view refuses it by name and says why; no account, no grant and no configuration is made; the table alone is taken', async () => {
  const cases: [string, string[]][] = [
    ['app.v_plain', ['app.v_plain']],
    ['app.v_agg', ['app.v_agg']],
    ['app.v_secret', ['app.t', 'app.v_secret']],
    ['app.v_plain', ['app.v_plain', 'app.t', 'app.u']],
  ];
  for (const [i, [view, tables]] of cases.entries()) {
    const prefix = `r5view${i}`;
    const dir = join(s.projectDir, `r5-view-${i}`);
    const result = await runInit(s.projectDir, { dir, tables, url: s.appUrl, args: ['--role-prefix', prefix], clientConfig: null });
    assert.equal(result.code, 1, `init took ${tables.join(',')}: ${unwrapped(result.stdout).slice(-600)}${result.stderr}`);
    const said = unwrapped(result.stderr);
    assert.match(said, /^chopmark: /m);
    assert.ok(said.includes(view), `${view} is named: ${said}`);
    assert.match(said, /\bview\b/, `the refusal says that ${view} is a view: ${said}`);
    assert.match(said, WHY, `the refusal says why a view is not taken: ${said}`);
    assert.deepEqual(await s.db.rows(`SELECT user FROM mysql.user WHERE user LIKE '${prefix}%'`), [], `${tables.join(',')}: no account was made`);
    assert.ok(!existsSync(join(dir, 'config.json')), `${tables.join(',')}: no configuration was written`);
  }
  assert.deepEqual(await grantsOn(['v_plain', 'v_agg', 'v_secret']), [], 'nothing is granted on a view');
  // The control: the same init with the table alone is taken, so the refusals above are about the views.
  const ok = await runInit(s.projectDir, { dir: join(s.projectDir, 'r5-view-control'), tables: ['app.t'], url: s.appUrl, args: ['--role-prefix', 'r5viewok'], clientConfig: null });
  assert.equal(ok.code, 0, `init of the table alone failed: ${ok.stdout}${ok.stderr}`);
});

/** Puts a view in the place of the chosen table app.u (over `behind`), runs `body`, and puts the table back. */
async function withViewInPlaceOfU(behind: string, body: () => Promise<void>): Promise<void> {
  await s.db.exec(`RENAME TABLE app.u TO app.u_real; CREATE VIEW app.u AS SELECT id, v FROM ${behind}`);
  try {
    await body();
  } finally {
    await s.db.exec('DROP VIEW IF EXISTS app.u; RENAME TABLE app.u_real TO app.u');
  }
}

// Fails when: serve starts on an installation one of whose chosen tables is now a view (fix4 starts and lists it as "nothing").
test('MY-R5-VIEW-02 (R-7): a chosen table replaced by a view while serve is down: serve refuses to start, naming it and saying it is a view', async () => {
  await s.agent.close().catch(() => {});
  await s.server.stop();
  try {
    await withViewInPlaceOfU('app.u_real', async () => {
      const out = await serveRefuses(s.projectDir, s.dataDir, s.port, ENV);
      assert.notEqual(out.code, 0, 'serve started');
      const said = unwrapped(out.stderr + out.stdout);
      assert.match(said, /app\.u\b/, `the refusal names app.u: ${said.slice(0, 800)}`);
      assert.match(said, /\bview\b/, `the refusal says app.u is a view now: ${said.slice(0, 800)}`);
      assert.doesNotMatch(out.stdout, /Review page:/, 'serve printed its review page address');
    });
  } finally {
    await restartServe(s, ENV);
  }
  assert.deepEqual(JSON.parse((await read('SELECT id FROM u WHERE id = 1')).text).rows, [['1']], 'with the table back, serve starts and reads it');
});

/** Statements of the reader's that name app.u as an object (after FROM or JOIN), from `mark` on. */
async function namingU(mark: number): Promise<string[]> {
  return statementsOf((await generalLogOf(s.db, READER)).slice(mark))
    .map((e) => e.argument)
    .filter((q) => /\b(FROM|JOIN)\s+app\s*\.\s*u\b/i.test(q.replaceAll('`', '')));
}

// Fails when: a read of a chosen name that is now a view reaches MySQL in any statement that names the view (fix4: the read's touch, SELECT 1 FROM `app`.`u` WHERE FALSE, opens the view before Chopmark has looked at what it is), or shows a row of the table behind it, or is refused without saying it is a view.
test('MY-R5-VIEW-03 (R-7): a chosen table replaced by a view under a running serve: each read of it is refused saying it is a view, and no statement of the reader\'s names the view', async () => {
  assert.deepEqual(JSON.parse((await read('SELECT id FROM u WHERE id = 2')).text).rows, [['2']], 'app.u is read while it is a table');
  // The control for the log check: a read of the table is in the reader's log by that pattern.
  const control = (await generalLogOf(s.db, READER)).length;
  await read('SELECT id FROM u WHERE id = 1');
  assert.ok((await namingU(control)).length >= 1, 'the pattern finds a read of app.u in the reader\'s general log');
  await withViewInPlaceOfU('app.secret', async () => {
    const mark = (await generalLogOf(s.db, READER)).length;
    const problems: string[] = [];
    for (const sql of ['SELECT * FROM u', 'SELECT id, v FROM u WHERE id = 7', 'SELECT COUNT(*) AS n FROM u', 'SELECT t.id FROM t JOIN u ON t.id = u.id', 'SELECT x.id FROM u x JOIN t ON x.id = t.id ORDER BY x.id', 'SELECT id FROM u WHERE id = 7']) {
      const answer = await read(sql);
      if (!answer.isError) problems.push(`a view was read as the chosen table: ${sql} -> ${answer.text.slice(0, 200)}`);
      if (/not chosen/.test(answer.text)) problems.push(`a value of the table behind the view was shown: ${sql}`);
      if (answer.isError && !/\bview\b|base table/i.test(answer.text)) problems.push(`the refusal does not say that app.u is a view now: ${sql} -> ${answer.text.slice(0, 300)}`);
    }
    // Chopmark may look at the table again after it has replied (R4-7): that look counts too.
    await sleep(2500);
    const naming = await namingU(mark);
    if (naming.length > 0) problems.push(`the reader sent ${naming.length} statement(s) that name the view: ${JSON.stringify(naming.slice(0, 3))}`);
    assert.deepEqual(problems, []);
  });
  // The table back in its place: read again, with no describe, within a few seconds.
  await waitFor('app.u to be read again', async () => {
    const a = await read('SELECT id FROM u WHERE id = 1');
    return a.isError ? undefined : a;
  }, 15_000, 300);
});

// Fails when: a change is proposed or written through a view that stands in a chosen table's place (an updatable view writes to the table behind it).
test('MY-R5-VIEW-04 (R-7): nothing is written through an updatable view in a chosen table\'s place: propose is refused and the table behind it is unchanged', async () => {
  await withViewInPlaceOfU('app.secret', async () => {
    const before = await rowsAsText(s.db, 'app.secret');
    const answer = await within(30_000, 'an answer to propose', s.agent.raw('propose', { table: 'app.u', reason: 'Through the view.', operations: [{ key: { id: '7' }, set: { v: 'written' } }] }));
    assert.ok(answer.isError, `a change through a view was taken: ${answer.text.slice(0, 300)}`);
    assert.doesNotMatch(answer.text, /not chosen/, 'a value of the table behind the view was shown');
    const insert = await within(30_000, 'an answer to propose', s.agent.raw('propose', { table: 'app.u', reason: 'Through the view.', operations: [{ insert: { id: '8', v: 'written' } }] }));
    assert.ok(insert.isError, `an insert through a view was taken: ${insert.text.slice(0, 300)}`);
    assert.deepEqual(await rowsAsText(s.db, 'app.secret'), before, 'the table behind the view is unchanged');
  });
  await waitFor('app.u to be read again', async () => {
    const a = await read('SELECT id FROM u WHERE id = 1');
    return a.isError ? undefined : a;
  }, 15_000, 300);
});
