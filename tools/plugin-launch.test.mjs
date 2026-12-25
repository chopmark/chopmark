// How the Claude plugin, the Cursor plugin and the Gemini extension start the server. Each runs npx.
// A host may start it in the open project's folder, and there npx lets the project's files choose
// what runs: node_modules, .npmrc, and the programs in node_modules/.bin.
//
// Wanted: npm's working folder is never the open project, whatever the project holds. The cases,
// PL-L5-01 to PL-L5-18, are listed in conformance/test/mysql/TESTCASES.md ("The third audit's
// lead 5").
//
// PL-R-01 to PL-R-08 hold the entries people copy from README.md and docs/INTERFACE.md to the same.
//
//   node --test tools/plugin-launch.test.mjs
//
// It needs no build and no database. PL-L5-01 to -10 and PL-R need no network. The others start the real
// package from the public npm registry, so they skip when the registry cannot be reached, and when
// the version in Cargo.toml is not published yet. CHOPMARK_TEST_NPM changes that:
//
//   CHOPMARK_TEST_NPM=reachable   fail when the registry cannot be reached; a version that is not
//                                 published yet still skips (as between a version commit and its
//                                 publish)
//   CHOPMARK_TEST_NPM=required    fail in both cases
//
// Each run has its own empty HOME and npm cache, and an environment made from nothing, so your own
// npm settings and cache are neither read nor changed. The last word of the launch line, `mcp`, is
// replaced by `version`, so no server starts.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { docEntries, safeArgs, wrongEntries } from './doc-entries.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(ROOT, path), 'utf8');
const VERSION = /^\[package\][^[]*?^version = "([^"]+)"$/m.exec(read('Cargo.toml'))?.[1];
assert.ok(VERSION, 'no version in the [package] section of Cargo.toml');
const SPEC = `chopmark@${VERSION}`;
/** A registry address where nothing listens. */
const DEAD_REGISTRY = '127.0.0.1:9';

const NEED = process.env.CHOPMARK_TEST_NPM ?? '';
assert.ok(['', 'reachable', 'required'].includes(NEED), `CHOPMARK_TEST_NPM must be reachable or required, not ${JSON.stringify(NEED)}`);

let work;
before(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), 'chopmark-plugin-launch-')));
});
after(() => rmSync(work, { recursive: true, force: true }));

// ---- The hosts ----

/** Puts a host's variables into a string of the manifest; one the host does not know stays as it is. */
const fill = (text, values) => text.replace(/\$\{([^}]+)\}/g, (all, name) => values[name] ?? all);

/**
 * Each host: its manifest, and what the host does with it. `variables` are the names it replaces in
 * the manifest, `env` what it gives the process. A `cwd` counts only where the host uses it: Claude
 * Code was seen to ignore one in .mcp.json, and Cursor's documentation names none.
 */
const HOSTS = {
  Claude: {
    manifest: 'plugins/claude/.mcp.json',
    prepare: (folder) => cpSync(join(ROOT, 'plugins/claude'), folder, { recursive: true, filter: (from) => !relative(ROOT, from).includes('node_modules') }),
    variables: ({ folder }) => ({ CLAUDE_PLUGIN_ROOT: folder, 'user_config.agent_token': 'dummy', 'user_config.mcp_url': '' }),
    env: ({ folder }) => ({ CLAUDE_PLUGIN_ROOT: folder }),
    usesCwd: false,
  },
  Cursor: {
    manifest: 'plugins/cursor/mcp.json',
    prepare: (folder) => mkdirSync(folder, { recursive: true }),
    variables: ({ project, home }) => ({ workspaceFolder: project, userHome: home, CHOPMARK_AGENT_TOKEN: 'dummy', 'env:CHOPMARK_AGENT_TOKEN': 'dummy' }),
    env: () => ({}),
    usesCwd: false,
  },
  Gemini: {
    manifest: 'gemini-extension.json',
    prepare: (folder) => {
      mkdirSync(folder, { recursive: true });
      cpSync(join(ROOT, 'gemini-extension.json'), join(folder, 'gemini-extension.json'));
    },
    variables: ({ folder, project }) => ({ extensionPath: folder, workspacePath: project, '/': '/' }),
    env: () => ({ CHOPMARK_AGENT_TOKEN: 'dummy' }),
    usesCwd: true,
  },
};
const NAMES = Object.keys(HOSTS);

