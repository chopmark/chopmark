// Ruling R8-LIST-1: a list that looks at the record files again never waits on one, or reads one, that is
// not a plain file. Round seven made the Inbox and History look at the file of each change they show. A
// named pipe in a record's place then held the Inbox, History and every other change's page for as long
// as nothing wrote to it, and a link was followed, and what it leads to read again at every load.
//
//   LISTS-R8-01  a named pipe in place of a waiting change's record: the Inbox and the page of another
//                change answer, also when the change is the first, which the Inbox opens beside its list;
//   LISTS-R8-02  one in place of a decided change's record: the same for History;
//   LISTS-R8-03  a link to a named pipe: not followed;
//   LISTS-R8-04  a link to a large file: nothing the file holds is shown, so it was not read;
//   LISTS-R8-05  (control) a folder, a socket, and a file that is no record: the lists answer, and still
//                name the change;
//   LISTS-R8-06  (control) with such entries there, an edit of another change is still marked.
//   LISTS-R8-07  serve started with a named pipe, or a link to one, in place of a record: it starts, and
//                lists the other changes. Added with the fix.
//
// That a record which does not parse is read once and not at every load is in src/store.rs, where the reads
// can be seen. The code is the same for both engines.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, openSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { sleep, startServer } from './helpers/chopmark.ts';
import { edit, listItem, marked, propose, readRecord, recordFile, type Ground } from './helpers/edited-record.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

let s: Scenario;
let g: Ground;
let next = 1;

before(async () => {
  s = await startScenario({ schema: "CREATE TABLE plain (id integer PRIMARY KEY, v text, w text); INSERT INTO plain SELECT g, 'a', 'x' FROM generate_series(1, 99) g;", tables: ['public.plain'] });
  g = { agent: s.agent, browser: s.browser, dataDir: s.dataDir, named: (table) => `public.${table}`, rows: async () => '' };
});

after(async () => {
  await s?.stop();
});

const waiting = (): Promise<string> => propose(g, next++);

async function rejected(): Promise<string> {
  const id = await waiting();
  await s.browser.decide(id, 'reject', PASSPHRASE);
  return id;
}

const load = async (path: string): Promise<string> => (await s.browser.get(s.browser.path(path))).text;

/** What is wrong with a page that must answer 200 within three seconds. */
async function answers(path: string): Promise<string[]> {
  const asked = s.browser.get(s.browser.path(path)).then((r) => (r.status === 200 ? [] : [`${path} answers ${r.status}`]), (error: Error) => [`${path} fails: ${error.message}`]);
  return Promise.race([asked, sleep(3000).then(() => [`${path} does not answer`])]);
}

/** Lets go of every reader that waits on a named pipe, for as long as new ones come, then removes it. */
async function release(pipe: string): Promise<void> {
  for (let quiet = 0; quiet < 5; ) {
    try {
      closeSync(openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK));
      quiet = 0;
    } catch {
      quiet += 1;
    }
    await sleep(50);
  }
  rmSync(pipe);
}

/** Runs `work` with something else in place of a record, then puts the record back and lets readers go. */
async function inPlace(id: string, put: (path: string) => void, work: () => Promise<void>, pipe?: string): Promise<void> {
  const path = recordFile(s.dataDir, id);
  const kept = join(s.projectDir, `${id}.kept`);
  const odd = join(s.projectDir, `${id}.odd`);
  renameSync(path, kept);
  try {
    put(path);
    await work();
  } finally {
    try {
      renameSync(path, odd);
    } catch {}
    renameSync(kept, path);
    if (pipe) await release(pipe === path ? odd : pipe);
    rmSync(odd, { recursive: true, force: true });
  }
}

const mkfifo = (path: string): void => void execFileSync('mkfifo', [path]);

test('LISTS-R8-01: with a named pipe in place of a waiting change\'s record the Inbox and the page of another change answer', async () => {
  const problems: string[] = [];
  for (const first of [false, true]) {
    const pair = [await waiting(), await waiting()];
    const [other, id] = first ? pair : [...pair].reverse();
    await load('/');
    await inPlace(id!, mkfifo, async () => {
      for (const path of ['/', `/changes/${other}`]) problems.push(...(await answers(path)).map((p) => `${first ? 'the first change' : 'another change'}: ${p}`));
    }, recordFile(s.dataDir, id!));
    assert.deepEqual(await answers('/'), [], 'and with the record back');
  }
  assert.deepEqual(problems, []);
});

