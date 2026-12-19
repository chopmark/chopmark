// The refactor's proof of no change in behaviour (plan section 8.1, REF-1 to REF-9), in one
// command: runs every case against a binary, compares with the baseline captured from B0
// (tests/fixtures/refactor-baseline/), prints one line per case and exits 1 on any
// difference. See tools/README-refactor-proof.md.
//
//   node tools/prove-refactor.mjs --binary <path>                 every case
//   node tools/prove-refactor.mjs --binary <path> --cases REF-4,REF-7
//   node tools/prove-refactor.mjs --binary <path> --skip REF-8b   (before plan step R4 only; said in the output)
//   node tools/prove-refactor.mjs --binary <B0> --write-baseline  capture the baseline
//   node tools/prove-refactor.mjs --from <work dir>               compare a run kept earlier, without running
//   node tools/prove-refactor.mjs --from <work dir> --renormalize  ...normalising its raw files again first
//
// Options: --keep-raw (keep the raw captures in the default work folder; with --work they are kept),
// --suite-files <a,b> (run only the suite's files whose names contain these words; the
// REF-1 line then says PARTIAL), --baseline <dir> (default tests/fixtures/refactor-baseline), --work <dir> (where the
// run's captures go; default a new folder in the system's temporary directory), --source <dir>
// (the source tree for REF-6; default this repository), --earlier-030 <path> and --earlier-020
// <path> (release binaries; default ~/.cache/chopmark-test/chopmark-0.3.0 and -0.2.0), --lock
// <dir> or --no-lock (the shared lock for Postgres runs; default CHOPMARK_PROOF_LOCK), --diffs <n>
// (differences printed per case; default 3; all of them are in <work>/report.txt).
//
// Release 0.4.0's rulings: tests/fixtures/proof-expected-0.4.0.json, always read, lists the
// changes listed capture items must carry, as exact text: init's paragraph (ruling P1-3, with
// B1) and the words at connect (rulings B6 and C1); AFTER_BASELINE below lists the test files the
// suite run leaves out because the baseline has nothing to compare them with. The tool's own
// tests: node --test tools/prove-refactor.test.ts. See tools/README-refactor-proof.md.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { compareSuite, describe, matchesEdit, NOT_COMPARABLE } from './capture-compare.mjs';
import { captureDeps, featuresWithoutRawValue } from './capture-deps.mjs';
import { normalizeRecords, packRecords, runRecords, unpackRecords } from './capture-records.mjs';
import { normalizeScenarios, packScenarios, runScenarios, unpackScenarios } from './capture-scenarios.mjs';
import { normalizeSuite, pack, ROOT, runSuite, sha256File, unpack } from './capture-suite.mjs';
import { normalizeUpgrade, packUpgrade, runUpgrade, unpackUpgrade } from './capture-upgrade.mjs';
import { lineDiff } from './normalize-capture.mjs';

const ALL = ['REF-1', 'REF-2', 'REF-3', 'REF-4', 'REF-5', 'REF-6', 'REF-7', 'REF-8c', 'REF-8b', 'REF-9'];
const PASSPHRASE = 'tests approve with this passphrase';

/**
 * Postgres test files written after the baseline was captured, each for a ruling. B0's run has
 * nothing to compare them with, so the suite run of REF-1 and REF-3 leaves them out, and REF-1's
 * line says so; the ordinary suite run checks them. A file goes here only when a ruling adds
 * it, never to hide a difference.
 */
const AFTER_BASELINE = [{ file: 'init-closing.test.ts', ruling: 'P1-3' }];

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name) => process.argv.includes(name);

// ---- the shared lock ---------------------------------------------------------------------

function takeLock(dir) {
  if (!dir) return () => {};
  mkdirSync(dirname(dir), { recursive: true });
  let waited = 0;
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      if (waited % 60 === 0) {
        let owner = '';
        try {
          owner = readFileSync(join(dir, 'owner'), 'utf8').trim();
        } catch {}
        console.error(`Waiting for the conformance lock ${dir} (held by: ${owner || 'unknown'}).`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15_000);
      waited += 15;
    }
  }
  writeFileSync(join(dir, 'owner'), `prove-refactor pid ${process.pid} ${new Date().toString()}\n`);
  let held = true;
  const release = () => {
    if (held) rmSync(dir, { recursive: true, force: true });
    held = false;
  };
  process.on('exit', release);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => (release(), process.exit(130)));
  return release;
}

