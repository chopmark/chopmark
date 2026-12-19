// Ruling R3-6 (M5-rulings.md; defect PD-1, audit M5-21): table names with capitals. grants.rs:436
// and :492 compare names the way the server stores them (lower case when lower_case_table_names is
// 1 or 2), as the grants check already does. An update of app.Upper applies. MY-V-04 passes unchanged.
//
// This machine's file system is case-insensitive: lower_case_table_names is 2 (FACT-19), so SHOW
// GRANTS prints `app`.`upper` for a column grant on `app`.`Upper`, and `shop`.`items` for one on
// `Shop`.`Items`. On fix2 every update of such a table ended "not applied": "Chopmark's writer may
// not update column "v" of app.`Upper`: init granted UPDATE only on the columns the table had ...".
//
//   MY-R3-CAPS-01  the server's setting, read live (the cases below are written for 2);
//   MY-R3-CAPS-02  an update of app.Upper (a table name with a capital) applies, from the commit reply;
//   MY-R3-CAPS-03  an update of Shop.Items (a database name and a table name with capitals) applies;
//   MY-R3-CAPS-04  serve's start check still refuses an updatable column of app.Upper put in an
//                  index after init (the comparison is folded, not skipped).
//
// Assumptions: A12, A-C5 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { rowsAsText } from './helpers/inspect.ts';
import { approve, restartServe, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const ROOT_FIRST = `
CREATE DATABASE \`Shop\`;
CREATE TABLE \`Shop\`.\`Items\` (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO \`Shop\`.\`Items\` VALUES (1, 'item one');
`;
const SCHEMA = `
CREATE TABLE \`Upper\` (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL, w VARCHAR(20) NULL) ENGINE=InnoDB;
INSERT INTO \`Upper\` VALUES (1, 'row of Upper', NULL);
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, rootFirst: ROOT_FIRST, tables: ['app.Upper', 'Shop.Items'] });
});

after(async () => {
  await s?.stop();
});

/** The table's name as describe shows it (A12), found by its exact name. */
async function shownName(exact: RegExp): Promise<string> {
  const described = await s.agent.call('describe', {});
  const names: string[] = (described.tables ?? []).map((t: { table: string }) => t.table);
  const name = names.find((n) => exact.test(n));
  assert.ok(name, `describe lists the table: ${JSON.stringify(names)}`);
  return name;
}

// Fails when: the cases are run on a server where names are compared as given (0): then they prove nothing about folding.
test('MY-R3-CAPS-01: the server compares table names in lower case here (lower_case_table_names is 2), and SHOW GRANTS prints them so', async () => {
  assert.equal(await s.db.value('SELECT @@lower_case_table_names'), '2');
  const grants = (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!).join('\n');
  assert.match(grants, /ON `app`\.`upper` TO/, grants);
  assert.match(grants, /ON `shop`\.`items` TO/, grants);
});

// Fails when: apply compares SHOW GRANTS' lower-case name with the configured name byte for byte (grants.rs:492), so the update ends "not applied".
test('MY-R3-CAPS-02: an update of app.Upper applies', async () => {
  const table = await shownName(/^app\.`?Upper`?$/);
  const proposal = await s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'changed' } }] });
  const st = await approve(s, proposal.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.equal(st.receipt.execution.learned_from, 'commit reply');
  assert.equal((await rowsAsText(s.db, ['app', 'Upper']))[0]!.v, 'changed');
});

// Fails when: the database name's case breaks the same comparison.
test('MY-R3-CAPS-03: an update of Shop.Items (database and table names with capitals) applies', async () => {
  const table = await shownName(/^`?Shop`?\.`?Items`?$/);
  const proposal = await s.agent.call('propose', { table, reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'changed item' } }] });
  const st = await approve(s, proposal.change_id);
  assert.equal(st.status, 'applied', st.status_reason);
  assert.equal((await rowsAsText(s.db, ['Shop', 'Items']))[0]!.v, 'changed item');
});

// Fails when: the fix skips the column check for such tables instead of folding the names (M5-21: "the M2-9 column check is skipped for such tables").
test('MY-R3-CAPS-04: serve still refuses when a column the writer may update on app.Upper is put in an index after init', async () => {
  // init granted UPDATE (v, w): neither is in an index. An index on w now makes that grant one init would not make.
  await s.db.exec('ALTER TABLE app.`Upper` ADD INDEX upper_w (w)');
  try {
    let refused = '';
    try {
      await restartServe(s);
    } catch (error) {
      refused = String((error as Error).message);
    }
    assert.ok(refused, 'serve started with UPDATE granted on an indexed column of app.Upper');
    assert.match(refused, /Upper|upper/, refused);
  } finally {
    await s.db.exec('ALTER TABLE app.`Upper` DROP INDEX upper_w');
    await restartServe(s);
  }
});