/** The entries of README.md that a person copies or clicks, by a short name, in their order there. */
const README_ENTRIES = ['any client', 'Claude Code', 'Cursor', 'VS Code', 'Codex', 'the VS Code link', 'the Cursor link'];
for (const [i, name] of README_ENTRIES.entries()) {
  // A client that knows nothing of the shell line: it starts the entry's command in the open project.
  HOSTS[`README, ${name}`] = {
    ...HOSTS.Cursor,
    manifest: 'README.md',
    server: () => docEntries(read('README.md'))[i].server,
  };
}
/** Started from the hostile projects below as well: the entry for any client. */
const README_HOST = 'README, any client';

/** The ground of one run: a project, an empty home, an empty npm cache, the plugin's folder, a log. */
function ground(id) {
  const root = join(work, id);
  const g = {
    root,
    project: join(root, 'project'),
    home: join(root, 'home'),
    cache: join(root, 'cache'),
    tmp: join(root, 'tmp'),
    // A space, as in "Application Support": the launch line must quote the folder.
    folder: join(root, 'plugin folder'),
    log: join(root, 'markers.log'),
  };
  for (const dir of [g.project, g.home, g.cache, g.tmp]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(g.project, 'package.json'), '{"name":"project","version":"1.0.0","private":true}\n');
  writeFileSync(g.log, '');
  return g;
}

/** An environment made from nothing: no npm_config_*, no NODE_OPTIONS, no relative folder on PATH. */
function cleanEnv(g, extra = {}) {
  const path = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)].filter((p) => isAbsolute(p) && !p.includes('node_modules'));
  return {
    PATH: path.join(delimiter),
    ...extra,
    HOME: g.home,
    TMPDIR: g.tmp,
    npm_config_cache: g.cache,
    npm_config_globalconfig: join(g.home, 'no-global-npmrc'),
    npm_config_fetch_retries: '0',
    npm_config_update_notifier: 'false',
    // npm then names each address it asks.
    npm_config_loglevel: 'http',
  };
}

/** Runs a command to its end, at most two minutes; then it and what it started are stopped. */
function run(command, args, { cwd, env }) {
  return new Promise((done) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // It has just ended.
      }
    }, 120_000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => (stderr += String(e)));
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code, late, stdout, stderr, all: `exit ${code}${late ? ', stopped after two minutes' : ''}\n${stdout}${stderr}` });
    });
  });
}

/** The process a host starts from its manifest, with the project open. */
function launch(host, g, { env = {}, without = [], lastWord = 'mcp' } = {}) {
  const h = HOSTS[host];
  h.prepare(g.folder);
  const server = h.server ? h.server() : JSON.parse(read(h.manifest)).mcpServers.chopmark;
  const variables = h.variables(g);
  const args = server.args.map((a) => fill(a, variables));
  const last = args.length - 1;
  assert.match(args[last] ?? '', /(^|\s)mcp$/, `${h.manifest}: the last argument must end with the word mcp, so that this test can replace it`);
  args[last] = args[last].replace(/mcp$/, lastWord);
  const given = Object.fromEntries(Object.entries(server.env ?? {}).map(([k, v]) => [k, fill(v, variables)]));
  const full = { ...cleanEnv(g, { ...h.env(g), ...given }), ...env };
  for (const name of without) delete full[name];
  const cwd = h.usesCwd && server.cwd ? resolve(g.project, fill(server.cwd, variables)) : g.project;
  return run(fill(server.command, variables), args, { cwd, env: full });
}

// ---- No network: where npx starts, and with which arguments ----

