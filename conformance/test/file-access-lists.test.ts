// Rulings R-ACL-1 to R-ACL-4: on macOS a folder can carry an access-control list whose entries
// every file made in it inherits. Chopmark makes its private files with mode 0600, but an inherited
// "allow read" entry lets another user read them all the same, and init said nothing.
//
// Wanted: what Chopmark makes that holds a secret or a record carries no entry, and a temporary
// file has none when its content is there. The list of what Chopmark did not make stays. init says
// in one line that it left inherited entries out. The data directory of an older version, whose
// mode serve and init put right without a word today, gets its entries taken off the same way, with
// a sentence that names it and the command that shows its list.
//
//   ACL-L7-01  init below a folder whose entry is inherited: the data directory, changes,
//              config.json, serve.lock (when there) and .mcp.json carry no entry;
//   ACL-L7-02  (control) the lists of the folder above, the project and a file of the person's are
//              the same before and after;
//   ACL-L7-03  init says it in one line;
//   ACL-L7-04  serve: serve.lock and a change's record, pending and applied, carry no entry;
//   ACL-L7-05  a record's temporary file is never seen with content and an entry;
//   ACL-L7-06  init --replace onto another database: the moved-aside folder, the old configuration in
//              it and the new config.json carry none; config.json.next is never seen with one;
//   ACL-L7-07  a .mcp.json that is there is replaced: no entry, and the person's keys are kept;
//   ACL-L7-08  a data directory an older version made: serve takes the entry off the directory and
//              says so; a new record carries none;
//   ACL-L7-09  the same with init --replace;
//   ACL-L7-10  (control, on every system) nothing is inherited: nothing is said, the modes are as
//              they were.
//
// Round six (rulings R6-ACL-1 and R6-ACL-2), on entries that only deny:
//
//   ACL-R6-01  the project's .gitignore cannot be replaced: no temporary file of it is left behind;
//   ACL-R6-02  a data directory whose entries all deny: init says that it had entries and that it took
//              them off, and not that they can let other users in;
//   ACL-R6-03  an inherited entry that denies: the same of the sentence on what init left out;
//   ACL-R6-04  (control) one entry that denies and one that allows: the sentence still says it;
//   ACL-R6-05  (control) an inherited entry that denies reading stops init after its SQL: init says
//              that the passwords were changed and that init --replace is next.
//
// All but ACL-L7-10 need macOS. The unit tests in src/acl_tests.rs and src/replace.rs look at each
// temporary file at a fixed moment; ACL-L7-05 and -06 look from outside, again and again.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { entriesOf, giveEntry, giveInherited, letNobodyRead, NOT_MACOS, takeAllOff, watched } from './helpers/access-lists.ts';
import { Browser, connectAgent, runCli, startServer, type Agent, type CliResult, type RunningServer } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import { PASSPHRASE, tokenFrom, unwrapped } from './helpers/scenario.ts';

const SCHEMA = "CREATE TABLE t (id integer PRIMARY KEY, v text); INSERT INTO t SELECT g, 'a' FROM generate_series(1, 40) g;";

let cluster: Cluster;
let url: string;
let otherUrl: string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', SCHEMA);
  otherUrl = await createAppDatabase(cluster, 'other', SCHEMA);
});

after(() => cluster?.stop());

interface Ground {
  /** Has the inherited entry, when `inherits`. */
  root: string;
  project: string;
  dir: string;
  client: string;
  prefix: string;
  port: number;
}

/** A project folder below a folder of the case's own; the entry, when wanted, is there before the project. */
async function ground(name: string, inherits: boolean): Promise<Ground> {
  const root = join(cluster.dir, name);
  mkdirSync(root);
  if (inherits) giveInherited(root);
  const project = join(root, 'project');
  mkdirSync(project);
  return { root, project, dir: join(project, '.chopmark'), client: join(project, '.mcp.json'), prefix: `acl_${name}`, port: await freePort() };
}

async function init(g: Ground, database = url, args: string[] = []): Promise<CliResult> {
  const result = await runCli(['init', '--tables', 'public.t', '--role-prefix', g.prefix, '--port', String(g.port), '--client', 'claude', '--apply', ...args], {
    cwd: g.project,
    env: { CHOPMARK_DATABASE_URL: database, CHOPMARK_PASSPHRASE: PASSPHRASE },
  });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  return result;
}

async function withServe(g: Ground, work: (server: RunningServer, agent: Agent) => Promise<void>): Promise<void> {
  const server = await startServer({ cwd: g.project, dir: g.dir, port: g.port });
  const agent = await connectAgent(server.base, tokenFrom(g.project));
  try {
    await work(server, agent);
  } finally {
    await agent.close().catch(() => {});
    await server.stop();
  }
}

