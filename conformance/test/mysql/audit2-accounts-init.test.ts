// Audit M4 (the re-audit), the accounts, at init: M4-2, M4-3, M4-5, M4-6, M4-12 and the
// re-audit's section C. Each attack gave someone Chopmark's writer (or reader) without a
// password Chopmark made: a session held from before init, an account of the same user name at
// another host, an anonymous account, the objects an old account defined, a PROXY grant, a role.
//
// The rule (coordinator's ruling): init, as the administrator and before its first statement
// that changes anything, refuses when any of these exist, naming each one:
//   - an account with one of Chopmark's user names at any host other than init's;
//   - an anonymous account that could match Chopmark's logins;
//   - a PROXY grant to or from Chopmark's names;
//   - a routine, trigger, view or event whose definer is one of Chopmark's names, at any host;
//   - a role granted to them, or naming them as default or mandatory.
// After DROP USER (and in any case before CREATE USER), init ends every session of those names
// and checks that none is left. With --replace it shows what the account holds and who is
// connected before dropping it, and refuses an account that holds what init never grants
// (M4-12). It needs the rights to see and end every session and to see every definer.
//
// Bugs these catch: an existence check at init's own host only; sessions left open across
// DROP USER and CREATE USER; definers, proxies and roles never read; --replace dropping
// whatever has the name; a check made with an account that cannot see what it checks.
//
// Each test uses its own --role-prefix, so the accounts of one never meet another's.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { generalLogOf, markers } from './helpers/inspect.ts';
import { startMysql, type MysqlServer, type TextConnection } from './helpers/mysql-server.ts';
import { APP_OWNER, createAppDatabase, freePort, ownerUrl, runInit, unwrapped } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;
INSERT INTO t VALUES (1, 'x');
`;

let my: MysqlServer;
let root: TextConnection;

before(async () => {
  my = await startMysql();
  await createAppDatabase(my, SCHEMA);
  root = await my.root();
});

after(async () => {
  await root?.end();
  await my?.stop();
});

function project(name: string): string {
  const dir = join(my.dir, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function init(prefix: string, args: string[] = [], url = ownerUrl(my)) {
  const dir = project(prefix);
  const r = await runInit(dir, { tables: ['app.t'], port: await freePort(), url, args: ['--role-prefix', prefix, ...args], clientConfig: null });
  return { ...r, dir, said: unwrapped(r.stdout + r.stderr) };
}

/** Statements of an account since `from` (its general log) that change something, KILL included. */
async function changes(user: string, from: number): Promise<string[]> {
  return (await generalLogOf(root, user))
    .slice(from)
    .filter((e) => e.command === 'Query' && /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|RENAME|INSERT|UPDATE|DELETE|REPLACE|SET\s+PASSWORD|KILL)\b/i.test(e.argument))
    .map((e) => e.argument);
}

async function logLength(user = APP_OWNER): Promise<number> {
  return (await generalLogOf(root, user)).length;
}

async function accounts(prefix: string): Promise<string[]> {
  return (await root.rows(`SELECT CONCAT(user, '@', host) FROM mysql.user WHERE user LIKE '${prefix}\\_%' ORDER BY 1`)).map((r) => r[0]!);
}

/** Who a login as the account with this password is, or null when MySQL refuses it. */
async function loginAs(user: string, password: string): Promise<string | null> {
  return my.connect({ user, password }).then(
    async (c) => {
      const who = await c.value('SELECT CURRENT_USER()');
      await c.end();
      return who;
    },
    () => null,
  );
}

async function alive(ids: number[]): Promise<string[]> {
  if (ids.length === 0) return [];
  return (await root.rows(`SELECT CAST(ID AS CHAR) FROM information_schema.PROCESSLIST WHERE ID IN (${ids.join(', ')}) ORDER BY ID`)).map((r) => r[0]!);
}

/** init refused before its first statement that changes anything, and made nothing. */
async function refusedBeforeAnything(result: { code: number; said: string; dir: string }, prefix: string, from: number, before: string[], user = APP_OWNER): Promise<void> {
  assert.equal(result.code, 1, result.said);
  assert.match(result.said, /Nothing was changed/);
  // The general log holds init's session (its reads), so "no statement that changes" means something.
  assert.ok((await generalLogOf(root, user)).slice(from).some((e) => e.command === 'Query'), `the general log holds no statement of ${user} since init began`);
  assert.deepEqual(await changes(user, from), [], 'init ran a statement that changes something');
  assert.deepEqual(await accounts(prefix), before, 'the accounts are not as they were');
  assert.equal(existsSync(join(result.dir, '.chopmark', 'config.json')), false, 'init wrote a configuration');
}

test('M4-2: a session opened as Chopmark\'s account before init, its account then dropped, is ended before init makes the account again; it never holds init\'s grants', async () => {
  await root.exec("CREATE USER 'held_reader'@'localhost' IDENTIFIED BY 'held-before-init', 'held_writer'@'localhost' IDENTIFIED BY 'held-before-init'");
  const reader = await my.connect({ user: 'held_reader', password: 'held-before-init' });
  const writer = await my.connect({ user: 'held_writer', password: 'held-before-init' });
  try {
    await root.exec("DROP USER 'held_reader'@'localhost', 'held_writer'@'localhost'");
    assert.deepEqual(await alive([reader.id, writer.id]), [String(reader.id), String(writer.id)].sort(), 'the sessions outlive DROP USER (FACT)');
    const from = await logLength();
    const result = await init('held');
    assert.equal(result.code, 0, result.said);
    // What the held sessions can do now: nothing; they were ended, so they never hold init's grants.
    await assert.rejects(writer.rows('SELECT v FROM app.t'), 'the session held from before init reads app.t with init\'s grants');
    await assert.rejects(reader.rows('SELECT v FROM app.t'));
    assert.deepEqual(await alive([reader.id, writer.id]), []);
    // In that order: the sessions ended, then the accounts made.
    const done = await changes(APP_OWNER, from);
    const killed = [reader.id, writer.id].map((id) => done.indexOf(`KILL CONNECTION ${id}`));
    const created = done.findIndex((q) => q.startsWith("CREATE USER 'held_reader'@'localhost'"));
    assert.ok(killed.every((k) => k >= 0 && k < created), JSON.stringify(done));
    assert.match(result.said, new RegExp(`Ended 2 sessions that were connected as held_reader or held_writer: ${Math.min(reader.id, writer.id)}, ${Math.max(reader.id, writer.id)}\\.`));
    assert.deepEqual(await root.rows('SELECT v FROM app.t'), [['x']]);
    assert.deepEqual((await markers(root)).filter((m) => !m.change_id.startsWith('mark-')), []);
  } finally {
    await reader.end();
    await writer.end();
  }
});

test('M4-2 and M4-12: with --replace, init shows what the accounts hold and who is connected, drops them, ends their sessions, and only then makes them again', async () => {
  await root.exec("CREATE USER 'repl_reader'@'localhost' IDENTIFIED BY 'repl-old', 'repl_writer'@'localhost' IDENTIFIED BY 'repl-old'");
  await root.exec("GRANT SELECT ON app.t TO 'repl_reader'@'localhost'; GRANT SELECT, UPDATE ON app.t TO 'repl_writer'@'localhost'");
  const writer = await my.connect({ user: 'repl_writer', password: 'repl-old' });
  try {
    const from = await logLength();
    const result = await init('repl', ['--replace']);
    assert.equal(result.code, 0, result.said);
    await assert.rejects(writer.rows('SELECT v FROM app.t'));
    assert.deepEqual(await alive([writer.id]), []);
    assert.equal(await loginAs('repl_writer', 'repl-old'), null);
    const done = await changes(APP_OWNER, from);
    const dropped = done.indexOf("DROP USER 'repl_writer'@'localhost'");
    const killed = done.indexOf(`KILL CONNECTION ${writer.id}`);
    const created = done.findIndex((q) => q.startsWith("CREATE USER 'repl_reader'@'localhost'"));
    assert.ok(dropped >= 0 && dropped < killed && killed < created, JSON.stringify(done));
    // Shown before the statements: each account's grants, and the session.
    const shown = result.stdout.slice(0, result.stdout.indexOf("DROP USER 'repl_reader'@'localhost';"));
    assert.ok(shown.includes('GRANT SELECT, UPDATE ON `app`.`t` TO `repl_writer`@`localhost`'), shown);
    assert.ok(shown.includes('GRANT SELECT ON `app`.`t` TO `repl_reader`@`localhost`'), shown);
    assert.match(unwrapped(shown), new RegExp(`Sessions connected now as repl_reader or repl_writer: ${writer.id}\\b`));
  } finally {
    await writer.end();
  }
});

test('M4-2, M4-5: an account with one of Chopmark\'s user names at another host (a role is one) is refused before anything changes, named, with the DROP USER', async () => {
  await root.exec("CREATE ROLE 'same_reader'; CREATE USER 'same_writer'@'%' IDENTIFIED BY 'same-pct'; GRANT SELECT ON app.* TO 'same_writer'@'%'");
  try {
    const before = await accounts('same');
    const from = await logLength();
    const result = await init('same');
    await refusedBeforeAnything(result, 'same', from, before);
    for (const name of ['same_reader', 'same_writer']) {
      assert.ok(result.said.includes(`The account \`${name}\`@\`%\` has the user name of one of Chopmark's accounts, at another host`), result.said);
      assert.ok(result.said.includes(`DROP USER \`${name}\`@\`%\`;`), result.said);
    }
    // The same with --replace: it drops only the account at init's own host, never these.
    const replaced = await init('same', ['--replace']);
    await refusedBeforeAnything(replaced, 'same', from, before);
  } finally {
    await root.exec("DROP USER 'same_reader'@'%', 'same_writer'@'%'");
  }
});