// ---- running the captures ----------------------------------------------------------------

const NEEDS = {
  suite: ['REF-1', 'REF-3'],
  scenarios: ['REF-1', 'REF-3', 'REF-4', 'REF-7'],
  upgrade: ['REF-5', 'REF-9'],
  records: ['REF-2', 'REF-8c', 'REF-8b'],
  deps: ['REF-6'],
};

async function capture({ binary, work, cases, source, earlier030, earlier020, lock, suiteFiles = [] }) {
  const wanted = (part) => NEEDS[part].some((c) => cases.includes(c));
  const times = {};
  const release = ['suite', 'scenarios', 'upgrade', 'records'].some(wanted) ? takeLock(lock) : () => {};
  // A part that fails leaves its error beside the captures; the cases it serves are then "not run".
  const part = async (name, run) => {
    if (!wanted(name)) return;
    try {
      await run();
    } catch (error) {
      writeFileSync(join(work, `${name}.error.txt`), String(error?.stack ?? error));
      console.error(`  ${name} could not be captured: ${String(error?.message ?? error).split('\n')[0]}`);
    }
  };
  try {
    await part('suite', async () => {
      const t = Date.now();
      console.error('Running the conformance suite with capture (about three minutes)...');
      const meta = runSuite({ binary, raw: join(work, 'raw-suite'), earlier: existsSync(earlier020) ? earlier020 : undefined, only: suiteFiles, leaveOut: AFTER_BASELINE.map((a) => a.file) });
      console.error(`  ${meta.tests} tests, ${meta.pass} pass, ${meta.fail} fail, ${meta.skipped} skipped.`);
      writeFileSync(join(work, 'suite.json.gz'), pack(normalizeSuite(join(work, 'raw-suite'))));
      times.suite = Date.now() - t;
    });
    await part('scenarios', async () => {
      const t = Date.now();
      console.error('Running the fixed scenario (REF-4, REF-7)...');
      const raw = join(work, 'raw-scenarios');
      const result = await runScenarios({ binary, raw, passphrase: PASSPHRASE });
      writeFileSync(join(raw, 'raw.json'), JSON.stringify(result));
      writeFileSync(join(work, 'scenarios.json.gz'), packScenarios({ ...normalizeScenarios(result, raw), meta: { binary, binarySha256: sha256File(binary) } }));
      times.scenarios = Date.now() - t;
    });
    await part('upgrade', async () => {
      const t = Date.now();
      console.error('Running the upgrade from 0.3.0 and the downgrade to it (REF-5, REF-9)...');
      if (!existsSync(earlier030)) throw new Error(`No release 0.3.0 binary at ${earlier030}; give it with --earlier-030.`);
      const raw = join(work, 'raw-upgrade');
      writeFileSync(join(work, 'upgrade.json.gz'), packUpgrade(normalizeUpgrade(await runUpgrade({ binary, earlier: earlier030, raw }))));
      times.upgrade = Date.now() - t;
    });
    await part('records', async () => {
      const t = Date.now();
      console.error('Serving the fixture records (REF-2, REF-8)...');
      const raw = join(work, 'raw-records');
      const result = await runRecords({ binary, raw });
      writeFileSync(join(raw, 'raw.json'), JSON.stringify(result));
      writeFileSync(join(work, 'records.json.gz'), packRecords(normalizeRecords(result, raw, binary)));
      times.records = Date.now() - t;
    });
  } finally {
    release();
  }
  if (wanted('deps')) {
    const t = Date.now();
    writeFileSync(join(work, 'deps.json'), JSON.stringify(captureDeps({ source, audit: flag('--audit') }), null, 2));
    times.deps = Date.now() - t;
  }
  writeFileSync(join(work, 'run.json'), JSON.stringify({ binary, binarySha256: sha256File(binary), cases, times, at: new Date().toISOString() }, null, 2));
  return times;
}

