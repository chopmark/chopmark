// init's first contact with a MySQL socket. When the address had no socket-peer-uid, init took the
// expected user id from whatever process listens at the path, said nothing, and then sent the
// owner's login there: a scramble, and the password in clear when the listener asks for it.
//
// Wanted: init says who serves the socket when it is init's own user; asks before it sends
// anything when it is another; and with --replace refuses a user other than the recorded one.
// "No login bytes" means that the listener gets nothing after its own greeting.
//
// The second round adds, after an independent review: a recorded user id never takes the place of
// the question, since a configuration can come with a repository; and the question is asked on the
// terminal itself, of a person who has seen it.
//
// MY-L4-01 to MY-L4-10 are listed in TESTCASES.md, "The third audit's leads 4 and 6", MY-L4-11 to
// MY-L4-17 in its second round. The cases with a listener of another user need `sudo -n`
// (helpers/other-user.ts) and skip without it.

import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, waitFor, type CliResult } from '../helpers/chopmark.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { scratchDir, startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { otherUser, settled, startInTerminal, withOtherUsersFake } from './helpers/other-user.ts';
import { APP_OWNER, createAppDatabase, freePort, ownerUrl, PASSPHRASE, readConfig, runInit, unwrapped, urlParameter, writeConfig } from './helpers/scenario.ts';

const PASSWORD = 'dummy-owner-password';
const SCHEMA = 'CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;';
const OWN = process.getuid!();
const OTHER = otherUser();
const skip = typeof OTHER === 'string' ? OTHER : false;
const other = typeof OTHER === 'string' ? { name: '', uid: -1 } : OTHER;

let work: string;
let server: Promise<{ mysql: MysqlServer; project: string; dir: string; first: CliResult }> | null = null;

before(() => {
  work = scratchDir();
});

after(async () => {
  await server?.then(
    (s) => s.mysql.stop(),
    () => {},
  );
  rmSync(work, { recursive: true, force: true });
});

/** A real server and a first init over its socket, with no socket-peer-uid; made once. */
function real() {
  server ??= (async () => {
    const mysql = await startMysql();
    try {
      await createAppDatabase(mysql, SCHEMA);
      const project = join(mysql.dir, 'project');
      mkdirSync(project);
      const first = await runInit(project, { tables: ['app.t'], url: ownerUrl(mysql), port: await freePort() });
      return { mysql, project, dir: join(project, '.chopmark'), first };
    } catch (error) {
      await mysql.stop();
      throw error;
    }
  })();
  return server;
}

function address(socketPath: string, uid?: number): string {
  return `mysql://${APP_OWNER}:${PASSWORD}@localhost/app?socket=${encodeURIComponent(socketPath)}${uid === undefined ? '' : `&socket-peer-uid=${uid}`}`;
}

const initArgs = (dir: string, ...extra: string[]) => ['init', '--dir', dir, '--tables', 'app.t', '--apply', ...extra];
const initEnv = (url: string) => ({ CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE });

function init(url: string, dir: string, options: { extra?: string[]; input?: string; noTerminal?: boolean } = {}): Promise<CliResult> {
  return runCli(initArgs(dir, ...(options.extra ?? [])), { cwd: work, env: initEnv(url), input: options.input, noTerminal: options.noTerminal, timeoutMs: 60_000 });
}

/** A fake MySQL on a socket that this process, so init's own user, serves. */
async function withOwnFake(name: string, run: (fake: FakeMysql, socketPath: string) => Promise<void>): Promise<void> {
  const socketPath = join(work, `${name}.sock`);
  const fake = new FakeMysql('full-auth', { socketPath });
  await fake.start();
  try {
    await run(fake, socketPath);
  } finally {
    await fake.stop();
  }
}

async function noLoginBytes(fake: FakeMysql, label: string): Promise<void> {
  await settled(fake);
  assert.deepEqual(fake.clearPasswords, [], `${label}: the listener got the owner's password: ${fake.events.join(' | ')}`);
  assert.deepEqual(fake.afterConnect(), [], `${label}: the listener got login bytes: ${fake.events.join(' | ')}`);
}

/** The text names the user and the uid together; paths are left out, as one may hold the user's name. */
function namesUser(text: string, name: string, uid: number, label: string): void {
  const said = unwrapped(text).replace(/\S*\/\S*/g, ' ');
  const word = (w: string) => `(?<![\\w-])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`;
  assert.match(said, new RegExp(`${word(name)}.{0,60}${word(String(uid))}|${word(String(uid))}.{0,60}${word(name)}`), `${label}: the user ${name} (${uid}) is not named:\n${text}`);
}

