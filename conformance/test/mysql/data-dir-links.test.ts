// DD-L6-19 to DD-L6-21: the MySQL init takes the data directory's lock as the Postgres one does
// (../data-dir-links.test.ts), so it must refuse a serve.lock that is a link in the same way,
// before it writes anything and before a login is sent. No real server is needed for these.
//
// DD-L6-46 to DD-L6-49 are the second round's cases that also run in the MySQL init: the changes
// folder, the project's own files and git (../data-dir-links.test.ts and ../project-files.test.ts).
//
// DD-L6-73 to DD-L6-75 are the third round's: git's answer, a project file init cannot use, and the
// data directory's .gitignore after records were moved aside.
//
// DD-L6-94 to DD-L6-97 are the fourth round's: no command in the cautious warning, an entry the
// disk takes for one of Chopmark's, and the old configuration's database name.
//
// Listed in TESTCASES.md, "The third audit's leads 4 and 6" and its later rounds.

import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { makeCertificates } from '../helpers/certs.ts';
import { runCli, type CliResult } from '../helpers/chopmark.ts';
import {
  A_LINK,
  canary,
  each,
  git,
  GIT_ENV,
  likeABareRepository,
  namesDiffer,
  NOT_A_FOLDER,
  nothingSecretStaged,
  refusedEntry,
  refusedName,
  saysAsValue,
  runAdvice,
  saysClientEntry,
  saysIgnoreLine,
  saysLeft,
  saysSetupDone,
  SENTENCES,
  tree,
  warnsOfGit,
  type Canary,
} from '../helpers/links.ts';
import { FakeMysql } from './helpers/fake-mysql.ts';
import { scratchDir, startMysql, type MysqlServer } from './helpers/mysql-server.ts';
import { createAppDatabase, freePort, ownerUrl, PASSPHRASE, readConfig, runInit, unwrapped } from './helpers/scenario.ts';

let work: string;
let server: Promise<MysqlServer> | null = null;

before(() => {
  work = scratchDir();
});

after(async () => {
  await server?.then(
    (mysql) => mysql.stop(),
    () => {},
  );
  rmSync(work, { recursive: true, force: true });
});

/** A real server with the table app.t; started once, for the cases that need one. */
function real(): Promise<MysqlServer> {
  server ??= (async () => {
    const mysql = await startMysql();
    try {
      await createAppDatabase(mysql, 'CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(20)) ENGINE=InnoDB;');
      return mysql;
    } catch (error) {
      await mysql.stop();
      throw error;
    }
  })();
  return server;
}

/** A project whose .chopmark holds only a link named serve.lock, to a dummy file beside the project. */
function planted(name: string): { project: string; outside: Canary } {
  const root = join(work, name);
  const project = join(root, 'project');
  mkdirSync(join(project, '.chopmark'), { recursive: true });
  const outside = canary(join(root, 'canary.txt'));
  symlinkSync('../../canary.txt', join(project, '.chopmark', 'serve.lock'));
  return { project, outside };
}

function init(project: string, url: string): Promise<CliResult> {
  return runCli(['init', '--tables', 'app.t', '--apply'], { cwd: project, env: { CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE }, timeoutMs: 30_000 });
}

const socketUrl = (path: string) => `mysql://app_owner:dummy-password@localhost/app?socket=${encodeURIComponent(path)}&socket-peer-uid=${process.getuid!()}`;

async function refuses(name: string, url: string): Promise<void> {
  const { project, outside } = planted(name);
  const was = tree(project);
  const result = await init(project, url);
  outside.unchanged(name);
  refusedEntry(result, 'serve.lock', A_LINK, name);
  assert.deepEqual(tree(project), was);
}

test('DD-L6-19: MySQL init refuses a serve.lock that is a link, leaves its target alone, and sends no login', async () => {
  const socketPath = join(work, 'fake.sock');
  const fake = new FakeMysql('full-auth', { socketPath });
  await fake.start();
  try {
    await refuses('socket', socketUrl(socketPath));
    assert.deepEqual(fake.afterConnect(), [], `init sent something: ${fake.events.join(' | ')}`);
  } finally {
    await fake.stop();
  }
});

