// Ruling R9 of the owner's decisions (21 December 2026): the suite tests the server a Linux user has.
// MySQL on Linux keeps table names as written (lower_case_table_names is 0): two tables whose names
// differ only by capitals are two tables. Chopmark reads, shows, proposes for and writes to the one
// named, never the other, and a name in other capitals than a table's is not found, in plain words.
//
// These cases are for a server that keeps capitals (0). On a server that compares names in lower
// case (2, as on macOS) no two such tables can exist, so each case skips, naming the value; the cases
// for that server are MY-R3-CAPS-01 to -04 (round3-capitals.test.ts) and MY-R4-LIT-W03
// (round4-read-shape.test.ts). The value is read from a server of the suite's own, never guessed
// from the operating system.
//
// The world: app.Pair and app.pair, two tables with other columns and other rows, both given to
// Chopmark; app.Lone given, and app.lone, with the same columns, not given.
//
//   MY-CAPS-KEPT-01  describe shows app.Pair, app.pair and app.Lone, each with its own columns, and
//                    not app.lone;
//   MY-CAPS-KEPT-02  read returns the rows of the table named, for each of the three; app.lone and
//                    app.PAIR are refused before any connection, saying they are not one of the tables;
//   MY-CAPS-KEPT-03  an update of app.Pair: the preview and the review page show app.Pair's values, the
//                    approval writes app.Pair only;
//   MY-CAPS-KEPT-04  an update of app.pair writes app.pair only;
//   MY-CAPS-KEPT-05  an insert into app.Lone goes to app.Lone, not to app.lone;
//   MY-CAPS-KEPT-06  propose names app.lone or app.PAIR: refused, saying the table was not given;
//                    nothing is written.
//
// Written before any run on Linux: unverified until the CI job runs it.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { startMysql } from './helpers/mysql-server.ts';
import { pageText } from './helpers/round4-write.ts';
import { approve, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE \`Pair\` (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`Pair\` VALUES (1, 'Pair one'), (2, 'Pair two');
CREATE TABLE \`pair\` (id INT PRIMARY KEY, w VARCHAR(20) NOT NULL, extra INT NOT NULL) ENGINE=InnoDB;
INSERT INTO \`pair\` VALUES (1, 'pair one', 10), (2, 'pair two', 20);
CREATE TABLE \`Lone\` (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`Lone\` VALUES (1, 'Lone one');
CREATE TABLE \`lone\` (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`lone\` VALUES (1, 'lone one');
`;
const TABLES = ['app.Pair', 'app.pair', 'app.Lone'];
const ENV = { CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' };

/**
 * The value, from a server of the suite's own, before any case is declared (a top-level await): on a
 * server that compares names in lower case the schema above cannot be made, and each case skips.
 */
async function serverValue(): Promise<string> {
  const probe = await startMysql();
  try {
    const root = await probe.root();
    try {
      return (await root.value('SELECT @@lower_case_table_names')) ?? '';
    } finally {
      await root.end();
    }
  } finally {
    await probe.stop();
  }
}
const lower = await serverValue();
const SKIP =
  lower === '0'
    ? false
    : `lower_case_table_names is ${lower} on this server: it compares table names in lower case, so no two tables can differ only by capitals. These cases are for a server that keeps capitals (0, as on Linux); the cases for ${lower} are MY-R3-CAPS-01 to -04 and MY-R4-LIT-W03`;

let s: MysqlScenario | null = null;

before(async () => {
  if (lower === '0') s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES, serveEnv: ENV });
});

after(async () => {
  await s?.stop();
});

/** The scenario, made in before() on a server that keeps capitals. */
function world(): MysqlScenario {
  assert.ok(s, 'the scenario was made');
  return s;
}

/** The rows of a table as the test's own root session reads them, the name in backticks as written. */
const rowsOf = (w: MysqlScenario, table: string, columns: string) => w.db.rows(`SELECT ${columns} FROM app.\`${table}\` ORDER BY id`);