// ---- comparing ---------------------------------------------------------------------------

const load = (dir, name, reader) => (existsSync(join(dir, name)) ? reader(readFileSync(join(dir, name))) : null);

/**
 * The machine's own network address in the certificate extension file the Postgres suite's harness
 * writes (login-policy.test.ts: `subjectAltName=IP:<address>`): a value of the machine, not of the
 * build. Normalised in that file only, on both sides (dispute D-3 of fix round 5, M6-rulings.md
 * Addendum 8). Anything else in the file is still compared.
 */
const MACHINE_ADDRESS_FILE = 'work/certs/remote.ext';
function withoutMachineAddress(suite) {
  for (const clusters of Object.values(suite?.files ?? {})) {
    for (const cluster of Object.values(clusters ?? {})) {
      const stored = cluster?.stored;
      if (stored && typeof stored[MACHINE_ADDRESS_FILE] === 'string') {
        stored[MACHINE_ADDRESS_FILE] = stored[MACHINE_ADDRESS_FILE].replace(/^subjectAltName=IP:\d{1,3}(?:\.\d{1,3}){3}$/m, 'subjectAltName=IP:<machine address>');
      }
    }
  }
  return suite;
}

/**
 * The changes the rulings of release 0.4.0 make to capture items, as exact text
 * (tests/fixtures/proof-expected-0.4.0.json). Always read: no option turns it off. Each lists the
 * items that must carry it, by case and item name, and is one edit of an item's baseline text:
 * - a paragraph (ruling P1-3, with B1): "\n" + its lines joined by "\n" + "\n", put right after
 *   the one place its `after` occurs;
 * - words said instead of others (rulings B6 and C1, "sentences"): `old`, which occurs once,
 *   replaced by `new`.
 * An edit whose place is not in the text exactly once gives undefined.
 */
const EXPECTED_0_4_0 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'proof-expected-0.4.0.json'), 'utf8'));
const onlyOnce = (text, part) => {
  const at = text.indexOf(part);
  return at >= 0 && text.indexOf(part, at + 1) < 0 ? at : -1;
};
const RULED = [
  ...(EXPECTED_0_4_0.paragraphs ?? []).map((p) => ({
    ruling: p.ruling,
    kind: 'the paragraph',
    items: p.items,
    edit: (text) => {
      const at = onlyOnce(text, p.after);
      if (at < 0) return undefined;
      const end = at + p.after.length;
      return `${text.slice(0, end)}\n${p.lines.join('\n')}\n${text.slice(end)}`;
    },
  })),
  ...(EXPECTED_0_4_0.sentences ?? []).map((s) => ({
    ruling: s.ruling,
    kind: 'the new words',
    items: s.items,
    edit: (text) => {
      const at = onlyOnce(text, s.old);
      return at < 0 ? undefined : text.slice(0, at) + s.new + text.slice(at + s.old.length);
    },
  })),
];

/** The listed changes, said for a finding: "the paragraph of ruling P1-3", "the new words of ruling B6". */
const named = (listed) => listed.map((r) => `${r.kind} of ruling ${r.ruling}`).join(' and ');

/** How an intended finding is named: the plan step, or the rulings of the listed changes. */
const intent = (f) => (f.ruling ? `ruling ${f.ruling}` : `plan ${f.expected}`);

