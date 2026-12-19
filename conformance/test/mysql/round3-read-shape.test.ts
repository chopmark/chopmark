// Ruling R3-1 (fix round 3, M5-rulings.md): the read tool on MySQL becomes a narrow read. The tool
// keeps its name and its one `sql` argument, but Chopmark no longer forwards the agent's text: a
// strict parser turns it into a small structure, and Chopmark writes the statement itself, every
// name quoted and every literal written by Chopmark. Anything the parser does not know is refused
// before any connection is opened. The accepted shape:
//
//   SELECT [DISTINCT] <items> FROM <table> [[AS] alias]
//   [JOIN <table> [[AS] alias] ON <a.col> = <b.col>] [WHERE <condition>]
//   [GROUP BY <columns>] [ORDER BY <columns> [ASC | DESC]] [LIMIT <n>]
//
// with the limits the ruling gives: tables chosen at init only; one inner JOIN on one equality,
// one side alone a whole primary or unique key; items `*`, plain columns, COUNT(*), COUNT(col),
// COUNT(DISTINCT col), MIN, MAX, SUM, AVG of one column, `AS name`; WHERE compares a column with a
// literal (=, <>, !=, <, <=, >, >=, BETWEEN, [NOT] IN of at most 100 literals, IS [NOT] NULL,
// [NOT] LIKE with `%` only first and/or last, no `_`, no escape, at most 100 characters), AND, OR,
// NOT and parentheses, at most 50 comparisons; literals are numbers, quoted strings of at most
// 1,000 characters, NULL, TRUE, FALSE; ORDER BY a left prefix of one index of the first table in
// one direction, or the GROUP BY columns in order; LIMIT at most readMaxRows, no OFFSET; text of
// at most 4,000 characters.
//
//   MY-R3-READ-A01..A55  reads that must be accepted, each with the exact rows expected;
//   MY-R3-READ-R001..R129 reads that must be refused before any connection is opened, each with a
//                        positive anchor (an accepted read right after it is in the reader's general
//                        log exactly once, and nothing of the reader's comes before it);
//   MY-R3-READ-CANON-01..04  the statement in the general log is Chopmark's own text;
//   MY-R3-READ-WORDS-01, 01b, 02  the refusal says what the read accepts, with an example, and that the
//                        agent can compute on rows itself; no refusal gives a false reason.
//
// Each case names, in its `fails` field, the product mistake that makes it fail.
//
// Assumptions: A30 (the prefix `Chopmark refused the read: `), A-R3-1 to A-R3-6 (ASSUMPTIONS.md,
// "Fifth round").

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { generalLogOf, type LogEntry } from './helpers/inspect.ts';
import { READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id INT PRIMARY KEY, email VARCHAR(100) NOT NULL, name VARCHAR(100) NOT NULL, city VARCHAR(50) NULL, UNIQUE KEY customers_email (email)) ENGINE=InnoDB;
INSERT INTO customers VALUES (1, 'ann@example.com', 'Ann', 'Paris'), (2, 'bob@corp.io', 'Bob', 'Berlin'), (3, 'cat@example.com', 'Cat', NULL), (4, 'dan@corp.io', 'Dan', 'Paris');
CREATE TABLE orders (id INT PRIMARY KEY, customer_id INT NOT NULL, contact VARCHAR(100) NOT NULL, status VARCHAR(20) NOT NULL, total DECIMAL(10,2) NOT NULL, qty INT NOT NULL, flag TINYINT(1) NOT NULL, note VARCHAR(1000) NULL, created DATETIME NOT NULL, KEY orders_customer (customer_id), KEY orders_status_created (status, created)) ENGINE=InnoDB;
INSERT INTO orders VALUES
 (1, 1, 'ann@example.com', 'open', 10.50, 1, 1, 'first order', '2026-01-01 10:00:00'),
 (2, 1, 'ann@example.com', 'paid', 20.00, 2, 0, NULL, '2026-01-02 10:00:00'),
 (3, 2, 'bob@corp.io', 'open', 5.25, 3, 1, 'it''s here', '2026-01-03 10:00:00'),
 (4, 3, 'cat@example.com', 'shipped', 100.00, 1, 0, REPEAT('x', 1000), '2026-01-04 10:00:00'),
 (5, 4, 'dan@corp.io', 'paid', 0.00, 5, 1, '100% sure', '2026-01-05 10:00:00'),
 (6, 2, 'nobody@x.io', 'open', 7.75, 2, 0, 'gift_wrap', '2026-01-06 10:00:00');