const propose = async (agent: Agent, id: number): Promise<string> =>
  (await agent.call('propose', { table: 'public.t', reason: 'Set v.', operations: [{ key: { id: String(id) }, set: { v: 'b' } }] })).change_id;

/** Each of these paths that carries an entry, with the entry. */
const carrying = (g: Ground, paths: string[]): string[] => paths.flatMap((path) => entriesOf(path).map((entry) => `${path.slice(g.root.length + 1)}: ${entry}`));

/** Every line of an output (wrapping undone) that speaks of an access-control list. */
const linesAboutLists = (output: string): string[] => unwrapped(output).split('\n').filter((line) => /access[- ]control|\bACLs?\b|inherited (entry|entries|access)/i.test(line));

/** What is wrong with the sentence about a data directory whose list was put right. */
function repairSaid(where: string, output: string): string[] {
  const text = unwrapped(output);
  const lines = linesAboutLists(output);
  if (lines.length === 0) return [`${where} does not say that the data directory had an entry that let another user read it`];
  const out: string[] = [];
  if (!lines.some((line) => line.includes('.chopmark'))) out.push(`${where} does not name the data directory: ${lines.join(' / ')}`);
  if (!/\bls -[a-zA-Z]*e[a-zA-Z]*\b/.test(text)) out.push(`${where} gives no command that shows the list (ls -le)`);
  return out;
}

/** The data directory of an older version below such a folder: it and all it holds have the entry. */
function asAnOlderVersionLeftIt(g: Ground): void {
  letNobodyRead(g.dir, true);
  letNobodyRead(join(g.dir, 'changes'), true);
  letNobodyRead(join(g.dir, 'config.json'), false);
  assert.equal(carrying(g, [g.dir, join(g.dir, 'changes'), join(g.dir, 'config.json')]).length, 3);
}

test('ACL-L7-01: below a folder whose entry is inherited, nothing private that init makes carries an entry', { skip: NOT_MACOS }, async () => {
  const g = await ground('fresh', true);
  writeFileSync(join(g.project, 'plain'), '');
  assert.equal(entriesOf(join(g.project, 'plain')).length, 1, 'the premise: a file made there inherits the entry');
  await init(g);
  const made = [g.dir, g.client, ...readdirSync(g.dir).filter((name) => name !== '.gitignore').map((name) => join(g.dir, name))];
  assert.ok(made.includes(join(g.dir, 'config.json')) && made.includes(join(g.dir, 'changes')) && existsSync(g.client), made.join(', '));
  assert.deepEqual(carrying(g, made), []);
});

test('ACL-L7-02 (control): the lists of what Chopmark did not make are the same before and after init and serve, entry for entry', { skip: NOT_MACOS }, async () => {
  const g = await ground('others', true);
  const own = join(g.project, 'notes.txt');
  writeFileSync(own, 'mine');
  const lists = () => [g.root, g.project, own].map((path) => entriesOf(path));
  const was = lists();
  assert.deepEqual(was.map((list) => list.length), [1, 1, 1]);
  await init(g);
  await withServe(g, async (_, agent) => {
    await propose(agent, 1);
  });
  assert.deepEqual(lists(), was);
});

test('ACL-L7-03: init says in one line that it left inherited entries out', { skip: NOT_MACOS }, async () => {
  const g = await ground('said', true);
  const { stdout, stderr } = await init(g);
  const lines = linesAboutLists(`${stdout}\n${stderr}`);
  assert.equal(lines.length, 1, `lines about inherited entries: ${JSON.stringify(lines)}`);
  assert.match(lines[0]!, /inherit/i);
  assert.match(lines[0]!, /\b(left|leaves|without|not|removed|took|no)\b/i);
});

test('ACL-L7-04: serve.lock and a change\'s record, pending and applied, carry no entry', { skip: NOT_MACOS }, async () => {
  const g = await ground('serving', true);
  await init(g);
  await withServe(g, async (_, agent) => {
    const id = await propose(agent, 1);
    const record = join(g.dir, 'changes', `${id}.json`);
    const found = carrying(g, [join(g.dir, 'serve.lock'), record]);
    const browser = await Browser.unlocked(g.port, PASSPHRASE);
    assert.equal((await browser.decide(id, 'approve', PASSPHRASE)).status, 303);
    assert.equal((await agent.call('status', { change_id: id })).status, 'applied');
    assert.deepEqual([...found, ...carrying(g, [record])], []);
  });
});