function compareItems(base, cand, filter, label, expected = [], c = '') {
  const findings = [];
  const keys = [...new Set([...Object.keys(base), ...Object.keys(cand)])].filter(filter);
  // An item a ruled change lists must be there: one that neither side holds cannot show it.
  for (const r of RULED) {
    for (const i of r.items) {
      if (i.case === c && !keys.includes(i.item)) findings.push({ what: `${label}${i.item}: not captured, so ${named([r])} cannot be checked` });
    }
  }
  for (const k of keys) {
    // An item a ruled change lists is right only when it is the baseline with every listed
    // change made, exactly, in its one place. Without them, or with anything else changed, it is
    // different.
    const listed = RULED.filter((r) => r.items.some((i) => i.case === c && i.item === k));
    if (listed.length) {
      const rulings = [...new Set(listed.map((r) => r.ruling))].join(', ');
      const want = listed.reduce((text, r) => (text === undefined ? undefined : r.edit(text)), base[k]);
      if (want !== undefined && cand[k] === want) findings.push({ what: `${label}${k}, as ruling ${rulings} intends`, expected: rulings, ruling: rulings, diff: lineDiff(base[k], cand[k]) });
      else if (cand[k] !== undefined && cand[k] === base[k]) findings.push({ what: `${label}${k}: ${named(listed)} ${listed.length > 1 || listed[0].kind === 'the new words' ? 'are' : 'is'} missing` });
      else if (want === undefined) findings.push({ what: `${label}${k}: the baseline does not hold, exactly once, the place of ${named(listed)}`, diff: lineDiff(base[k] ?? '', cand[k] ?? '', { max: 20 }) });
      else findings.push({ what: `${label}${k} is not the baseline with ${named(listed)}`, diff: lineDiff(want, cand[k] ?? '', { max: 20 }) });
      continue;
    }
    if (base[k] === cand[k]) continue;
    if (base[k] === undefined) findings.push({ what: `${label}${k}: only in the candidate`, diff: lineDiff('', cand[k], { max: 20 }) });
    else if (cand[k] === undefined) findings.push({ what: `${label}${k}: missing in the candidate`, diff: lineDiff(base[k], '', { max: 20 }) });
    else {
      // A difference a plan step makes on purpose, matched exactly (tests/fixtures/refactor-expected.json).
      const entry = expected.find((e) => !e.used && e.case === c && e.item === k && matchesEdit(e, base[k], cand[k]));
      if (entry) entry.used = true;
      findings.push({ what: `${label}${k}${entry ? `, as plan ${entry.step} intends` : ''}`, ...(entry ? { expected: entry.step } : {}), diff: lineDiff(base[k], cand[k]) });
    }
  }
  return findings;
}

function failedChecks(checks, ids) {
  return checks.filter((c) => ids.includes(c.id ?? '') && !c.ok).map((c) => ({ what: `check failed: ${c.name}`, diff: c.detail ? `    ${c.detail}` : '' }));
}