test('M4-5: an anonymous account that could match Chopmark\'s logins is refused, named; one at a host that cannot match is not', async () => {
  await root.exec("CREATE DATABASE anon; CREATE TABLE anon.a (id INT PRIMARY KEY); CREATE USER ''@'%' ACCOUNT LOCK; GRANT SELECT ON anon.* TO ''@'%'");
  try {
    const from = await logLength();
    const result = await init('anon');
    await refusedBeforeAnything(result, 'anon', from, []);
    assert.ok(result.said.includes('The anonymous account ``@`%` could match the logins of Chopmark\'s accounts'), result.said);
    assert.ok(result.said.includes('DROP USER ``@`%`;'), result.said);
  } finally {
    await root.exec("DROP USER ''@'%'");
  }
  // At an address no socket login comes from, it cannot match: init goes on.
  await root.exec("CREATE USER ''@'192.0.2.1' ACCOUNT LOCK; GRANT SELECT ON anon.* TO ''@'192.0.2.1'");
  try {
    const result = await init('anon2');
    assert.equal(result.code, 0, result.said);
  } finally {
    await root.exec("DROP USER ''@'192.0.2.1'; DROP DATABASE anon");
  }
});

test('M4-6: a PROXY grant on one of Chopmark\'s names is refused before anything changes, named, with the REVOKE PROXY', async () => {
  await root.exec("CREATE USER 'pre'@'localhost' IDENTIFIED BY 'pre-password'; GRANT PROXY ON 'px_writer'@'localhost' TO 'pre'@'localhost'");
  try {
    const from = await logLength();
    const result = await init('px');
    await refusedBeforeAnything(result, 'px', from, []);
    assert.ok(result.said.includes('`pre`@`localhost` may log in as `px_writer`@`localhost` (a PROXY grant)'), result.said);
    assert.ok(result.said.includes('REVOKE PROXY ON `px_writer`@`localhost` FROM `pre`@`localhost`;'), result.said);
  } finally {
    await root.exec("DROP USER 'pre'@'localhost'");
  }
  assert.deepEqual(await root.rows("SELECT User FROM mysql.proxies_priv WHERE Proxied_user = 'px_writer'"), []);
});