test('MY-L4-01: a socket served by init\'s own user, no socket-peer-uid: init goes on to the login and says which user serves the socket', async () => {
  await withOwnFake('own', async (fake, socketPath) => {
    const result = await init(address(socketPath), join(work, 'own'));
    await settled(fake);
    assert.equal(fake.responses.length, 1, `init did not go on to the login: ${fake.events.join(' | ')}\n${result.stderr}`);
    namesUser(result.stdout + result.stderr, userInfo().username, OWN, 'init');
  });
});

test('MY-L4-02: the same with a real server: init sets Chopmark up, records the uid, and says which user serves the socket', async () => {
  const { dir, first } = await real();
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  for (const field of ['readerUrl', 'writerUrl']) assert.equal(urlParameter(readConfig(dir)[field], 'socket-peer-uid'), String(OWN));
  namesUser(first.stdout, userInfo().username, OWN, 'init');
});

test('MY-L4-03: a socket served by another user, and no terminal: init sends no login bytes, exits non-zero, and says to add socket-peer-uid', { skip }, async () => {
  // An answer that waits in a pipe is not a person's: there is no terminal to ask in.
  for (const [n, input] of [undefined, 'yes\napply\n'].entries()) {
    await withOtherUsersFake('full-auth', async (fake, socketPath) => {
      const label = input === undefined ? 'no input' : 'yes in a pipe';
      const result = await init(address(socketPath), join(work, `no-terminal-${n}`), { input, noTerminal: true });
      await noLoginBytes(fake, label);
      assert.notEqual(result.code, 0, `${label}: ${result.stdout}\n${result.stderr}`);
      const said = unwrapped(result.stdout + result.stderr);
      assert.ok(said.includes(socketPath), `${label}: the socket is not named: ${said}`);
      namesUser(result.stdout + result.stderr, other.name, other.uid, label);
      assert.ok(unwrapped(result.stderr).includes(`socket-peer-uid=${other.uid}`), `${label}: the way on is not named: ${result.stderr}`);
    });
  }
});

/** Waits for init's question about the socket's user, and checks that nothing was sent before the answer. */
async function atTheQuestion(run: ReturnType<typeof startInTerminal>, fake: FakeMysql, socketPath: string): Promise<void> {
  await waitFor('init to ask, to send something, or to end', async () => (run.ended() || fake.afterConnect().length > 0 || new RegExp(`\\b${other.uid}\\b`).test(run.shown()) ? true : undefined));
  // Time for the rest of the question, and for a login that does not wait for the answer.
  await new Promise((r) => setTimeout(r, 700));
  assert.deepEqual(fake.afterConnect(), [], `init sent login bytes before it was answered: ${fake.events.join(' | ')}\n${run.shown()}`);
  assert.ok(!run.ended(), `init ended without asking: ${run.shown()}`);
  assert.ok(run.shown().includes(socketPath), `the question does not show the socket: ${run.shown()}`);
  namesUser(run.shown(), other.name, other.uid, 'the question');
}

/** The word the question asks for ("Type <word> to ..."), or yes. */
const agreement = (run: ReturnType<typeof startInTerminal>): string => /\bType "?(\w+)"? to\b/.exec(run.shown())?.[1] ?? 'yes';

test('MY-L4-04: a socket served by another user, in a terminal: init asks first, and sends nothing when the operator declines', { skip }, async () => {
  for (const [n, answer] of ['no', ''].entries()) {
    await withOtherUsersFake('full-auth', async (fake, socketPath) => {
      const run = startInTerminal(initArgs(join(work, `declined-${n}`)), { cwd: work, env: initEnv(address(socketPath)) });
      await atTheQuestion(run, fake, socketPath);
      run.type(answer);
      const result = await run.finish();
      const label = `answer ${JSON.stringify(answer)}`;
      await noLoginBytes(fake, label);
      assert.notEqual(result.code, 0, `${label}: ${result.stdout}`);
      assert.ok(run.shown().includes(`socket-peer-uid=${other.uid}`), `${label}: the way on is not named: ${run.shown()}`);
    });
  }
});

test('MY-L4-05: a socket served by another user, in a terminal: init goes on to the login once the operator confirms', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const run = startInTerminal(initArgs(join(work, 'confirmed')), { cwd: work, env: initEnv(address(socketPath)) });
    await atTheQuestion(run, fake, socketPath);
    run.type(agreement(run));
    await run.finish();
    await settled(fake);
    assert.deepEqual(fake.clearPasswords, [PASSWORD], `init did not go on: ${fake.events.join(' | ')}\n${run.shown()}`);
  });
});