test('DD-L6-20: the same over TLS to a port where nothing listens', async () => {
  const certs = join(work, 'certs');
  mkdirSync(certs);
  const { ca } = makeCertificates(certs);
  await refuses('tls', `mysql://app_owner:dummy-password@127.0.0.1:${await freePort()}/app?ssl-mode=VERIFY_CA&ssl-ca=${encodeURIComponent(ca)}`);
});

test('DD-L6-21: the same for a socket that does not exist, with no socket-peer-uid: the link is what init names', async () => {
  await refuses('dead', `mysql://app_owner:dummy-password@localhost/app?socket=${encodeURIComponent(join(work, 'none.sock'))}`);
});

test('DD-L6-46: MySQL init and init --replace refuse a .chopmark/changes that is a link, and send no login', async () => {
  const socketPath = join(work, 'changes.sock');
  const fake = new FakeMysql('full-auth', { socketPath });
  await fake.start();
  try {
    for (const replace of [false, true]) {
      const label = replace ? 'init --replace' : 'init';
      const root = join(work, replace ? 'changes-replace' : 'changes-first');
      const project = join(root, 'project');
      mkdirSync(join(project, '.chopmark'), { recursive: true });
      mkdirSync(join(root, 'outside'));
      const outside = canary(join(root, 'outside', '00000000-0000-4000-8000-000000000001.json'), '{}\n');
      symlinkSync('../../outside', join(project, '.chopmark', 'changes'));
      if (replace) writeFileSync(join(project, '.chopmark', 'config.json'), '{}\n');
      const result = await runCli(['init', '--tables', 'app.t', '--apply', ...(replace ? ['--replace'] : [])], {
        cwd: project,
        env: { CHOPMARK_DATABASE_URL: socketUrl(socketPath), CHOPMARK_PASSPHRASE: PASSPHRASE },
        timeoutMs: 30_000,
      });
      outside.unchanged(label);
      refusedEntry(result, 'changes', NOT_A_FOLDER, label);
      assert.deepEqual(fake.afterConnect(), [], `${label} sent something: ${fake.events.join(' | ')}`);
    }
  } finally {
    await fake.stop();
  }
});

/** runInit with --client claude, for a project folder and account names of the case's own. */
async function realInit(name: string, plant: (root: string, project: string) => void, ...args: string[]) {
  const mysql = await real();
  const root = join(work, name);
  const project = join(root, 'project');
  if (!existsSync(project)) {
    mkdirSync(join(project, '.chopmark'), { recursive: true });
    plant(root, project);
  }
  const port = await freePort();
  const result = await runInit(project, { tables: ['app.t'], url: ownerUrl(mysql), port, env: GIT_ENV, args: ['--role-prefix', name, ...args] });
  assert.equal(result.code, 0, `${result.stdout}\n${result.stderr}`);
  return { root, project, port, stdout: result.stdout, said: unwrapped(`${result.stdout}\n${result.stderr}`), config: readConfig(join(project, '.chopmark')) };
}

test('DD-L6-47: MySQL init leaves a .gitignore and a .mcp.json that are links as they are, with the files outside, and says what to add', async () => {
  const run = await realInit('links', (root, project) => {
    canary(join(root, 'outside-rc'), 'export A=1\n');
    canary(join(root, 'private.json'), '{"secret": "dummy-outside-value"}\n');
    symlinkSync('../outside-rc', join(project, '.gitignore'));
    symlinkSync('../private.json', join(project, '.mcp.json'));
  });
  assert.equal(readFileSync(join(run.root, 'outside-rc'), 'utf8'), 'export A=1\n', 'init wrote into the file outside');
  for (const name of ['.gitignore', '.mcp.json']) assert.ok(lstatSync(join(run.project, name)).isSymbolicLink(), `init replaced the link ${name}`);
  assert.equal(readFileSync(join(run.root, 'private.json'), 'utf8'), '{"secret": "dummy-outside-value"}\n');
  saysIgnoreLine(run.said);
  saysClientEntry(run.said, run.port, run.config.tokenSha256);
});

