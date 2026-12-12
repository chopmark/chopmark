// Design section 18, finding 4: once COMMIT has been sent, the outcome is
// "applied" only on a complete success reply, "not applied" only on a complete,
// well-formed rejection of the commit by the server, and "unknown" in every
// other case, including any error Chopmark raises itself while reading.
//
// The proxy lets the server commit and then changes what Chopmark receives:
// a server message between the commit's CommandComplete and the ReadyForQuery
// (an oversized parameter message, too many parameter messages, an error, a
// data row), a reply cut short, a garbled reply. In every such case the server
// did commit, so the final status must come from recovery reading the marker:
// "applied", learned from recovery, never "not applied" from the error.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { waitFor } from './helpers/chopmark.ts';
import { frames, type FaultOptions, type ReplyFault } from './helpers/proxy.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id integer PRIMARY KEY, label text NOT NULL);
INSERT INTO notes SELECT g, 'label ' || g FROM generate_series(1, 12) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.notes'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
});

after(async () => {
  await s?.stop();
});

async function label(id: number): Promise<string> {
  return (await rowsAsText(s.db, 'notes')).find((r) => r.id === String(id))!.label!;
}

async function markers(changeId: string): Promise<number> {
  return Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [changeId])).rows[0].n);
}

/** Many distinct parameter messages, more than the 64 Chopmark keeps. */
function manyParameters(): Buffer[] {
  return Array.from({ length: 70 }, (_, i) => frames.parameterStatus(`injected_${i}`, 'x'));
}

const CASES: { name: string; fault: ReplyFault; options: () => FaultOptions }[] = [
  {
    name: 'a parameter message of 5 KiB between the commit\'s CommandComplete and the ReadyForQuery (the review\'s reproduction)',
    fault: 'inject-after',
    options: () => ({ frames: [frames.parameterStatus('injected_setting', 'x'.repeat(5 * 1024))] }),
  },
  {
    name: 'parameter messages for 70 different names between the CommandComplete and the ReadyForQuery',
    fault: 'inject-after',
    options: () => ({ frames: manyParameters() }),
  },
  {
    name: 'a well-formed error between the commit\'s CommandComplete and the ReadyForQuery',
    fault: 'inject-after',
    options: () => ({ frames: [frames.error('ERROR', 'XX000', 'injected after the commit completed')] }),
  },
  {
    name: 'a data row between the CommandComplete and the ReadyForQuery (a reply that is not the plain one)',
    fault: 'inject-after',
    options: () => ({ frames: [frames.dataRow(['injected'])] }),
  },
  {
    name: 'a reply cut short: the CommandComplete, then 3 bytes of the ReadyForQuery, then the connection closes',
    fault: 'truncate-after',
    options: () => ({ bytes: 3 }),
  },
  {
    name: 'a garbled reply: the CommandComplete replaced by a message of a type Postgres never sends',
    fault: 'replace-complete',
    options: () => ({ frames: [frames.unknown()] }),
  },
  {
    name: 'a garbled reply: the ReadyForQuery after COMMIT says a transaction is still open',
    fault: 'replace-ready',
    options: () => ({ frames: [frames.readyForQuery('T')] }),
  },
];

let row = 0;
for (const c of CASES) {
  test(`commit reply: ${c.name}; the server committed, so the status is unknown until recovery reads the marker, then applied`, async () => {
    row++;
    const id = row;
    const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(id) }, set: { label: `changed ${id}` } }] });
    const fired = s.proxy!.arm('COMMIT', c.fault, c.options());
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    await fired;
    // The server committed: the row and the marker are there, whatever Chopmark read.
    assert.equal(await label(id), `changed ${id}`);
    assert.equal(await markers(proposal.change_id), 1);
    const status = await waitFor('a final status', async () => {
      const st = await s.agent.call('status', { change_id: proposal.change_id });
      return st.status === 'unknown' || st.status === 'approved' ? undefined : st;
    });
    const history = status.history.map((h: { status: string }) => h.status);
    assert.equal(status.status, 'applied', `final ${status.status}: ${status.status_reason}; history ${history.join(' > ')}`);
    assert.deepEqual(history, ['pending', 'approved', 'unknown', 'applied'], status.status_reason);
    assert.equal(status.receipt.execution.learned_from, 'recovery');
  });
}

test('commit reply: after the faults, a change applies with the plain reply and is learned from it', async () => {
  row++;
  const id = row;
  const proposal = await s.agent.call('propose', { table: 'public.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(id) }, set: { label: `changed ${id}` } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(status.receipt.execution.learned_from, 'commit reply');
});
