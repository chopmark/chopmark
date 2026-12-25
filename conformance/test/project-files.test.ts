// The project's own .gitignore and .mcp.json, which init --client claude writes. In a cloned
// repository both can be what the repository's author chose. init used to write .gitignore through
// a link, into the file outside or as a new one, and to copy the JSON a linked .mcp.json points to
// into the new .mcp.json.
//
// Wanted: an entry that is a link or not a plain file is left as it is, its target is not opened,
// init says what to add by hand, does the rest of its work and exits 0. A plain file is replaced,
// never written into.
//
// DD-L6-37 to DD-L6-45 are listed in mysql/TESTCASES.md ("The third audit's leads 4 and 6, second
// round"). Every link target is a dummy file in the test's own temporary folder.
//
// The third round, DD-L6-61 to DD-L6-72: init warns unless git clearly says that the file with the
// token is ignored and not tracked, and a .mcp.json or a .gitignore that init cannot use does not
// hide that the setup is done, nor that git tracks the configuration.
//
// The fourth round, DD-L6-87 to DD-L6-93: the cautious warning gives no command to paste, each
// tracked name of one file is named, the token is not written under a name the disk takes for
// another entry's, and a command that is given names exactly the file's path.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runCli, type CliResult } from './helpers/chopmark.ts';
import { createAppDatabase, freePort, startCluster, type Cluster } from './helpers/cluster.ts';
import {
  canary,
  caseSensitive,
  each,
  git,
  GIT_ENV,
  gitWarningAt,
  likeABareRepository,
  namesDiffer,
  nothingSecretStaged,
  nothingSecretUpdated,
  runAdvice,
  saysClientEntry,
  saysIgnoreLine,
  saysLeft,
  saysNoGitCommand,
  saysSetupDone,
  trackNames,
  untrackCommands,
  warnsOfGit,
} from './helpers/links.ts';
import { PASSPHRASE, unwrapped } from './helpers/scenario.ts';

let cluster: Cluster;
let url: string;

before(async () => {
  cluster = await startCluster();
  url = await createAppDatabase(cluster, 'app', 'CREATE TABLE t (id integer PRIMARY KEY, v text);');
});

after(() => cluster?.stop());

interface Ground {
  /** Holds the project folder and the files outside it. */
  root: string;
  project: string;
  ignore: string;
  client: string;
  prefix: string;
}

function ground(name: string): Ground {
  const root = join(cluster.dir, name);
  const project = join(root, 'project');
  mkdirSync(project, { recursive: true });
  return { root, project, ignore: join(project, '.gitignore'), client: join(project, '.mcp.json'), prefix: `f_${name}` };
}

/** init --client claude, which must end with 0 and leave a whole setup. */
function init(g: Ground, ...extra: string[]): Promise<{ result: CliResult; port: number; said: string }> {
  return initWith(g, {}, ...extra);
}

/** The same with more in init's environment. */
async function initWith(g: Ground, env: Record<string, string>, ...extra: string[]): Promise<{ result: CliResult; port: number; said: string }> {
  const port = await freePort();
  // An init that opens a named pipe waits for ever; it is ended, and that is a failure too.
  const result = await runCli(['init', '--tables', 'public.t', '--role-prefix', g.prefix, '--port', String(port), '--client', 'claude', '--apply', ...extra], {
    cwd: g.project,
    env: { ...GIT_ENV, CHOPMARK_DATABASE_URL: url, CHOPMARK_PASSPHRASE: PASSPHRASE, ...env },
    timeoutMs: 20_000,
  });
  const all = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, all);
  assert.ok(existsSync(join(g.project, '.chopmark', 'config.json')), all);
  return { result, port, said: unwrapped(all) };
}

const tokenHash = (g: Ground): string => JSON.parse(readFileSync(join(g.project, '.chopmark', 'config.json'), 'utf8')).tokenSha256;

