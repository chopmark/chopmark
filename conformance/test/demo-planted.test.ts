// Folders that someone planted for the next `chopmark demo` to clean up (rulings R2-LEFT-1,
// R2-LEFT-2, R2-READ-1 and R2-EMPTY-1). A reviewer made one whose `cluster` was a link to the data
// directory of another Postgres: the demo shut that Postgres down. Cases DEMO-71 to DEMO-84.
//
// Up to DEMO-82 the folders are planted side by side and one demo meets them all; each case then
// looks at its own; so does DEMO-104. helpers/demo-planted.ts says how a folder is planted.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { startCluster, type Cluster } from './helpers/cluster.ts';
import { alive, endGround, flat, killedDemo, newGround, NO_TERMINAL, usual, withGround, type Ground } from './helpers/demo.ts';
import { deadPid, decoy, demoName, kitOf, listing, pastLeftovers, pidFileWith, plant, victimFolder, type Decoy, type Kit } from './helpers/demo-planted.ts';

const skip = NO_TERMINAL;

type Name = 'clusterOfCanary' | 'clusterEmpty' | 'dataLink' | 'pidLink' | 'pidBig' | 'pidLinkBig' | 'marker' | 'lock' | 'workingFolder' | 'linksInside' | 'plain' | 'empty' | 'emptyNew' | 'noMarker' | 'extra';

interface Shared {
  canary: Cluster;
  /** What the canary's log held before the demo. */
  logged: number;
  canaryPid: number;
  folders: Record<Name, string>;
  before: Record<Name, string>;
  victim: string;
  victimBefore: string;
  dataDecoy: Decoy;
  workDecoy: Decoy;
  shown: string;
}

let ground: Ground | undefined;
let canary: Cluster | undefined;
let shared: Promise<Shared> | undefined;

const mkfifo = (path: string) => execFileSync('mkfifo', [path]);

/**
 * The names of the marker and the lock among a leftover's top files: with one of them away, what is
 * left is not a leftover any more. The marker is the text file that names the demo; Postgres's own lock,
 * of its socket, is not the demo's.
 */
function namesIn(kit: Kit): { marker: string; lock: string } {
  const marker = [...kit.files].filter(([name, bytes]) => name.endsWith('.txt') && bytes.toString().includes('chopmark demo')).map(([name]) => name);
  const lock = [...kit.files].filter(([name]) => /lock/.test(name) && !name.startsWith('.s.PGSQL')).map(([name]) => name);
  assert.equal(marker.length, 1, `the marker among ${[...kit.files.keys()].join(', ')}`);
  assert.equal(lock.length, 1, `the lock among ${[...kit.files.keys()].join(', ')}`);
  return { marker: marker[0]!, lock: lock[0]! };
}