/** Each case: { status: 'same' | 'different' | 'not comparable' | 'not run', summary, findings, notComparable }. */
function compareAll(baselineDir, work, cases, expected = []) {
  const result = {};
  const set = (c, all, notComparable = [], summary = '') => {
    const findings = all.filter((f) => !f.expected);
    const intended = all.filter((f) => f.expected);
    const steps = [...new Set(intended.filter((f) => !f.ruling).map((f) => f.expected))].sort().join(', ');
    const rulings = [...new Set(intended.filter((f) => f.ruling).map((f) => f.ruling))].sort().join(', ');
    const why = [steps && `plan ${steps}`, rulings && `ruling ${rulings}`].filter(Boolean).join(', ');
    const status = findings.length ? 'different' : intended.length ? `expected (${why})` : notComparable.length ? 'same, apart from what is not comparable' : 'same';
    result[c] = { status, findings, expected: intended, notComparable, summary };
  };
  const errors = ['suite', 'scenarios', 'upgrade', 'records']
    .filter((p) => existsSync(join(work, `${p}.error.txt`)))
    .map((p) => `${p}: ${readFileSync(join(work, `${p}.error.txt`), 'utf8').split('\n')[0]}`);
  const missing = (c, what) => (result[c] = { status: 'not run', findings: [{ what: [what, ...errors].join('; ') }], expected: [], notComparable: [], summary: what });
  const bSuite = withoutMachineAddress(load(baselineDir, 'suite.json.gz', unpack));
  const cSuite = withoutMachineAddress(load(work, 'suite.json.gz', unpack));
  const bSc = load(baselineDir, 'scenarios.json.gz', unpackScenarios);
  const cSc = load(work, 'scenarios.json.gz', unpackScenarios);
  const bUp = load(baselineDir, 'upgrade.json.gz', unpackUpgrade);
  const cUp = load(work, 'upgrade.json.gz', unpackUpgrade);
  const bRec = load(baselineDir, 'records.json.gz', unpackRecords);
  const cRec = load(work, 'records.json.gz', unpackRecords);
  const bDeps = load(baselineDir, 'deps.json', (b) => JSON.parse(b.toString()));
  const cDeps = load(work, 'deps.json', (b) => JSON.parse(b.toString()));
  // An entry that needs another case (`needs`) is honoured only when that case ran in this
  // invocation: the R4 entry for REF-1 accepts one missing apply session, which is sound only
  // while REF-8b checks that approving the MySQL record opened none (audit R1, the proof tool, 1).
  expected = expected.filter((e) => {
    const honoured = !e.needs || (cases.includes(e.needs) && Boolean(cRec));
    if (!honoured) e.notHonoured = `${e.needs} did not run`;
    return honoured;
  });

  // REF-1 and REF-3 read the same captures: the suite's clusters and the scenario's.
  const clusters = (suite, sc, rec) => ({
    files: { ...(suite?.files ?? {}), ...(sc?.cluster ? { 'capture-scenarios.mjs': { 'cluster-1': sc.cluster } } : {}), ...(rec?.cluster ? { 'capture-records.mjs': { 'cluster-1': rec.cluster } } : {}) },
  });
  if (cases.includes('REF-1') || cases.includes('REF-3')) {
    if (!bSuite || !cSuite || !bSc || !cSc) {
      for (const c of ['REF-1', 'REF-3']) if (cases.includes(c)) missing(c, 'the suite or the scenario was not captured, in the baseline or in this run');
    } else {
      // A run of some test files only (--suite-files) is compared with the same files of the
      // baseline, and says so: it is never the whole proof.
      const only = cSuite.meta.only ?? [];
      const partial = only.length > 0;
      const baseSuite = partial ? { ...bSuite, files: Object.fromEntries(Object.entries(bSuite.files).filter(([f]) => only.some((o) => f.includes(o)))) } : bSuite;
      // The records run's cluster counts only when this run made it (REF-2 or REF-8 asked).
      const { differences: unexpected, notComparable, expected: intended } = compareSuite(clusters(baseSuite, bSc, cRec ? bRec : null), clusters(cSuite, cSc, cRec), NOT_COMPARABLE, expected);
      const differences = [...unexpected, ...intended];
      const ref1 = (f) => ['sessions', 'loops', 'refused', 'file', 'cluster', 'capture'].includes(f.aspect);
      const results = [];
      const bm = bSuite.meta;
      const cm = cSuite.meta;
      if (!partial && (JSON.stringify(bm.failed) !== JSON.stringify(cm.failed) || bm.pass !== cm.pass || bm.skipped !== cm.skipped || bm.tests !== cm.tests)) {
        results.push({ what: `the suite's results differ: baseline ${bm.tests} tests, ${bm.pass} pass, ${bm.skipped} skipped, failed [${bm.failed.join('; ')}]; this run ${cm.tests}, ${cm.pass}, ${cm.skipped}, failed [${cm.failed.join('; ')}]` });
      }
      if (partial && cm.failed.length) results.push({ what: `tests failed in this partial run: ${cm.failed.join('; ')}` });
      const leftOut = (cm.leftOut ?? []).map((f) => `${f} (ruling ${AFTER_BASELINE.find((a) => a.file === f)?.ruling ?? '?'})`);
      const summary = `${partial ? `PARTIAL suite run, only files matching ${only.join(', ')}: ` : 'suite run: '}${cm.tests} tests, ${cm.pass} pass, ${cm.fail} fail, ${cm.skipped} skipped${leftOut.length ? `; left out, written after the baseline: ${leftOut.join(', ')}` : ''}${cRec ? '' : "; the records run's statements not compared, since REF-2 and REF-8 were not asked"}`;
      if (cases.includes('REF-1')) set('REF-1', [...results, ...differences.filter(ref1)], notComparable.filter(ref1), summary);
      if (cases.includes('REF-3')) set('REF-3', differences.filter((f) => !ref1(f)), notComparable.filter((f) => !ref1(f)));
    }
  }
  if (cases.includes('REF-4') || cases.includes('REF-7')) {
    for (const c of ['REF-4', 'REF-7']) {
      if (!cases.includes(c)) continue;
      if (!bSc || !cSc) missing(c, 'the scenario was not captured, in the baseline or in this run');
      else set(c, compareItems(bSc.items, cSc.items, (k) => k.startsWith(`${c} `), '', expected, c));
    }
  }
  for (const c of ['REF-5', 'REF-9']) {
    if (!cases.includes(c)) continue;
    if (!bUp || !cUp) missing(c, 'the upgrade case was not captured, in the baseline or in this run');
    else set(c, [...failedChecks(cUp[c].checks.map((x) => ({ ...x, id: c })), [c]), ...compareItems(bUp[c].items, cUp[c].items, () => true, '', expected, c)]);
  }
  if (cases.includes('REF-2') || cases.includes('REF-8c') || cases.includes('REF-8b')) {
    if (!bRec || !cRec) for (const c of ['REF-2', 'REF-8c', 'REF-8b']) cases.includes(c) && missing(c, 'the records case was not captured, in the baseline or in this run');
    else {
      if (cases.includes('REF-2')) set('REF-2', [...failedChecks(cRec.checks, ['REF-2']), ...compareItems(bRec.items, cRec.items, (k) => !k.startsWith('ref8'), '', expected, 'REF-2')]);
      if (cases.includes('REF-8c')) set('REF-8c', failedChecks(cRec.checks, ['REF-8c']));
      // New behaviour of plan step R4: its own checks only (B0's answers are not the reference).
      if (cases.includes('REF-8b')) set('REF-8b', failedChecks(cRec.checks, ['REF-8b']), [], 'new in plan step R4; red on B0 by design');
    }
  }
  if (cases.includes('REF-6')) {
    if (!bDeps || !cDeps) missing('REF-6', 'the dependencies were not captured, in the baseline or in this run');
    else {
      const f = [];
      for (const k of ['tree', 'treeAllTargets']) if (bDeps[k] !== cDeps[k]) f.push({ what: `cargo tree (${k === 'tree' ? 'this platform' : 'every platform'}) differs`, diff: lineDiff(bDeps[k], cDeps[k]) });
      if (bDeps.cargoLockSha256 !== cDeps.cargoLockSha256) f.push({ what: `Cargo.lock differs (sha256 ${bDeps.cargoLockSha256} in B0, ${cDeps.cargoLockSha256} now)` });
      if (featuresWithoutRawValue(bDeps.features) !== featuresWithoutRawValue(cDeps.features)) f.push({ what: 'the features in the tree differ (other than serde_json "raw_value")', diff: lineDiff(featuresWithoutRawValue(bDeps.features), featuresWithoutRawValue(cDeps.features)) });
      const nc = cDeps.audit ? [] : [{ what: 'tools/audit.sh was not run (pass --audit; it installs cargo-audit into .tools/ the first time and fetches the advisory database)' }];
      if (cDeps.audit && cDeps.audit.exit !== 0) f.push({ what: `tools/audit.sh failed (exit ${cDeps.audit.exit})`, diff: cDeps.audit.output.split('\n').slice(-20).join('\n') });
      set('REF-6', f, nc);
    }
  }
  return result;
}

