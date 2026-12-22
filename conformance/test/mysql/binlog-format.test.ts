// Ruling R14 of the owner's decisions (21 December 2026, Addendum 2), after audit M7 (finding M7A-5):
// MySQL with statement-format binary logging is refused by name. With the binary log on and
// binlog_format STATEMENT, MySQL refuses every write Chopmark makes (InnoDB logs only rows at READ
// COMMITTED), and before R14 nothing said why beforehand: a proposal failed with MySQL's own words.
// init and the start of serve now read the setting; in that state they stop, change nothing, and say
// in plain words that MySQL refuses Chopmark's writes in that format and what to set. With ROW or
// MIXED, or with the binary log off, both go on.
//
//   MY-R14-01  binary log on, binlog_format STATEMENT (global): init stops, changes nothing, and says
//              why and what to set;
//   MY-R14-02  the same for the start of serve, on an install init made under ROW;
//   MY-R14-03  binlog_format MIXED: serve starts, and init goes on;
//   MY-R14-04  binlog_format ROW (MySQL's default): init goes on, serve starts (the control);
//   MY-R14-05  the binary log off, binlog_format STATEMENT: init goes on, serve starts, and a change
//              applies.
//
// The sentences are fixed here, word for word (STATEMENT_REFUSED, SET_ROW); init also says "Nothing
// was changed.", as its other refusals do.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer } from '../helpers/chopmark.ts';
import { generalLogOf } from './helpers/inspect.ts';
import { startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { APP_OWNER, createAppDatabase, freePort, ownerUrl, PASSPHRASE, runInit, serveRefuses, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'a'), (2, 'a');
`;
/** R14: why init and serve stop. */
const STATEMENT_REFUSED = "MySQL refuses Chopmark's writes when the binary log is on and binlog_format is STATEMENT.";
/** R14: what to set. */
const SET_ROW = "Set binlog_format to ROW, for example with SET PERSIST binlog_format = 'ROW', then try again.";

let my: MysqlServer;
let project: string;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA);
  project = join(my.dir, 'project');
  mkdirSync(project);
});

after(async () => {
  await my?.stop();
});

async function setFormat(format: 'STATEMENT' | 'ROW' | 'MIXED'): Promise<void> {
  const root = await my.root();
  try {
    await root.exec(`SET GLOBAL binlog_format = '${format}'`);
    assert.equal(await root.value('SELECT @@global.binlog_format'), format);
  } finally {
    await root.end();
  }
}

async function rootRows(sql: string): Promise<(string | null)[][]> {
  const root = await my.root();
  try {
    return await root.rows(sql);
  } finally {
    await root.end();
  }
}

/** Statements of the owner's connections since `from` that change something. */
async function ownerChanges(from: number): Promise<string[]> {
  const root = await my.root();
  try {
    return (await generalLogOf(root, APP_OWNER))
      .slice(from)
      .filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|REPLACE|SET\s+PASSWORD)\b/i.test(e.argument))
      .map((e) => e.argument);
  } finally {
    await root.end();
  }
}

async function ownerLogLength(): Promise<number> {
  const root = await my.root();
  try {
    return (await generalLogOf(root, APP_OWNER)).length;
  } finally {
    await root.end();
  }
}

/** init with its own role prefix and data directory; serve's port is chosen. */
async function init(prefix: string): Promise<{ code: number; said: string; dir: string; port: number }> {
  const dir = join(project, `d-${prefix}`);
  const port = await freePort();
  const r = await runInit(project, { dir, tables: ['app.t'], port, url: ownerUrl(my), args: ['--role-prefix', prefix], clientConfig: `${prefix}.mcp.json` });
  return { code: r.code, said: unwrapped(`${r.stdout}\n${r.stderr}`), dir, port };
}

/** serve on an install starts (and is stopped again). */
async function serveStarts(dir: string, port: number): Promise<void> {
  const server = await startServer({ cwd: project, dir, port });
  await server.stop();
}

/** serve on an install starts, and a change of row `row` proposed and approved there applies. */
async function aChangeApplies(prefix: string, dir: string, port: number, row: number, v: string): Promise<void> {
  const server = await startServer({ cwd: project, dir, port });
  try {
    const token: string = JSON.parse(readFileSync(join(project, `${prefix}.mcp.json`), 'utf8')).mcpServers.chopmark.headers.Authorization.replace(/^Bearer /, '');
    const agent = await connectAgent(server.base, token);
    try {
      const p = await agent.call('propose', { table: 'app.t', reason: `Set v of row ${row}.`, operations: [{ key: { id: String(row) }, set: { v } }] });
      const browser = await Browser.unlocked(port, PASSPHRASE);
      assert.equal((await browser.decide(p.change_id, 'approve', PASSPHRASE)).status, 303);
      const st = await agent.call('status', { change_id: p.change_id });
      assert.equal(st.status, 'applied', st.status_reason);
    } finally {
      await agent.close().catch(() => {});
    }
  } finally {
    await server.stop();
  }
}

// Fails when: init does not read binlog_format, and goes on to make accounts and tables on a server
// that will refuse every write Chopmark makes (before R14: init succeeded, and the first proposal
// failed with MySQL's "impossible to write to binary log since BINLOG_FORMAT = STATEMENT").
test('MY-R14-01 (R14, M7A-5): binary log on and binlog_format STATEMENT: init stops, changes nothing, and says that MySQL refuses Chopmark\'s writes in that format and what to set', async () => {
  assert.equal((await rootRows('SELECT @@global.log_bin'))[0]![0], '1', 'the binary log is on (MySQL\'s default)');
  await setFormat('STATEMENT');
  try {
    const from = await ownerLogLength();
    const r = await init('stmtfmt');
    assert.equal(r.code, 1, r.said);
    assert.ok(r.said.includes(STATEMENT_REFUSED), `init does not say, word for word, "${STATEMENT_REFUSED}":\n${r.said}`);
    assert.ok(r.said.includes(SET_ROW), `init does not say, word for word, "${SET_ROW}":\n${r.said}`);
    assert.match(r.said, /Nothing was changed\./);
    assert.deepEqual(await ownerChanges(from), [], 'init ran a statement that changes something');
    assert.deepEqual(await rootRows("SELECT user FROM mysql.user WHERE user LIKE 'stmtfmt\\_%'"), [], 'init made accounts');
    assert.deepEqual(await rootRows("SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = 'chopmark'"), [], 'init made the database chopmark');
    assert.equal(existsSync(join(r.dir, 'config.json')), false, 'init wrote a configuration');
  } finally {
    await setFormat('ROW');
  }
});

// Fails when: serve does not read binlog_format at its start, and runs on a server that refuses every
// write it would make.
test('MY-R14-02 (R14): an install made under ROW; binlog_format STATEMENT afterwards: serve refuses to start, and says why and what to set', async () => {
  const r = await init('rowthen');
  assert.equal(r.code, 0, r.said);
  await setFormat('STATEMENT');
  try {
    const refused = await serveRefuses(project, r.dir, r.port);
    const said = unwrapped(`${refused.stdout}\n${refused.stderr}`);
    assert.equal(refused.code, 1, said);
    assert.ok(said.includes(STATEMENT_REFUSED), `serve does not say, word for word, "${STATEMENT_REFUSED}":\n${said}`);
    assert.ok(said.includes(SET_ROW), `serve does not say, word for word, "${SET_ROW}":\n${said}`);
    assert.doesNotMatch(refused.stdout, /Review page:/);
  } finally {
    await setFormat('ROW');
  }
  await serveStarts(r.dir, r.port);
});

// What R14 keeps: MIXED logs these writes as rows.
test('MY-R14-03 (R14): binlog_format MIXED: serve starts, and init goes on', async () => {
  const made = await init('mixedfirst');
  assert.equal(made.code, 0, made.said);
  await setFormat('MIXED');
  try {
    await serveStarts(made.dir, made.port);
    const r = await init('mixedfmt');
    assert.equal(r.code, 0, r.said);
    assert.ok(!r.said.includes(STATEMENT_REFUSED), r.said);
    // MIXED logs these writes as rows (audit M7, from reading): a change applies.
    await aChangeApplies('mixedfmt', r.dir, r.port, 2, 'mixed');
  } finally {
    await setFormat('ROW');
  }
});

// The control.
test('MY-R14-04 (R14): binlog_format ROW: init goes on and serve starts, and neither speaks of the format', async () => {
  await setFormat('ROW');
  const r = await init('rowfmt');
  assert.equal(r.code, 0, r.said);
  assert.ok(!r.said.includes(STATEMENT_REFUSED), r.said);
  await serveStarts(r.dir, r.port);
});

// What R14 keeps: with the binary log off, the format does not matter.
test('MY-R14-05 (R14): the binary log off and binlog_format STATEMENT: init goes on, serve starts, and a change applies', async () => {
  await my.restart({ args: ['--disable-log-bin'] });
  await setFormat('STATEMENT');
  assert.equal((await rootRows('SELECT @@global.log_bin'))[0]![0], '0', 'the binary log is off');
  const r = await init('nologbin');
  assert.equal(r.code, 0, r.said);
  assert.ok(!r.said.includes(STATEMENT_REFUSED), r.said);
  await aChangeApplies('nologbin', r.dir, r.port, 1, 'nolog');
});