/** A copy of the real installation's data directory, set up over `socketPath` with `uid` recorded. */
async function recorded(name: string, socketPath: string, uid: number): Promise<string> {
  const { dir, first } = await real();
  assert.equal(first.code, 0, `${first.stdout}\n${first.stderr}`);
  const copy = join(work, name);
  cpSync(dir, copy, { recursive: true });
  const config = readConfig(copy);
  for (const field of ['readerUrl', 'writerUrl']) {
    const url = new URL(config[field]);
    assert.equal(url.searchParams.get('socket-peer-uid'), String(OWN), 'init recorded the uid');
    url.searchParams.set('socket', socketPath);
    url.searchParams.set('socket-peer-uid', String(uid));
    config[field] = url.toString();
  }
  writeConfig(copy, config);
  return copy;
}

test('MY-L4-06: init --replace, no socket-peer-uid in the address, and the socket\'s user is not the recorded one: refused, and no login bytes are sent', async () => {
  await withOwnFake('other-recorded', async (fake, socketPath) => {
    const dir = await recorded('other-recorded', socketPath, OWN + 1);
    const was = readFileSync(join(dir, 'config.json'), 'utf8');
    const result = await init(address(socketPath), dir, { extra: ['--replace'], input: 'yes\napply\n' });
    await noLoginBytes(fake, 'init --replace');
    assert.notEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
    // Refused for this reason: the user that was recorded is named.
    assert.match(unwrapped(result.stderr), new RegExp(`\\b${OWN + 1}\\b`), result.stderr);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), was);
  });
});

test('MY-L4-07 (control): init --replace with an explicit socket-peer-uid goes on, whatever uid was recorded', async () => {
  await withOwnFake('explicit', async (fake, socketPath) => {
    const dir = await recorded('explicit', socketPath, OWN + 1);
    await init(address(socketPath, OWN), dir, { extra: ['--replace'] });
    await settled(fake);
    assert.deepEqual(fake.clearPasswords, [PASSWORD], fake.events.join(' | '));
  });
});

test('MY-L4-08 (control): init --replace on a real server, no socket-peer-uid, where the recorded uid is the socket\'s user', async () => {
  const { mysql, project, dir } = await real();
  const result = await runInit(project, { tables: ['app.t'], url: ownerUrl(mysql), port: await freePort(), args: ['--replace'] });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(urlParameter(readConfig(dir).readerUrl, 'socket-peer-uid'), String(OWN));
});

test('MY-L4-09 (control): an address with the right socket-peer-uid sets Chopmark up', async () => {
  const { mysql, project, dir } = await real();
  const result = await runInit(project, { tables: ['app.t'], url: `${ownerUrl(mysql)}&socket-peer-uid=${OWN}`, port: await freePort(), args: ['--replace'] });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(urlParameter(readConfig(dir).writerUrl, 'socket-peer-uid'), String(OWN));
});

test('MY-L4-10 (control): an address with a wrong socket-peer-uid is refused, naming both uids, and no login bytes are sent', async () => {
  await withOwnFake('wrong', async (fake, socketPath) => {
    const result = await init(address(socketPath, OWN + 1), join(work, 'wrong'), { input: 'yes\napply\n' });
    await noLoginBytes(fake, 'init');
    assert.equal(result.code, 1, `${result.stdout}\n${result.stderr}`);
    const said = unwrapped(result.stderr);
    for (const uid of [OWN, OWN + 1]) assert.match(said, new RegExp(`\\b${uid}\\b`), said);
  });
});

// ---- second round -------------------------------------------------------------------------

/** A data directory whose configuration records `uid`, as a cloned repository can hold one. */
function planted(name: string, uid: number): string {
  const dir = join(work, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ readerUrl: `mysql://r:p@localhost/app?socket=%2Fany&socket-peer-uid=${uid}` }));
  return dir;
}

/** The text says that the user is the one this data directory's configuration records. */
const RECORDED = /\brecorded\b/;

test('MY-L4-11: init --replace, no terminal, and the configuration records the other user who serves the socket: refused all the same, with no login bytes', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const dir = planted('recorded-no-terminal', other.uid);
    const was = readFileSync(join(dir, 'config.json'), 'utf8');
    const result = await init(address(socketPath), dir, { extra: ['--replace'], input: 'yes\napply\n', noTerminal: true });
    await noLoginBytes(fake, 'init --replace');
    assert.notEqual(result.code, 0, `${result.stdout}\n${result.stderr}`);
    namesUser(result.stdout + result.stderr, other.name, other.uid, 'init --replace');
    const said = unwrapped(result.stderr);
    assert.ok(said.includes(`socket-peer-uid=${other.uid}`), `the way on is not named: ${said}`);
    assert.match(said, RECORDED);
    assert.equal(readFileSync(join(dir, 'config.json'), 'utf8'), was);
  });
});