test('ACL-L7-05: a record\'s temporary file is never seen with content and an entry', { skip: NOT_MACOS }, async (t: TestContext) => {
  const g = await ground('temporary', true);
  await init(g);
  await withServe(g, async (_, agent) => {
    const { seen, withEntry } = await watched(join(g.dir, 'changes'), /\.tmp$/, g.root, async () => {
      for (let i = 1; i <= 25; i += 1) await propose(agent, i);
    });
    t.diagnostic(`temporary files with content seen: ${seen}`);
    assert.deepEqual(withEntry, []);
  });
});

test('ACL-L7-06: init --replace onto another database: what it moves aside and what it writes carry no entry, and config.json.next is never seen with one', { skip: NOT_MACOS }, async (t: TestContext) => {
  const g = await ground('moving', true);
  await init(g);
  await withServe(g, async (_, agent) => {
    await propose(agent, 1);
  });
  const { seen, withEntry } = await watched(g.dir, /^(config\.json(\.next|\..*\.tmp)?|moving-aside\.json)$/, g.root, async () => {
    await init(g, otherUrl, ['--replace']);
  });
  t.diagnostic(`files with content seen: ${seen}`);
  const aside = readdirSync(g.dir).filter((name) => name.startsWith('moved-aside-'));
  assert.equal(aside.length, 1, aside.join(', '));
  const folder = join(g.dir, aside[0]!);
  const records = readdirSync(join(folder, 'changes')).map((name) => join(folder, 'changes', name));
  assert.equal(records.length, 1);
  const paths = [folder, join(folder, 'config.json'), join(folder, 'changes'), ...records, join(g.dir, 'config.json')];
  assert.deepEqual([...carrying(g, paths), ...withEntry.map((x) => `while it ran: ${x}`)], []);
});

test('ACL-L7-07: a .mcp.json that is there already is replaced: the new one carries no entry and keeps the person\'s other servers', { skip: NOT_MACOS }, async () => {
  const g = await ground('client', true);
  writeFileSync(g.client, JSON.stringify({ mcpServers: { mine: { command: 'mine' } } }));
  assert.equal(entriesOf(g.client).length, 1);
  await init(g);
  const servers = JSON.parse(readFileSync(g.client, 'utf8')).mcpServers;
  assert.deepEqual(Object.keys(servers).sort(), ['chopmark', 'mine']);
  assert.deepEqual(carrying(g, [g.client]), [], 'the file holds the agent\'s token');
});

// serve sets the data directory's mode back to 0700 when it starts, whoever made it (ensure_data_dir).
// Ruling R-ACL-3 gives an entry the same treatment. The directory then lets no one else through, so
// the files in it that still carry an older entry cannot be reached either.
test('ACL-L7-08: a data directory of an older version, with the entry: serve takes it off the directory and says so, and a new record carries none', { skip: NOT_MACOS }, async () => {
  const g = await ground('older', false);
  await init(g);
  asAnOlderVersionLeftIt(g);
  await withServe(g, async (server, agent) => {
    const id = await propose(agent, 1);
    assert.deepEqual([...carrying(g, [g.dir, join(g.dir, 'changes', `${id}.json`)]), ...repairSaid('serve', server.output())], []);
  });
});

test('ACL-L7-09: the same with init --replace: the directory and the new config.json carry none, and init says what it found', { skip: NOT_MACOS }, async () => {
  const g = await ground('olderinit', false);
  await init(g);
  asAnOlderVersionLeftIt(g);
  const { stdout, stderr } = await init(g, url, ['--replace']);
  assert.deepEqual([...carrying(g, [g.dir, join(g.dir, 'config.json')]), ...repairSaid('init', `${stdout}\n${stderr}`)], []);
});

test('ACL-L7-10 (control): where nothing is inherited, init and serve say nothing about lists, and the modes are 0700 and 0600', async () => {
  const g = await ground('control', false);
  const { stdout, stderr } = await init(g);
  await withServe(g, async (server, agent) => {
    const id = await propose(agent, 1);
    const record = join(g.dir, 'changes', `${id}.json`);
    const mode = (path: string) => (statSync(path).mode & 0o7777).toString(8);
    assert.deepEqual([g.dir, join(g.dir, 'changes')].map(mode), ['700', '700']);
    assert.deepEqual([join(g.dir, 'config.json'), join(g.dir, 'serve.lock'), g.client, record].map(mode), ['600', '600', '600', '600']);
    assert.deepEqual(carrying(g, [g.dir, join(g.dir, 'changes'), join(g.dir, 'config.json'), g.client, record]), []);
    assert.deepEqual(linesAboutLists([stdout, stderr, server.output()].join('\n')), []);
  });
});