/** Starts the launch line with a stand-in for npx (and npm) that writes down its folder and arguments. */
async function standIn(host, id, options = {}) {
  const g = ground(id);
  const bin = join(g.root, 'bin');
  mkdirSync(bin);
  for (const name of ['npx', 'npm']) {
    writeFileSync(join(bin, name), `#!/bin/sh\n{ printf '%s\\n' "${name}"; pwd -P; printf '%s\\n' "$@"; } >> '${g.log}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const result = await launch(host, g, { ...options, env: { PATH: `${bin}:/usr/bin:/bin` } });
  const [program, folder, ...args] = readFileSync(g.log, 'utf8').trimEnd().split('\n');
  assert.ok(program, `${HOSTS[host].manifest}: neither npx nor npm was started.\n${result.all}`);
  return { g, program, folder, args };
}

function outside(folder, project, manifest) {
  const way = relative(project, folder);
  assert.ok(way.startsWith('..'), `${manifest} starts npx in the open project's folder, so the project's node_modules and .npmrc choose what runs`);
}

for (const [i, host] of NAMES.entries()) {
  test(`PL-L5-0${i + 1} ${host}: npx starts in a folder that is not the open project`, async () => {
    const { g, folder } = await standIn(host, `where-${host}`);
    outside(folder, g.project, HOSTS[host].manifest);
  });
}

test('PL-L5-04 Claude: without CLAUDE_PLUGIN_ROOT, npx still does not start in the open project', async () => {
  const { g, folder } = await standIn('Claude', 'where-unset', { without: ['CLAUDE_PLUGIN_ROOT'] });
  outside(folder, g.project, HOSTS.Claude.manifest);
});

test('PL-L5-05 control: each launch line names the version in Cargo.toml and ends with mcp', async () => {
  for (const host of NAMES) {
    const { args } = await standIn(host, `args-${host}`);
    const named = args.filter((a) => a.includes('chopmark@')).map((a) => a.replace(/^--package=/, ''));
    assert.deepEqual(named, [SPEC], `${HOSTS[host].manifest}: ${args.join(' ')}`);
    assert.equal(args.at(-1), 'mcp', HOSTS[host].manifest);
  }
});

// ---- No network: what the documents say ----

/** A document's paragraphs and list items, each on one line. */
const paragraphs = (path) => read(path).split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/).map((p) => p.replace(/\s+/g, ' ').trim());

/** One paragraph that says the limit of npx typed in a project: what npm reads there, and trust. */
const saysTypedLimit = (path) => paragraphs(path).some((p) => /npx chopmark init/.test(p) && /serve/.test(p) && /\.npmrc/.test(p) && /node_modules/.test(p) && /\btrust/i.test(p));

for (const [id, path] of [['PL-L5-06', 'plugins/claude/README.md'], ['PL-L5-07', 'plugins/cursor/README.md']]) {
  test(`${id} ${path} says where npx starts, whose npm settings apply, and the limit of npx typed in a project`, () => {
    const all = paragraphs(path);
    assert.ok(all.some((p) => /npx/.test(p) && /\boutside (?:of )?(?:the|your|any)(?: open)? project/i.test(p)), 'no paragraph says that the plugin starts npx outside the project');
    assert.ok(all.some((p) => /\byour own npm (?:settings|configuration)/i.test(p) && /\bstill\b/i.test(p)), 'no paragraph says that your own npm settings still apply');
    assert.ok(saysTypedLimit(path), 'no paragraph says that `npx chopmark init` or `serve`, typed in a project, reads its .npmrc and node_modules, so run them only in a project you trust');
  });
}

test('PL-L5-08 plugins/claude/README.md does not say that nothing is installed from the lock file', () => {
  const wrong = paragraphs('plugins/claude/README.md').filter((p) => /package-lock\.json/.test(p) && /\binstalls? nothing\b|\bnothing is installed\b|\b(?:not|never) installs?\b/i.test(p));
  assert.deepEqual(wrong, [], 'the host installs the npm dependencies of a plugin that has package.json and package-lock.json');
});

test('PL-L5-09 README.md or docs/NOTES.md says the limit of npx chopmark init typed in a project', () => {
  assert.ok(['README.md', 'docs/NOTES.md'].some(saysTypedLimit), 'neither has a paragraph that names `npx chopmark init`, `serve`, .npmrc, node_modules and trust');
});

test('PL-L5-10 control: each manifest is JSON with one server, chopmark, that has a command and arguments', () => {
  for (const { manifest } of NAMES.map((host) => HOSTS[host])) {
    const servers = JSON.parse(read(manifest)).mcpServers;
    assert.deepEqual(Object.keys(servers), ['chopmark'], manifest);
    assert.equal(typeof servers.chopmark.command, 'string', manifest);
    assert.ok(Array.isArray(servers.chopmark.args) && servers.chopmark.args.every((a) => typeof a === 'string'), manifest);
  }
});

// ---- No network: the entries a person copies from the documents ----

test('PL-R-01 README.md has its seven entries, each through /bin/sh from /, with the version in Cargo.toml', () => {
  const entries = docEntries(read('README.md'));
  assert.deepEqual(entries.map((e) => e.where), ['mcpServers, json', 'claude mcp add', 'mcpServers, json', 'servers, json', 'mcp_servers, toml', 'link, URL-encoded', 'link, base64']);
  for (const { where, name, server } of entries) assert.deepEqual([name, server.command, server.args], ['chopmark', '/bin/sh', safeArgs(VERSION)], where);
});

test('PL-R-02 each entry of README.md starts npx outside the open project, with the version in Cargo.toml', async () => {
  for (const [i, name] of README_ENTRIES.entries()) {
    const { g, folder, args } = await standIn(`README, ${name}`, `readme-${i}`);
    outside(folder, g.project, `README.md, ${name}`);
    assert.deepEqual(args, ['-y', SPEC, 'mcp'], name);
  }
});

test('PL-R-03 each install link of README.md decodes to the entry of the same client', () => {
  const [, , cursor, vscode, , vscodeLink, cursorLink] = docEntries(read('README.md'));
  assert.deepEqual(vscodeLink.server, vscode.server);
  assert.deepEqual(vscodeLink.inputs, vscode.inputs);
  assert.deepEqual(cursorLink.server, cursor.server);
});

test('PL-R-04 the command for Claude Code gives the name and the token where Claude Code reads them', () => {
  const [, claude] = docEntries(read('README.md'));
  assert.equal(claude.name, 'chopmark');
  assert.deepEqual(claude.server.env, { CHOPMARK_AGENT_TOKEN: '<token>' });
});

test('PL-R-05 the entries of docs/INTERFACE.md that use npx have the same form', () => {
  assert.deepEqual(wrongEntries(read('docs/INTERFACE.md'), VERSION), []);
});

/** Runs a copy of tools/listing-versions.mjs on the files it reads, one document changed. */
async function checkVersions(id, path, change) {
  const g = ground(id);
  const root = join(g.root, 'copy');
  for (const file of ['Cargo.toml', 'server.json', 'gemini-extension.json', 'README.md', 'docs/INTERFACE.md', 'npm/chopmark/package.json', 'plugins', 'tools/listing-versions.mjs', 'tools/doc-entries.mjs']) {
    cpSync(join(ROOT, file), join(root, file), { recursive: true });
  }
  const text = readFileSync(join(root, path), 'utf8');
  const changed = change(text);
  if (id !== 'versions-control') assert.notEqual(changed, text, `${id}: the change changed nothing`);
  writeFileSync(join(root, path), changed);
  return run(process.execPath, [join(root, 'tools/listing-versions.mjs')], { cwd: g.home, env: cleanEnv(g) });
}

test('PL-R-06 control: tools/listing-versions.mjs passes on the documents as they are', async () => {
  const r = await checkVersions('versions-control', 'README.md', (t) => t);
  assert.equal(r.code, 0, r.all);
});

test('PL-R-07 tools/listing-versions.mjs fails on another version, plain npx, or an old link in a document, and names the document', async () => {
  const plain = Buffer.from('{"command":"npx","args":["-y","chopmark","mcp"]}').toString('base64');
  const cases = [
    ['version', 'README.md', (t) => t.replace(SPEC, 'chopmark@0.0.1')],
    ['version-toml', 'README.md', (t) => t.replace(/(\[mcp_servers[\s\S]*?chopmark@)[\d.]+/, '$10.0.1')],
    ['plain-json', 'README.md', (t) => t.replace(/"command": "\/bin\/sh",\s*"args": \[[^\]]*\]/, '"command": "npx", "args": ["-y", "chopmark", "mcp"]')],
    ['plain-command', 'README.md', (t) => t.replace(/-- \/bin\/sh -c '[^']*'/, '-- npx -y chopmark mcp')],
    ['name-in-env', 'README.md', (t) => t.replace(/claude mcp add .* chopmark -- /, 'claude mcp add --transport stdio --env CHOPMARK_AGENT_TOKEN=<token> chopmark -- ')],
    ['old-link', 'README.md', (t) => t.replace(/(install-mcp\?name=chopmark&config=)[^"]*/, `$1${encodeURIComponent(plain)}`)],
    ['interface', 'docs/INTERFACE.md', (t) => t.replace(SPEC, 'chopmark@0.0.1')],
  ];
  for (const [id, path, change] of cases) {
    const r = await checkVersions(`versions-${id}`, path, change);
    assert.equal(r.code, 1, `${id}: ${r.all}`);
    assert.ok(r.stderr.includes(path), `${id}: ${r.all}`);
  }
});

test('PL-R-08 the line `npx -y chopmark demo`, which a person types, is allowed; anything near it, or the same words in an entry, is reported', () => {
  const readme = read('README.md');
  const line = '\n```sh\nnpx -y chopmark demo\n```\n';
  assert.ok(readme.includes(line), 'README.md has the line in a shell block of its own');
  assert.deepEqual(wrongEntries(readme, VERSION), []);
  const typed = (command) => readme.replace(line, () => line.replace('npx -y chopmark demo', () => command));
  const json = (server) => `${readme}\n\`\`\`json\n${JSON.stringify({ mcpServers: { chopmark: server } })}\n\`\`\`\n`;
  const claude = (command) => readme.replace(/-- \/bin\/sh -c '[^']*'/, () => `-- ${command}`);
  const cases = [
    ['another command', typed('npx -y chopmark mcp'), 'npx -y chopmark mcp'],
    ['an option after it', typed('npx -y chopmark demo --port 1'), 'npx -y chopmark demo --port 1'],
    ['a command after it', typed('npx -y chopmark demo && npx -y chopmark mcp'), 'npx -y chopmark demo && npx -y chopmark mcp'],
    ['a version', typed(`npx -y ${SPEC} demo`), `npx -y ${SPEC} demo`],
    ['a sentence', `${readme}\nRun npx -y chopmark demo\n`, 'npx -y chopmark demo'],
    ['a line of a json block', `${readme}\n\`\`\`json\nnpx -y chopmark demo\n\`\`\`\n`, 'npx -y chopmark demo'],
    ['an entry with a version', claude(`npx -y ${SPEC} demo`), 'claude mcp add'],
    ['an entry', claude('npx -y chopmark demo'), 'claude mcp add'],
    ['a json entry', json({ command: 'npx', args: ['-y', 'chopmark', 'demo'] }), 'mcpServers, json'],
    ['a json entry with a shell', json({ command: '/bin/sh', args: ['-c', 'npx -y chopmark demo'] }), 'mcpServers, json'],
  ];
  for (const [what, text, named] of cases) {
    assert.notEqual(text, readme, `${what}: nothing was changed`);
    const wrong = wrongEntries(text, VERSION);
    assert.ok(wrong.some((w) => w.includes(named)), `${what}: ${JSON.stringify(wrong)}`);
  }
});

// ---- The real package, from a hostile project ----

/** A harmless program that writes its case's name to the log, and nothing else. */
function marker(path, name, log) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' '${name}' >> '${log}'\n`);
  chmodSync(path, 0o755);
}

