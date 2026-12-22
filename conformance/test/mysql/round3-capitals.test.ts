// Ruling R3-6 (M5-rulings.md; defect PD-1, audit M5-21): table names with capitals. grants.rs:436
// and :492 compare names the way the server stores them (lower case when lower_case_table_names is
// 1 or 2), as the grants check already does. An update of app.Upper applies. MY-V-04 passes unchanged.
//
// On macOS the file system does not tell capitals apart and lower_case_table_names is 2 (FACT-19),
// so SHOW GRANTS prints `app`.`upper` for a column grant on `app`.`Upper`, and `shop`.`items` for one
// on `Shop`.`Items`. On fix2 every update of such a table ended "not applied": "Chopmark's writer may
// not update column "v" of app.`Upper`: init granted UPDATE only on the columns the table had ...".
//
// Ruling R9 of the owner's decisions (21 December 2026): the suite tests the server a Linux user
// has too. There lower_case_table_names is 0: names are kept and compared as written, SHOW GRANTS
// prints `app`.`Upper` and `Shop`.`Items`, and CAPS-02 to CAPS-04 hold with no folding at all. The
// value is read from the server, and CAPS-01 states the one for it. Two tables whose names differ
// only by capitals, on a server that keeps capitals, are in capitals-kept.test.ts.
//
//   MY-R3-CAPS-01  the server's setting, read live, and how SHOW GRANTS prints the names under it
//                  (2: in lower case; 0: as written);
//   MY-R3-CAPS-02  an update of app.Upper (a table name with a capital) applies, from the commit reply;
//   MY-R3-CAPS-03  an update of Shop.Items (a database name and a table name with capitals) applies;
//   MY-R3-CAPS-04  serve's start check still refuses an updatable column of app.Upper put in an
//                  index after init (with 2, the comparison is folded, not skipped).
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

// Fails when: the server's setting is neither value the suite is written for, or SHOW GRANTS prints
// the names otherwise than that value says (then CAPS-02 to -04 prove nothing about the comparison).
// Ruling R9: before it, this case asserted 2 only, and failed on Linux (0).
test('MY-R3-CAPS-01 (R9): the server\'s lower_case_table_names, read live, and SHOW GRANTS prints the names as it says: in lower case with 2, as written with 0', async () => {
  const lower = await s.db.value('SELECT @@lower_case_table_names');
  const grants = (await s.db.rows(`SHOW GRANTS FOR '${WRITER}'@'localhost'`)).map((r) => r[0]!).join('\n');
  if (lower === '2') {
    assert.match(grants, /ON `app`\.`upper` TO/, grants);
    assert.match(grants, /ON `shop`\.`items` TO/, grants);
  } else if (lower === '0') {
    assert.match(grants, /ON `app`\.`Upper` TO/, grants);
    assert.match(grants, /ON `Shop`\.`Items` TO/, grants);
    assert.doesNotMatch(grants, /ON `app`\.`upper` TO|ON `shop`\.`items` TO/, `with 0, no grant names the tables in lower case: ${grants}`);
  } else {
    assert.fail(`lower_case_table_names is ${lower}: neither 2 (macOS) nor 0 (Linux), the two values these cases are written for`);
  }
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