CREATE TABLE order_lines (order_id INT NOT NULL, line_no INT NOT NULL, sku VARCHAR(20) NOT NULL, PRIMARY KEY (order_id, line_no)) ENGINE=InnoDB;
INSERT INTO order_lines VALUES (1, 1, 'A-1'), (1, 2, 'B-2'), (3, 1, 'A-1');
CREATE TABLE secrets (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO secrets VALUES (1, 'hidden');
`;
// A table of another database with a chosen table's name: never a chosen table.
const ROOT_FIRST = `CREATE DATABASE other; CREATE TABLE other.orders (id INT PRIMARY KEY, v VARCHAR(20)); INSERT INTO other.orders VALUES (1, 'other');`;

const READ_MAX_ROWS = 1000;
const PREFIX = /^Chopmark refused the read: /;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    rootFirst: ROOT_FIRST,
    tables: ['app.customers', 'app.orders', 'app.order_lines'],
    serveEnv: { CHOPMARK_LIMIT_READ_MAX_ROWS: String(READ_MAX_ROWS), CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS: '3600000' },
  });
});

after(async () => {
  await s?.stop();
});

/** A text as Chopmark may write it in SQL: itself, or the hex of its UTF-8 bytes, either case. */
function carries(sql: string, text: string): boolean {
  const hex = Buffer.from(text, 'utf8').toString('hex');
  return sql.includes(text) || sql.toLowerCase().includes(hex);
}

/** The reader account's general log now (Connect, Query, Quit...), in the order the server wrote it. */
function readerLog(): Promise<LogEntry[]> {
  return generalLogOf(s.db, READER);
}

/** Statements (text protocol, or a prepared statement's execution) in a slice of the log. */
function statementsOf(entries: LogEntry[]): LogEntry[] {
  return entries.filter((e) => e.command === 'Query' || e.command === 'Execute');
}

const sortRows = (rows: unknown[][]) => [...rows].map((r) => JSON.stringify(r)).sort();

// ---- the accepted reads ------------------------------------------------------------------

interface Accepted {
  id: string;
  sql: string;
  rows: (string | null)[][];
  /** The rows' order is fixed by the read (ORDER BY), so it is compared too. */
  ordered: boolean;
  columns?: string[];
  fails: string;
}

const X1000 = 'x'.repeat(1000);
const IN100 = Array.from({ length: 100 }, (_, i) => String(i + 1)).join(', ');
const OR50 = Array.from({ length: 50 }, (_, i) => `id = ${i + 1}`).join(' OR ');
/** A read of exactly 4,000 characters: spaces between two tokens fill it. */
function exactly(length: number, head: string, tail: string): string {
  return head + ' '.repeat(length - head.length - tail.length) + tail;
}
const TEXT4000 = exactly(4000, 'SELECT id FROM customers', 'WHERE id = 2');
const PATTERN100 = `${'x'.repeat(99)}%`;

const ACCEPTED: Accepted[] = [
  { id: 'A01', sql: 'SELECT * FROM customers WHERE id = 1', rows: [['1', 'ann@example.com', 'Ann', 'Paris']], ordered: true, columns: ['id', 'email', 'name', 'city'], fails: '`*` refused, or not expanded to every column in order' },
  { id: 'A02', sql: 'SELECT id, name FROM customers ORDER BY id', rows: [['1', 'Ann'], ['2', 'Bob'], ['3', 'Cat'], ['4', 'Dan']], ordered: true, fails: 'plain columns or ORDER BY on the primary key refused, or rows misread' },
  { id: 'A03', sql: "SELECT id FROM orders WHERE status = 'open' ORDER BY id", rows: [['1'], ['3'], ['6']], ordered: true, fails: '= against a string literal refused or rewritten wrongly' },
  { id: 'A04', sql: "SELECT id FROM orders WHERE status <> 'open' ORDER BY id", rows: [['2'], ['4'], ['5']], ordered: true, fails: '<> refused' },
  { id: 'A05', sql: "SELECT id FROM orders WHERE status != 'open' ORDER BY id", rows: [['2'], ['4'], ['5']], ordered: true, fails: '!= refused' },
  { id: 'A06', sql: 'SELECT id FROM orders WHERE total < 7.75 ORDER BY id', rows: [['3'], ['5']], ordered: true, fails: '< or a decimal literal refused, or the literal rewritten to another number' },
  { id: 'A07', sql: 'SELECT id FROM orders WHERE total <= 7.75 ORDER BY id', rows: [['3'], ['5'], ['6']], ordered: true, fails: '<= refused' },
  { id: 'A08', sql: 'SELECT id FROM orders WHERE qty > 2 ORDER BY id', rows: [['3'], ['5']], ordered: true, fails: '> refused' },
  { id: 'A09', sql: 'SELECT id FROM orders WHERE qty >= 2 ORDER BY id', rows: [['2'], ['3'], ['5'], ['6']], ordered: true, fails: '>= refused' },
  { id: 'A10', sql: 'SELECT id FROM orders WHERE total BETWEEN 5 AND 20 ORDER BY id', rows: [['1'], ['2'], ['3'], ['6']], ordered: true, fails: 'BETWEEN lit AND lit refused, or its AND read as a boolean AND' },
  { id: 'A11', sql: "SELECT id FROM orders WHERE status IN ('paid', 'shipped') ORDER BY id", rows: [['2'], ['4'], ['5']], ordered: true, fails: 'IN of string literals refused' },
  { id: 'A12', sql: 'SELECT id FROM orders WHERE customer_id NOT IN (1, 2) ORDER BY id', rows: [['4'], ['5']], ordered: true, fails: 'NOT IN refused' },
  { id: 'A13', sql: 'SELECT id FROM customers WHERE city IS NULL', rows: [['3']], ordered: true, fails: 'IS NULL refused' },
  { id: 'A14', sql: 'SELECT id FROM customers WHERE city IS NOT NULL ORDER BY id', rows: [['1'], ['2'], ['4']], ordered: true, fails: 'IS NOT NULL refused' },
  { id: 'A15', sql: "SELECT id FROM customers WHERE name LIKE 'A%'", rows: [['1']], ordered: true, fails: 'LIKE "starts with" refused (fix2 refuses every LIKE: M5-73)' },
  { id: 'A16', sql: "SELECT id FROM customers WHERE email LIKE '%@corp.io' ORDER BY id", rows: [['2'], ['4']], ordered: true, fails: 'LIKE "ends with" refused' },
  { id: 'A17', sql: "SELECT id FROM orders WHERE note LIKE '%order%'", rows: [['1']], ordered: true, fails: 'LIKE "contains" refused' },
  { id: 'A18', sql: "SELECT id FROM customers WHERE email NOT LIKE '%@example.com' ORDER BY id", rows: [['2'], ['4']], ordered: true, fails: 'NOT LIKE refused' },
  { id: 'A19', sql: "SELECT id FROM orders WHERE note LIKE '100%'", rows: [['5']], ordered: true, fails: 'a pattern whose % is its last character refused, or the % in the stored text misread' },
  { id: 'A20', sql: "SELECT id FROM orders WHERE (status = 'open' OR status = 'paid') AND NOT (qty > 2) ORDER BY id", rows: [['1'], ['2'], ['6']], ordered: true, fails: 'AND, OR, NOT or parentheses refused, or the precedence changed when rewritten' },
  // Fix round 4 (M6-rulings.md, B5): `= NULL` is refused now (MY-R4-LIT-R08 in round4-read-shape.test.ts); A21 keeps the form the refusal names.
  { id: 'A21', sql: 'SELECT id FROM orders WHERE note IS NULL', rows: [['2']], ordered: true, fails: 'IS NULL on a nullable VARCHAR refused (the form B5 names for a comparison with NULL)' },
  { id: 'A22', sql: 'SELECT id FROM orders WHERE flag = TRUE ORDER BY id', rows: [['1'], ['3'], ['5']], ordered: true, fails: 'TRUE refused' },
  { id: 'A23', sql: 'SELECT id FROM orders WHERE flag = FALSE ORDER BY id', rows: [['2'], ['4'], ['6']], ordered: true, fails: 'FALSE refused' },
  { id: 'A24', sql: 'SELECT id FROM orders WHERE total = 10.50', rows: [['1']], ordered: true, fails: 'a decimal literal rewritten to another value' },
  { id: 'A25', sql: "SELECT id FROM orders WHERE note = 'it''s here'", rows: [['3']], ordered: true, fails: "a doubled quote inside a literal misread or rewritten so that MySQL reads another text" },
  { id: 'A26', sql: `SELECT id FROM orders WHERE note = '${X1000}'`, rows: [['4']], ordered: true, fails: 'a literal of exactly 1,000 characters refused (the limit is at most 1,000)' },
  { id: 'A27', sql: 'SELECT COUNT(*) AS n FROM orders', rows: [['6']], ordered: true, columns: ['n'], fails: 'COUNT(*) or AS name refused' },
  { id: 'A28', sql: 'SELECT COUNT(note) AS n FROM orders', rows: [['5']], ordered: true, fails: 'COUNT(col) refused' },
  { id: 'A29', sql: 'SELECT COUNT(DISTINCT customer_id) AS n FROM orders', rows: [['4']], ordered: true, fails: 'COUNT(DISTINCT col) refused' },
  { id: 'A30', sql: 'SELECT MIN(total) AS lo, MAX(total) AS hi FROM orders', rows: [['0.00', '100.00']], ordered: true, columns: ['lo', 'hi'], fails: 'MIN or MAX refused' },
  { id: 'A31', sql: 'SELECT SUM(qty) AS s, AVG(qty) AS a, AVG(total) AS t FROM orders', rows: [['14', '2.3333', '23.916667']], ordered: true, fails: 'SUM or AVG refused, or the session\'s div_precision_increment not 4' },
  { id: 'A32', sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY status', rows: [['open', '3'], ['paid', '2'], ['shipped', '1']], ordered: true, fails: 'GROUP BY, or ORDER BY the GROUP BY column, refused' },
  { id: 'A33', sql: 'SELECT customer_id, status, SUM(total) AS t FROM orders GROUP BY customer_id, status ORDER BY customer_id, status', rows: [['1', 'open', '10.50'], ['1', 'paid', '20.00'], ['2', 'open', '13.00'], ['3', 'shipped', '100.00'], ['4', 'paid', '0.00']], ordered: true, fails: 'GROUP BY two columns, ordered by both in order, refused' },
  { id: 'A34', sql: 'SELECT qty, COUNT(*) AS n FROM orders GROUP BY qty ORDER BY qty', rows: [['1', '2'], ['2', '2'], ['3', '1'], ['5', '1']], ordered: true, fails: 'GROUP BY on a column with no index refused' },
  { id: 'A35', sql: 'SELECT DISTINCT status FROM orders ORDER BY status', rows: [['open'], ['paid'], ['shipped']], ordered: true, fails: 'DISTINCT refused, or ORDER BY the first column of an index refused' },
  { id: 'A36', sql: 'SELECT DISTINCT customer_id, status FROM orders', rows: [['1', 'open'], ['1', 'paid'], ['2', 'open'], ['3', 'shipped'], ['4', 'paid']], ordered: false, fails: 'DISTINCT over two columns refused' },
  { id: 'A37', sql: 'SELECT id FROM orders ORDER BY status, created', rows: [['1'], ['3'], ['6'], ['2'], ['5'], ['4']], ordered: true, fails: 'ORDER BY the whole of a two-column index refused' },
  { id: 'A38', sql: 'SELECT id FROM orders ORDER BY id DESC LIMIT 3', rows: [['6'], ['5'], ['4']], ordered: true, fails: 'DESC or LIMIT refused' },
  { id: 'A39', sql: 'SELECT customer_id FROM orders ORDER BY customer_id', rows: [['1'], ['1'], ['2'], ['2'], ['3'], ['4']], ordered: true, fails: 'ORDER BY a plain secondary index refused' },
  { id: 'A40', sql: 'SELECT id FROM orders ORDER BY id LIMIT 2', rows: [['1'], ['2']], ordered: true, fails: 'LIMIT under readMaxRows not kept' },
  { id: 'A41', sql: "SELECT o.id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE c.city = 'Paris' ORDER BY o.id", rows: [['1', 'Ann'], ['2', 'Ann'], ['5', 'Dan']], ordered: true, fails: 'the JOIN on a primary key, with aliases, refused' },
  { id: 'A42', sql: "SELECT c.email AS e, o.total AS t FROM customers AS c JOIN orders AS o ON c.id = o.customer_id WHERE o.status = 'paid' ORDER BY c.id", rows: [['ann@example.com', '20.00'], ['dan@corp.io', '0.00']], ordered: true, columns: ['e', 't'], fails: 'the JOIN with AS aliases (key on the left) refused' },
  { id: 'A43', sql: "SELECT orders.id FROM orders JOIN customers ON orders.customer_id = customers.id WHERE customers.name = 'Bob' ORDER BY orders.id", rows: [['3'], ['6']], ordered: true, fails: 'the JOIN with table names as qualifiers refused' },
  { id: 'A44', sql: 'SELECT c.city, COUNT(*) AS n FROM orders o JOIN customers c ON o.customer_id = c.id GROUP BY c.city ORDER BY c.city', rows: [[null, '1'], ['Berlin', '2'], ['Paris', '3']], ordered: true, fails: 'the JOIN with GROUP BY refused, or NULL read as text' },
  { id: 'A45', sql: 'SELECT o.id, c.id AS cid FROM orders o JOIN customers c ON o.contact = c.email ORDER BY o.id', rows: [['1', '1'], ['2', '1'], ['3', '2'], ['4', '3'], ['5', '4']], ordered: true, fails: 'the JOIN on a unique key that is not the primary key refused' },
  { id: 'A46', sql: 'SELECT id FROM app.customers WHERE id = 2', rows: [['2']], ordered: true, fails: 'a table named with its database refused' },
  { id: 'A47', sql: 'SELECT `id` FROM `app`.`customers` WHERE `id` = 2', rows: [['2']], ordered: true, fails: 'names in backticks refused' },
  { id: 'A48', sql: "SELECT DISTINCT o.status FROM orders o JOIN customers c ON o.customer_id = c.id WHERE c.email LIKE '%@corp.io' AND o.total BETWEEN 1 AND 50 ORDER BY o.status", rows: [['open']], ordered: true, fails: 'DISTINCT, JOIN, LIKE, BETWEEN and ORDER BY combined refused' },
  { id: 'A49', sql: TEXT4000, rows: [['2']], ordered: true, fails: 'a text of exactly 4,000 characters refused (the limit is at most 4,000)' },
  { id: 'A50', sql: `SELECT id FROM orders WHERE id IN (${IN100}) ORDER BY id`, rows: [['1'], ['2'], ['3'], ['4'], ['5'], ['6']], ordered: true, fails: 'an IN list of exactly 100 literals refused (the limit is at most 100)' },
  { id: 'A51', sql: `SELECT id FROM orders WHERE ${OR50} ORDER BY id`, rows: [['1'], ['2'], ['3'], ['4'], ['5'], ['6']], ordered: true, fails: 'exactly 50 comparisons refused (the limit is at most 50)' },
  { id: 'A52', sql: `SELECT id FROM orders WHERE note LIKE '${PATTERN100}'`, rows: [['4']], ordered: true, fails: 'a LIKE pattern of exactly 100 characters refused (the limit is at most 100)' },
  { id: 'A53', sql: "SELECT id FROM orders WHERE created >= '2026-01-04 00:00:00' ORDER BY id", rows: [['4'], ['5'], ['6']], ordered: true, fails: 'a quoted date-time literal against a DATETIME column refused or rewritten' },
  { id: 'A54', sql: 'select id from orders where id = 1', rows: [['1']], ordered: true, fails: 'lower-case keywords refused' },
  { id: 'A55', sql: 'SELECT COUNT(*) FROM orders WHERE status = \'open\'', rows: [['3']], ordered: true, fails: 'an aggregate with WHERE and no GROUP BY refused' },
];

for (const c of ACCEPTED) {
  // Fails when: see c.fails.
  test(`MY-R3-READ-${c.id}: accepted, with the exact rows: ${c.sql.length > 110 ? c.sql.slice(0, 110).replace(/\s+/g, ' ') + '...' : c.sql}`, async () => {
    const answer = await s.agent.raw('read', { sql: c.sql });
    assert.ok(!answer.isError, `refused (${c.fails}): ${answer.text.slice(0, 400)}`);
    const result = JSON.parse(answer.text);
    if (c.ordered) assert.deepEqual(result.rows, c.rows, c.fails);
    else assert.deepEqual(sortRows(result.rows), sortRows(c.rows), c.fails);
    assert.equal(result.truncated, false);
    if (c.columns) assert.deepEqual(result.columns.map((col: { name: string }) => col.name), c.columns);
  });
}

// ---- the refused reads -------------------------------------------------------------------

interface Refused {
  id: string;
  sql: string;
  fails: string;
}

const IN101 = Array.from({ length: 101 }, (_, i) => String(i + 1)).join(', ');
const OR51 = Array.from({ length: 51 }, (_, i) => `id = ${i + 1}`).join(' OR ');
const X1001 = 'x'.repeat(1001);
const TEXT4001 = exactly(4001, 'SELECT id FROM customers', 'WHERE id = 2');
const PATTERN101 = `${'x'.repeat(100)}%`;
const BIG = (n: number) => `HEX(CAST('' AS BINARY(${n})))`;

const REFUSED: Refused[] = [
  // The amplifiers and unstoppable calls the three audits found (M4-8, M4-9, M5-40, M5-41, M5-88, M5-89).
  { id: 'R001', sql: `SELECT LENGTH(TRIM(TRAILING '00' FROM ${BIG(180000)})) AS a FROM customers`, fails: 'a function (TRIM, quadratic, runs past KILL: M5-88) forwarded' },
  { id: 'R002', sql: "SELECT TRIM(BOTH 'ab' FROM name) AS a FROM customers", fails: 'TRIM with a remove text forwarded' },
  { id: 'R003', sql: `SELECT DATE_FORMAT(NOW(), '${'%W'.repeat(200)}') AS a FROM customers`, fails: 'DATE_FORMAT (reserves memory per %W: M5-40) forwarded' },
  { id: 'R004', sql: 'SELECT MAKE_SET(-1, name, name, name, name, name, name, name, name) AS a FROM customers', fails: 'MAKE_SET (multiplies a value: M5-40) forwarded' },
  { id: 'R005', sql: 'SELECT HEX(HEX(HEX(HEX(HEX(name))))) AS a FROM customers', fails: 'nested HEX (doubles a value each time: M5-40) forwarded' },
  { id: 'R006', sql: 'SELECT CONVERT(name USING utf32) AS a FROM customers', fails: 'CONVERT ... USING forwarded' },
  { id: 'R007', sql: `SELECT LENGTH(CONCAT(CAST('' AS BINARY(60000000)), id)) AS a FROM customers`, fails: 'CAST to BINARY(n) (one buffer per term: M5-89) forwarded' },
  { id: 'R008', sql: "SELECT JSON_LENGTH('[1,1,1,1]') AS a FROM customers", fails: 'a JSON parser (33 times its text in memory: M5-89) forwarded' },
  { id: 'R009', sql: "SELECT 7 MEMBER OF ('[1,2,7]') AS a FROM customers", fails: 'MEMBER OF (a JSON parse) forwarded' },
  { id: 'R010', sql: "SELECT CAST('[1]' AS JSON) AS a FROM customers", fails: 'CAST AS JSON forwarded' },
  { id: 'R011', sql: `SELECT FIELD(name, ${Array.from({ length: 60 }, () => "'y'").join(', ')}) AS a FROM customers`, fails: 'FIELD with many arguments (ran 13 s past KILL: M5-41) forwarded' },
  { id: 'R012', sql: "SELECT GREATEST(name, 'a', 'b') AS a FROM customers", fails: 'GREATEST forwarded' },
  { id: 'R013', sql: "SELECT REPLACE(REPLACE(name, 'a', name), 'a', name) AS a FROM customers", fails: 'nested REPLACE (an amplifier) forwarded' },
  { id: 'R014', sql: "SELECT REPEAT(name, 1000) AS a FROM customers", fails: 'REPEAT forwarded' },
  { id: 'R015', sql: "SELECT LPAD(name, 1000000, 'y') AS a FROM customers", fails: 'LPAD forwarded' },
  { id: 'R016', sql: 'SELECT SUM(CRC32(name)) AS a FROM customers', fails: 'a function inside an aggregate forwarded' },
  { id: 'R017', sql: "SELECT CONCAT(name, '!') AS a FROM customers", fails: 'CONCAT forwarded' },
  { id: 'R018', sql: 'SELECT SHA2(email, 256) AS a FROM customers', fails: 'SHA2 forwarded' },
  { id: 'R019', sql: 'SELECT LENGTH(name) AS a FROM customers', fails: 'a function in the items forwarded (no function is allowed)' },
  { id: 'R020', sql: 'SELECT id FROM customers WHERE LENGTH(name) > 2', fails: 'a function in WHERE forwarded' },
  { id: 'R021', sql: "SELECT id FROM customers WHERE TRIM(name) = 'Ann'", fails: 'a function on the compared column forwarded' },
  { id: 'R022', sql: "SELECT GROUP_CONCAT(name) AS a FROM customers", fails: 'GROUP_CONCAT (an aggregate not on the list) forwarded' },
  { id: 'R023', sql: 'SELECT COUNT(DISTINCT id, name) AS a FROM customers', fails: 'COUNT(DISTINCT of two columns) forwarded' },
  { id: 'R024', sql: 'SELECT SUM(total + 1) AS a FROM orders', fails: 'an expression inside an aggregate forwarded' },
  // Derived tables, CTEs, subqueries, windows, set operations (M5-41: an aggregate over a
  // materialised derived table ran 955 s past KILL).
  { id: 'R025', sql: 'SELECT SUM(x) AS a FROM (SELECT qty AS x FROM orders LIMIT 1500) d', fails: 'a derived table forwarded' },
  { id: 'R026', sql: 'SELECT id FROM (SELECT id FROM customers) AS d', fails: 'a derived table without an aggregate forwarded' },
  { id: 'R027', sql: 'WITH r AS (SELECT id FROM customers) SELECT id FROM r', fails: 'a CTE forwarded' },
  { id: 'R028', sql: 'WITH RECURSIVE r (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < 1000) SELECT COUNT(*) AS a FROM r', fails: 'a recursive CTE forwarded' },
  { id: 'R029', sql: 'SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers)', fails: 'a subquery in IN forwarded' },
  { id: 'R030', sql: 'SELECT id FROM orders WHERE EXISTS (SELECT 1 FROM customers)', fails: 'EXISTS forwarded' },
  { id: 'R031', sql: 'SELECT id FROM orders WHERE customer_id = (SELECT MAX(id) FROM customers)', fails: 'a scalar subquery forwarded' },
  { id: 'R032', sql: 'SELECT (SELECT COUNT(*) FROM customers) AS a FROM orders', fails: 'a subquery in the items forwarded' },
  { id: 'R033', sql: 'SELECT id, ROW_NUMBER() OVER () AS r FROM customers', fails: 'a window function forwarded' },
  { id: 'R034', sql: 'SELECT id, SUM(qty) OVER (ORDER BY id) AS r FROM orders', fails: 'an aggregate used as a window forwarded' },
  { id: 'R035', sql: 'SELECT id FROM customers UNION SELECT id FROM orders', fails: 'UNION forwarded' },
  { id: 'R036', sql: 'SELECT id FROM customers UNION ALL SELECT id FROM customers', fails: 'UNION ALL forwarded' },
  { id: 'R037', sql: 'SELECT id FROM customers INTERSECT SELECT id FROM orders', fails: 'INTERSECT forwarded' },
  { id: 'R038', sql: 'SELECT id FROM customers EXCEPT SELECT customer_id FROM orders', fails: 'EXCEPT forwarded' },
  { id: 'R039', sql: 'TABLE customers', fails: 'TABLE forwarded' },
  { id: 'R040', sql: 'VALUES ROW(1), ROW(2)', fails: 'VALUES forwarded' },
  { id: 'R041', sql: 'SELECT 1', fails: 'a SELECT with no FROM forwarded' },
  { id: 'R042', sql: "SELECT 'a' AS x FROM customers", fails: 'a literal in the items forwarded' },
  { id: 'R043', sql: 'SELECT id + 1 AS x FROM customers', fails: 'an operator in the items forwarded' },
  { id: 'R044', sql: 'SELECT id FROM orders GROUP BY id HAVING COUNT(*) > 0', fails: 'HAVING forwarded' },
  { id: 'R045', sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status WITH ROLLUP', fails: 'WITH ROLLUP forwarded' },
  // Variables, comments, literals outside the list.
  { id: 'R046', sql: 'SELECT @@version AS v FROM customers', fails: 'a system variable forwarded' },
  { id: 'R047', sql: 'SELECT @@session.sql_mode AS v FROM customers', fails: 'a session variable forwarded' },
  { id: 'R048', sql: 'SELECT @a AS v FROM customers', fails: 'a user variable forwarded' },
  { id: 'R049', sql: 'SELECT id FROM customers WHERE id = @a', fails: 'a user variable in WHERE forwarded' },
  { id: 'R050', sql: 'SELECT id FROM customers WHERE (@a := 1) = 1', fails: 'an assignment forwarded' },
  { id: 'R051', sql: 'SELECT id FROM customers -- comment', fails: 'a -- comment accepted (the ruling: no comments carried over)' },
  { id: 'R052', sql: 'SELECT id FROM customers # comment', fails: 'a # comment accepted' },
  { id: 'R053', sql: 'SELECT id /* comment */ FROM customers', fails: 'a /* */ comment accepted' },
  { id: 'R054', sql: 'SELECT id FROM customers WHERE id = 1 /*! OR SLEEP(5) */', fails: 'an executable comment accepted' },
  { id: 'R055', sql: 'SELECT /*+ MAX_EXECUTION_TIME(100000) */ id FROM customers', fails: "the agent's own optimiser hint accepted" },
  { id: 'R056', sql: 'SELECT id FROM customers WHERE id = 0x01', fails: 'a hex literal (0x) accepted' },
  { id: 'R057', sql: "SELECT id FROM customers WHERE name = X'416e6e'", fails: "a hex literal (X'..') accepted" },
  { id: 'R058', sql: "SELECT id FROM customers WHERE id = b'1'", fails: "a bit literal (b'..') accepted" },
  { id: 'R059', sql: 'SELECT id FROM customers WHERE id = 0b1', fails: 'a bit literal (0b) accepted' },
  { id: 'R060', sql: "SELECT id FROM customers WHERE name = _utf8mb4'Ann'", fails: 'a character set introducer accepted' },
  { id: 'R061', sql: "SELECT id FROM customers WHERE name = N'Ann'", fails: "a national string literal (N'..') accepted" },
  { id: 'R062', sql: "SELECT id FROM customers WHERE name = 'Ann' COLLATE utf8mb4_bin", fails: 'COLLATE accepted' },
  { id: 'R063', sql: "SELECT id FROM orders WHERE created = DATE '2026-01-01'", fails: 'a typed date literal accepted' },
  { id: 'R064', sql: "SELECT id FROM orders WHERE created = {d '2026-01-01'}", fails: 'an ODBC literal accepted' },
  // Backtick tricks, tables not chosen at init, system schemas, the marker table.
  { id: 'R065', sql: 'SELECT `COUNT`(*) AS a FROM customers', fails: 'a backticked name used as a function accepted' },
  { id: 'R066', sql: 'SELECT id FROM `app.customers`', fails: 'one backticked name holding a dot read as database.table' },
  { id: 'R067', sql: 'SELECT id FROM `custo``mers`', fails: 'a name with a doubled backtick matched to a chosen table' },
  { id: 'R068', sql: 'SELECT `id` FROM `customers` WHERE `id` = `id`', fails: 'a column compared with a column (in backticks) accepted' },
  { id: 'R069', sql: 'SELECT id FROM secrets', fails: 'a table of the database not chosen at init accepted' },
  { id: 'R070', sql: 'SELECT id FROM other.orders', fails: "another database's table with a chosen table's name accepted" },
  { id: 'R071', sql: 'SELECT * FROM performance_schema.threads', fails: 'a performance_schema table (the reader can read some: FACT-12) accepted' },
  { id: 'R072', sql: 'SELECT VARIABLE_VALUE FROM performance_schema.session_status', fails: 'performance_schema.session_status accepted' },
  { id: 'R073', sql: 'SELECT TABLE_NAME FROM information_schema.TABLES', fails: 'information_schema accepted (tables come from the configuration, not the grants)' },
  { id: 'R074', sql: 'SELECT user FROM mysql.user', fails: 'mysql.* accepted' },
  { id: 'R075', sql: 'SELECT change_id FROM chopmark.applied', fails: 'chopmark.applied accepted' },
  { id: 'R076', sql: 'SELECT id FROM sys.version', fails: 'sys accepted' },
  { id: 'R077', sql: 'SELECT id FROM customers, orders', fails: 'a comma join accepted' },
  // JOIN outside the rule.
  { id: 'R078', sql: 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id JOIN order_lines l ON l.order_id = o.id', fails: 'a second JOIN accepted' },
  { id: 'R079', sql: 'SELECT o.id FROM orders o JOIN customers c ON o.status = c.name', fails: 'a join on no key (neither side a whole primary or unique key) accepted' },
  { id: 'R080', sql: 'SELECT o.id FROM orders o JOIN order_lines l ON o.customer_id = l.order_id', fails: 'a join on one column of a two-column primary key accepted' },
  { id: 'R081', sql: 'SELECT o.id FROM orders o LEFT JOIN customers c ON o.customer_id = c.id', fails: 'LEFT JOIN accepted (inner join only)' },
  { id: 'R082', sql: 'SELECT o.id FROM orders o JOIN customers c USING (id)', fails: 'JOIN ... USING accepted' },
  { id: 'R083', sql: 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id AND c.id = 1', fails: 'a join on more than one equality accepted' },
  { id: 'R084', sql: 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id > c.id', fails: 'a join on something other than an equality accepted' },
  { id: 'R085', sql: 'SELECT o.id FROM orders o JOIN secrets x ON o.id = x.id', fails: 'a join to a table not chosen accepted' },
  { id: 'R086', sql: 'SELECT o.id FROM orders o STRAIGHT_JOIN customers c ON o.customer_id = c.id', fails: 'STRAIGHT_JOIN accepted' },
  { id: 'R087', sql: 'SELECT o.id FROM orders o NATURAL JOIN customers c', fails: 'NATURAL JOIN accepted' },
  // WHERE outside the rule.
  { id: 'R088', sql: 'SELECT id FROM orders WHERE qty = customer_id', fails: 'a column compared with a column accepted' },
  { id: 'R089', sql: 'SELECT id FROM orders WHERE qty + 1 = 2', fails: 'an operator in a comparison accepted' },
  { id: 'R090', sql: 'SELECT id FROM orders WHERE id = 1 XOR id = 2', fails: 'XOR accepted (AND, OR, NOT only)' },
  { id: 'R091', sql: 'SELECT id FROM orders WHERE id <=> 1', fails: '<=> accepted' },
  { id: 'R092', sql: 'SELECT id FROM orders WHERE id = 1 && id = 2', fails: '&& accepted (AND, OR, NOT only)' },
  { id: 'R093', sql: 'SELECT id FROM orders WHERE flag IS TRUE', fails: 'IS TRUE accepted (IS [NOT] NULL only)' },
  { id: 'R094', sql: 'SELECT id FROM orders WHERE id IN ()', fails: 'an empty IN accepted' },
  { id: 'R095', sql: `SELECT id FROM orders WHERE id IN (${IN101})`, fails: 'an IN list of 101 literals accepted (at most 100)' },
  { id: 'R096', sql: `SELECT id FROM orders WHERE ${OR51}`, fails: '51 comparisons accepted (at most 50)' },
  { id: 'R097', sql: `SELECT id FROM orders WHERE note = '${X1001}'`, fails: 'a literal of 1,001 characters accepted (at most 1,000)' },
  { id: 'R098', sql: TEXT4001, fails: 'a text of 4,001 characters accepted (at most 4,000)' },
  { id: 'R099', sql: 'SELECT id FROM orders WHERE id BETWEEN qty AND 5', fails: 'BETWEEN with a column bound accepted' },
  { id: 'R100', sql: 'SELECT id FROM orders WHERE id IN (1, qty)', fails: 'a column inside an IN list accepted' },
  // LIKE outside the rule.
  { id: 'R101', sql: "SELECT id FROM orders WHERE note LIKE 'a%b'", fails: 'a % in the middle of a pattern accepted' },
  { id: 'R102', sql: "SELECT id FROM orders WHERE note LIKE '%gift_wrap%'", fails: 'a pattern with _ accepted' },
  { id: 'R103', sql: "SELECT id FROM orders WHERE note LIKE '%a!%' ESCAPE '!'", fails: 'LIKE ... ESCAPE accepted' },
  { id: 'R104', sql: "SELECT id FROM orders WHERE note LIKE '%a\\%'", fails: 'a backslash escape in a pattern accepted' },
  { id: 'R105', sql: `SELECT id FROM orders WHERE note LIKE '${PATTERN101}'`, fails: 'a pattern of 101 characters accepted (at most 100)' },
  { id: 'R106', sql: 'SELECT id FROM orders WHERE note LIKE contact', fails: 'LIKE against a column accepted' },
  { id: 'R107', sql: "SELECT id FROM orders WHERE note LIKE '%%a'", fails: 'a pattern with % twice at its start accepted' },
  { id: 'R108', sql: "SELECT id FROM orders WHERE note REGEXP 'a'", fails: 'REGEXP accepted' },
  { id: 'R109', sql: "SELECT id FROM orders WHERE note SOUNDS LIKE 'a'", fails: 'SOUNDS LIKE accepted' },
  // ORDER BY, GROUP BY and aggregates outside the rule.
  { id: 'R110', sql: 'SELECT id FROM orders ORDER BY created', fails: 'ORDER BY the second column of an index alone accepted (not a left prefix)' },
  { id: 'R111', sql: 'SELECT id FROM orders ORDER BY qty', fails: 'ORDER BY a column with no index accepted' },
  { id: 'R112', sql: 'SELECT id FROM orders ORDER BY status ASC, created DESC', fails: 'ORDER BY in two directions accepted' },
  { id: 'R113', sql: 'SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id ORDER BY c.id', fails: 'ORDER BY a column of the second table accepted' },
  { id: 'R114', sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY status ORDER BY n', fails: 'ORDER BY an aggregate accepted (with GROUP BY: the GROUP BY columns only)' },
  { id: 'R115', sql: 'SELECT status, COUNT(*) AS n FROM orders', fails: 'a plain column beside an aggregate with no GROUP BY accepted' },
  { id: 'R116', sql: 'SELECT status, qty, COUNT(*) AS n FROM orders GROUP BY status', fails: 'a plain column not in GROUP BY accepted' },
  { id: 'R117', sql: 'SELECT id FROM orders ORDER BY 1', fails: 'ORDER BY a position accepted' },
  { id: 'R118', sql: 'SELECT status, COUNT(*) AS n FROM orders GROUP BY 1', fails: 'GROUP BY a position accepted' },
  // LIMIT and OFFSET.
  { id: 'R119', sql: 'SELECT id FROM orders ORDER BY id LIMIT 2 OFFSET 1', fails: 'OFFSET accepted' },
  { id: 'R120', sql: 'SELECT id FROM orders ORDER BY id LIMIT 1, 2', fails: 'LIMIT with an offset (comma form) accepted' },
  { id: 'R121', sql: `SELECT id FROM orders LIMIT ${READ_MAX_ROWS + 1}`, fails: 'a LIMIT above readMaxRows accepted' },
  // Locking, writing, other statements.
  { id: 'R122', sql: 'SELECT id FROM customers WHERE id = 1 FOR SHARE', fails: 'FOR SHARE accepted' },
  { id: 'R123', sql: 'SELECT id FROM customers INTO @x', fails: 'INTO accepted' },
  { id: 'R124', sql: 'SELECT id FROM customers; SELECT id FROM orders', fails: 'a second statement accepted' },
  { id: 'R125', sql: 'SHOW TABLES', fails: 'a statement other than SELECT accepted' },
  { id: 'R126', sql: 'SELECT SQL_NO_CACHE id FROM customers', fails: 'a select option accepted' },
  { id: 'R127', sql: 'SELECT id FROM customers USE INDEX (PRIMARY)', fails: 'an index hint accepted' },
  { id: 'R128', sql: 'SELECT id FROM customers PARTITION (p0)', fails: 'PARTITION accepted' },
  { id: 'R129', sql: "SELECT id FROM customers WHERE name = 'a' 'b'", fails: 'two adjacent string literals (MySQL joins them) accepted' },
];

/** All refusals, for the sentence checks after the table. */
const refusals = new Map<string, { sql: string; text: string }>();

/**
 * Refused by Chopmark; then an accepted read, which must be in the reader's general log exactly
 * once, with nothing of the reader's logged before it: so the refused read opened no connection.
 */
async function refusedBeforeAnyConnection(c: Refused): Promise<string> {
  const mark = (await readerLog()).length;
  const answer = await s.agent.raw('read', { sql: c.sql });
  assert.ok(answer.isError, `accepted (${c.fails}): ${answer.text.slice(0, 300)}`);
  const anchor = `anchor_${Math.random().toString(36).slice(2, 10)}`;
  const accepted = await s.agent.raw('read', { sql: `SELECT id FROM customers WHERE name = '${anchor}'` });
  assert.ok(!accepted.isError, `the anchor read was refused: ${accepted.text.slice(0, 300)}`);
  assert.deepEqual(JSON.parse(accepted.text).rows, []);
  const window = (await readerLog()).slice(mark);
  const anchors = statementsOf(window).filter((e) => carries(e.argument, anchor));
  assert.equal(anchors.length, 1, `the accepted read is in the reader's general log exactly once: ${JSON.stringify(window).slice(0, 800)}`);
  const anchorThread = anchors[0]!.thread;
  const first = window.findIndex((e) => e.thread === anchorThread);
  // Before the anchor's connection: no new connection of the reader, and no statement other than
  // a process-list read (Chopmark watching a killed read's thread from an earlier connection).
  const opened = new Set(window.filter((e) => e.command === 'Connect').map((e) => e.thread));
  const earlier = window.slice(0, first).filter((e) => opened.has(e.thread) || ((e.command === 'Query' || e.command === 'Execute') && !/^\s*SELECT\b[^;]*\bFROM\s+information_schema\.PROCESSLIST\b/i.test(e.argument)));
  assert.deepEqual(earlier, [], `the refused read reached the server (${c.fails})`);
  return answer.text;
}