/** What the four tables hold, each read by its exact name. */
async function allRows(w: MysqlScenario): Promise<Record<string, (string | null)[][]>> {
  return {
    Pair: await rowsOf(w, 'Pair', 'id, v'),
    pair: await rowsOf(w, 'pair', 'id, w, extra'),
    Lone: await rowsOf(w, 'Lone', 'id, v'),
    lone: await rowsOf(w, 'lone', 'id, v'),
  };
}

const START = {
  Pair: [['1', 'Pair one'], ['2', 'Pair two']],
  pair: [['1', 'pair one', '10'], ['2', 'pair two', '20']],
  Lone: [['1', 'Lone one']],
  lone: [['1', 'lone one']],
};

/** The name describe gives a table, found by its exact name (shown with or without backticks). */
async function described(w: MysqlScenario): Promise<{ table: string; columns: { name: string }[] }[]> {
  return (await w.agent.call('describe', {})).tables ?? [];
}
const nameIs = (name: string) => new RegExp(`^\`?app\`?\\.\`?${name}\`?$`);

// Fails when: describe merges two tables whose names differ only by capitals, shows one's columns
// under the other, or lists a table Chopmark was not given because its name differs only by capitals
// from one it was given.
test('MY-CAPS-KEPT-01 (R9): describe shows app.Pair, app.pair and app.Lone, each with its own columns, and not app.lone', { skip: SKIP }, async () => {
  const w = world();
  const tables = await described(w);
  const names = tables.map((x) => x.table);
  const columnsOf = (name: string) => {
    const found = tables.filter((x) => nameIs(name).test(x.table));
    assert.equal(found.length, 1, `describe lists ${name} once, by its exact name: ${JSON.stringify(names)}`);
    return found[0]!.columns.map((c) => c.name);
  };
  assert.deepEqual(columnsOf('Pair'), ['id', 'v']);
  assert.deepEqual(columnsOf('pair'), ['id', 'w', 'extra']);
  assert.deepEqual(columnsOf('Lone'), ['id', 'v']);
  assert.deepEqual(names.filter((n) => nameIs('lone').test(n)), [], `describe lists app.lone, which was not given: ${JSON.stringify(names)}`);
  assert.equal(names.length, 3, `three tables were given: ${JSON.stringify(names)}`);
});

// Fails when: a read of one table returns the other's rows, or a name in other capitals than a given
// table's is read (it names a table that was not given, or no table at all).
test('MY-CAPS-KEPT-02 (R9): read returns the rows of the table named; app.lone and app.PAIR are refused before any connection, as not one of the tables', { skip: SKIP }, async () => {
  const w = world();
  const read = async (sql: string) => {
    const answer = await w.agent.raw('read', { sql });
    assert.ok(!answer.isError, `${sql} was refused: ${answer.text.slice(0, 300)}`);
    return JSON.parse(answer.text).rows;
  };
  assert.deepEqual(await read('SELECT id, v FROM app.Pair ORDER BY id'), START.Pair);
  assert.deepEqual(await read('SELECT id, w, extra FROM app.pair ORDER BY id'), START.pair);
  assert.deepEqual(await read('SELECT id, v FROM app.Lone ORDER BY id'), START.Lone);
  const anchor = (token: string) => `SELECT id FROM app.Lone WHERE v = '${token}'`;
  for (const [sql, named] of [
    ['SELECT id, v FROM app.lone ORDER BY id', /app\.lone\b/],
    ['SELECT id, v FROM app.PAIR ORDER BY id', /`PAIR`/],
  ] as const) {
    const text = await refusedBeforeAnyConnection(w, sql, anchor, { why: 'the name is not one of the tables given' });
    assert.match(text, /is not one of the tables this installation reads/, `the refusal does not say plainly that the table is not one of the tables: ${text.slice(0, 400)}`);
    assert.match(text, named, `the refusal does not name the table as written: ${text.slice(0, 400)}`);
  }
  assert.deepEqual(await allRows(w), START, 'a read changed nothing');
});