test('M4-3: a routine, view, trigger or event whose definer is one of Chopmark\'s names is refused before anything changes, with or without --replace; each is named', async () => {
  await root.exec(`CREATE DATABASE dev; CREATE TABLE dev.x (id INT);
    CREATE DEFINER = 'df_writer'@'localhost' PROCEDURE dev.p() SQL SECURITY DEFINER UPDATE app.t SET v = 'by-p' WHERE id = 1;
    CREATE DEFINER = 'df_writer'@'%' FUNCTION dev.f() RETURNS INT DETERMINISTIC RETURN 1;
    CREATE DEFINER = 'df_writer'@'%' VIEW dev.vw AS SELECT id FROM app.t;
    CREATE DEFINER = 'df_reader'@'localhost' TRIGGER dev.trg BEFORE INSERT ON dev.x FOR EACH ROW SET @a = 1;
    CREATE DEFINER = 'df_writer'@'localhost' EVENT dev.ev ON SCHEDULE EVERY 1 DAY DISABLE DO SELECT 1`);
  try {
    const from = await logLength();
    const result = await init('df');
    await refusedBeforeAnything(result, 'df', from, []);
    for (const [kind, name, definer, drop] of [
      ['procedure', '`dev`.`p`', 'df_writer@localhost', 'DROP PROCEDURE `dev`.`p`;'],
      ['function', '`dev`.`f`', 'df_writer@%', 'DROP FUNCTION `dev`.`f`;'],
      ['view', '`dev`.`vw`', 'df_writer@%', 'DROP VIEW `dev`.`vw`;'],
      ['trigger', '`dev`.`trg`', 'df_reader@localhost', 'DROP TRIGGER `dev`.`trg`;'],
      ['event', '`dev`.`ev`', 'df_writer@localhost', 'DROP EVENT `dev`.`ev`;'],
    ]) {
      assert.ok(result.said.includes(`The ${kind} ${name} has the DEFINER ${definer}, one of Chopmark's account names`), `${kind}: ${result.said}`);
      assert.ok(result.said.includes(drop), `${kind}: ${result.said}`);
    }
    // The auditor's path: the account exists, and --replace would drop it and make it again.
    await root.exec("CREATE USER 'df_writer'@'localhost' IDENTIFIED BY 'df-old'");
    const before = await accounts('df');
    const replaced = await init('df', ['--replace']);
    await refusedBeforeAnything(replaced, 'df', from, before);
    assert.ok(replaced.said.includes('The procedure `dev`.`p` has the DEFINER df_writer@localhost'), replaced.said);
    assert.equal(await loginAs('df_writer', 'df-old'), 'df_writer@localhost', 'the account is not as it was');
  } finally {
    await root.exec("DROP DATABASE dev; DROP USER IF EXISTS 'df_writer'@'localhost'");
  }
});

