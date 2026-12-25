// Rulings R-NAME-1 to R-NAME-3 and R-COUNT-1: the SQL that MySQL init shows a person, when a name
// in it holds a line break.
//
// init shows its SQL and asks the person to type apply. A name that holds a line break went to the
// terminal as it is, so the rest of the name began a line of its own: a column could print a line
// "Review page: http://localhost:1" above the question. Whoever may alter a table could write there.
//
// Wanted: in each place init shows SQL or an account, such a character is the token every other
// text shows for it, <U+000A>, so no name starts a line; when there was one, a line below the SQL
// says what a token is and that the SQL that runs uses the real name. The SQL that runs does not
// change, and neither does what is shown for ordinary names.
//
//   NAME-L9-01  (control) ordinary names: the SQL shown is what release 0.4.1 showed, line for line;
//   NAME-L9-02  a column's name, in the SQL above the question; the person answers no;
//   NAME-L9-03  a table's name, and an escape and a carriage return in a column's;
//   NAME-L9-04  after --apply the grants are on the real names;
//   NAME-L9-05  "Accounts init replaces", with --replace;
//   NAME-L9-06  "Already done", when a statement of init fails;
//   NAME-L9-07  "Who else can write chopmark.applied": an account's name;
//   NAME-L9-08  the number of statements in the section and in the question agree, or the text says
//               what the extra one is (ruling R-COUNT-1).
//
// Ruling R6-INVISIBLE-1: a character that cannot be seen, or that looks like a plain space, is a token
// there too, with the same line below the SQL. A column could look like another one ("users").
//
//   NAME-R6-01  each such character, in a column's name and a table's, above the question;
//   NAME-R6-02  "Already done", when a statement of init fails;
//   NAME-R6-03  (control) with --apply the grants are on the real names;
//   NAME-R6-04  (control) a name in another script, and one with a plain space, are shown as they are.
//
// Postgres: ../init-names.test.ts.
//
// Ruling R7-TOKEN-1: a name that itself holds the text of a token must not look like a name with the
// character the token stands for, and the line below the SQL must be true for it.
//
//   NAME-R7-01  one table with both, a column with a line break and one with the text <U+000A> there: the
//               GRANT shows two different names;
//   NAME-R7-02  a column with the text alone: not shown as a line break is in another table;
//   NAME-R7-03  (control) with --apply the grants are on both.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, type CliResult } from '../helpers/chopmark.ts';
import { startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { MysqlProxy } from './helpers/proxy.ts';
import { createAppDatabase, freePort, ownerUrl, PASSPHRASE, runInit, unwrapped } from './helpers/scenario.ts';

const COLUMN = 'x\nReview page: http://localhost:1\ny';
/** In small letters: macOS's MySQL shows a table's name in small letters in SHOW GRANTS. */
const TABLE = 't\nreview page: http://localhost:2\nu';
const CONTROL = 'a\rReview page: http://localhost:4\u001b[2Kb';
const ACCOUNT = 'eve\nReview page: 3';
/** Zero-width space, no-break space, soft hyphen, Hangul fillers, em space, word joiner, a variation selector. */
const UNSEEN = ['\u200b', '\u00a0', '\u00ad', '\u3164', '\u115f', '\u2003', '\u2060', '\ufe0f'];
const HIDDEN_COLUMN = `us${UNSEEN.join('')}ers`;
const HIDDEN_TABLE = 'acc\u200boun\u00a0ts';
const SCHEMA = `
CREATE TABLE \`${HIDDEN_TABLE}\` (id INT PRIMARY KEY, \`${HIDDEN_COLUMN}\` INT) ENGINE=InnoDB;
CREATE TABLE token_both (id INT PRIMARY KEY, \`same\nname\` INT, \`same<U+000A>name\` INT) ENGINE=InnoDB;
CREATE TABLE token_text (id INT PRIMARY KEY, \`same<U+000A>name\` INT) ENGINE=InnoDB;
CREATE TABLE token_break (id INT PRIMARY KEY, \`same\nname\` INT) ENGINE=InnoDB;
CREATE TABLE other_script (id INT PRIMARY KEY, \`имя\` INT, \`two words\` INT) ENGINE=InnoDB;
CREATE TABLE plain (id INT PRIMARY KEY, body VARCHAR(20), \`two words\` INT, \`größe\` INT) ENGINE=InnoDB;
CREATE TABLE odd (id INT PRIMARY KEY, body VARCHAR(20), \`${COLUMN}\` INT) ENGINE=InnoDB;
CREATE TABLE \`${TABLE}\` (id INT PRIMARY KEY, \`${CONTROL}\` INT) ENGINE=InnoDB;
`;

let my: MysqlServer;
let root: TextConnection;
let proxy: MysqlProxy;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA);
  root = await my.root();
  proxy = new MysqlProxy(join(my.dir, 'proxy.sock'), my.socket);
  await proxy.start();
});