// Fails when: the preview, the review page or the apply of a change to app.Pair reads or writes
// app.pair (or the other way round), through a name compared without its capitals.
test('MY-CAPS-KEPT-03 (R9): an update of app.Pair: the preview and the review page show app.Pair\'s values, and the approval writes app.Pair only', { skip: SKIP }, async () => {
  const w = world();
  const table = (await described(w)).map((x) => x.table).find((n) => nameIs('Pair').test(n))!;
  const p = await w.agent.call('propose', { table, reason: 'Change the first row of Pair.', operations: [{ key: { id: '1' }, set: { v: 'Pair changed' } }] });
  const cell = p.rows[0].cells.find((c: { column: string }) => c.column === 'v');
  assert.deepEqual([cell?.before, cell?.after], ['Pair one', 'Pair changed'], `the preview's cell: ${JSON.stringify(p.rows[0])}`);
  const page = await pageText(w.browser, p.change_id);
  assert.ok(page.includes('Pair one') && page.includes('Pair changed'), 'the review page shows app.Pair\'s value before and after');
  assert.ok(!page.includes('pair one'), 'the review page shows a value of app.pair');
  const st = await approve(w, p.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.deepEqual(await allRows(w), { ...START, Pair: [['1', 'Pair changed'], ['2', 'Pair two']] }, 'only app.Pair changed');
  // Back as it was, for the cases after this one.
  await w.db.exec("UPDATE app.`Pair` SET v = 'Pair one' WHERE id = 1");
});

// Fails when: a change to app.pair writes app.Pair.
test('MY-CAPS-KEPT-04 (R9): an update of app.pair writes app.pair only', { skip: SKIP }, async () => {
  const w = world();
  const table = (await described(w)).map((x) => x.table).find((n) => nameIs('pair').test(n))!;
  const p = await w.agent.call('propose', { table, reason: 'Change the second row of pair.', operations: [{ key: { id: '2' }, set: { w: 'pair changed' } }] });
  const cell = p.rows[0].cells.find((c: { column: string }) => c.column === 'w');
  assert.deepEqual([cell?.before, cell?.after], ['pair two', 'pair changed'], `the preview's cell: ${JSON.stringify(p.rows[0])}`);
  const st = await approve(w, p.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.deepEqual(await allRows(w), { ...START, pair: [['1', 'pair one', '10'], ['2', 'pair changed', '20']] }, 'only app.pair changed');
  await w.db.exec("UPDATE app.`pair` SET w = 'pair two' WHERE id = 2");
});

// Fails when: an insert into app.Lone lands in app.lone, the table that was not given.
test('MY-CAPS-KEPT-05 (R9): an insert into app.Lone goes to app.Lone, not to app.lone', { skip: SKIP }, async () => {
  const w = world();
  const table = (await described(w)).map((x) => x.table).find((n) => nameIs('Lone').test(n))!;
  const p = await w.agent.call('propose', { table, reason: 'Add a second row to Lone.', operations: [{ insert: { id: '2', v: 'Lone two' } }] });
  const st = await approve(w, p.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.deepEqual(await allRows(w), { ...START, Lone: [['1', 'Lone one'], ['2', 'Lone two']] }, 'the row is in app.Lone only');
  await w.db.exec('DELETE FROM app.`Lone` WHERE id = 2');
});

// Fails when: propose takes a name in other capitals than a given table's as that table, or as the
// table that was not given.
test('MY-CAPS-KEPT-06 (R9): propose names app.lone or app.PAIR: refused, saying the table was not given; nothing is written', { skip: SKIP }, async () => {
  const w = world();
  for (const [table, set] of [
    ['app.lone', { v: 'changed' }],
    ['app.PAIR', { v: 'changed' }],
  ] as const) {
    const said = await w.agent.refusal('propose', { table, reason: 'Change a row.', operations: [{ key: { id: '1' }, set }] });
    assert.match(said, /was not given to Chopmark/, `${table}: the refusal does not say plainly that the table was not given: ${said.slice(0, 300)}`);
    assert.ok(said.includes(table), `${table}: the refusal does not name the table as written: ${said.slice(0, 300)}`);
  }
  assert.deepEqual(await allRows(w), START, 'nothing was written');
});
