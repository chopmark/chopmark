// Twin of ../outcome-save.test.ts on MySQL (engines plan 8.2 (a): "what differs: none").
// Design section 15.1, finding 10: if Chopmark commits a change and then cannot save the
// outcome to its data directory, the record must not stay "approved" for as long as the
// server runs. The outcome is kept and saved again, and recovery also looks at approved records
// no apply is working on.
//
// From outside: the MySQL fault proxy pauses COMMIT (the attempt is already saved), the test
// makes the changes folder read-only, lets COMMIT through, and gives the folder back only after
// the person's request has been answered.
//
// Bugs these catch: an outcome lost when the data directory cannot be written; a record left
// "approved" for good; a second write when the outcome is finally saved; a status learned from
// anything but the commit reply.
//
// Assumptions: A2, A11, A15, A32 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { waitFor } from '../helpers/chopmark.ts';
import { markers, openTransactions, rowsAsText } from './helpers/inspect.ts';
import { PASSPHRASE, startMysqlScenario, WRITER, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, body VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes VALUES (1, 'before');
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.notes'], viaProxy: true, serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300' } });
});

after(async () => {
  if (s) chmodSync(join(s.dataDir, 'changes'), 0o700);
  await s?.stop();
});

test('finding 10: the outcome is saved once the data directory can be written again, without a restart', async () => {
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Fix the note.', operations: [{ key: { id: '1' }, set: { body: 'after' } }] });
  const changes = join(s.dataDir, 'changes');
  const paused = s.proxy!.arm('COMMIT', 'pause');
  const approval = s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
  assert.match(await paused, /pausing COMMIT/);
  // While COMMIT is held, the apply's transaction is open on the server and nothing is committed.
  assert.equal((await openTransactions(s.db, WRITER)).length, 1);
  assert.deepEqual(await rowsAsText(s.db, 'app.notes'), [{ id: '1', body: 'before' }]);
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
  assert.deepEqual(await rowsAsText(s.db, 'app.notes'), [{ id: '1', body: 'after' }]);
  const status = await waitFor(
    'the outcome to be saved',
    async () => {
      const st = await s.agent.call('status', { change_id: proposal.change_id });
      return st.status === 'approved' ? undefined : st;
    },
    15_000,
  );
  assert.equal(status.status, 'applied');
  assert.deepEqual(status.history.map((h: { status: string }) => h.status), ['pending', 'approved', 'applied']);
  assert.equal(status.receipt.execution.learned_from, 'commit reply');
  const marker = await markers(s.db, proposal.change_id);
  assert.equal(marker.length, 1);
  assert.equal(status.receipt.execution.transaction_time, marker[0]!.applied_at);
  assert.deepEqual(await openTransactions(s.db, WRITER), []);
  // And the person was told plainly what happened.
  assert.match(response.text, /could not record/i);
});