/** .mcp.json is a plain file with Chopmark's entry and a token that works. */
function clientWritten(g: Ground, port: number): any {
  assert.ok(lstatSync(g.client).isFile());
  const client = JSON.parse(readFileSync(g.client, 'utf8'));
  const entry = client.mcpServers.chopmark;
  assert.equal(entry.url, `http://localhost:${port}/mcp`);
  assert.equal(createHash('sha256').update(entry.headers.Authorization.replace(/^Bearer /, '')).digest('hex'), tokenHash(g));
  return client;
}

const isLinkTo = (path: string, target: string, label: string) => {
  assert.ok(lstatSync(path).isSymbolicLink(), `${label}: init replaced the link`);
  assert.equal(readlinkSync(path), target, label);
};

test('DD-L6-37: a .gitignore that is a link to a file outside: the file and the link stay, and init says which line to add', async () => {
  const g = ground('ignore');
  const outside = canary(join(g.root, 'outside-rc'), 'export A=1\n');
  symlinkSync('../outside-rc', g.ignore);
  const { port, said } = await init(g);
  outside.unchanged('init');
  isLinkTo(g.ignore, '../outside-rc', 'init');
  saysIgnoreLine(said);
  clientWritten(g, port);
});

test('DD-L6-38: a .gitignore that is a link to nothing: the file is not made, and init says which line to add', async () => {
  const g = ground('ignorenothing');
  symlinkSync('../not-there', g.ignore);
  const { port, said } = await init(g);
  assert.ok(!existsSync(join(g.root, 'not-there')), 'init made the file the link points to');
  isLinkTo(g.ignore, '../not-there', 'init');
  saysIgnoreLine(said);
  clientWritten(g, port);
});

test('DD-L6-39: a .mcp.json that is a link to a JSON file outside: the link stays, nothing of the file is copied or shown, and init gives the entry to add', async () => {
  const g = ground('client');
  const outside = canary(join(g.root, 'private.json'), '{"secret": "dummy-outside-value"}\n', 0o600);
  symlinkSync('../private.json', g.client);
  const { port, said } = await init(g);
  outside.unchanged('init');
  assert.ok(!said.includes('dummy-outside-value'), said);
  assert.ok(lstatSync(g.client).isSymbolicLink() || !readFileSync(g.client, 'utf8').includes('dummy-outside-value'), 'init copied what the file outside holds into a new .mcp.json');
  isLinkTo(g.client, '../private.json', 'init');
  saysClientEntry(said, port, tokenHash(g));
});

test('DD-L6-40: a .mcp.json that is a link to nothing: the link stays, the file is not made, and init gives the entry to add', async () => {
  const g = ground('clientnothing');
  symlinkSync('../not-there', g.client);
  const { port, said } = await init(g);
  assert.ok(!existsSync(join(g.root, 'not-there')), 'init made the file the link points to');
  isLinkTo(g.client, '../not-there', 'init');
  saysClientEntry(said, port, tokenHash(g));
});

test('DD-L6-41: links whose targets cannot be read as such files (a named pipe, a file that is not JSON): init does not open them', async () => {
  const pipes = ground('pipes');
  execFileSync('mkfifo', [join(pipes.root, 'pipe')]);
  symlinkSync('../pipe', pipes.ignore);
  symlinkSync('../pipe', pipes.client);
  const first = await init(pipes);
  isLinkTo(pipes.ignore, '../pipe', 'a named pipe');
  isLinkTo(pipes.client, '../pipe', 'a named pipe');
  saysClientEntry(first.said, first.port, tokenHash(pipes));

  const text = ground('nottext');
  const outside = canary(join(text.root, 'notes.txt'), 'not json\n');
  symlinkSync('../notes.txt', text.client);
  const second = await init(text);
  outside.unchanged('a file that is not JSON');
  isLinkTo(text.client, '../notes.txt', 'a file that is not JSON');
  saysClientEntry(second.said, second.port, tokenHash(text));
});