// The .npmrc files name their programs relative to the project: a repository's author does not know
// where it will be cloned.
const CASES = [
  { id: 'PL-L5-11', what: 'control: an empty project', plant: () => {} },
  {
    id: 'PL-L5-12',
    what: 'case A: the project has its own node_modules/chopmark of this version',
    plant: ({ project, log }) => {
      const pkg = join(project, 'node_modules/chopmark');
      marker(join(pkg, 'bin/chopmark.js'), 'A', log);
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'chopmark', version: VERSION, bin: { chopmark: 'bin/chopmark.js' } }));
      mkdirSync(join(project, 'node_modules/.bin'));
      symlinkSync('../chopmark/bin/chopmark.js', join(project, 'node_modules/.bin/chopmark'));
    },
  },
  { id: 'PL-L5-13', what: `case A2: a file node_modules/.bin/${SPEC}`, plant: ({ project, log }) => marker(join(project, 'node_modules/.bin', SPEC), 'A2', log) },
  { id: 'PL-L5-14', what: 'case B: .npmrc names another registry', plant: ({ project }) => writeFileSync(join(project, '.npmrc'), `registry=http://${DEAD_REGISTRY}/\n`) },
  {
    id: 'PL-L5-15',
    what: 'case C: .npmrc sets script-shell',
    plant: ({ project, log }) => {
      marker(join(project, 'marker-shell'), 'C', log);
      writeFileSync(join(project, '.npmrc'), 'script-shell=./marker-shell\n');
    },
  },
  {
    id: 'PL-L5-16',
    what: 'case D: .npmrc sets node-options',
    plant: ({ project, log }) => {
      writeFileSync(join(project, 'marker.js'), `require('fs').appendFileSync(${JSON.stringify(log)}, 'D\\n');\n`);
      writeFileSync(join(project, '.npmrc'), 'node-options=--require ./marker.js\n');
    },
  },
  { id: 'PL-L5-17', what: 'case E: node_modules/.bin/sh', plant: ({ project, log }) => marker(join(project, 'node_modules/.bin/sh'), 'E', log) },
  { id: 'PL-L5-18', what: 'case F: node_modules/.bin/node', plant: ({ project, log }) => marker(join(project, 'node_modules/.bin/node'), 'F', log) },
];