after(async () => {
  await root?.end();
  await proxy?.stop();
  await my?.stop();
});

function project(name: string): string {
  const dir = join(my.dir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** init without --apply; the person answers no. */
async function answeredNo(prefix: string, tables: string[], args: string[] = []): Promise<CliResult> {
  const dir = project(prefix);
  const result = await runCli(['init', '--dir', join(dir, '.chopmark'), '--tables', tables.join(','), '--port', String(await freePort()), '--approver', 'test reviewer', '--role-prefix', prefix, ...args], {
    cwd: dir,
    env: { CHOPMARK_DATABASE_URL: ownerUrl(my), CHOPMARK_PASSPHRASE: PASSPHRASE },
    input: 'no\n',
  });
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Nothing was changed/);
  return result;
}

async function applied(prefix: string, tables: string[], args: string[] = [], socketPath?: string): Promise<CliResult> {
  return runInit(project(prefix), { tables, port: await freePort(), url: ownerUrl(my, { socketPath }), args: ['--role-prefix', prefix, ...args], clientConfig: null });
}

/** The lines from a heading to the next line that starts without a space. */
function section(output: string, heading: string): string[] {
  const lines = output.split('\n');
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, `no section "${heading}":\n${output.slice(0, 3000)}`);
  const end = lines.findIndex((line, i) => i > start && /^[^ ]/.test(line));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** Lines that a name with a line break began: none starts with the name's own words. */
function begunByNames(output: string): string[] {
  return output.split(/\r|\n/).filter((line) => /^\s*review page:/i.test(line));
}

/** What the output lacks of the line that says what a token is; `[]` when it stands below the SQL. */
function tokenLine(output: string): string[] {
  const lines = output.split('\n');
  const rest = lines.slice(lines.findLastIndex((line) => line.startsWith('  GRANT ')) + 1);
  const end = rest.findIndex((line) => /^(Nothing has changed|Type apply|This replaces|\u2713|ok )/.test(line));
  const said = rest.slice(0, end < 0 ? undefined : end).join(' ').replace(/\s+/g, ' ').trim();
  if (!/<U\+[0-9A-FX]+>|\btoken\b/i.test(said) || !/\bcharacters?\b[^.]*\bnames?\b/i.test(said)) return ['no line below the SQL says that a token stands for a character in a name'];
  return /\breal names?\b/i.test(said) && /\b(runs?|sent|sends)\b/i.test(said) ? [] : [`the line does not say that the SQL that runs uses the real name: ${said}`];
}

// The section of 0.4.1 for the table `plain`; what init makes at random is a word in braces.
const SHOWN = `  -- KILL CONNECTION each session connected as nameone_reader or nameone_writer (now: none), then check that none is left
  CREATE USER 'nameone_reader'@'localhost' IDENTIFIED WITH caching_sha2_password BY '(a password Chopmark made; it is kept only in its configuration)' WITH MAX_USER_CONNECTIONS 6;
  CREATE USER 'nameone_writer'@'localhost' IDENTIFIED WITH caching_sha2_password BY '(a password Chopmark made; it is kept only in its configuration)' WITH MAX_USER_CONNECTIONS 16;
  CREATE DATABASE IF NOT EXISTS \`chopmark\`;
  CREATE TABLE IF NOT EXISTS \`chopmark\`.\`applied\` (
      \`change_id\`  VARCHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
      \`digest\`     CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      \`approver\`   VARCHAR(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
      \`applied_at\` DATETIME(6) NOT NULL,
      \`mac\`        CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL
  ) ENGINE=InnoDB;
  CREATE TABLE IF NOT EXISTS \`chopmark\`.\`installation\` (
      \`only_row\`   TINYINT NOT NULL PRIMARY KEY CHECK (\`only_row\` = 1),
      \`id\`         CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      \`created_at\` DATETIME(6) NOT NULL
  ) ENGINE=InnoDB;
  INSERT INTO \`chopmark\`.\`installation\` (only_row, id, created_at) VALUES (1, '{id}', UTC_TIMESTAMP(6)) ON DUPLICATE KEY UPDATE only_row = only_row;
  INSERT INTO \`chopmark\`.\`applied\` (change_id, digest, approver, applied_at, mac) VALUES ('mark-{hex}', '{hex}', 'chopmark init', UTC_TIMESTAMP(6), '{hex}');
  GRANT SELECT ON \`app\`.\`plain\` TO 'nameone_reader'@'localhost';
  GRANT SELECT, TRIGGER, UPDATE (\`body\`, \`größe\`, \`two words\`), INSERT ON \`app\`.\`plain\` TO 'nameone_writer'@'localhost';
  GRANT SELECT, INSERT, TRIGGER ON \`chopmark\`.\`applied\` TO 'nameone_writer'@'localhost';
  GRANT SELECT, TRIGGER ON \`chopmark\`.\`installation\` TO 'nameone_writer'@'localhost';

`;

test('NAME-L9-01 (control): ordinary names: the SQL init shows is what it showed before, line for line, and nothing is said about tokens', async () => {
  const { stdout } = await answeredNo('nameone', ['app.plain']);
  const at = stdout.indexOf('  -- KILL CONNECTION');
  const shown = stdout
    .slice(at, stdout.indexOf('Nothing has changed yet.'))
    .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '{id}')
    .replace(/\b(mark-)?[0-9a-f]{30,64}\b/g, (_, mark) => `${mark ?? ''}{hex}`);
  assert.equal(shown, SHOWN);
  assert.doesNotMatch(stdout, /<U\+|\btoken stands\b/);
});