test('MY-L4-12: the same in a terminal: init asks before it sends anything and says that the user is the recorded one; "no" sends nothing, a yes goes on', { skip }, async () => {
  for (const confirm of [false, true]) {
    await withOtherUsersFake('full-auth', async (fake, socketPath) => {
      const dir = planted(`recorded-terminal-${confirm}`, other.uid);
      const run = startInTerminal(initArgs(dir, '--replace'), { cwd: work, env: initEnv(address(socketPath)) });
      await atTheQuestion(run, fake, socketPath);
      assert.match(run.shown(), RECORDED);
      run.type(confirm ? agreement(run) : 'no');
      const result = await run.finish();
      if (confirm) {
        await settled(fake);
        assert.deepEqual(fake.clearPasswords, [PASSWORD], `init did not go on: ${run.shown()}`);
      } else {
        await noLoginBytes(fake, 'the answer no');
        assert.notEqual(result.code, 0, run.shown());
      }
    });
  }
});

test('MY-L4-13: a "yes" typed before the question is shown is not an answer: init still asks, and sends nothing when the answer is then "no"', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const run = startInTerminal(initArgs(join(work, 'typed-ahead')), { cwd: work, env: initEnv(address(socketPath)), terminal: { typedAhead: 'yes\nyes\n' } });
    await atTheQuestion(run, fake, socketPath);
    run.type('no');
    const result = await run.finish();
    await noLoginBytes(fake, 'typed ahead');
    assert.notEqual(result.code, 0, run.shown());
  });
});

test('MY-L4-14: a "no" typed before the question is shown is not an answer either: a yes after the question goes on', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const run = startInTerminal(initArgs(join(work, 'typed-ahead-no')), { cwd: work, env: initEnv(address(socketPath)), terminal: { typedAhead: 'no\n' } });
    await atTheQuestion(run, fake, socketPath);
    run.type(agreement(run));
    await run.finish();
    await settled(fake);
    assert.deepEqual(fake.clearPasswords, [PASSWORD], `init did not go on: ${run.shown()}`);
  });
});

test('MY-L4-15: with standard output in a file, the question is shown on the terminal and not in the file, and is answered there', { skip }, async () => {
  for (const confirm of [false, true]) {
    await withOtherUsersFake('full-auth', async (fake, socketPath) => {
      const file = join(work, `redirected-${confirm}.txt`);
      const run = startInTerminal(initArgs(join(work, `redirected-${confirm}`)), { cwd: work, env: initEnv(address(socketPath)), terminal: { outputTo: file } });
      // Without the question on the terminal, the wait below would only time out: then it is in the file.
      await waitFor('init to ask, somewhere', async () => (run.ended() || run.shown().includes(String(other.uid)) || (existsSync(file) && readFileSync(file, 'utf8').includes(String(other.uid))) ? true : undefined));
      await new Promise((r) => setTimeout(r, 300));
      const inFile = unwrapped(readFileSync(file, 'utf8'));
      if (!run.shown().includes(String(other.uid))) run.type('no');
      assert.ok(!inFile.includes(String(other.uid)), `the question is in the file: ${inFile}\non the terminal: ${run.shown()}`);
      await atTheQuestion(run, fake, socketPath);
      run.type(confirm ? agreement(run) : 'no');
      await run.finish();
      await settled(fake);
      assert.deepEqual(fake.clearPasswords, confirm ? [PASSWORD] : [], run.shown());
    });
  }
});

test('MY-L4-16: a terminal as standard input that is not the controlling terminal counts as none: init refuses, whatever is typed there', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const run = startInTerminal(initArgs(join(work, 'not-controlling')), { cwd: work, env: initEnv(address(socketPath)), terminal: { controlling: false } });
    await waitFor('init to name the user, or to end', async () => (run.ended() || run.shown().includes(String(other.uid)) ? true : undefined));
    await new Promise((r) => setTimeout(r, 700));
    if (!run.ended()) run.type('yes');
    const result = await run.finish();
    await noLoginBytes(fake, 'no controlling terminal');
    assert.notEqual(result.code, 0, run.shown());
    assert.ok(run.shown().includes(`socket-peer-uid=${other.uid}`), `the way on is not named: ${run.shown()}`);
  });
});

test('MY-L4-17 (control): a "yes" that waits in a pipe is no answer, also when the person\'s terminal is there', { skip }, async () => {
  await withOtherUsersFake('full-auth', async (fake, socketPath) => {
    const run = startInTerminal(initArgs(join(work, 'piped')), { cwd: work, env: initEnv(address(socketPath)), terminal: { piped: 'yes\napply\n' } });
    await waitFor('init to name the user, or to end', async () => (run.ended() || run.shown().includes(String(other.uid)) ? true : undefined));
    await new Promise((r) => setTimeout(r, 700));
    // Asked on the terminal, or refused: the ruling's "asks on the terminal itself" gives the first.
    if (!run.ended()) run.type('no');
    const result = await run.finish();
    await noLoginBytes(fake, 'yes in a pipe');
    assert.notEqual(result.code, 0, run.shown());
  });
});