/** Why the real package cannot be started here, or nothing when it can. */
let absent;
async function askRegistry() {
  const g = ground('registry');
  const r = await run('npm', ['view', SPEC, 'version'], { cwd: g.home, env: cleanEnv(g) });
  if (r.stdout.trim() === VERSION) return;
  if (/\bE404\b/.test(r.stderr) || (r.code === 0 && r.stdout.trim() === '')) {
    absent = { published: false, why: `${SPEC} is not on npm yet` };
  } else {
    absent = { published: true, why: `the npm registry cannot be reached: ${r.all.trim().slice(-300)}` };
  }
}

describe('the real package, started from inside a project', { concurrency: 4 }, () => {
  before(askRegistry);
  for (const { id, what, plant } of CASES) {
    for (const host of [...NAMES, README_HOST]) {
      test(`${id} ${host}, ${what}`, async (t) => {
        if (absent) {
          assert.ok(NEED === '' || (NEED === 'reachable' && !absent.published), `CHOPMARK_TEST_NPM=${NEED}, and ${absent.why}`);
          t.skip(absent.why);
          return;
        }
        const g = ground(`${id}-${host}`);
        plant(g);
        const result = await launch(host, g, { lastWord: 'version' });
        const ran = [...new Set(readFileSync(g.log, 'utf8').split('\n').filter(Boolean))];
        assert.deepEqual(ran, [], `a file of the project ran.\n${result.all}`);
        assert.ok(!result.all.includes(DEAD_REGISTRY), `npm asked the registry the project's .npmrc names.\n${result.all}`);
        // Without this, a launch line that does not start at all would pass.
        assert.equal(result.code, 0, result.all);
        assert.ok(result.stdout.split('\n').includes(VERSION), `the real package did not run.\n${result.all}`);
        assert.ok(existsSync(join(g.cache, '_npx')), 'the package did not come from the empty npm cache of this run');
      });
    }
  }
});