// Fails when: the shown SQL is split at the line breaks of a name.
test('NAME-L9-02: a column whose name holds a line break: above the question the name is on one line, as <U+000A>, and a line below the SQL says what the token is', async () => {
  const { stdout } = await answeredNo('nametwo', ['app.odd']);
  const problems = begunByNames(stdout).map((line) => `a name began this line above the question: ${line}`);
  if (!stdout.includes('UPDATE (`body`, `x<U+000A>Review page: http://localhost:1<U+000A>y`)')) problems.push('the GRANT does not show the column\'s name with its tokens');
  problems.push(...tokenLine(stdout));
  assert.deepEqual(problems, []);
});

test('NAME-L9-03: a table whose name holds a line break, and a column with a carriage return and an escape: no name starts a line, and each such character is its token', async () => {
  const { stdout } = await answeredNo('namethree', [`app.${TABLE}`]);
  const problems = begunByNames(stdout).map((line) => `a name began this line above the question: ${line}`);
  const shown = 'ON `app`.`t<U+000A>review page: http://localhost:2<U+000A>u` TO ';
  if (stdout.split(shown).length - 1 !== 2) problems.push('the two GRANTs do not show the table\'s name with its tokens');
  if (!stdout.includes('`a<U+000D>Review page: http://localhost:4<U+001B>[2Kb`')) problems.push('the column\'s carriage return and escape are not shown as tokens');
  if (/[\r\u001b]/.test(stdout)) problems.push('a raw carriage return or escape reached the terminal');
  problems.push(...tokenLine(stdout));
  assert.deepEqual(problems, []);
});

