// Loaded into every test file's process by conformance/run.mjs (node --import): writes each
// throwaway directory a test makes (fs.mkdtempSync with the chopmark-test- prefix) to the
// run's log, CHOPMARK_TEST_RUN_LOG, so that the runner's cleanup touches only the
// directories and processes of its own run, never another suite's (audit R1, runner hazards).
// Without that variable it does nothing.

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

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