test('LISTS-R8-02: with a named pipe in place of a decided change\'s record History and the page of another change answer', async () => {
  const problems: string[] = [];
  for (const first of [false, true]) {
    const pair = [await rejected(), await rejected()];
    const [other, id] = first ? pair : [...pair].reverse();
    await load('/history');
    await inPlace(id!, mkfifo, async () => {
      for (const path of ['/history', `/changes/${other}`]) problems.push(...(await answers(path)).map((p) => `${first ? 'the first change' : 'another change'}: ${p}`));
    }, recordFile(s.dataDir, id!));
    assert.deepEqual(await answers('/history'), [], 'and with the record back');
  }
  assert.deepEqual(problems, []);
});

test('LISTS-R8-03: a link in place of a record is not followed: one to a named pipe holds neither list', async () => {
  const problems: string[] = [];
  for (const [id, list] of [[await waiting(), '/'], [await rejected(), '/history']] as const) {
    const pipe = join(s.projectDir, `${id}.pipe`);
    mkfifo(pipe);
    await inPlace(id, (path) => symlinkSync(pipe, path), async () => void problems.push(...(await answers(list))), pipe);
  }
  assert.deepEqual(problems, []);
});

test('LISTS-R8-04: a link to a large file in place of a record: the file is not read', async () => {
  const id = await waiting();
  await waiting();
  await load('/');
  // A record that would put a chip in the Inbox, if it were read.
  const large = join(s.projectDir, 'large');
  const record = readRecord(s.dataDir, id);
  record.acceptUnseenEffects = true;
  writeFileSync(large, JSON.stringify(record) + ' '.repeat(100 * 1024 * 1024));
  const chip = async (): Promise<boolean> => /earlier rules/.test(listItem(await load('/'), id));
  assert.equal(await chip(), false);
  try {
    await inPlace(id, (path) => symlinkSync(large, path), async () => assert.equal(await chip(), false, 'the Inbox shows what the file the link leads to holds'));
  } finally {
    rmSync(large);
  }
  edit(s.dataDir, id, (r) => void (r.acceptUnseenEffects = true));
  assert.equal(await chip(), true, 'the premise: in the record itself it is shown');
});

test('LISTS-R8-05 (control): with a folder, a socket or a file that is no record in place of a record, both lists answer and still name the change', async () => {
  const problems: string[] = [];
  const socket = createServer();
  const short = join('/tmp', `cm-${process.pid}.sock`);
  await new Promise<void>((done) => socket.listen(short, done));
  try {
    for (const [what, put] of [
      ['a folder', (path) => mkdirSync(path)],
      ['a socket', (path) => renameSync(short, path)],
      ['no record', (path) => writeFileSync(path, '{ not a record', { mode: 0o600 })],
    ] as [string, (path: string) => void][]) {
      for (const list of what === 'a socket' ? ['/history'] : ['/', '/history']) {
        const id = list === '/' ? await waiting() : await rejected();
        await inPlace(id, put, async () => {
          for (let i = 0; i < 2; i += 1) problems.push(...(await answers(list)).map((p) => `${what}: ${p}`));
          if (!listItem(await load(list), id)) problems.push(`${what}: ${list} does not name the change`);
        });
      }
    }
  } finally {
    socket.close();
    rmSync(short, { force: true });
  }
  assert.deepEqual(problems, []);
});

test('LISTS-R8-06 (control): with a folder in place of one record, an edit of another is still marked in both lists', async () => {
  for (const [list, make] of [['/', waiting], ['/history', rejected]] as const) {
    const ids = [await make(), await make(), await make()];
    await load(list);
    await inPlace(ids[0]!, (path) => mkdirSync(path), async () => {
      edit(s.dataDir, ids[1]!, (r) => void (r.reason = 'Another reason.'));
      const html = await load(list);
      assert.deepEqual(ids.slice(1).map((id) => marked(listItem(html, id))), [true, false], list);
    });
  }
});

test('LISTS-R8-07: serve starts with a named pipe, or a link to one, in place of a record, and lists the other changes', async () => {
  const other = await waiting();
  const id = await waiting();
  const pipe = join(s.projectDir, 'start.pipe');
  for (const linked of [false, true]) {
    await s.server.stop();
    if (linked) mkfifo(pipe);
    await inPlace(id, linked ? (path) => symlinkSync(pipe, path) : mkfifo, async () => {
      s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
      await s.browser.unlock(PASSPHRASE);
      assert.ok(listItem(await load('/'), other), 'the Inbox lists the other change');
      await s.server.stop();
    }, linked ? pipe : recordFile(s.dataDir, id));
    s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
    await s.browser.unlock(PASSPHRASE);
    assert.ok(listItem(await load('/'), id), 'and with the record back, this one too');
  }
});
