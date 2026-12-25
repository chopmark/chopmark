// What `chopmark demo` refuses (R-DEMO-1 and R-DEMO-12). Each refusal says what to do next and
// leaves nothing. Cases DEMO-61 to DEMO-68. Running as root, and a machine without Postgres, are
// unit tests in src/demo.rs: the tests do not become root, and cannot hide the usual places.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from './helpers/chopmark.ts';
import { demoEnv, flat, NO_TERMINAL, processesNaming, usual, walk, withGround, type DemoRun, type Ground } from './helpers/demo.ts';

const skip = NO_TERMINAL;

/** The demo ends with exit code 1, says all of `parts`, and leaves no file and no process. */
async function refuses(g: Ground, run: DemoRun, parts: RegExp[], where: string = g.tmp, output: () => string = run.shown): Promise<void> {
  const { code } = await run.finish();
  const said = flat(output());
  assert.equal(code, 1, said);
  for (const part of parts) assert.match(said, part);
  assert.doesNotMatch(said, /made up for this demo|\/changes\//);
  assert.deepEqual(readdirSync(where), []);
  assert.deepEqual(readdirSync(g.cwd), []);
  assert.deepEqual(walk(g.home), []);
  assert.deepEqual(processesNaming(g.root), []);
}

test('DEMO-61: every other option and argument is a usage error that names it and says that the demo only makes a new throwaway folder', async () => {
  await withGround(async (g) => {
    const given: [string[], string][] = [
      [['--dir', join(g.root, 'data')], '--dir'],
      [[`--dir=${join(g.root, 'data')}`], '--dir'],
      [['--tables', 'public.t'], '--tables'],
      [['--apply'], '--apply'],
      [['--replace'], '--replace'],
      [['--client', 'claude'], '--client'],
      [['--client-config', join(g.root, 'client.json')], '--client-config'],
      [['--actions', 'update'], '--actions'],
      [['--role-prefix', 'x'], '--role-prefix'],
      [['--approver', 'x'], '--approver'],
      [['--retention-days', '3'], '--retention-days'],
      [['postgres://localhost:1/x'], 'postgres://localhost:1/x'],
    ];
    const wrong: string[] = [];
    for (const [args, name] of given) {
      const result = await runCli(['demo', ...args], { cwd: g.cwd, env: { TMPDIR: g.tmp, HOME: g.home } });
      const said = flat(result.stderr);
      const ok = result.code === 2 && said.startsWith('chopmark: ') && said.includes(name) && /\bdemo\b/.test(said) && /\bnew\b/i.test(said) && /\bthrowaway\b/i.test(said) && /\bfolder\b/i.test(said);
      if (!ok) wrong.push(`${args.join(' ')}: exit ${result.code}: ${said}`);
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual([...walk(g.tmp), ...walk(g.cwd), ...walk(g.home)], []);
    assert.ok(!existsSync(join(g.root, 'data')) && !existsSync(join(g.root, 'client.json')));
  });
});

test('DEMO-62: chopmark help lists the command and its two options', async () => {
  await withGround(async (g) => {
    const { stdout } = await runCli(['help'], { cwd: g.cwd });
    assert.match(stdout, /^ {2}\S*(?: \S+)? demo\b/m);
    const own = /\nOptions for demo\n([^]*?)\n\n/.exec(stdout)?.[1] ?? '';
    assert.match(own, /--pg-bin\b/, stdout);
    assert.match(own, /--port\b/);
  });
});

test('DEMO-63: without a terminal, or with standard input or output elsewhere, the demo refuses: the passphrase goes to a person only', { skip }, async () => {
  await withGround(async (g) => {
    // Pipes on all three, as an agent runs it.
    const piped = await runCli(['demo', ...(await usual())], { cwd: g.cwd, env: { TMPDIR: g.tmp, HOME: g.home }, noTerminal: true });
    assert.equal(piped.code, 1, piped.stdout + piped.stderr);
    assert.match(flat(piped.stderr), /\bterminal\b/i);
    assert.match(flat(piped.stderr), /\bpassphrase\b/i);
    assert.deepEqual(readdirSync(g.tmp), []);
    const out = join(g.root, 'out.txt');
    const toFile = g.start(await usual(), { outputTo: out });
    await refuses(g, toFile, [/\bterminal\b/i], g.tmp, () => toFile.shown() + readFileSync(out, 'utf8'));
    await refuses(g, g.start(await usual(), { inputFrom: '/dev/null' }), [/\bterminal\b/i]);
  });
});

test('DEMO-64: a temporary folder inside a git repository: the demo refuses and names it', { skip }, async () => {
  await withGround(async (g) => {
    const project = join(g.root, 'project');
    const tmp = join(project, 'some', 'tmp');
    mkdirSync(tmp, { recursive: true, mode: 0o700 });
    execFileSync('git', ['init', '--quiet'], { cwd: project, env: demoEnv(g, { GIT_CONFIG_NOSYSTEM: '1' }) });
    await refuses(g, g.start(await usual(), { env: { TMPDIR: tmp } }), [/\bgit\b/i, /\brepository\b/i, /project\/some\/tmp/, /TMPDIR|temporary folder/i], tmp);
  });
});

test('DEMO-65: --pg-bin with an empty folder, or one without all three programs: the demo refuses, names the folder and what is missing, and says how to get them', { skip }, async () => {
  await withGround(async (g) => {
    const port = (await usual()).slice(2);
    const empty = join(g.root, 'empty');
    mkdirSync(empty);
    await refuses(g, g.start(['--pg-bin', empty, ...port]), [/\/empty\b/, /\binitdb\b/, /\bpg_ctl\b/, /\bpostgres\b/, /--pg-bin\b/, /\binstall\b/i]);
    const partly = join(g.root, 'partly');
    const ran = join(g.root, 'ran.txt');
    mkdirSync(partly);
    for (const program of ['initdb', 'postgres']) plant(partly, program, ran, '16.4');
    await refuses(g, g.start(['--pg-bin', partly, ...port]), [/\/partly\b/, /\bpg_ctl\b/]);
    await refuses(g, g.start(['--pg-bin', join(g.root, 'nowhere'), ...port]), [/\/nowhere\b/]);
  });
});

/** A stand-in for a program of Postgres: it answers --version, and writes down any other use. */
function plant(folder: string, program: string, ran: string, version: string): void {
  writeFileSync(join(folder, program), `#!/bin/sh\nif [ "$1" = --version ] || [ "$1" = -V ]; then echo '${program} (PostgreSQL) ${version}'; exit 0; fi\necho "$0 $*" >> '${ran}'\nexit 1\n`);
  chmodSync(join(folder, program), 0o755);
}

test('DEMO-66: --pg-bin with a Postgres older than 14: the demo refuses, names both versions, and makes no cluster with it', { skip }, async () => {
  await withGround(async (g) => {
    const old = join(g.root, 'old');
    const ran = join(g.root, 'ran.txt');
    mkdirSync(old);
    for (const program of ['initdb', 'pg_ctl', 'postgres']) plant(old, program, ran, '13.18');
    await refuses(g, g.start(['--pg-bin', old, ...(await usual()).slice(2)]), [/\b13\b/, /\b14\b/]);
    assert.ok(!existsSync(ran), existsSync(ran) ? readFileSync(ran, 'utf8') : '');
  });
});

test('DEMO-67: an option without its value, given twice, or with a port that is none, is a usage error', async () => {
  await withGround(async (g) => {
    const wrong: string[] = [];
    for (const [args, name] of [[['--port'], '--port'], [['--pg-bin'], '--pg-bin'], [['--port', '0'], '--port'], [['--port', '65536'], '--port'], [['--port', '1', '--port', '2'], '--port'], [['--pg-bin', 'a', '--pg-bin', 'b'], '--pg-bin']] as [string[], string][]) {
      const result = await runCli(['demo', ...args], { cwd: g.cwd, env: { TMPDIR: g.tmp, HOME: g.home } });
      if (result.code !== 2 || !result.stderr.includes(name) || /Unknown (?:option|command)/.test(result.stderr)) wrong.push(`${args.join(' ')}: exit ${result.code}: ${flat(result.stderr)}`);
    }
    assert.deepEqual(wrong, []);
    assert.deepEqual(walk(g.tmp), []);
  });
});

test('DEMO-68: init and serve do not take the demo\'s --pg-bin, and have no demo option of their own', async () => {
  await withGround(async (g) => {
    // The first line: without the command there is nothing whose parts could leak into the others.
    assert.match((await runCli(['help'], { cwd: g.cwd })).stdout, /\bdemo\b/);
    for (const command of ['init', 'serve']) {
      for (const option of ['--pg-bin=/x', '--demo']) {
        const result = await runCli([command, '--dir', join(g.root, 'none'), option], { cwd: g.cwd, noTerminal: true });
        assert.equal(result.code, 2, `${command} ${option}: ${result.stdout}${result.stderr}`);
        assert.ok(result.stderr.includes(option.split('=')[0]!), result.stderr);
      }
    }
    assert.ok(!existsSync(join(g.root, 'none')));
  });
});
