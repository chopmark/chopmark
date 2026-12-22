// Twin of ../flood.test.ts on MySQL (engines plan 8.2 (a): "none, beyond fixtures").
// Design section 15.1, finding 13: an agent can flood Chopmark with proposals and with database
// work. Pending changes are limited in number and in bytes, and the database work done for the
// agent at one time is limited; past a limit the agent is told why, plainly, and nothing is kept.
//
// The slow reads: SLEEP is refused by the read's courtesy check on MySQL (plan 6.6), so the
// test makes reads wait instead. It holds a WRITE table lock on the table the reads name; each
// read that reaches the server waits for that table's metadata lock, visibly, in PROCESSLIST,
// until the test lets go. So exactly the reads that hold a slot are on the server, and the rest
// must already have been refused.
//
// Bugs these catch: pending changes or bytes past their limits kept; a refused proposal that
// leaves a record; more reads on the server at once than maxConcurrentDatabaseWork; a refused
// read that still reaches the server; a slot not given back when a read ends.
//
// Assumptions: A16, A34 (ASSUMPTIONS.md); A-A7 (fragment of group A).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connectAgent, sleep, waitFor, type Agent } from '../helpers/chopmark.ts';
import { sessionsOf } from './helpers/inspect.ts';
import { changeFiles, PASSPHRASE, READER, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, body TEXT NOT NULL) ENGINE=InnoDB;
INSERT INTO notes (id, body) WITH RECURSIVE g(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM g WHERE i < 10) SELECT i, CONCAT('note ', i) FROM g;
INSERT INTO notes VALUES (100, REPEAT('b', 25000));
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.notes'],
    serveEnv: {
      CHOPMARK_LIMIT_MAX_PENDING_CHANGES: '3',
      CHOPMARK_LIMIT_MAX_PENDING_BYTES: '40000',
      CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '2',
      // The reads below wait on a table lock the test holds; neither limit may end them first.
      CHOPMARK_LIMIT_READ_TIMEOUT_MS: '30000',
      CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '30000',
    },
  });
});

after(async () => {
  await s?.stop();
});

const propose = (id: number, body: string) =>
  s.agent.raw('propose', { table: 'app.notes', reason: 'Edit a note.', operations: [{ key: { id: String(id) }, set: { body } }] });

const pendingIds = () => changeFiles(s.dataDir).filter((c) => c.status === 'pending').map((c) => c.id as string);

test('finding 13: pending changes are limited in bytes; past the limit a proposal is refused and nothing is kept', async () => {
  const first = await propose(100, 'short');
  assert.equal(first.isError, false, first.text);
  const files = changeFiles(s.dataDir).length;
  const second = await propose(100, 'shorter');
  assert.equal(second.isError, true, 'a second large proposal was kept');
  assert.match(second.text, /bytes/);
  assert.match(second.text, /waiting for review/);
  assert.equal(changeFiles(s.dataDir).length, files, 'the refused proposal left no record');
  // A person decides the waiting one; then there is room again.
  assert.equal((await s.browser.decide(JSON.parse(first.text).change_id, 'reject', PASSPHRASE)).status, 303);
});

test('finding 13: pending changes are limited in number; past the limit a proposal is refused, and deciding one makes room', async () => {
  for (const i of [1, 2, 3]) {
    const ok = await propose(i, `edit ${i}`);
    assert.equal(ok.isError, false, ok.text);
  }
  assert.equal(pendingIds().length, 3);
  const refused = await propose(4, 'edit 4');
  assert.equal(refused.isError, true, `a fourth pending change was kept (${pendingIds().length} pending)`);
  assert.match(refused.text, /3 changes are waiting for review/);
  assert.equal(pendingIds().length, 3);
  assert.equal((await s.browser.decide(pendingIds()[0]!, 'reject', PASSPHRASE)).status, 303);
  const after = await propose(4, 'edit 4');
  assert.equal(after.isError, false, after.text);
});

test('finding 13: database work for the agent is limited: of six slow reads sent at once, at most two run, the rest are refused at once', async () => {
  const agents: Agent[] = [];
  for (let i = 0; i < 6; i++) agents.push(await connectAgent(s.server.base, s.token));
  assert.equal(agents.length, 6);
  const holder = await s.mysql.root();
  /** The reader's statements on the server now. */
  // (Not Chopmark's own process-list reads, which watch for a killed read's thread.)
  const running = async () => (await sessionsOf(s.db, READER)).filter((p) => p.command === 'Query' && !/PROCESSLIST/i.test(p.info ?? ''));
  let most = 0;
  let watching = true;
  const watch = (async () => {
    while (watching) {
      most = Math.max(most, (await running()).length);
      await sleep(20);
    }
  })();
  try {
    await holder.exec('LOCK TABLES app.notes WRITE');
    const settled: { isError: boolean; text: string }[] = [];
    const reads = agents.map((a) =>
      a.raw('read', { sql: 'SELECT id FROM app.notes WHERE id = 1' }).then((r) => {
        settled.push(r);
        return r;
      }),
    );
    // Four are refused at once; two wait on the server for the table the test holds.
    await waitFor('four reads to be refused', async () => settled.length === 4, 15_000);
    await waitFor('two reads to wait on the table lock', async () => (await running()).length === 2, 15_000);
    const waiting = await running();
    assert.deepEqual(
      waiting.map((p) => p.state),
      ['Waiting for table metadata lock', 'Waiting for table metadata lock'],
    );
    assert.equal(settled.length, 4, 'nothing else came back while two reads waited');
    for (const r of settled) {
      assert.equal(r.isError, true, r.text);
      assert.match(r.text, /already doing 2 things in the database/);
    }
    await holder.exec('UNLOCK TABLES');
    const results = await Promise.all(reads);
    const answered = results.filter((r) => !r.isError);
    assert.equal(answered.length, 2, JSON.stringify(results.map((r) => r.text.slice(0, 80))));
    for (const r of answered) assert.deepEqual(JSON.parse(r.text).rows, [['1']]);
    assert.equal(results.filter((r) => r.isError).length, 4);
  } finally {
    watching = false;
    await watch;
    await holder.exec('UNLOCK TABLES').catch(() => {});
    await holder.end();
    for (const a of agents) await a.close();
  }
  assert.equal(most, 2, `${most} reads ran in the database at once`);
  // Once they finish, reads work again, and none is left on the server. (Sixth round: the check
  // read was `SELECT 1 AS one`, which the narrow read refuses before any connection.)
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT id FROM app.notes WHERE id = 2' })).rows, [['2']]);
  await waitFor('no read left on the server', async () => (await running()).length === 0, 5_000);
});