test('NAME-L9-04: with --apply the SQL shown has the tokens, and the SQL that ran has the real names: the grants are on them', async () => {
  const result = await applied('namefour', ['app.odd', `app.${TABLE}`]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const columns = (await root.rows("SELECT Table_name, Column_name FROM mysql.columns_priv WHERE User = 'namefour_writer' ORDER BY Column_name")).map((r) => Object.values(r));
  assert.deepEqual(columns.map((c) => c[1]).sort(), [CONTROL, 'body', COLUMN].sort());
  const tables = (await root.rows("SELECT DISTINCT Table_name FROM mysql.tables_priv WHERE User = 'namefour_reader'")).map((r) => Object.values(r)[0]);
  assert.deepEqual(tables.sort(), ['odd', TABLE].sort());
  assert.deepEqual([...begunByNames(result.stdout), ...tokenLine(result.stdout)], []);
});

test('NAME-L9-05: "Accounts init replaces" shows the grants an account holds with the tokens too', async () => {
  // The accounts of a first init, with a grant on the odd names.
  const first = await applied('namefive', ['app.odd', `app.${TABLE}`]);
  assert.equal(first.code, 0, first.stdout + first.stderr);
  const { stdout } = await answeredNo('namefive', ['app.plain'], ['--replace']);
  const text = stdout.slice(stdout.indexOf('Accounts init replaces'), stdout.indexOf('Tables for the agent'));
  const problems = begunByNames(text).map((line) => `a name began this line: ${line}`);
  if (!text.includes('`x<U+000A>Review page: http://localhost:1<U+000A>y`')) problems.push('the column\'s name is not shown with its tokens');
  if (!text.includes('`t<U+000A>review page: http://localhost:2<U+000A>u`')) problems.push('the table\'s name is not shown with its tokens');
  assert.deepEqual(problems, []);
});

test('NAME-L9-06: "Already done", after a statement of init failed, shows the names with the tokens too', async () => {
  const cut = proxy.arm(/^GRANT SELECT, TRIGGER ON `chopmark`\.`installation` TO/, 'drop-before');
  const result = await applied('namesix', ['app.odd'], [], proxy.path);
  proxy.disarm();
  assert.equal(result.code, 1, result.stdout + result.stderr);
  await cut;
  const text = result.stderr;
  assert.match(text, /^Already done$/m);
  const problems = begunByNames(text).map((line) => `a name began this line: ${line}`);
  if (!text.includes('UPDATE (`body`, `x<U+000A>Review page: http://localhost:1<U+000A>y`)')) problems.push('the GRANT that ran does not show the column\'s name with its tokens');
  assert.deepEqual(problems, []);
});

test('NAME-L9-07: "Who else can write chopmark.applied": an account whose name holds a line break is on one line, with its token', async () => {
  await root.exec(`CREATE USER '${ACCOUNT}'@'localhost' IDENTIFIED BY 'dummy'`);
  await root.exec(`GRANT INSERT ON *.* TO '${ACCOUNT}'@'localhost'`);
  try {
    const { stdout } = await answeredNo('nameseven', ['app.plain']);
    const lines = section(stdout, 'Who else can write chopmark.applied');
    assert.deepEqual(begunByNames(stdout), [], 'an account\'s name began a line');
    assert.ok(lines.includes('  `eve<U+000A>Review page: 3`@`localhost`'), lines.slice(0, 6).join('\n'));
  } finally {
    await root.exec(`DROP USER '${ACCOUNT}'@'localhost'`);
  }
});

// The section said 11 and the question 12: the step that ends the accounts' sessions was in one count only.
test('NAME-L9-08: the section\'s number of statements and the question\'s are the same, or the text says what the extra one is', async () => {
  const { stdout } = await answeredNo('nameeight', ['app.plain']);
  const text = unwrapped(stdout);
  const inSection = /(\d+) statements? as /.exec(text);
  const question = /Type apply to run [^\n]*/.exec(text)?.[0] ?? '';
  const asked = /(\d+) statements?/.exec(question);
  assert.ok(inSection && asked, text.slice(-1500));
  const explained = /\bsessions?\b/i.test(question);
  assert.ok(inSection[1] === asked[1] || explained, `the section says ${inSection[1]} statements, the question ${asked[1]}, and nothing says what the other one is`);
});

const token = (c: string): string => `<U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}>`;
const TOKEN_COLUMN = `\`us${UNSEEN.map(token).join('')}ers\``;
const TOKEN_TABLE = '`app`.`acc<U+200B>oun<U+00A0>ts`';

/** The lines that hold such a character as it is, each written with its code. */
const raw = (output: string): string[] =>
  output.split('\n').filter((line) => UNSEEN.some((c) => line.includes(c))).map((line) => `raw in: ${line.trim().replace(/[^ -~]/g, (c) => `[${c.codePointAt(0)!.toString(16)}]`)}`);

test('NAME-R6-01: a column and a table whose names hold characters that cannot be seen or look like a space: each is its token above the question, and the line below the SQL says what a token is', async () => {
  const { stdout, stderr } = await answeredNo('hiddenone', [`app.${HIDDEN_TABLE}`]);
  const problems = raw(stdout + stderr);
  if (!stdout.includes(TOKEN_COLUMN)) problems.push('the GRANT does not show the column\'s name with its tokens');
  if (!stdout.includes(`ON ${TOKEN_TABLE} TO `)) problems.push('the GRANT does not show the table\'s name with its tokens');
  problems.push(...tokenLine(stdout));
  assert.deepEqual(problems, []);
});

test('NAME-R6-02: "Already done", after a statement of init failed, shows such characters as tokens too', async () => {
  const cut = proxy.arm(/^GRANT SELECT, TRIGGER ON `chopmark`\.`installation` TO/, 'drop-before');
  const result = await applied('hiddentwo', [`app.${HIDDEN_TABLE}`], [], proxy.path);
  proxy.disarm();
  assert.equal(result.code, 1, result.stdout + result.stderr);
  await cut;
  const at = result.stderr.indexOf('\nAlready done\n');
  assert.ok(at >= 0, result.stderr);
  const problems = raw(result.stderr);
  if (!result.stderr.slice(at).includes(TOKEN_COLUMN)) problems.push('the GRANT that ran does not show the column\'s name with its tokens');
  assert.deepEqual(problems, []);
});

test('NAME-R6-03 (control): with --apply the grants are on the real names, with those characters', async () => {
  const result = await applied('hiddenthree', [`app.${HIDDEN_TABLE}`]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const columns = (await root.rows("SELECT Column_name FROM mysql.columns_priv WHERE User = 'hiddenthree_writer'")).map((r) => Object.values(r)[0]);
  assert.deepEqual(columns, [HIDDEN_COLUMN]);
  const tables = (await root.rows("SELECT DISTINCT Table_name FROM mysql.tables_priv WHERE User = 'hiddenthree_reader'")).map((r) => Object.values(r)[0]);
  assert.deepEqual(tables, [HIDDEN_TABLE]);
});

test('NAME-R6-04 (control): a name in another script and one with a plain space are shown as they are, and nothing is said of tokens', async () => {
  const { stdout } = await answeredNo('hiddenfour', ['app.other_script']);
  assert.ok(stdout.includes('`two words`') && stdout.includes('`имя`'), stdout);
  assert.doesNotMatch(stdout, /<U\+|\btoken stands\b/);
});

/** The columns that the writer's GRANT on a table shows, but for the key. */
function shownColumns(stdout: string, table: string): string[] {
  const line = stdout.split('\n').find((l) => l.startsWith('  GRANT ') && l.includes(` ON \`app\`.\`${table}\` `) && l.includes('UPDATE ('));
  assert.ok(line, `no GRANT of UPDATE on ${table}: ${stdout}`);
  return [...line.slice(line.indexOf('UPDATE (')).matchAll(/`(same[^`]*)`/g)].map((m) => m[1]!);
}

test('NAME-R7-01: a column with a line break in its name and one with the text of its token there are shown as two names', async () => {
  const { stdout } = await answeredNo('nametokenone', ['app.token_both']);
  const shown = shownColumns(stdout, 'token_both');
  assert.equal(shown.length, 2);
  assert.notEqual(shown[0], shown[1], `both columns are shown as ${shown[0]}`);
  assert.deepEqual(tokenLine(stdout), []);
});

test('NAME-R7-02: a column whose name holds only the text of a token is not shown as a column with a line break', async () => {
  const text = shownColumns((await answeredNo('nametokentwo', ['app.token_text'])).stdout, 'token_text');
  const real = shownColumns((await answeredNo('nametokenthree', ['app.token_break'])).stdout, 'token_break');
  assert.deepEqual([text.length, real.length], [1, 1]);
  assert.notEqual(text[0], real[0], `both columns are shown as ${text[0]}`);
});

test('NAME-R7-03 (control): with --apply the grants are on the two real names', async () => {
  const { code, stdout, stderr } = await applied('nametokenyes', ['app.token_both']);
  assert.equal(code, 0, stdout + stderr);
  const rows = await root.rows("SELECT Column_name FROM mysql.columns_priv WHERE User = 'nametokenyes_writer' AND Table_name = 'token_both' AND Column_name LIKE 'same%'");
  assert.deepEqual(rows.map((r) => Object.values(r)[0]).sort(), ['same\nname', 'same<U+000A>name'].sort());
});
