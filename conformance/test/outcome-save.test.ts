// Design section 15.1, finding 10: if Chopmark commits a change and then cannot
// save the outcome to its data directory, the record must not stay "approved"
// for as long as the server runs. The outcome is kept and saved again, and
// recovery also looks at approved records no apply is working on.
//
// From outside: the test's proxy pauses COMMIT (the attempt is already saved),
// the test makes the changes folder read-only, lets COMMIT through, and gives
// the folder back only after the person's request has been answered.

import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, body text NOT NULL);
INSERT INTO notes VALUES (1, 'before');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.notes'], viaProxy: true, serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' } });
});

after(async () => {
  chmodSync(join(s.dataDir, 'changes'), 0o700);
  await s?.stop();
});

test('finding 10: the outcome is saved once the data directory can be written again, without a restart', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Fix the note.', operations: [{ key: { id: '1' }, set: { body: 'after' } }] });
  const changes = join(s.dataDir, 'changes');
  const paused = s.proxy!.arm('COMMIT', 'pause');
  const approval = s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  await paused;
  chmodSync(changes, 0o500);
  s.proxy!.release('forward');
  let response;
  try {
    response = await approval;
  } finally {
    // The folder stays read-only until the person's request has been answered.
    chmodSync(changes, 0o700);
  }
  assert.equal(response.status, 500, response.text);
  // Committed in the database, once.
  assert.deepEqual(await rowsAsText(s.db, 'notes'), [{ id: '1', body: 'after' }]);
  const status = await waitFor('the outcome to be saved', async () => {
    const st = await s.agent.call('status', { change_id: proposal.change_id });
    return st.status === 'approved' ? undefined : st;
  }, 15_000);
  assert.equal(status.status, 'applied');
  assert.deepEqual(status.history.map((h: { status: string }) => h.status), ['pending', 'approved', 'applied']);
  assert.equal(status.receipt.execution.learned_from, 'commit reply');
  assert.equal(Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [proposal.change_id])).rows[0].n), 1);
  // And the person was told plainly what happened.
  assert.match(response.text, /could not record/i);
});