// ---- round six: entries that only deny ------------------------------------------------------

const INHERITED = 'file_inherit,directory_inherit';
/** Says that an entry can let another user in. */
const LETS_IN = /\blets?\b[^.]*\b(other|another)\b[^.]*\busers?\b/i;

test('ACL-R6-01: when the project\'s .gitignore cannot be replaced, no temporary file of it is left behind, and it is as it was', { skip: NOT_MACOS }, async () => {
  const g = await ground('ignorestays', false);
  // A folder that git takes for a repository, so init adds to its .gitignore.
  mkdirSync(join(g.project, '.git', 'objects'), { recursive: true });
  mkdirSync(join(g.project, '.git', 'refs'));
  writeFileSync(join(g.project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const ignore = join(g.project, '.gitignore');
  writeFileSync(ignore, 'mine\n');
  giveEntry(ignore, 'everyone deny delete');
  const was = entriesOf(ignore);
  try {
    await init(g);
    assert.equal(readFileSync(ignore, 'utf8'), 'mine\n', 'the premise: it could not be replaced');
    assert.deepEqual(entriesOf(ignore), was);
    assert.deepEqual(readdirSync(g.project).filter((name) => name.startsWith('.gitignore.')), []);
  } finally {
    takeAllOff(g.root);
  }
});

test('ACL-R6-02: a data directory whose entries all deny: init says that Chopmark took them off, and not that they can let other users in', { skip: NOT_MACOS }, async () => {
  const g = await ground('denies', false);
  mkdirSync(g.dir, { mode: 0o700 });
  giveEntry(g.dir, 'everyone deny delete');
  try {
    const { stdout, stderr } = await init(g);
    const text = unwrapped(`${stdout}\n${stderr}`);
    const said = /The data directory [^;]*access-control list entries[^;]*/.exec(text)?.[0] ?? '';
    assert.match(said, /\b(took them off|removed them|took off|removed)\b/, `what init says: ${linesAboutLists(text).join(' / ')}`);
    assert.doesNotMatch(said, LETS_IN);
    assert.deepEqual(entriesOf(g.dir), []);
  } finally {
    takeAllOff(g.root);
  }
});

test('ACL-R6-03: below a folder whose inherited entry only denies, init does not say that it can let other users read', { skip: NOT_MACOS }, async () => {
  const g = await ground('deniesbelow', false);
  giveEntry(g.project, `everyone deny writesecurity,${INHERITED}`);
  try {
    const { stdout, stderr } = await init(g);
    const lines = linesAboutLists(`${stdout}\n${stderr}`);
    assert.equal(lines.length, 1, `lines about inherited entries: ${JSON.stringify(lines)}`);
    assert.match(lines[0]!, /What is made here inherits access-control list entries/);
    assert.doesNotMatch(lines[0]!.slice(lines[0]!.indexOf('What is made here')), LETS_IN);
  } finally {
    takeAllOff(g.root);
  }
});

test('ACL-R6-04 (control): a data directory with an entry that denies and one that allows: init still says that they can let other users in', { skip: NOT_MACOS }, async () => {
  const g = await ground('both', false);
  mkdirSync(g.dir, { mode: 0o700 });
  letNobodyRead(g.dir, true);
  giveEntry(g.dir, 'everyone deny delete');
  try {
    const { stdout, stderr } = await init(g);
    assert.match(linesAboutLists(`${stdout}\n${stderr}`).join('\n'), LETS_IN);
    assert.deepEqual(entriesOf(g.dir), []);
  } finally {
    takeAllOff(g.root);
  }
});

test('ACL-R6-05 (control): an inherited entry that denies reading stops init after its SQL, and init says that the passwords were changed and what to run', { skip: NOT_MACOS }, async () => {
  const g = await ground('unreadable', false);
  giveEntry(g.project, `everyone deny read,list,readattr,readextattr,${INHERITED},only_inherit`);
  try {
    const result = await runCli(['init', '--tables', 'public.t', '--role-prefix', g.prefix, '--port', String(g.port), '--client', 'claude', '--apply'], {
      cwd: g.project,
      env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE },
    });
    assert.notEqual(result.code, 0, result.stdout);
    const said = unwrapped(result.stderr);
    assert.match(said, /The roles' passwords were already changed in the database/);
    assert.match(said, /run init --replace again/);
  } finally {
    takeAllOff(g.root);
  }
});