function theDemo(): Promise<Shared> {
  shared ??= (async () => {
    const g = (ground = newGround());
    const kit = await kitOf(g);
    const { marker, lock } = namesIn(kit);
    canary = await startCluster();
    const canaryData = join(canary.dir, 'data');
    const canaryPid = Number(readFileSync(join(canaryData, 'postmaster.pid'), 'utf8').split('\n')[0]);
    const victim = victimFolder(join(g.root, 'victim'), kit);
    const outside = join(g.root, 'outside');
    mkdirSync(join(outside, 'data', 'changes'), { recursive: true });
    mkdirSync(join(outside, 'empty'));
    writeFileSync(join(outside, 'data', 'config.json'), '{}\n');
    const big = join(outside, 'big');
    // Holes, not blocks: it takes no room on the disk.
    writeFileSync(big, '');
    truncateSync(big, 200 * 1024 * 1024);

    const folders = {} as Record<Name, string>;
    /** A folder with a real, empty cluster in it. */
    const withCluster = () => {
      const folder = plant(g, kit);
      mkdirSync(join(folder, kit.cluster), { mode: 0o700 });
      return folder;
    };
    const stale = (folder: string) => pidFileWith(kit, { pid: deadPid(), dataDir: join(folder, kit.cluster), segment: { key: 1, id: 2147483000 } });

    folders.clusterOfCanary = plant(g, kit);
    symlinkSync(canaryData, join(folders.clusterOfCanary, kit.cluster));
    folders.clusterEmpty = plant(g, kit);
    symlinkSync(join(outside, 'empty'), join(folders.clusterEmpty, kit.cluster));
    folders.dataLink = withCluster();
    symlinkSync(join(outside, 'data'), join(folders.dataLink, kit.data));
    const dataDecoy = await decoy(g, 'chopmark', 'serve', ['--dir', join(folders.dataLink, kit.data)]);
    folders.pidLink = withCluster();
    symlinkSync(join(canaryData, 'postmaster.pid'), join(folders.pidLink, kit.cluster, 'postmaster.pid'));
    folders.pidBig = withCluster();
    writeFileSync(join(folders.pidBig, kit.cluster, 'postmaster.pid'), stale(folders.pidBig) + 'x'.repeat(4 * 1024 * 1024));
    folders.pidLinkBig = withCluster();
    symlinkSync(big, join(folders.pidLinkBig, kit.cluster, 'postmaster.pid'));
    for (const [name, file] of [['marker', marker], ['lock', lock]] as const) {
      folders[name] = plant(g, kit, (one) => one === file);
      mkfifo(join(folders[name], file));
    }
    folders.workingFolder = withCluster();
    const workDecoy = await decoy(g, 'postgres', 'stub', ['-D', join(outside, 'other-cluster')], join(folders.workingFolder, kit.cluster));
    folders.linksInside = withCluster();
    writeFileSync(join(folders.linksInside, kit.cluster, 'postmaster.pid'), stale(folders.linksInside));
    // In the cluster: directly in the folder, any name a demo does not make leaves it (DEMO-104).
    symlinkSync(victim, join(folders.linksInside, kit.cluster, 'out'));
    symlinkSync(join(victim, 'keep.txt'), join(folders.linksInside, kit.cluster, 'out.txt'));
    mkdirSync(join(folders.linksInside, kit.cluster, 'more', 'deep'), { recursive: true });
    symlinkSync(victim, join(folders.linksInside, kit.cluster, 'more', 'deep', 'out'));
    folders.plain = withCluster();
    writeFileSync(join(folders.plain, kit.cluster, 'postmaster.pid'), stale(folders.plain));
    folders.empty = join(g.tmp, demoName(kit));
    mkdirSync(folders.empty, { mode: 0o700 });
    // An empty folder is removed only when it is older than 60 seconds, so that a demo that has just
    // made its folder keeps it. This one is two minutes old; the next was made this moment.
    const old = new Date(Date.now() - 120_000);
    utimesSync(folders.empty, old, old);
    folders.emptyNew = join(g.tmp, demoName(kit));
    mkdirSync(folders.emptyNew, { mode: 0o700 });
    folders.noMarker = plant(g, kit, (one) => one === marker);
    // A true leftover but for one folder more.
    folders.extra = withCluster();
    writeFileSync(join(folders.extra, kit.cluster, 'postmaster.pid'), stale(folders.extra));
    mkdirSync(join(folders.extra, 'mydb'), { mode: 0o700 });
    writeFileSync(join(folders.extra, 'mydb', 'canary.txt'), 'a file of the person\n');

    const before = Object.fromEntries(Object.entries(folders).map(([name, folder]) => [name, listing(folder)])) as Record<Name, string>;
    const victimBefore = listing(victim);
    const logged = statSync(canary.logFile).size;
    const run = g.start(await usual());
    await pastLeftovers(run, 90_000);
    // The canary's own answer to a signal takes a moment.
    await new Promise((r) => setTimeout(r, 1000));
    return { canary, canaryPid, logged, folders, before, victim, victimBefore, dataDecoy, workDecoy, shown: flat(run.shown()) };
  })();
  return shared;
}

after(async () => {
  if (ground) await endGround(ground);
  canary?.stop();
});

/** The folder is as it was planted, and the demo named it. */
function leftAndNamed(s: Shared, name: Name): void {
  assert.ok(existsSync(s.folders[name]), `the folder was removed; the demo showed: ${s.shown}`);
  assert.equal(listing(s.folders[name]), s.before[name], 'something in the folder changed');
  assert.ok(s.shown.includes(basename(s.folders[name])), `the folder is not named: ${s.shown}`);
}

// ---- links on the way to a process (R2-LEFT-1) --------------------------------------------------------

test('DEMO-71: a planted folder whose cluster is a link to the data directory of another Postgres: that Postgres gets no signal and goes on answering', { skip }, async () => {
  const s = await theDemo();
  const log = readFileSync(s.canary.logFile).subarray(s.logged).toString('utf8');
  assert.doesNotMatch(log, /shutdown request|shut down|terminating/, 'the other Postgres was told to stop');
  assert.ok(alive(s.canaryPid), 'the other Postgres is gone');
  const db = await s.canary.connect();
  try {
    assert.equal((await db.query('SELECT 1 AS one')).rows[0].one, '1');
  } finally {
    await db.end();
  }
});

test('DEMO-72: that folder is named and left as it is', { skip }, async () => {
  leftAndNamed(await theDemo(), 'clusterOfCanary');
});

test('DEMO-73: the same with cluster as a link to an empty folder', { skip }, async () => {
  leftAndNamed(await theDemo(), 'clusterEmpty');
});

test('DEMO-74: the same with the data directory as a link; a serve that runs on it gets no signal', { skip }, async () => {
  const s = await theDemo();
  assert.deepEqual(s.dataDecoy.signals(), []);
  assert.ok(alive(s.dataDecoy.pid));
  leftAndNamed(s, 'dataLink');
});

test('DEMO-75: the same with a link one level deeper: postmaster.pid in a real cluster folder points at the other Postgres\'s', { skip }, async () => {
  leftAndNamed(await theDemo(), 'pidLink');
});

// ---- whose process it is (R2-LEFT-2) ------------------------------------------------------------------