test('section C: a role granted to one of Chopmark\'s accounts, or named as its default role, is refused before anything changes, also with --replace', async () => {
  await root.exec("CREATE USER 'rl_writer'@'localhost' IDENTIFIED BY 'rl-old'; CREATE ROLE rl_extra; GRANT SELECT ON app.* TO rl_extra; GRANT rl_extra TO 'rl_writer'@'localhost'; SET DEFAULT ROLE rl_extra TO 'rl_writer'@'localhost'");
  try {
    const before = await accounts('rl');
    const from = await logLength();
    const result = await init('rl', ['--replace']);
    await refusedBeforeAnything(result, 'rl', from, before);
    assert.ok(result.said.includes('`rl_writer`@`localhost`, one of Chopmark\'s account names, holds the role `rl_extra`@`%`'), result.said);
    assert.ok(result.said.includes('REVOKE `rl_extra`@`%` FROM `rl_writer`@`localhost`;'), result.said);
    assert.ok(result.said.includes('SET DEFAULT ROLE NONE TO `rl_writer`@`localhost`;'), result.said);
    assert.equal(await loginAs('rl_writer', 'rl-old'), 'rl_writer@localhost');
  } finally {
    await root.exec("DROP USER 'rl_writer'@'localhost'; DROP ROLE rl_extra");
  }
});

test('M4-12: an existing account may be another installation\'s, and init says so; --replace refuses one that holds what init never grants, and leaves it as it was', async () => {
  await root.exec("CREATE USER 'odd_writer'@'localhost' IDENTIFIED BY 'odd-old'; GRANT SELECT ON app.t TO 'odd_writer'@'localhost'; GRANT BACKUP_ADMIN ON *.* TO 'odd_writer'@'localhost'");
  try {
    const before = await accounts('odd');
    const from = await logLength();
    const plain = await init('odd');
    await refusedBeforeAnything(plain, 'odd', from, before);
    assert.match(plain.said, /It may belong to another Chopmark installation on this server/);
    const replaced = await init('odd', ['--replace']);
    await refusedBeforeAnything(replaced, 'odd', from, before);
    assert.ok(replaced.said.includes('The account `odd_writer`@`localhost` holds a grant init never makes: GRANT BACKUP_ADMIN ON *.* TO `odd_writer`@`localhost`'), replaced.said);
    assert.ok(replaced.said.includes('REVOKE BACKUP_ADMIN ON *.* FROM `odd_writer`@`localhost`;'), replaced.said);
    assert.equal(await loginAs('odd_writer', 'odd-old'), 'odd_writer@localhost');
  } finally {
    await root.exec("DROP USER 'odd_writer'@'localhost'");
  }
});

test('section C: init refuses, before anything changes, when its account cannot see and end every session (PROCESS), so it could not check them', async () => {
  await root.exec("CREATE USER 'limited_owner'@'%' IDENTIFIED BY 'lim-owner-password'; GRANT ALL PRIVILEGES ON *.* TO 'limited_owner'@'%' WITH GRANT OPTION; REVOKE PROCESS ON *.* FROM 'limited_owner'@'%'");
  try {
    const from = await logLength('limited_owner');
    const result = await init('lim', [], ownerUrl(my, { user: 'limited_owner', password: 'lim-owner-password' }));
    await refusedBeforeAnything(result, 'lim', from, [], 'limited_owner');
    assert.match(result.said, /limited_owner@% cannot see and end every session, or see every routine, trigger, view and event, on this server \(it lacks PROCESS on \*\.\*\)/);
  } finally {
    await root.exec("DROP USER 'limited_owner'@'%'");
  }
});
