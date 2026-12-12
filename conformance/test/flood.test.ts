// Design section 15.1, finding 13: an agent can flood Chopmark with proposals
// and with database work. Pending changes are limited in number and in bytes,
// and the database work done for the agent at one time is limited; past a
// limit the agent is told why, plainly, and nothing is kept.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { connectAgent, sleep, type Agent } from './helpers/chopmark.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes SELECT g, 'note ' || g FROM generate_series(1, 10) g;
INSERT INTO notes VALUES (100, repeat('b', 25000));
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.notes'],
    serveEnv: { CHOPMARK_LIMIT_MAX_PENDING_CHANGES: '3', CHOPMARK_LIMIT_MAX_PENDING_BYTES: '40000', CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK: '2' },
  });
});

after(async () => {
  await s?.stop();
});

const propose = (id: number, body: string) =>
  s.agent.raw('propose', { table: 'public.notes', reason: 'Edit a note.', operations: [{ key: { id: String(id) }, set: { body } }] });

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
  for (let i = 1; i <= 3; i++) {
    const ok = await propose(i, `edit ${i}`);
    assert.equal(ok.isError, false, ok.text);
  }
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
  let most = 0;
  let watching = true;
  const watch = (async () => {
    while (watching) {
      const r = await s.db.query("SELECT count(*)::text AS n FROM pg_stat_activity WHERE application_name = 'chopmark read'");
      most = Math.max(most, Number(r.rows[0].n));
      await sleep(20);
    }
  })();
  try {
    const results = await Promise.all(agents.map((a) => a.raw('read', { sql: 'SELECT pg_sleep(1.5)' })));
    const refused = results.filter((r) => r.isError);
    assert.ok(most <= 2, `${most} reads ran in the database at once`);
    assert.ok(refused.length >= 4, `only ${refused.length} of six were refused: ${JSON.stringify(results.map((r) => r.text.slice(0, 80)))}`);
    for (const r of refused) assert.match(r.text, /already doing 2 things in the database/);
  } finally {
    watching = false;
    await watch;
    for (const a of agents) await a.close();
  }
  // Once they finish, reads work again.
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT 1' })).rows, [['1']]);
});