function report(result, { diffs, skipped }) {
  const lines = [];
  let failed = false;
  for (const c of ALL) {
    if (skipped.includes(c)) {
      lines.push(`${c.padEnd(7)} skipped by request (--skip ${c})`);
      continue;
    }
    const r = result[c];
    if (!r) continue;
    const word = r.status;
    if (r.status === 'different' || r.status === 'not run') failed = true;
    const extra = [r.findings.length ? `${r.findings.length} difference(s)` : '', r.expected.length ? `${r.expected.length} expected` : '', r.notComparable.length ? `${r.notComparable.length} not comparable` : '', r.summary].filter(Boolean).join('; ');
    lines.push(`${c.padEnd(7)} ${word}${extra ? ` (${extra})` : ''}`);
  }
  const detail = [];
  for (const c of ALL) {
    const r = result[c];
    if (!r) continue;
    for (const f of r.findings) detail.push(`[${c}] ${f.file ? describe(f) : `${f.what}${f.diff ? `\n${f.diff.replace(/^/gm, '    ')}` : ''}`}`);
    for (const f of r.expected) detail.push(`[${c}] expected (${intent(f)}): ${f.file ? describe(f) : `${f.what}${f.diff ? `\n${f.diff.replace(/^/gm, '    ')}` : ''}`}`);
    for (const f of r.notComparable) detail.push(`[${c}] not comparable: ${f.file ? describe(f) : f.what}${f.reason ? ` (${f.reason})` : ''}`);
  }
  const shown = [];
  for (const c of ALL) {
    const r = result[c];
    if (!r) continue;
    for (const f of r.findings.slice(0, diffs)) shown.push(`[${c}] ${f.file ? describe(f) : `${f.what}${f.diff ? `\n${f.diff.replace(/^/gm, '    ')}` : ''}`}`);
    if (r.findings.length > diffs) shown.push(`[${c}] ... and ${r.findings.length - diffs} more in the report.`);
    // Every expected difference is printed whole: a person sees each one, every time.
    for (const f of r.expected) shown.push(`[${c}] expected (${intent(f)}): ${f.file ? describe(f) : `${f.what}${f.diff ? `\n${f.diff.replace(/^/gm, '    ')}` : ''}`}`);
    for (const f of r.notComparable) shown.push(`[${c}] not comparable: ${f.file ? `${f.file}: ${f.what}` : f.what}${f.reason ? `\n    why: ${f.reason}` : ''}`);
  }
  return { lines, detail, shown, failed };
}