test('DD-L6-48: MySQL init replaces a planted .chopmark/.gitignore that ignores nothing and says so; init --replace warns when git tracks the configuration', async () => {
  const first = await realInit('ignored', (_root, project) => {
    git(project, 'init', '--quiet');
    writeFileSync(join(project, '.chopmark', '.gitignore'), '!*\n');
  });
  assert.match(readFileSync(join(first.project, '.chopmark', '.gitignore'), 'utf8'), /^\*$/m, 'the planted file is still there');
  assert.match(first.said, /\.chopmark\/\.gitignore[^.]*\breplaced\b|\breplaced\b[^.]{0,60}\.chopmark\/\.gitignore/i);
  git(first.project, 'add', '--force', '.chopmark/config.json');
  const second = await realInit('ignored', () => {}, '--replace');
  assert.match(second.said, /config\.json is tracked|git tracks \S*config\.json|config\.json could be committed/i, `no warning:\n${second.said}`);
});

test('DD-L6-49 (control): MySQL init with ordinary files writes .gitignore and .mcp.json, and gives no warning about config.json', async () => {
  const run = await realInit('plain', (_root, project) => void git(project, 'init', '--quiet'));
  assert.match(readFileSync(join(run.project, '.gitignore'), 'utf8'), /^\/\.mcp\.json$/m);
  assert.equal(JSON.parse(readFileSync(join(run.project, '.mcp.json'), 'utf8')).mcpServers.chopmark.url, `http://localhost:${run.port}/mcp`);
  assert.doesNotMatch(run.said, /config\.json is tracked|git tracks \S*config\.json|config\.json could be committed/i);
  assert.equal(git(run.project, 'status', '--porcelain'), '?? .gitignore\n');
});

/** Commits all of `folder`, a planted configuration too. */
function commitAll(folder: string): void {
  git(folder, 'init', '--quiet');
  git(folder, 'add', '--force', '--all');
  git(folder, 'commit', '--quiet', '-m', 'A repository with a configuration');
}

test('DD-L6-73: MySQL init in a folder that looks like a bare repository, inside a repository that tracks its configuration and .mcp.json: init warns about both', async () => {
  const ran = join(work, 'lookalike-ran');
  const run = await realInit(
    'lookalike',
    (root, project) => {
      likeABareRepository(project, ran);
      writeFileSync(join(project, '.chopmark', 'config.json'), '{}\n');
      writeFileSync(join(project, '.mcp.json'), '{}\n');
      commitAll(root);
    },
    '--replace',
  );
  assert.ok(!existsSync(ran), 'git ran a program the folder names');
  assert.doesNotMatch(run.said, /no git repository/i);
  warnsOfGit(run.said, 'config.json', /passwords/);
  warnsOfGit(run.said, '.mcp.json', /agent token/);
});

test('DD-L6-74: git tracks the configuration, .mcp.json holds [] and .gitignore is in Latin-1: MySQL init leaves both, says what to add, warns and exits 0', async () => {
  const latin1 = Buffer.from([0x23, 0x20, 0xe9, 0x0a]);
  const run = await realInit(
    'unusable',
    (_root, project) => {
      writeFileSync(join(project, '.chopmark', 'config.json'), '{}\n');
      writeFileSync(join(project, '.mcp.json'), '[]\n');
      writeFileSync(join(project, '.gitignore'), latin1);
      commitAll(project);
    },
    '--replace',
  );
  assert.equal(readFileSync(join(run.project, '.mcp.json'), 'utf8'), '[]\n');
  assert.deepEqual(readFileSync(join(run.project, '.gitignore')), latin1);
  for (const name of ['.mcp.json', '.gitignore']) saysLeft(run.said, name);
  saysClientEntry(run.said, run.port, run.config.tokenSha256);
  saysIgnoreLine(run.said);
  saysSetupDone(run.said);
  warnsOfGit(run.said, 'config.json', /passwords/);
  runAdvice(run.project, run.stdout);
  nothingSecretStaged(run.project);
});

