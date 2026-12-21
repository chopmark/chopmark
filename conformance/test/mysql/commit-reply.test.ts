// Twin of ../commit-reply.test.ts on MySQL (engines plan 8.2 (a); plan 6.2 row 31), with
// MY-REC-04. Once COMMIT has been sent, the outcome is "applied" only on a plain OK packet
// whose status says no transaction is open; "not applied" only when nothing can have
// committed; "unknown" in every other case, an ERR packet included.
//
// The proxy lets the server commit and then changes what Chopmark receives in reply to
// COMMIT: an ERR packet instead of the OK (MY-REC-04), an OK whose status says a transaction
// is still open, two packets (the OK and another), a reply cut short, garbage, a packet MySQL
// never sends in reply to COMMIT. In every such case the server did commit, so the status must
// come from recovery reading the marker, never "not applied" from the reply.
//
// Ruling R12 of the owner's decisions (21 December 2026; audit M7): on MySQL a marker row is not
// proof once the reply to COMMIT could not be trusted, since another account can copy its seal and
// can make COMMIT fail at will. So each such change ends "cannot decide", never "applied"; before
// R12 these cases expected "applied", learned from recovery. Where the plain OK reached Chopmark
// first (the two `either` cases), "applied" from the commit reply is right, as before.
//
// Bugs these catch: an ERR packet taken as a refusal ("not applied") although MySQL can
// report an error after a commit is durable; a reply judged from its first byte only; a
// second packet after the OK ignored; an OK that says a transaction is open taken as a
// commit; a partial or garbled reply taken as either answer; a write applied twice when
// recovery or a retry runs (the binary log shows one committed write).
//
// Assumptions: A2, A15, A16, A32 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { markers } from './helpers/inspect.ts';
import { MYSQLBINLOG } from './helpers/mysql-server.ts';
import { packets, SERVER_STATUS_IN_TRANS, withStatus, type FaultOptions, type ReplyFault } from './helpers/proxy.ts';
import { noWitnessProblems, untilCannotDecide } from './helpers/no-witness.ts';
import { PASSPHRASE, startMysqlScenario, statuses, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE notes (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL) ENGINE=InnoDB;
INSERT INTO notes (id, label) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 14) SELECT i, CONCAT('label ', i) FROM n;
`;

let s: MysqlScenario;

before(async () => {
  s = await startMysqlScenario({
    schema: SCHEMA,
    tables: ['app.notes'],
    viaProxy: true,
    serveEnv: { CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' },
  });
});

after(async () => {
  await s?.stop();
});

async function label(id: number): Promise<string> {
  return (await s.db.value(`SELECT label FROM app.notes WHERE id = ${id}`))!;
}

/** How many committed transactions updated the row, and whether the one that did also inserted the change's marker. */
async function writes(id: number, changeId: string): Promise<{ writes: number; withMarker: boolean }> {
  await s.db.exec('FLUSH BINARY LOGS');
  const files = readdirSync(s.mysql.dataDir)
    .filter((n) => /^binlog\.\d{6}$/.test(n))
    .sort()
    .map((n) => join(s.mysql.dataDir, n));
  assert.ok(files.length > 0, 'the server keeps a binary log');
  const out = spawnSync(MYSQLBINLOG, ['--no-defaults', '-v', '--base64-output=DECODE-ROWS', ...files], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  assert.equal(out.status, 0, out.stderr);
  // Each committed transaction is the text between BEGIN and COMMIT.
  const transactions = out.stdout.split('\nBEGIN\n').slice(1).map((t) => t.split('\nCOMMIT')[0]!);
  const writing = transactions.filter((t) => new RegExp(`### UPDATE \`app\`\\.\`notes\`\\n### WHERE\\n###   @1=${id}\\n`).test(t));
  const withMarker = writing.length === 1 && writing[0]!.includes(`### INSERT INTO \`chopmark\`.\`applied\`\n### SET\n###   @1='${changeId}'\n`);
  return { writes: writing.length, withMarker };
}

/**
 * `either`: the extra packet is written after the OK in a separate write, so the client may have
 * read the OK and finished before it arrives (dispute D12, the coordinator's ruling): then the
 * plain OK says applied at once, which is true. Either history is accepted; the invariants
 * (applied, one marker, one write, the reviewed value) are not relaxed.
 */
