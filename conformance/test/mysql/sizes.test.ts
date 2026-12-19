// Twin of ../sizes.test.ts on MySQL (engines plan 8.2 (a): "none, beyond fixtures").
// Design section 15.1, finding 9: a huge reply from the database must not make Chopmark hold it
// all. Two ways to provoke one, from outside:
//   - an agent's query whose error is about a 20 MB value. MySQL bounds its own error messages
//     (MYSQL_ERRMSG_SIZE, 512 bytes), so here the reply must simply come back short, whole,
//     with MySQL's words, and the next read must work;
//   - a preview whose row is far over the image size limit: a 30 MB LONGTEXT.
// How much Chopmark read is measured by a byte-counting relay that takes the fault proxy's place
// at its socket, directly in front of Chopmark, and reads from the server only as fast as
// Chopmark reads from it (back-pressure): what it hands over is what Chopmark read, plus the
// socket's buffers. (Behind the proxy, which reads without back-pressure, it counted what the
// server pushed; dispute D14.) Chopmark must stop reading a too-large preview at the header of
// the packet that carries it, not take it in.
//
// Bugs these catch: a preview that reads a whole 30 MB row before checking the image limit; a
// read error that loses MySQL's message; a connection left unusable after a refused read.
//
// Assumptions: A2, A30 (ASSUMPTIONS.md); A-A10 (fragment of group A).

import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { refusedBeforeAnyConnection } from './helpers/narrow.ts';
import { startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE blobs (id INT PRIMARY KEY, body LONGTEXT) ENGINE=InnoDB;
INSERT INTO blobs VALUES (1, REPEAT('y', 30000000)), (2, 'small');
`;

/** A Unix-socket relay that counts the bytes it hands to the client side (writes completed). */
class CountingRelay {
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  delivered = 0;
  readonly path: string;
  private readonly target: string;
  constructor(path: string, target: string) {
    this.path = path;
    this.target = target;
  }

  async start(): Promise<void> {
    if (existsSync(this.path)) unlinkSync(this.path);
    this.server = createServer((client) => {
      const upstream = connect(this.target);
      for (const sock of [client, upstream]) {
        this.sockets.add(sock);
        sock.on('error', () => {});
        sock.on('close', () => this.sockets.delete(sock));
      }
      client.on('data', (d: Buffer) => upstream.write(d));
      upstream.on('data', (d: Buffer) => {
        // Counted once the kernel took it for Chopmark's side.
        const flowing = client.write(d, (error) => {
          if (!error) this.delivered += d.length;
        });
        // Back-pressure: read nothing more from the server until Chopmark has taken this.
        if (!flowing) {
          upstream.pause();
          client.once('drain', () => upstream.resume());
        }
      });
      client.on('close', () => upstream.destroy());
      upstream.on('close', () => client.destroy());
    });
    await new Promise<void>((resolveListen) => this.server!.listen(this.path, () => resolveListen()));
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) sock.destroy();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
    if (existsSync(this.path)) unlinkSync(this.path);
  }
}

let s: MysqlScenario;
let relay: CountingRelay;

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: ['app.blobs'], viaProxy: true, serveEnv: { CHOPMARK_LIMIT_MAX_IMAGE_BYTES: '100000' } });
  // The relay takes the proxy's socket: Chopmark's connections (init recorded that path) go
  // relay -> server from here on, with nothing in between that reads ahead.
  const path = s.proxy!.path;
  await s.proxy!.stop();
  relay = new CountingRelay(path, s.mysql.socket);
  await relay.start();
});

after(async () => {
  await relay?.stop();
  await s?.stop();
});

// Sixth round (ruling R3-1, the narrow read): the agent can no longer make a 20 MB value (no
// function, no CAST) nor a server error about one (the narrow read only compares stored values
// with literals of at most 1,000 characters). The property cannot arise through read any more;
// the case now asserts that the read that made it is refused before any connection (positive
// anchor in the reader's general log), with a short reply, and that the next read works.
// Fails when: the read that built a 20 MB value reaches the server, or its refusal is long, or the next read fails.
test('finding 9 (MySQL): the read that built a 20 MB value is refused before any connection, the reply is short, and the next read works', async (t) => {
  const started = relay.delivered;
  const text = await refusedBeforeAnyConnection(
    s,
    "SELECT CAST(CONCAT('[', REPLACE(CONVERT(CAST('' AS BINARY(20000000)) USING utf8mb4), CHAR(0), 'x')) AS JSON) AS j FROM blobs",
    (token) => `SELECT id FROM blobs WHERE id = 2 AND body = '${token}'`,
  );
  t.diagnostic(`refusal length: ${text.length} characters`);
  assert.ok(text.length < 2000, `the refusal is ${text.length} characters long`);
  // The same agent can read again at once.
  assert.deepEqual((await s.agent.call('read', { sql: 'SELECT id FROM blobs WHERE id = 2' })).rows, [['2']]);
  assert.ok(relay.delivered > started, 'the relay saw the replies');
});

test('finding 9: a preview over the image size limit is refused while the rows arrive; Chopmark stops reading the 30 MB row', async (t) => {
  assert.equal(await s.db.value('SELECT LENGTH(body) FROM app.blobs WHERE id = 1'), '30000000');
  const started = relay.delivered;
  const refusal = await s.agent.refusal('propose', { table: 'app.blobs', reason: 'Shorten the big one.', operations: [{ key: { id: '1' }, set: { body: 'short' } }] });
  const read = relay.delivered - started;
  t.diagnostic(`bytes delivered to Chopmark during the refused preview: ${read}`);
  assert.match(refusal, /more than the limit of 100000/);
  assert.ok(read > 0, 'the preview reached the server through the relay');
  // The row comes as one packet chain of 16 MiB physical packets; Chopmark refuses at the first
  // header. 2 MiB leaves room for the socket's buffers and the replies before the row.
  assert.ok(read < 2 * 1024 * 1024, `Chopmark took ${read} bytes of the 30 MB row before refusing`);
  // A small change still works.
  const ok = await s.agent.call('propose', { table: 'app.blobs', reason: 'Edit the small one.', operations: [{ key: { id: '2' }, set: { body: 'tiny' } }] });
  assert.equal(ok.status, 'pending');
  assert.equal(await s.db.value('SELECT LENGTH(body) FROM app.blobs WHERE id = 1'), '30000000', 'nothing was written');
});