// ---- command line ------------------------------------------------------------------------

const baselineDir = resolve(arg('--baseline') ?? join(ROOT, 'tests', 'fixtures', 'refactor-baseline'));
const from = arg('--from');
const binary = arg('--binary') && resolve(arg('--binary'));
const skipped = (arg('--skip') ?? '').split(',').filter(Boolean);
const asked = (arg('--cases') ?? ALL.join(',')).split(',').filter(Boolean).flatMap((c) => (c === 'REF-8' ? ['REF-8c', 'REF-8b'] : [c]));
const cases = asked.filter((c) => !skipped.includes(c));
const diffs = Number(arg('--diffs') ?? 3);
const unknown = asked.filter((c) => !ALL.includes(c));
if ((!from && !binary) || unknown.length) {
  console.error(`usage: node tools/prove-refactor.mjs --binary <path> [--cases ${ALL.join(',')}] [--skip ...] [--write-baseline] | --from <work dir>`);
  process.exit(2);
}
const started = Date.now();
let work = from ? resolve(from) : resolve(arg('--work') ?? mkdtempSync(join(tmpdir(), 'chopmark-proof-')));
if (from && flag('--renormalize')) {
  // The run's captures normalised again from its raw files, by the rules as they are now.
  if (existsSync(join(work, 'raw-suite', 'meta.json'))) writeFileSync(join(work, 'suite.json.gz'), pack(normalizeSuite(join(work, 'raw-suite'))));
  const reread = (name) => JSON.parse(readFileSync(join(work, name, 'raw.json'), 'utf8'));
  const run = existsSync(join(work, 'run.json')) ? JSON.parse(readFileSync(join(work, 'run.json'), 'utf8')) : {};
  if (existsSync(join(work, 'raw-scenarios', 'raw.json'))) writeFileSync(join(work, 'scenarios.json.gz'), packScenarios({ ...normalizeScenarios(reread('raw-scenarios'), join(work, 'raw-scenarios'), run.binary), meta: { binary: run.binary, binarySha256: run.binarySha256 } }));
  if (existsSync(join(work, 'raw-upgrade', 'raw.json'))) writeFileSync(join(work, 'upgrade.json.gz'), packUpgrade(normalizeUpgrade(reread('raw-upgrade'))));
  if (existsSync(join(work, 'raw-records', 'raw.json'))) writeFileSync(join(work, 'records.json.gz'), packRecords(normalizeRecords(reread('raw-records'), join(work, 'raw-records'), run.binary)));
  console.error(`Normalised ${work} again.`);
}
if (!from) {
  mkdirSync(work, { recursive: true });
  const lock = flag('--no-lock') ? null : (arg('--lock') ?? process.env.CHOPMARK_PROOF_LOCK ?? null);
  if (!lock) console.error('No conformance lock is used (--no-lock, or no lock folder is known): make sure no other Postgres run is going.');
  await capture({
    binary,
    work,
    cases,
    source: resolve(arg('--source') ?? ROOT),
    earlier030: arg('--earlier-030') ?? join(homedir(), '.cache', 'chopmark-test', 'chopmark-0.3.0'),
    earlier020: arg('--earlier-020') ?? join(homedir(), '.cache', 'chopmark-test', 'chopmark-0.2.0'),
    lock,
    suiteFiles: (arg('--suite-files') ?? '').split(',').filter(Boolean),
  });
}
if (flag('--write-baseline') && arg('--suite-files')) {
  console.error('A baseline is never written from a partial suite run.');
  process.exit(2);
}
if (flag('--write-baseline')) {
  mkdirSync(baselineDir, { recursive: true });
  for (const name of ['suite.json.gz', 'scenarios.json.gz', 'upgrade.json.gz', 'records.json.gz', 'deps.json']) {
    if (existsSync(join(work, name))) writeFileSync(join(baselineDir, name), readFileSync(join(work, name)));
  }
  const run = JSON.parse(readFileSync(join(work, 'run.json'), 'utf8'));
  writeFileSync(join(baselineDir, 'manifest.json'), JSON.stringify({ ...run, note: 'Captured from B0 by tools/prove-refactor.mjs --write-baseline (tools/README-refactor-proof.md).' }, null, 2) + '\n');
  console.log(`Wrote the baseline to ${baselineDir} from ${work}.`);
  process.exit(0);
}
const expectedFile = resolve(arg('--expected') ?? join(ROOT, 'tests', 'fixtures', 'refactor-expected.json'));
const expected = existsSync(expectedFile) ? JSON.parse(readFileSync(expectedFile, 'utf8')).expected.map((e) => ({ ...e, used: false })) : [];
const result = compareAll(baselineDir, work, cases, expected);
// A run's raw captures are about 200 MB; unless they were asked to be kept (--work or
// --keep-raw), only the normalised captures and the report stay (about 1 MB).
if (!from && !arg('--work') && !flag('--keep-raw')) {
  for (const name of ['raw-suite', 'raw-scenarios', 'raw-upgrade', 'raw-records']) rmSync(join(work, name), { recursive: true, force: true });
}
const { lines, detail, shown, failed } = report(result, { diffs, skipped });
// An expected difference that did not happen fails nothing (a build before that plan step
// shows none), but it is said.
for (const e of expected) {
  if (e.notHonoured && result[e.case]) lines.push(`        (expected difference of plan ${e.step} in ${e.case} not honoured: ${e.notHonoured})`);
  else if (!e.used && result[e.case]) lines.push(`        (expected difference of plan ${e.step} not seen in ${e.case}: ${e.item ?? e.path ?? e.who})`);
}
writeFileSync(join(work, 'report.txt'), [...lines, '', ...detail].join('\n') + '\n');
console.log(`Refactor proof: ${binary ?? '(an earlier run)'} against the baseline in ${baselineDir}`);
for (const l of lines) console.log(l);
if (shown.length) console.log(`\n${shown.join('\n\n')}`);
console.log(`\nEvery difference: ${join(work, 'report.txt')}. Took ${Math.round((Date.now() - started) / 1000)} s.`);
process.exit(failed ? 1 : 0);