const CASES: { name: string; fault: ReplyFault; options: () => FaultOptions; either?: boolean }[] = [
  {
    name: 'MY-REC-04: an ERR packet instead of the OK (the server committed; MySQL can report an error after a commit is durable)',
    fault: 'replace-reply',
    options: () => ({ payloads: [packets.err(1180, 'HY000', 'Got error 1 - Operation not permitted during COMMIT (injected)')] }),
  },
  {
    name: 'an OK packet whose status says a transaction is still open',
    fault: 'mutate-reply',
    options: () => ({ mutate: (p) => withStatus(p, (status) => status | SERVER_STATUS_IN_TRANS) }),
  },
  {
    name: 'two packets: the OK, then another OK, written separately',
    fault: 'inject-after',
    options: () => ({ payloads: [packets.ok()] }),
    either: true,
  },
  {
    name: 'two packets: the OK, then an ERR, written separately',
    fault: 'inject-after',
    options: () => ({ payloads: [packets.err(1105, 'HY000', 'injected after the commit completed')] }),
    either: true,
  },
  {
    name: 'two packets in one write: the OK, then another OK',
    fault: 'inject-after',
    options: () => ({ payloads: [packets.ok()], together: true }),
  },
  {
    name: 'two packets in one write: the OK, then an ERR',
    fault: 'inject-after',
    options: () => ({ payloads: [packets.err(1105, 'HY000', 'injected after the commit completed')], together: true }),
  },
  {
    name: 'a reply cut short in its header: 3 bytes, then the connection closes',
    fault: 'truncate-reply',
    options: () => ({ bytes: 3 }),
  },
  {
    name: 'a reply cut short in its payload: the header and 2 bytes of the OK, then the connection closes',
    fault: 'truncate-reply',
    options: () => ({ bytes: 6 }),
  },
  {
    name: 'garbage: a packet that is no reply MySQL sends',
    fault: 'replace-reply',
    options: () => ({ payloads: [packets.garbage()] }),
  },
  {
    name: 'a packet that starts 0xFE (an end-of-rows marker, never the reply to COMMIT)',
    fault: 'replace-reply',
    options: () => ({ payloads: [Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00])] }),
  },
];

let row = 0;
for (const c of CASES) {
  const said = c.either
    ? 'the server committed, so the change is applied from the plain OK, or else "cannot decide" (R12), and written once'
    : 'the server committed, so the status is unknown until recovery reads the marker, then "cannot decide" (R12), never applied';
  test(`commit reply: ${c.name}; ${said}`, async () => {
    row++;
    const id = row;
    const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(id) }, set: { label: `changed ${id}` } }] });
    const fired = s.proxy!.arm('COMMIT', c.fault, c.options());
    assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
    await fired;
    // The server committed: the row and the marker are there, whatever Chopmark read.
    assert.equal(await label(id), `changed ${id}`);
    assert.equal((await markers(s.db, proposal.change_id)).length, 1);
    const watched = await untilCannotDecide(s, proposal.change_id, 30_000);
    const status = watched.last;
    const history = statuses(status);
    if (c.either && status.status === 'applied') {
      // The plain OK reached Chopmark before the extra packet: applied from the commit reply, and nothing else.
      assert.deepEqual([history, status.receipt.execution.learned_from], [['pending', 'approved', 'applied'], 'commit reply'], status.status_reason);
    } else {
      assert.deepEqual(await noWitnessProblems(s, proposal.change_id, watched, { table: 'app.notes', keys: [`["${id}"]`] }), [], `history ${history.join(' > ')}`);
    }
    assert.equal(await label(id), `changed ${id}`);
    assert.equal((await markers(s.db, proposal.change_id)).length, 1);
    assert.deepEqual(await writes(id, proposal.change_id), { writes: 1, withMarker: true });
  });
}

test('commit reply: after the faults, a change applies with the plain reply and is learned from it', async () => {
  row++;
  const id = row;
  const proposal = await s.agent.call('propose', { table: 'app.notes', reason: 'Relabel a note.', operations: [{ key: { id: String(id) }, set: { label: `changed ${id}` } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'applied', status.status_reason);
  assert.deepEqual(statuses(status), ['pending', 'approved', 'applied']);
  assert.equal(status.receipt.execution.learned_from, 'commit reply');
  assert.deepEqual(await writes(id, proposal.change_id), { writes: 1, withMarker: true });
});
