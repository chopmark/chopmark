// `chopmark demo` and what is around it: variables that point at a real database or a real data
// directory (R-DEMO-2, the most important rule of the command), a project in the current folder,
// programs a project puts on PATH (R-DEMO-13), and temporary folders with a long path, a space in
// it, or inherited access-control list entries (R-DEMO-3). Cases DEMO-21 to DEMO-26.
//
// The canaries: a Postgres of this file that logs every connection, a listener that counts them,
// and folders whose listing, sizes, times and inodes are compared before and after.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { giveInherited, entriesOf, NOT_MACOS } from './helpers/access-lists.ts';
import { startCluster } from './helpers/cluster.ts';
import { clusterOf, dataDirOf, environmentOf, flat, NO_TERMINAL, onlyFolder, postmaster, processesOf, real, serveOf, snapshot, startDemo, usual, walk, withGround, type Screen } from './helpers/demo.ts';
import { freePort } from './helpers/ports.ts';

const skip = NO_TERMINAL;

/** A screen without what differs from one demo to the next. */
function alike(s: Screen): string {
  return s.text.replaceAll(s.folder, '<folder>').replaceAll(real(s.folder), '<folder>').replaceAll(s.passphrase, '<passphrase>').replaceAll(s.id, '<id>').replaceAll(String(s.port), '<port>');
}

test('DEMO-21: with every CHOPMARK_ and PG variable pointing at a canary, the demo runs as without them; no connection reaches the canaries, no file of theirs is touched, and no process of the demo has a canary\'s value', { skip }, async () => {
  const cluster = await startCluster({ settings: ['log_connections=on'] });
  let reached = 0;
  const listener = createServer((socket) => {
    reached += 1;
    socket.destroy();
  });
  try {
    await new Promise<void>((resolveListen) => listener.listen(0, '127.0.0.1', resolveListen));
    const listening = (listener.address() as AddressInfo).port;
    await withGround(async (g) => {
      // What the demo shows without them.
      const plain = await startDemo(g);
      await plain.run.signal('SIGTERM');
      await plain.run.finish();

      const canary = join(g.root, 'canary');
      const pgdata = join(canary, 'pgdata');
      const chopmark = join(canary, 'chopmark');
      for (const folder of [canary, pgdata, chopmark, join(chopmark, 'changes')]) mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(pgdata, 'PG_VERSION'), '16\n');
      writeFileSync(join(pgdata, 'postgresql.conf'), 'port = 1\n');
      writeFileSync(join(chopmark, 'config.json'), '{"version": 1}\n', { mode: 0o600 });
      const owner = new URL(cluster.ownerUrl());
      const [user, password] = [decodeURIComponent(owner.username), decodeURIComponent(owner.password)];
      writeFileSync(join(canary, 'service.conf'), `[canary]\nhost=127.0.0.1\nport=${cluster.port}\nuser=${user}\npassword=${password}\ndbname=postgres\n`);
      writeFileSync(join(canary, 'pgpass'), `*:*:*:*:${password}\n`, { mode: 0o600 });
      writeFileSync(join(canary, 'token'), 'canary-token-canary-token-canary-token-1234\n', { mode: 0o600 });
      const hostile: Record<string, string> = {
        CHOPMARK_DATABASE_URL: cluster.ownerUrl(),
        CHOPMARK_DIR: chopmark,
        CHOPMARK_AGENT_TOKEN: 'canary-token-canary-token-canary-token-1234',
        CHOPMARK_AGENT_TOKEN_FILE: join(canary, 'token'),
        CHOPMARK_PASSPHRASE: 'the canary passphrase',
        CHOPMARK_PORT: String(listening),
        CHOPMARK_MCP_URL: `http://127.0.0.1:${listening}/mcp`,
        CHOPMARK_LIMIT_MAX_ROWS: 'canary',
        PGHOST: '127.0.0.1',
        PGHOSTADDR: '127.0.0.1',
        PGPORT: String(cluster.port),
        PGDATA: pgdata,
        PGUSER: user,
        PGPASSWORD: password,
        PGDATABASE: 'postgres',
        PGSERVICE: 'canary',
        PGSERVICEFILE: join(canary, 'service.conf'),
        PGPASSFILE: join(canary, 'pgpass'),
        PGOPTIONS: '-c default_transaction_read_only=on',
        PGSSLMODE: 'verify-full',
        PGCTLTIMEOUT: '0',
      };
      const connections = () => readFileSync(cluster.logFile, 'utf8').split('\n').filter((l) => l.includes('connection received')).length;
      const before = { files: snapshot(canary), connections: connections() };

      const { run, screen } = await startDemo(g, undefined, { env: hostile });
      // What each process of the demo was given; the demo's own environment is what the test set.
      const pid = await run.pid();
      const children = processesOf(pid, g.root).filter((p) => p.pid !== pid);
      assert.ok(children.some((p) => p.pid === postmaster(screen.folder).pid) && children.some((p) => p.pid === serveOf(screen.folder).pid), 'Postgres and serve are among the processes looked at');
      for (const child of children) {
        const given = environmentOf(child.pid).split(/\s/);
        // A process that ended since has none; Postgres and serve are still there.
        if ([postmaster(screen.folder).pid, serveOf(screen.folder).pid].includes(child.pid)) assert.ok(given.some((word) => /^[A-Z_]+=/.test(word)), `the environment of ${child.command} cannot be read here`);
        for (const [name, value] of Object.entries(hostile)) assert.ok(!given.includes(`${name}=${value.split(' ')[0]}`), `${child.command} was given ${name}`);
      }
      assert.equal(alike(screen), alike(plain.screen), 'the screen is the one shown without the variables');
      assert.ok(!run.shown().includes(canary), 'the screen names the canary folder');
      await run.signal('SIGTERM');
      assert.deepEqual(await run.finish(), { code: 0, signal: null });

      assert.equal(snapshot(canary), before.files, 'the canary folder was touched');
      assert.equal(connections(), before.connections, 'the canary Postgres was reached');
      assert.equal(reached, 0, 'the canary listener was reached');
      // It still runs, and it does log a connection.
      await (await cluster.connect()).end();
      assert.ok(connections() > before.connections, 'the canary Postgres logs no connection, so this case proves nothing');
    });
  } finally {
    await new Promise((resolveClose) => listener.close(resolveClose));
    cluster.stop();
  }
});