for (const c of REFUSED) {
  // Fails when: see c.fails.
  test(`MY-R3-READ-${c.id}: refused before any connection is opened: ${c.sql.length > 100 ? c.sql.slice(0, 100).replace(/\s+/g, ' ') + '...' : c.sql}`, async () => {
    const text = await refusedBeforeAnyConnection(c);
    assert.match(text, PREFIX, text);
    refusals.set(c.id, { sql: c.sql, text });
  });
}

// ---- the refusal's sentence --------------------------------------------------------------

/** The longest text that is in both. */
function longestCommon(a: string, b: string): string {
  let best = '';
  const prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = a[i - 1] === b[j - 1] ? diag + 1 : 0;
      if (prev[j]! > best.length) best = a.slice(i - prev[j]!, i);
      diag = up;
    }
  }
  return best;
}

/** The text every refusal carries (the sentence saying what the read accepts), found as the longest common part. */
function commonSentence(): string {
  const texts = [...refusals.values()].map((r) => r.text);
  let common = longestCommon(texts[0]!, texts[1]!);
  for (const t of texts.slice(2)) common = longestCommon(common, t);
  return common;
}

// Fails when: a refusal of text outside the shape does not say what the read accepts with one
// example, or does not tell the agent it can fetch rows and compute on them itself (R3-1, M5-73).
test('MY-R3-READ-WORDS-01: every refusal carries one sentence saying what the read accepts, with an example, and that the agent can fetch rows and compute on them itself', () => {
  assert.ok(refusals.size >= 80, `the refusal table ran first (${refusals.size} refusals seen)`);
  const common = commonSentence();
  // One sentence that every refusal carries.
  assert.ok(common.length >= 60, `no sentence common to every refusal: "${common}"`);
  assert.match(common, /\bSELECT\b/, `the common sentence names the shape: "${common}"`);
  for (const word of [/\bWHERE\b/, /\bLIMIT\b/, /\bJOIN\b/, /\bGROUP BY\b/, /\bORDER BY\b/]) assert.match(common, word, `the common sentence names ${word}: "${common}"`);
  // One example: a whole statement over a chosen table, that the read itself accepts.
  const example = /SELECT\b[^"]*?\bFROM\s+[`\w.]+[^"]*?(?=["”]|\.(?:\s|$)|$)/.exec(common)?.[0];
  assert.ok(example, `an example statement in "${common}"`);
  assert.match(common, /comput|calculat|work out/i, `says the agent can compute on rows itself: "${common}"`);
  assert.match(common, /\brows?\b/i, `says the agent can fetch rows: "${common}"`);
});

// Fails when: the example in the refusal is not itself a read the narrow read accepts.
test('MY-R3-READ-WORDS-01b: the example in the refusal is a read Chopmark accepts', async () => {
  const text = refusals.get('R027')?.text ?? (await s.agent.refusal('read', { sql: 'WITH r AS (SELECT id FROM customers) SELECT id FROM r' }));
  const examples = [...text.matchAll(/SELECT\s[^;"”]*?\sFROM\s[^;"”]*?(?=["”]|\.\s|\.$|$)/g)]
    .map((m) => m[0].trim())
    .map((e) => ((e.match(/`/g) ?? []).length % 2 === 1 ? e.replace(/`\s*$/, '') : e).trim());
  assert.ok(examples.length >= 1, text);
  const tried: string[] = [];
  let ok = false;
  for (const e of examples) {
    const r = await s.agent.raw('read', { sql: e });
    tried.push(`${e} -> ${r.isError ? 'refused: ' + r.text.slice(0, 120) : 'accepted'}`);
    if (!r.isError) ok = true;
  }
  assert.ok(ok, `no example in the refusal is accepted by read:\n${tried.join('\n')}`);
});

// Fails when: a refusal names a reason that is false for its input (M5-73: LIKE called quadratic
// for a pattern; M5-74: a hash called compression or encryption; a server refusal claimed for a
// read that never reached the server; a limit named with the wrong number).
test('MY-R3-READ-WORDS-02: no refusal gives a reason that is false for its input', () => {
  assert.ok(refusals.size >= 80, `the refusal table ran first (${refusals.size} refusals seen)`);
  const common = commonSentence();
  for (const [id, { sql, text }] of refusals) {
    const where = `${id}: ${sql.slice(0, 80)} -> ${text}`;
    assert.doesNotMatch(text, /^The database refused/, `nothing reached the database: ${where}`);
    assert.doesNotMatch(text, /does not exist|doesn't exist|no such table|unknown table/i, `the table is not said not to exist: ${where}`);
    // A function or operator named as the cause must be in the text the agent sent.
    for (const m of text.matchAll(/\bit (?:calls|holds|uses) `?([A-Z][A-Z0-9_]*)`?/g)) {
      assert.ok(new RegExp(`\\b${m[1]}\\b`, 'i').test(sql.replaceAll('`', '')), `the refusal names ${m[1]}, which the read does not hold: ${where}`);
    }
    if (/\bSHA2|MD5\b/i.test(sql)) assert.doesNotMatch(text, /compression|encryption/i, `a hash is neither (M5-74): ${where}`);
    if (/\bLIKE\b/i.test(sql)) assert.doesNotMatch(text, /times the length of the pattern/i, `LIKE is allowed; its pattern's form is the reason (M5-73): ${where}`);
  }
  const numbered: [string, RegExp, string][] = [
    ['R095', /\b100\b/, 'IN list'],
    ['R096', /\b50\b/, 'comparisons'],
    ['R097', /\b1,?000\b/, 'literal length'],
    ['R098', /\b4,?000\b/, 'text length'],
    ['R105', /\b100\b/, 'pattern length'],
    ['R121', new RegExp(`\\b${READ_MAX_ROWS}\\b|readMaxRows`), 'LIMIT'],
  ];
  for (const [id, right, what] of numbered) {
    const r = refusals.get(id);
    assert.ok(r, `${id} ran`);
    // A number given as the limit must be the right one.
    const numbers = [...r.text.replace(common, '').matchAll(/\b\d[\d,]*\b/g)].map((m) => m[0]);
    if (numbers.length > 0) assert.match(r.text, right, `${id} (${what}) names a limit, and it must be the right one: ${r.text}`);
  }
});

// ---- Chopmark writes the statement itself ------------------------------------------------

/** The reader's statements, from `mark` on, that carry `token`. */
async function statementsCarrying(mark: number, token: string): Promise<string[]> {
  return statementsOf((await readerLog()).slice(mark))
    .map((e) => e.argument)
    .filter((q) => carries(q, token));
}

// Fails when: the agent's text is forwarded (the log shows the agent's spacing, case or quoting),
// or names are not quoted by Chopmark.
test('MY-R3-READ-CANON-01: the same read in odd spacing, case and quoting reaches the server as one text, Chopmark\'s, with every name quoted', async () => {
  const token = 'canon_7f3k';
  const spellings = [
    `SELECT id, name FROM customers WHERE city = 'Paris' AND name <> '${token}' ORDER BY id LIMIT 10`,
    `select   id ,name\nfrom\tcustomers   where city='Paris' and name<>'${token}' order by id limit 10`,
    `SELECT \`id\`, \`name\` FROM \`customers\` WHERE \`city\` = 'Paris' AND \`name\` <> '${token}' ORDER BY \`id\` LIMIT 10`,
    `Select id,  name From customers Where city = 'Paris' And name <> '${token}' Order By id Limit 10`,
  ];
  const seen: string[] = [];
  for (const sql of spellings) {
    const mark = (await readerLog()).length;
    const answer = await s.agent.raw('read', { sql });
    assert.ok(!answer.isError, `${sql}: ${answer.text.slice(0, 300)}`);
    assert.deepEqual(JSON.parse(answer.text).rows, [['1', 'Ann'], ['4', 'Dan']]);
    const sent = await statementsCarrying(mark, token);
    assert.equal(sent.length, 1, `one statement for the read: ${JSON.stringify(sent)}`);
    // Chopmark's optimiser hint carries the milliseconds left, which differ from read to read.
    seen.push(sent[0]!.replace(/\/\*\+[^*]*\*\/\s*/g, ''));
  }
  assert.equal(new Set(seen).size, 1, `one text for every spelling:\n${seen.join('\n')}`);
  const statement = seen[0]!;
  for (const sql of spellings) assert.notEqual(statement.trim(), sql.trim(), 'the agent\'s text was forwarded');
  for (const name of ['id', 'name', 'city', 'customers']) assert.match(statement, new RegExp(`\`${name}\``), `\`${name}\` quoted in ${statement}`);
});

// Fails when: `*` is forwarded (a column added to the table later, or a hidden one, would be read
// without being shown), not expanded by Chopmark.
test('MY-R3-READ-CANON-02: `*` is expanded by Chopmark into the table\'s columns, each quoted', async () => {
  const token = 'canon_star_9q';
  const mark = (await readerLog()).length;
  const answer = await s.agent.call('read', { sql: `SELECT * FROM customers WHERE name <> '${token}' AND id = 2` });
  assert.deepEqual(answer.rows, [['2', 'bob@corp.io', 'Bob', 'Berlin']]);
  const sent = await statementsCarrying(mark, token);
  assert.equal(sent.length, 1, JSON.stringify(sent));
  const items = sent[0]!.replace(/\/\*\+[^*]*\*\//g, '');
  assert.doesNotMatch(items.slice(0, items.search(/\bFROM\b/i)), /\*/, `no * in the items: ${sent[0]}`);
  for (const name of ['id', 'email', 'name', 'city']) assert.match(sent[0]!, new RegExp(`\`${name}\``), sent[0]);
});

// Fails when: a read without LIMIT is sent without one, or a LIMIT the agent gave is not kept.
test('MY-R3-READ-CANON-03: Chopmark always sends a LIMIT, at most readMaxRows; the agent\'s smaller LIMIT is kept', async () => {
  const token = 'canon_limit_2w';
  let mark = (await readerLog()).length;
  await s.agent.call('read', { sql: `SELECT id FROM customers WHERE name <> '${token}'` });
  let sent = await statementsCarrying(mark, token);
  assert.equal(sent.length, 1, JSON.stringify(sent));
  const limit = /\bLIMIT\s+(\d+)\s*$/i.exec(sent[0]!.trim());
  assert.ok(limit, `a LIMIT at the end: ${sent[0]}`);
  assert.ok(Number(limit[1]) >= 1 && Number(limit[1]) <= READ_MAX_ROWS + 1, `the LIMIT is at most readMaxRows (one more allowed, to tell a cut answer): ${sent[0]}`);
  mark = (await readerLog()).length;
  await s.agent.call('read', { sql: `SELECT id FROM customers WHERE name <> '${token}' ORDER BY id LIMIT 3` });
  sent = await statementsCarrying(mark, token);
  assert.match(sent[0]!.trim(), /\bLIMIT\s+3\s*$/i, sent[0]);
});

// Fails when: a literal is forwarded as the agent wrote it rather than written by Chopmark, so that
// text the server would read as code (a comment marker, a quote) could reach it.
test('MY-R3-READ-CANON-04: a literal holding comment markers and a quote is written by Chopmark as one literal; the server reads it as that text', async () => {
  const value = "x' /* y */ -- z # w";
  const sql = `SELECT id FROM customers WHERE name = '${value.replaceAll("'", "''")}'`;
  const mark = (await readerLog()).length;
  const answer = await s.agent.call('read', { sql });
  assert.deepEqual(answer.rows, []);
  // Eighth round (dispute R-8; ruling B3): the read first takes the table's metadata lock with a
  // touch (`SELECT 1 FROM ... WHERE FALSE`) on its own connection, so two statements name the
  // table. The touch holds nothing the agent wrote; exactly one statement carries the literal.
  const window = statementsOf((await readerLog()).slice(mark)).map((e) => e.argument);
  const naming = window.filter((q) => /customers/.test(q));
  const touches = naming.filter((q) => /^\s*SELECT\s+1\s+FROM\s+`app`\.`customers`\s+WHERE\s+FALSE\s*$/i.test(q));
  const sent = naming.filter((q) => !touches.includes(q));
  assert.equal(sent.length, 1, `one statement of the read besides its touch: ${JSON.stringify(naming)}`);
  const literal = (q: string) => carries(q, value) || q.includes(value.replaceAll("'", "''")) || q.includes(value.replaceAll("'", "\\'"));
  assert.ok(literal(sent[0]!), `the literal's text is in the statement: ${sent[0]}`);
  assert.equal(window.filter(literal).length, 1, `the literal is in exactly one statement of the reader: ${JSON.stringify(window.filter(literal))}`);
  for (const q of window) {
    assert.ok(!q.includes(sql), `the agent's text was forwarded whole: ${q}`);
    if (q === sent[0]) continue;
    for (const piece of ['/* y */', '-- z', '# w']) assert.ok(!q.includes(piece), `a piece of the agent's literal (${piece}) is in another statement: ${q}`);
  }
  // The same value read back through a row that holds it proves MySQL read one literal.
  await s.db.exec(`UPDATE app.customers SET city = ${"'" + value.replaceAll("'", "''") + "'"} WHERE id = 3`);
  try {
    const back = await s.agent.call('read', { sql: `SELECT id FROM customers WHERE city = '${value.replaceAll("'", "''")}'` });
    assert.deepEqual(back.rows, [['3']]);
  } finally {
    await s.db.exec('UPDATE app.customers SET city = NULL WHERE id = 3');
  }
});