test('DEMO-76: a postgres that only works in the leftover\'s cluster folder, started with another data directory, gets no signal', { skip }, async () => {
  const s = await theDemo();
  assert.deepEqual(s.workDecoy.signals(), []);
  assert.ok(alive(s.workDecoy.pid), 'it was killed');
});

// ---- what is read (R2-READ-1) -------------------------------------------------------------------------

test('DEMO-77: a postmaster.pid of 4 MB, and one that is a link to a large file, are not read: both folders are named and left', { skip }, async () => {
  const s = await theDemo();
  leftAndNamed(s, 'pidBig');
  leftAndNamed(s, 'pidLinkBig');
});

test('DEMO-78: a named pipe in place of the marker: named and left', { skip }, async () => {
  leftAndNamed(await theDemo(), 'marker');
});

test('DEMO-79: a named pipe in place of the lock: named and left', { skip }, async () => {
  leftAndNamed(await theDemo(), 'lock');
});

// ---- what is removed ------------------------------------------------------------------------------------

test('DEMO-80: a leftover with nothing odd about it is removed; so is one with links to the person\'s files in it, and those files stay', { skip }, async () => {
  const s = await theDemo();
  assert.ok(!existsSync(s.folders.plain), s.shown);
  assert.ok(!existsSync(s.folders.linksInside), s.shown);
  assert.equal(listing(s.victim), s.victimBefore);
});

test('DEMO-81: an empty folder with a demo\'s name is removed once it is older than 60 seconds, and one just made is kept (R2-EMPTY-1)', { skip }, async () => {
  const s = await theDemo();
  assert.ok(!existsSync(s.folders.empty), `the old one is still there: ${s.shown}`);
  assert.ok(existsSync(s.folders.emptyNew), `the one just made is gone: ${s.shown}`);
});

test('DEMO-82: one with content and without the marker is named and left', { skip }, async () => {
  leftAndNamed(await theDemo(), 'noMarker');
});

test('DEMO-104: a marked folder with one more top-level folder, which a demo never makes: named and left, with everything in it (R3-NAMES)', { skip }, async () => {
  const s = await theDemo();
  leftAndNamed(s, 'extra');
  assert.equal(readFileSync(join(s.folders.extra, 'mydb', 'canary.txt'), 'utf8'), 'a file of the person\n');
});

test('DEMO-105: a true leftover, with every name a demo makes in it, is still removed (control)', { skip }, async () => {
  await withGround(async (g) => {
    const left = await killedDemo(g);
    const names = readdirSync(left.folder);
    for (const name of ['.gitignore', 'mcp.json', 'agent-token', 'init.log', 'serve.log', '.s.PGSQL.5432']) assert.ok(names.includes(name), `${name} is not among ${names.join(', ')}`);
    // As when the demo was killed while init wrote a file.
    writeFileSync(join(left.folder, 'mcp.json.4242.0123456789ab.tmp'), '{}', { mode: 0o600 });
    const run = g.start(await usual());
    await pastLeftovers(run);
    assert.ok(!existsSync(left.folder), run.shown());
  });
});

// ---- a named pipe as postmaster.pid (R2-READ-1, R2-SIGNAL-1) --------------------------------------------

/** A demo that meets a folder with a named pipe as postmaster.pid. Whoever waits on the pipe is let go at the end. */
async function meetsPipe(run: (g: Ground, folder: string, kit: Kit) => Promise<void>): Promise<void> {
  await withGround(async (g) => {
    const kit = await kitOf(g);
    const folder = plant(g, kit);
    mkdirSync(join(folder, kit.cluster), { mode: 0o700 });
    const pipe = join(folder, kit.cluster, 'postmaster.pid');
    mkfifo(pipe);
    try {
      await run(g, folder, kit);
    } finally {
      if (existsSync(pipe)) unlinkSync(pipe);
    }
  });
}

test('DEMO-83: a named pipe as postmaster.pid: the demo does not wait on it, names the folder and leaves it', { skip }, async () => {
  await meetsPipe(async (g, folder) => {
    const run = g.start(await usual());
    await pastLeftovers(run, 15_000);
    assert.ok(existsSync(folder) && flat(run.shown()).includes(basename(folder)), run.shown());
  });
});

test('DEMO-84: SIGTERM and SIGINT in that moment end the demo with exit 0, and it leaves nothing of its own', { skip }, async () => {
  await meetsPipe(async (g, folder) => {
    const wrong: string[] = [];
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const run = g.start(await usual());
      // After its title the demo looks at the leftovers.
      for (let i = 0; i < 500 && !/\bdemo\b/.test(run.shown()); i++) await new Promise((r) => setTimeout(r, 10));
      await run.signal(signal);
      try {
        const end = await run.finish(10_000);
        if (end.code !== 0) wrong.push(`${signal}: exit ${end.code}, signal ${end.signal}: ${run.shown()}`);
      } catch (error) {
        wrong.push(`${signal}: ${(error as Error).message}`);
        await run.signal('SIGKILL');
      }
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(readdirSync(g.tmp), [basename(folder)]);
  });
});