test('DD-L6-75: MySQL init --replace moves records aside where the data directory had no .gitignore: afterwards it has Chopmark\'s own', async () => {
  const run = await realInit(
    'asideignore',
    (_root, project) => {
      git(project, 'init', '--quiet');
      mkdirSync(join(project, '.chopmark', 'changes'));
      writeFileSync(join(project, '.chopmark', 'config.json'), '{}\n');
      writeFileSync(join(project, '.chopmark', 'changes', 'x.json'), '{}\n');
    },
    '--replace',
  );
  const names = readdirSync(join(run.project, '.chopmark'));
  assert.ok(names.some((name) => name.startsWith('moved-aside-')), 'the records were moved aside');
  assert.ok(names.includes('.gitignore'), `the data directory has no .gitignore: ${names.join(', ')}`);
  nothingSecretStaged(run.project);
});

test('DD-L6-94: MySQL init in a folder that only looks like a bare repository warns about both files and gives no git command', async () => {
  const ran = join(work, 'alone-ran');
  const run = await realInit('alone', (_root, project) => likeABareRepository(project, ran));
  assert.ok(!existsSync(ran), 'git ran a program the folder names');
  warnsOfGit(run.said, '.mcp.json', /agent token/, 'cautious');
  warnsOfGit(run.said, 'config.json', /passwords/, 'cautious');
});

test('DD-L6-95: MySQL init refuses a .chopmark/CONFIG.JSON and a .Chopmark that the disk takes for its own, and sends no login', async (t) => {
  const skip = namesDiffer(work, 'config.json', 'CONFIG.JSON');
  if (skip) return t.skip(skip);
  const socketPath = join(work, 'variant.sock');
  const fake = new FakeMysql('full-auth', { socketPath });
  await fake.start();
  try {
    await each(['CONFIG.JSON', '.Chopmark'], async (held) => {
      const project = join(work, `variant${held.length}`, 'project');
      const dir = join(project, held === '.Chopmark' ? held : '.chopmark');
      mkdirSync(dir, { recursive: true });
      if (held === 'CONFIG.JSON') writeFileSync(join(dir, held), '{}\n');
      const result = await runCli(['init', '--tables', 'app.t', '--apply', '--replace'], {
        cwd: project,
        env: { ...GIT_ENV, CHOPMARK_DATABASE_URL: socketUrl(socketPath), CHOPMARK_PASSPHRASE: PASSPHRASE },
        timeoutMs: 30_000,
      });
      refusedName(result, held, 'init --replace');
      assert.deepEqual(fake.afterConnect(), [], `init sent something: ${fake.events.join(' | ')}`);
    });
  } finally {
    await fake.stop();
  }
});

test('DD-L6-97: MySQL init leaves a .MCP.JSON that the disk takes for .mcp.json, writes no token there, and gives the entry', async (t) => {
  const skip = namesDiffer(work, '.mcp.json', '.MCP.JSON');
  if (skip) return t.skip(skip);
  const run = await realInit('inway', (_root, project) => writeFileSync(join(project, '.MCP.JSON'), '{}\n'));
  assert.equal(readFileSync(join(run.project, '.MCP.JSON'), 'utf8'), '{}\n', 'init wrote into .MCP.JSON');
  saysClientEntry(run.said, run.port, run.config.tokenSha256, '.MCP.JSON');
  saysSetupDone(run.said);
});

test('DD-L6-96: "Earlier records" of MySQL init --replace shows the database name of the old config.json in double quotes, a blank character as its token', async () => {
  const made = await realInit('valuesbase', () => {});
  await each(SENTENCES, async ({ planted, shown }) => {
    const run = await realInit(
      `values${shown.length}`,
      (_root, project) => {
        const old = structuredClone(made.config) as any;
        old.database.database = planted;
        mkdirSync(join(project, '.chopmark', 'changes'));
        writeFileSync(join(project, '.chopmark', 'config.json'), JSON.stringify(old));
        writeFileSync(join(project, '.chopmark', 'changes', 'x.json'), '{}\n');
      },
      '--replace',
    );
    assert.match(run.said, /Earlier records 1 change record was for/, run.said);
    saysAsValue(run.said, shown);
  });
});