for (const [id, name, kind, make] of [
  ['DD-L6-42', 'folders', 'folder', (path: string) => mkdirSync(path)],
  ['DD-L6-43', 'ownpipes', 'named pipe', (path: string) => void execFileSync('mkfifo', [path])],
] as const) {
  test(`${id}: a .gitignore or a .mcp.json that is a ${kind} is left as it is; init says what to add by hand and exits 0`, async () => {
    const ignored = ground(`${name}a`);
    make(ignored.ignore);
    const one = await init(ignored);
    assert.ok(!lstatSync(ignored.ignore).isFile());
    saysIgnoreLine(one.said);
    clientWritten(ignored, one.port);

    const client = ground(`${name}b`);
    make(client.client);
    const two = await init(client);
    assert.ok(!lstatSync(client.client).isFile());
    saysClientEntry(two.said, two.port, tokenHash(client));
  });
}

test('DD-L6-44: a plain .gitignore and a plain .mcp.json are replaced, not written into; their other content stays, and so does the mode of .gitignore', async () => {
  const g = ground('plain');
  writeFileSync(g.ignore, 'node_modules/');
  chmodSync(g.ignore, 0o640);
  writeFileSync(g.client, JSON.stringify({ mcpServers: { other: { type: 'http', url: 'http://localhost:1/mcp' } } }));
  // A second name for each file shows whether it was written into.
  linkSync(g.ignore, join(g.root, 'witness-ignore'));
  linkSync(g.client, join(g.root, 'witness-client'));
  const { port } = await init(g);
  assert.match(readFileSync(g.ignore, 'utf8'), /^node_modules\/\n(#.*\n)?\/\.mcp\.json\n$/);
  assert.equal(clientWritten(g, port).mcpServers.other.url, 'http://localhost:1/mcp');
  assert.ok(!readFileSync(join(g.root, 'witness-client'), 'utf8').includes('Bearer'), 'init wrote into the old .mcp.json');
  assert.equal(readFileSync(join(g.root, 'witness-ignore'), 'utf8'), 'node_modules/', 'init wrote into the old .gitignore');
  assert.equal(statSync(g.ignore).mode & 0o7777, 0o640, 'the mode of .gitignore changed');
});

test('DD-L6-45 (control): with neither file there, init --client claude writes both, and init --replace keeps one ignore line', async () => {
  const g = ground('ordinary');
  const first = await init(g);
  clientWritten(g, first.port);
  assert.equal(statSync(g.client).mode & 0o7777, 0o600);
  assert.equal(statSync(g.ignore).mode & 0o7777, 0o666 & ~process.umask());
  const second = await init(g, '--replace');
  clientWritten(g, second.port);
  assert.equal(readFileSync(g.ignore, 'utf8').split('\n').filter((l) => l === '/.mcp.json').length, 1);
});

// ---- third round: what git says of the file with the token (R6-10) --------------------------

const TOKEN = /agent token/;
const PASSWORDS = /passwords/;
const NO_REPOSITORY = /no git repository/i;

/** Commits what is in `folder`, ignored files too, as the repository's author would. */
function commitAll(folder: string): void {
  git(folder, 'init', '--quiet');
  git(folder, 'add', '--force', '--all');
  git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'A repository');
}

/** A configuration that came with the repository. */
function plantConfig(g: Ground): void {
  mkdirSync(join(g.project, '.chopmark'));
  writeFileSync(join(g.project, '.chopmark', 'config.json'), '{}\n');
}

test('DD-L6-61: on a disk that does not tell letter case apart, git tracks .MCP.JSON: init warns, and the command it gives works', async (t) => {
  const skip = caseSensitive(cluster.dir);
  if (skip) return t.skip(skip);
  const g = ground('clientcase');
  writeFileSync(join(g.project, '.MCP.JSON'), '{}\n');
  commitAll(g.project);
  const { result, said } = await init(g);
  warnsOfGit(said, '.MCP.JSON', TOKEN);
  runAdvice(g.project, result.stdout);
  assert.equal(git(g.project, 'ls-files'), '', 'git still tracks the client file');
});

test('DD-L6-62: init in a folder that looks like a bare repository, inside a repository that tracks its .mcp.json: init warns and does not say "no git repository"', async () => {
  const g = ground('lookalikeclient');
  const ran = join(cluster.dir, 'lookalikeclient-ran');
  likeABareRepository(g.project, ran);
  writeFileSync(g.client, '{}\n');
  commitAll(g.root);
  const { said } = await init(g);
  assert.ok(!existsSync(ran), 'git ran a program the folder names');
  assert.doesNotMatch(said, NO_REPOSITORY);
  warnsOfGit(said, '.mcp.json', TOKEN);
});

test('DD-L6-63: the same folder with no repository around it: init does not say "no git repository", and says that it could not confirm', async () => {
  const g = ground('lookalikealone');
  likeABareRepository(g.project, join(cluster.dir, 'lookalikealone-ran'));
  const { said } = await init(g);
  assert.doesNotMatch(said, NO_REPOSITORY);
  warnsOfGit(said, '.mcp.json', TOKEN, 'cautious');
  warnsOfGit(said, 'config.json', PASSWORDS, 'cautious');
});

test('DD-L6-64: the repository\'s .gitignore is a link, and the one beside .mcp.json lists it and then undoes that: init warns', async () => {
  const g = ground('undone');
  symlinkSync('not-there', join(g.root, '.gitignore'));
  writeFileSync(g.ignore, '.mcp.json\n!.mcp.json\n');
  commitAll(g.root);
  const { said } = await init(g);
  warnsOfGit(said, '.mcp.json', TOKEN);
});

test('DD-L6-65: git cannot be run, or the .git entry leads nowhere: init says that it could not confirm, for both files', async () => {
  const none = ground('nogit');
  commitAll(none.project);
  const empty = join(none.root, 'empty');
  mkdirSync(empty);
  const broken = ground('brokengit');
  writeFileSync(join(broken.project, '.git'), 'gitdir: ../not-there\n');
  for (const [label, run] of [
    ['git cannot be run', await initWith(none, { PATH: empty })],
    ['.git leads nowhere', await init(broken)],
  ] as const) {
    assert.doesNotMatch(run.said, NO_REPOSITORY, label);
    warnsOfGit(run.said, '.mcp.json', TOKEN, 'cautious');
    warnsOfGit(run.said, 'config.json', PASSWORDS, 'cautious');
  }
});

test('DD-L6-66 (control): in a fresh repository, in a folder of one, and outside any, init gives no warning; it says "no git repository" only outside', async () => {
  const top = ground('freshtop');
  git(top.project, 'init', '--quiet');
  const below = ground('freshbelow');
  git(below.root, 'init', '--quiet');
  const outside = ground('freshoutside');
  for (const g of [top, below, outside]) {
    for (const extra of [[], ['--replace']]) {
      const { said } = await init(g, ...extra);
      const label = `${g.prefix} ${extra.join(' ')}:\n${said}`;
      for (const name of ['.mcp.json', 'config.json']) assert.equal(gitWarningAt(said, name), -1, `a warning about ${name}, ${label}`);
      assert.equal(NO_REPOSITORY.test(said), g === outside, label);
      saysSetupDone(said);
    }
  }
  git(top.project, 'add', '--all');
  assert.equal(git(top.project, 'diff', '--cached', '--name-only'), '.gitignore\n');
});

// ---- third round: a file init cannot use (R6-11) --------------------------------------------

const LATIN_1 = Buffer.from([0x23, 0x20, 0xe9, 0x0a]);

test('DD-L6-67: git tracks the configuration and .mcp.json holds []: init leaves .mcp.json, gives the entry, warns about the configuration and exits 0', async () => {
  const g = ground('clientarray');
  plantConfig(g);
  writeFileSync(g.client, '[]\n');
  commitAll(g.project);
  const { result, port, said } = await init(g, '--replace');
  assert.equal(readFileSync(g.client, 'utf8'), '[]\n');
  saysLeft(said, '.mcp.json');
  saysClientEntry(said, port, tokenHash(g));
  saysSetupDone(said);
  warnsOfGit(said, 'config.json', PASSWORDS);
  runAdvice(g.project, result.stdout);
  nothingSecretStaged(g.project);
});

test('DD-L6-68: a .mcp.json that is not JSON, not UTF-8, has an "mcpServers" that is no object, or cannot be read is left as it is, and init ends as usual', async () => {
  const cases: [string, Buffer, number][] = [
    ['notjson', Buffer.from('{ "dummy-content": \n'), 0o644],
    ['notutf', Buffer.concat([Buffer.from('{"a": "'), Buffer.from([0xe9]), Buffer.from('"}')]), 0o644],
    ['notservers', Buffer.from('{"mcpServers": "dummy-content"}\n'), 0o644],
  ];
  // Every file can be read by root.
  if (process.getuid!() !== 0) cases.push(['notreadable', Buffer.from('{}\n'), 0o000]);
  for (const [name, content, mode] of cases) {
    const g = ground(`client${name}`);
    writeFileSync(g.client, content);
    chmodSync(g.client, mode);
    const { port, said } = await init(g);
    chmodSync(g.client, 0o644);
    assert.deepEqual(readFileSync(g.client), content, name);
    assert.doesNotMatch(said, /dummy-content/, name);
    saysLeft(said, '.mcp.json');
    saysClientEntry(said, port, tokenHash(g));
    saysSetupDone(said);
  }
});

test('DD-L6-69: a .gitignore in Latin-1, in an ordinary repository: init leaves it, gives the line, warns that .mcp.json with the token is not kept out of git, and exits 0', async () => {
  const g = ground('ignorelatin');
  writeFileSync(g.ignore, LATIN_1);
  commitAll(g.project);
  const { port, said } = await init(g);
  assert.deepEqual(readFileSync(g.ignore), LATIN_1);
  clientWritten(g, port);
  saysLeft(said, '.gitignore');
  saysIgnoreLine(said);
  saysSetupDone(said);
  warnsOfGit(said, '.mcp.json', TOKEN);
});

test('DD-L6-70: the same where git tracks the configuration: init warns about both files', async () => {
  const g = ground('ignorelatinconfig');
  plantConfig(g);
  writeFileSync(g.ignore, LATIN_1);
  commitAll(g.project);
  const { said } = await init(g, '--replace');
  assert.deepEqual(readFileSync(g.ignore), LATIN_1);
  saysSetupDone(said);
  warnsOfGit(said, 'config.json', PASSWORDS);
  warnsOfGit(said, '.mcp.json', TOKEN);
});

test('DD-L6-71: a .gitignore that cannot be read: init leaves it, gives the line, warns about .mcp.json and exits 0', async (t) => {
  if (process.getuid!() === 0) return t.skip('root can read every file');
  const g = ground('ignoreunread');
  writeFileSync(g.ignore, 'node_modules\n');
  commitAll(g.project);
  chmodSync(g.ignore, 0o000);
  const { port, said } = await init(g);
  chmodSync(g.ignore, 0o644);
  assert.equal(readFileSync(g.ignore, 'utf8'), 'node_modules\n');
  clientWritten(g, port);
  saysLeft(said, '.gitignore');
  saysIgnoreLine(said);
  saysSetupDone(said);
  warnsOfGit(said, '.mcp.json', TOKEN);
});

test('DD-L6-72: init in a project folder that cannot be written: neither file is made, init gives both by hand and exits 0', async (t) => {
  if (process.getuid!() === 0) return t.skip('root can write in every folder');
  const g = ground('readonly');
  mkdirSync(join(g.project, '.chopmark'));
  chmodSync(g.project, 0o555);
  try {
    const { port, said } = await init(g);
    assert.ok(!existsSync(g.client) && !existsSync(g.ignore));
    saysClientEntry(said, port, tokenHash(g));
    saysIgnoreLine(said);
    saysSetupDone(said);
  } finally {
    chmodSync(g.project, 0o755);
  }
});

// ---- fourth round: the cautious warning gives no command (R6-14) ----------------------------

test('DD-L6-87: a cloned subfolder that looks like a bare repository and names a pager program: init warns in words, says what it saw and why git is not to be run there, and gives no command', async () => {
  const g = ground('pager');
  const ran = join(cluster.dir, 'pager-ran');
  likeABareRepository(g.project, ran);
  appendFileSync(join(g.project, 'config'), `[pager]\n\tls-files = "touch '${ran}';cat"\n\tcheck-ignore = "touch '${ran}';cat"\n`);
  commitAll(g.root);
  git(cluster.dir, 'clone', '--quiet', g.root, 'pagerclone');
  const project = join(cluster.dir, 'pagerclone', 'project');
  const { result, said } = await init({ ...g, project, ignore: join(project, '.gitignore'), client: join(project, '.mcp.json') });
  assert.ok(!existsSync(ran), 'git ran a program the folder names');
  saysNoGitCommand(unwrapped(result.stdout + result.stderr));
  for (const [name, holds] of [['.mcp.json', TOKEN], ['config.json', PASSWORDS]] as const) {
    warnsOfGit(said, name, holds, 'cautious');
    const at = said.search(new RegExp(`could not confirm that (\\S*/)?${name.replace('.', '\\.')}`));
    const warning = said.slice(at, at + 900);
    for (const word of [/\bHEAD\b/, /\bobjects\b/, /\brefs\b/]) assert.match(warning, word, `init does not say what it saw:\n${said}`);
    assert.match(warning, /\bown (git )?(configuration|settings)\b/i, `init does not say that git would use the folder's own configuration:\n${said}`);
    assert.match(warning, /\btrust\b|\blook (at|in|into|through)\b/i, `init does not say what to do first:\n${said}`);
  }
});

// ---- fourth round: two tracked names for one file (R6-15) -----------------------------------

test('DD-L6-88: git tracks .mcp.json and another name for it on this disk (.MCP.JSON, or one with a long s): init names both, and after both commands no token is staged', async (t) => {
  const others = ['.MCP.JSON', '.mcp.j\u017fon'].filter((held) => !namesDiffer(cluster.dir, '.mcp.json', held));
  if (others.length === 0) return t.skip('the file system of the temporary folder takes these names for other files than .mcp.json');
  await each(others, async (other) => {
    const g = ground(`twoclients${other.length}${other === '.MCP.JSON' ? 'case' : 'longs'}`);
    trackNames(g.project, [other, '.mcp.json']);
    writeFileSync(g.client, '{}\n');
    const { result, port, said } = await init(g);
    clientWritten(g, port);
    for (const name of [other, '.mcp.json']) warnsOfGit(said, name, TOKEN);
    assert.equal(untrackCommands(result.stdout).length, 2, result.stdout);
    runAdvice(g.project, result.stdout);
    assert.equal(git(g.project, 'ls-files'), '', 'git still tracks the client file');
    nothingSecretUpdated(g.project);
    nothingSecretStaged(g.project);
  });
});

// ---- fourth round: an entry the disk takes for .mcp.json (R6-16) ----------------------------

test('DD-L6-89: an entry .MCP.JSON, or one with a long s, tracked or not: init leaves it, writes no token there, names it, gives the entry to add and exits 0', async (t) => {
  const others = ['.MCP.JSON', '.mcp.j\u017fon'].filter((held) => !namesDiffer(cluster.dir, '.mcp.json', held));
  if (others.length === 0) return t.skip('the file system of the temporary folder takes these names for other files than .mcp.json');
  await each(
    others.flatMap((held) => [true, false].map((tracked) => ({ held, tracked }))),
    async ({ held, tracked }) => {
      const g = ground(`inway${held === '.MCP.JSON' ? 'case' : 'longs'}${tracked ? 'tracked' : 'new'}`);
      if (!tracked) commitAll(g.project);
      writeFileSync(join(g.project, held), '{}\n');
      if (tracked) commitAll(g.project);
      const { port, said } = await init(g);
      assert.equal(readFileSync(join(g.project, held), 'utf8'), '{}\n', `init wrote into ${held}`);
      const names = readdirSync(g.project);
      assert.ok(names.includes(held) && !names.includes('.mcp.json'), names.join(', '));
      saysClientEntry(said, port, tokenHash(g), held);
      saysSetupDone(said);
      nothingSecretStaged(g.project);
    },
  );
});

test('DD-L6-90 (control): on a disk that keeps the names apart, .MCP.JSON is another file: init writes .mcp.json and leaves the other', async (t) => {
  if (!caseSensitive(cluster.dir)) return t.skip('the file system of the temporary folder does not tell upper from lower case');
  const g = ground('apartclient');
  writeFileSync(join(g.project, '.MCP.JSON'), 'dummy\n');
  commitAll(g.project);
  const { port, said } = await init(g);
  clientWritten(g, port);
  assert.equal(readFileSync(join(g.project, '.MCP.JSON'), 'utf8'), 'dummy\n');
  assert.equal(gitWarningAt(said, '.mcp.json'), -1, said);
});

// ---- fourth round: the path in a command (R6-17) --------------------------------------------

/** init --replace in a folder of this name whose two files the repository around it tracks. It looks like a repository, so the command has the folder's name in it. */
async function initInFolder(name: string, folder: string): Promise<{ g: Ground; result: CliResult; said: string }> {
  const made = ground(name);
  const project = join(made.root, folder);
  mkdirSync(project);
  const g = { ...made, project, ignore: join(project, '.gitignore'), client: join(project, '.mcp.json') };
  likeABareRepository(project, join(cluster.dir, `${name}-ran`));
  plantConfig(g);
  writeFileSync(g.client, '{}\n');
  commitAll(g.root);
  const { result, said } = await init(g, '--replace');
  return { g, result, said };
}

/** git no longer tracks either file, and nothing the folder's name says was run. */
function untracked(g: Ground): void {
  assert.doesNotMatch(git(g.root, 'ls-files', '-z'), /config\.json|\.mcp\.json/, 'git still tracks a file with a secret');
  for (const folder of [g.root, g.project]) assert.ok(!existsSync(join(folder, 'PLANTED')), 'the command ran what the folder\'s name says');
  nothingSecretUpdated(g.root);
}

test('DD-L6-91 (control): a folder name with quotes, spaces and shell syntax: each command, pasted, names exactly the file', () =>
  each([['syntax', 'a b\'c "d" \\*? [x] $(touch PLANTED) `touch PLANTED`'], ['dash', '-c a;touch PLANTED;']] as const, async ([name, folder]) => {
    const { g, result } = await initInFolder(name, folder);
    assert.equal(untrackCommands(result.stdout).length, 2, result.stdout);
    runAdvice(g.project, result.stdout);
    untracked(g);
  }));

test('DD-L6-92: a folder name with a line break or a control character: init gives no command, and says to remove the files from git by hand', () =>
  each([['line', 'line\nbreak'], ['escape', 'escape\u001b[2J'], ['bell', 'bell\u0007']] as const, async ([name, folder]) => {
    const { result, said } = await initInFolder(name, folder);
    assert.deepEqual(untrackCommands(result.stdout), [], 'init gives a command that does not name the file');
    assert.match(said, /by hand/i, said);
    for (const file of ['.mcp.json', 'config.json']) assert.ok(said.includes(file), said);
  }));

test('DD-L6-93: a folder name with a blank character or one that reorders text: a command init gives works when pasted, and without one init says to do it by hand', () =>
  each([['braille', 'blank\u2800name'], ['nobreak', 'space\u00a0name'], ['reorder', 'order\u202ename']] as const, async ([name, folder]) => {
    const { g, result, said } = await initInFolder(name, folder);
    if (untrackCommands(result.stdout).length === 0) return assert.match(said, /by hand/i, said);
    runAdvice(g.project, result.stdout);
    untracked(g);
  }));
