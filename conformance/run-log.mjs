// Loaded into every test file's process by conformance/run.mjs (node --import). Two jobs, each
// only when the runner set its variable; without either it does nothing.
//
// CHOPMARK_TEST_RUN_LOG: writes each throwaway directory a test makes (fs.mkdtempSync with the
// chopmark-test- prefix) to the run's log, so that the runner's cleanup touches only the
// directories and processes of its own run, never another suite's (audit R1, runner hazards).
//
// CHOPMARK_TEST_PROGRESS: writes a line to that file when the test file starts, when each of its
// tests starts and ends (ok or not ok, and how long it took), and when the file's process ends.
// The runner prints these lines as they come, so a test that never ends is named while it runs
// (ruling P3-7): Node's runner reports a file's results only once the file is done.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';

const log = process.env.CHOPMARK_TEST_RUN_LOG;
if (log) {
  const make = fs.mkdtempSync;
  fs.mkdtempSync = function (prefix, ...rest) {
    const dir = make.call(this, prefix, ...rest);
    if (String(prefix).includes('chopmark-test-')) fs.appendFileSync(log, `${dir}\n`);
    return dir;
  };
  // Test files import { mkdtempSync } from 'node:fs': their bindings follow the patched one.
  syncBuiltinESMExports();
}

const progress = process.env.CHOPMARK_TEST_PROGRESS;
// Only in a test file's own process, which Node's runner starts with NODE_TEST_CONTEXT set; the
// runner's own process has no tests.
if (progress && (process.env.NODE_TEST_CONTEXT ?? '').startsWith('child')) {
  const { afterEach, beforeEach } = await import('node:test');
  const file = basename(process.argv[1] ?? 'unknown');
  /** One line of tab-separated fields: the event, the file, then the rest. Tabs and line breaks in a field become spaces. */
  const write = (event, ...rest) => {
    try {
      fs.appendFileSync(progress, `${[event, file, ...rest].map((f) => String(f).replace(/[\t\r\n]+/g, ' ')).join('\t')}\n`);
    } catch {
      // A line not written is only a line the runner does not print; the test goes on.
    }
  };
  const name = (t) => t.fullName ?? t.name;
  const started = new Map();
  /** The tests that ended not ok, by full name ("parent > child"). */
  const failed = new Set();
  write('file');
  beforeEach((t) => {
    started.set(name(t), Date.now());
    write('start', name(t));
  });
  afterEach((t) => {
    const own = name(t);
    const ms = Date.now() - (started.get(own) ?? Date.now());
    // Node marks a test whose subtests failed as failed only after its hooks have run, so here it
    // still looks passed. Its line says "not ok", as Node's own report does (ruling Y3).
    const bad = t.passed === false || [...failed].some((f) => f.startsWith(`${own} > `));
    if (bad) failed.add(own);
    write('end', own, bad ? 'not ok' : 'ok', ms);
  });
  process.on('exit', (code) => write('exit', code));
}