test('DEMO-22: in a git repository that has a .chopmark, a .gitignore and a .mcp.json, nothing changes or appears', { skip }, async () => {
  await withGround(async (g) => {
    const project = join(g.root, 'project');
    mkdirSync(join(project, '.chopmark', 'changes'), { recursive: true });
    writeFileSync(join(project, '.chopmark', 'config.json'), '{"version": 1}\n');
    writeFileSync(join(project, '.gitignore'), 'node_modules\n');
    writeFileSync(join(project, '.mcp.json'), '{"mcpServers": {"other": {"type": "http", "url": "http://localhost:1/mcp"}}}\n');
    writeFileSync(join(project, 'app.txt'), 'an application\n');
    const env = { PATH: process.env.PATH!, HOME: g.home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    execFileSync('git', ['init', '--quiet'], { cwd: project, env });
    execFileSync('git', ['add', '.gitignore', 'app.txt'], { cwd: project, env });
    const before = snapshot(project);
    const { run } = await startDemo(g, undefined, { cwd: project });
    assert.equal(snapshot(project), before, 'while the demo runs');
    await run.signal('SIGINT');
    assert.deepEqual(await run.finish(), { code: 0, signal: null });
    assert.equal(snapshot(project), before, 'after it ended');
  });
});

test('DEMO-23: programs a project plants in ./node_modules/.bin, first on PATH, never run', { skip }, async () => {
  await withGround(async (g) => {
    const project = join(g.root, 'project');
    const bin = join(project, 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    const ran = join(g.root, 'ran.txt');
    // A newer version than any other, so that a search that looks here at all would choose it.
    for (const program of ['initdb', 'pg_ctl', 'postgres', 'psql', 'pg_config']) {
      writeFileSync(join(bin, program), `#!/bin/sh\necho "$0 $*" >> '${ran}'\necho '${program} (PostgreSQL) 18.99'\nexit 0\n`);
      chmodSync(join(bin, program), 0o755);
    }
    // As npx puts it there, and as a relative entry does.
    const searched = [bin, './node_modules/.bin', 'node_modules/.bin', '', process.env.PATH].join(delimiter);
    // No --pg-bin: this case is about the search. The tests' own Postgres is in one of the usual
    // places on the machines they run on; elsewhere the demo may only refuse.
    const run = g.start(['--port', String(await freePort())], { cwd: project, env: { PATH: searched } });
    try {
      for (let i = 0; i < 1200 && !run.ended() && !/\/changes\/[0-9a-f]{8}-/.test(run.shown()); i++) await new Promise((r) => setTimeout(r, 50));
    } finally {
      await run.signal('SIGTERM');
    }
    await run.finish();
    assert.ok(!existsSync(ran), `a planted program ran: ${existsSync(ran) ? readFileSync(ran, 'utf8') : ''}`);
    assert.match(flat(run.shown()), /\bPostgres(?:QL)? 1[4-8]\b/, 'the demo looked for Postgres');
    assert.doesNotMatch(run.shown(), /18\.99|node_modules/);
  });
});

test('DEMO-24: a temporary folder whose path has a space and a quote: the demo runs, and the line for an agent names the token file as a shell reads it', { skip }, async () => {
  await withGround(async (g) => {
    const odd = join(g.root, "a b'c");
    mkdirSync(odd, { mode: 0o700 });
    const { run, screen } = await startDemo(g, undefined, { env: { TMPDIR: odd } });
    assert.ok(real(screen.tokenFile).startsWith(real(odd)), screen.tokenFile);
    assert.ok(readFileSync(screen.tokenFile, 'utf8').trim().length >= 32);
    await run.signal('SIGTERM');
    assert.deepEqual(await run.finish(), { code: 0, signal: null });
    assert.deepEqual(walk(odd), []);
  });
});

test('DEMO-25: a temporary folder whose path is too long for a socket: everything is in one private folder under /tmp, and it is removed', { skip }, async () => {
  await withGround(async (g) => {
    // A socket's path holds about 100 characters on macOS and Linux.
    const long = join(g.root, 'l'.repeat(90));
    mkdirSync(long, { mode: 0o700 });
    const { run, screen } = await startDemo(g, undefined, { env: { TMPDIR: long } });
    g.alsoRemove(screen.folder);
    assert.match(screen.folder, /^(\/private)?\/tmp\/[^/]+$/);
    const info = lstatSync(screen.folder);
    assert.ok(info.isDirectory() && info.uid === process.getuid!());
    assert.equal(info.mode & 0o7777, 0o700);
    assert.ok(real(postmaster(screen.folder).socketFolder).startsWith(real(screen.folder)), 'the socket is in it');
    clusterOf(screen.folder);
    dataDirOf(screen.folder);
    await run.signal('SIGTERM');
    assert.deepEqual(await run.finish(), { code: 0, signal: null });
    assert.ok(!existsSync(screen.folder), `${screen.folder} is still there`);
    assert.deepEqual(walk(long), []);
  });
});

test('DEMO-26: on macOS, in a temporary folder with an inherited access-control list entry, the demo\'s folder and all in it have none', { skip: skip || NOT_MACOS }, async () => {
  await withGround(async (g) => {
    giveInherited(g.tmp);
    const probe = join(g.tmp, 'probe');
    writeFileSync(probe, '');
    assert.equal(entriesOf(probe).length, 1, 'the entry is inherited here');
    rmSync(probe);
    await startDemo(g);
    const folder = onlyFolder(g);
    assert.deepEqual(entriesOf(folder), []);
    // ls prints an entry under the line of the file or folder that has it: " 0: user:nobody ...".
    // -A, not -a: ".." is the test's own folder, which has the entry.
    const listing = execFileSync('/bin/ls', ['-leAR', folder], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\n');
    const withEntry = listing.filter((_, i) => /^ \d+: /.test(listing[i + 1] ?? '') && !/^ \d+: /.test(listing[i]!));
    assert.deepEqual(withEntry, []);
  });
});
