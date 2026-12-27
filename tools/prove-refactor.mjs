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
// B1) and the words at connect (rulings B6 and C1); the edits of the statements, records and
// configurations the second Postgres round makes (P2-2, P2-3, A3), the test file whose
// expectations it changed, and REF-9's expected result after A1; round P3's statements (P3-A3,
// P3-A2, P3-2; an "inside" entry puts a part in one statement, named by its sha256) and the test
// file whose cases run a session again (P3-B4, the part "again"); those of its Addendum 3 (P3-C6,
// P3-C7, P3-C3; an "existing-role" entry gives init's ALTER ROLE of a role that exists other words
// and puts the role's two resets after it) and init --replace's printed SQL; those of its last pass (P3-F6,
// a line of init --replace's summary; P3-H1, a "pageScript" entry: the review app's script, by the exact
// old and new path and integrity, in every response that names it); those of the page states (U1, a
// second "pageScript" entry after P3-H1's; U1, U4, U7 and U8, a "pageStyle" entry: the one stylesheet,
// by the exact old and new text and hash, in every page and header; U8, two reasons on the Agent
// page); those of the decide path (X1, the health check's loop as the writer, a "loop-role" entry, and
// the reader's check beside it, a "beside-loop" entry; X1, a third "pageScript" entry; X6, six more
// reasons on the Agent page; Y1, the health answer's field for the reader); those of the owner's decisions
// (R1 and R2, a fourth "pageScript" entry; R1, a second "pageStyle" entry after the first; R8, the help's
// last line on the build that ships); and those of the version commit (RELEASE-0.4.0: the version in five
// forms, as "sentences", and in what the release is built from, a "deps" entry, REF-6's one kind, below);
// AFTER_BASELINE below lists the
// test files the suite run leaves out because the baseline has nothing to compare them with. The tool's own
// tests: node --test tools/prove-refactor.test.ts. See tools/README-refactor-proof.md.

import { createHash } from 'node:crypto';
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
const AFTER_BASELINE = [
  { file: 'init-closing.test.ts', ruling: 'P1-3' },
  { file: 'value-limit.test.ts', ruling: 'P2-1' },
  { file: 'sealed-marker.test.ts', ruling: 'P2-2' },
  { file: 'seal-upgrade.test.ts', ruling: 'P2-2' },
  { file: 'replace-sessions.test.ts', ruling: 'P2-3' },
  { file: 'two-witnesses.test.ts', ruling: 'P2-E1' },
  // The stdio bridge, `chopmark mcp`: a command B0 does not have.
  { file: 'stdio-bridge.test.ts', ruling: 'S1-4' },
  { file: 'stdio-bridge-token.test.ts', ruling: 'S1-2' },
  { file: 'stdio-bridge-address.test.ts', ruling: 'S1-3' },
  { file: 'stdio-bridge-bounds.test.ts', ruling: 'S1-7' },
  // Its audit's fixes (Addendum 2 of the S1 rulings, H1 to H3).
  { file: 'stdio-bridge-audit.test.ts', ruling: 'S1-H1' },
  // Who may change a role that exists before init, on each version of Postgres (P3-2 and P3-3).
  { file: 'init-existing-roles.test.ts', ruling: 'P3-2' },
  // Addendum 1 of the P3 rulings: init refuses a server older than 14 (A1); a schema where
  // everyone may create objects is reported (A3).
  { file: 'init-minimum-version.test.ts', ruling: 'P3-A1' },
  { file: 'privileges-create.test.ts', ruling: 'P3-A3' },
  // Addendum 3 of the P3 rulings: the version is never guessed (C2); what the report says of a
  // schema where everyone may create, and who must run what (C1, with C7 to C9); the roles carry no
  // settings of their own (C3, with C4's line on a refused login); who else can change the roles,
  // and three of init's refusals and notes (C4, with C5, C6 and C10).
  { file: 'server-version.test.ts', ruling: 'P3-C2' },
  { file: 'schema-create-report.test.ts', ruling: 'P3-C1' },
  { file: 'role-settings.test.ts', ruling: 'P3-C3' },
  { file: 'init-role-findings.test.ts', ruling: 'P3-C4' },
  // The page states (U1-rulings-page-states.md, U1 to U8 and Addendum 1, V1 to V4): a state in which
  // deciding is off, a decision that cannot be sent then, a page open when the state changes, long values.
  { file: 'page-states.test.ts', ruling: 'U1' },
  // The decide path (Addendum 2 of the page states' rulings, X1 to X4; Addendum 4, Y2): whether deciding
  // is off is asked of the writer, when a decision arrives too; the reader alone down; what is answered.
  { file: 'page-decide.test.ts', ruling: 'X1' },
  // The owner's decisions of 21 December (R1-rulings-owner-decisions.md): a person closes a change
  // Chopmark cannot decide (R1); an outage does not take "cannot decide" away (R27); the help's line of
  // the databases a build supports, and init on Postgres without MySQL's preview notice (R8).
  { file: 'close-unknown.test.ts', ruling: 'R1' },
  { file: 'close-outage.test.ts', ruling: 'R27' },
  { file: 'preview-notice.test.ts', ruling: 'R8' },
  // Addenda 9 and 10 of those rulings: a held lock does not take "cannot decide" away (R33); the order
  // of "Needs a look" is stable (R39).
  { file: 'close-lock-held.test.ts', ruling: 'R33' },
  { file: 'inbox-order.test.ts', ruling: 'R39' },
  // The third security audit (design section 31): the marker tables while init runs, SQL/JSON
  // expressions, and a default operator class added for a built-in type.
  { file: 'marker-gap.test.ts', ruling: 'PG-L1' },
  { file: 'json-code.test.ts', ruling: 'PG-L2' },
  { file: 'json-operator-class.test.ts', ruling: 'PG-L3' },
  { file: 'operator-class-reach.test.ts', ruling: 'PG-L2' },
  { file: 'foreign-key-cast.test.ts', ruling: 'PG-L4' },
  { file: 'primary-key-cast.test.ts', ruling: 'PG-L4' },
  { file: 'cast-through-built-in.test.ts', ruling: 'PG-L4' },
  // Its lead 6: links and other odd entries in the data directory.
  { file: 'data-dir-links.test.ts', ruling: 'DD-L6' },
  { file: 'project-files.test.ts', ruling: 'DD-L6' },
  // read and describe say that row-level security may hide rows.
  { file: 'rls-reads.test.ts', ruling: 'R-RLS-13' },
  // The fixes after 0.4.1: an undo the value limit would refuse, line breaks in the names init
  // shows, a read that sends a message, and macOS's inherited access-control lists.
  { file: 'undo-limit.test.ts', ruling: 'R-UNDO-1' },
  { file: 'init-names.test.ts', ruling: 'R-NAME-4' },
  { file: 'logical-message.test.ts', ruling: 'R-EMIT-1' },
  { file: 'file-access-lists.test.ts', ruling: 'R-ACL-1' },
  // Round six of those fixes: the name check of read, where the right to send a message comes from, a
  // digest computed again whenever a record is loaded, and names in the prose init wraps.
  { file: 'read-name-check.test.ts', ruling: 'R6-NAME-CHECK-1' },
  { file: 'message-right.test.ts', ruling: 'R6-DESCRIBE-1' },
  { file: 'record-digest.test.ts', ruling: 'R6-DIGEST-1' },
  { file: 'init-prose.test.ts', ruling: 'R6-PROSE-1' },
  { file: 'record-undo.test.ts', ruling: 'R7-UNDO-1' },
  { file: 'privilege-prose.test.ts', ruling: 'R7-PROSE-1' },
  { file: 'record-files.test.ts', ruling: 'R8-LIST-1' },
  // The one-command trial, `chopmark demo`: a command B0 does not have.
  { file: 'demo.test.ts', ruling: 'R-DEMO-8' },
  { file: 'demo-environment.test.ts', ruling: 'R-DEMO-2' },
  { file: 'demo-ports.test.ts', ruling: 'R-DEMO-7' },
  { file: 'demo-ending.test.ts', ruling: 'R-DEMO-10' },
  { file: 'demo-ending-early.test.ts', ruling: 'R-DEMO-10' },
  { file: 'demo-leftovers.test.ts', ruling: 'R-DEMO-11' },
  { file: 'demo-leftovers-live.test.ts', ruling: 'R-DEMO-11' },
  { file: 'demo-refusals.test.ts', ruling: 'R-DEMO-12' },
  { file: 'demo-planted.test.ts', ruling: 'R2-LEFT-1' },
  { file: 'demo-swap.test.ts', ruling: 'R2-REMOVE-1' },
  { file: 'demo-children.test.ts', ruling: 'R2-PATH-1' },
  { file: 'demo-memory.test.ts', ruling: 'R2-SHM-1' },
  // Whose name a change carries when several clients share serve.
  { file: 'client-name.test.ts', ruling: 'R-CN-1' },
];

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
const named = (listed) => [...new Set(listed.map((r) => `${r.kind} of ruling ${r.ruling}`))].join(' and ');

// ---- the review app's page script (round P3, ruling P3-H1) -----------------------------------------
//
// The list's "pageScript": the review app's one script changed, so its path ("/app-<first 12 hex digits
// of its SHA-256>.js") and its integrity value ("sha256-<base64 of its SHA-256>", src/style.rs) change in
// every captured response of a listed case that names them (a page's script element, and the
// Content-Security-Policy header every response carries), and the script's own response is captured
// under its new path. Each side is named by the SHA-256 of the script's bytes, and its path and
// integrity must be the ones the build makes from it, so an entry cannot pair one script's path with
// another's integrity. Only those exact values are excused; another script, the old one kept in one
// response, or any other change of an item stays a difference.

const PAGE_SCRIPT = EXPECTED_0_4_0.pageScript ?? [];
const scriptMadeFrom = (sha256) => ({ path: `/app-${sha256.slice(0, 12)}.js`, integrity: `sha256-${Buffer.from(sha256, 'hex').toString('base64')}` });

// ---- the review app's stylesheet (the page states, rulings U1 to U8) -------------------------------
//
// The list's "pageStyle": the one stylesheet, which every page holds inline (`<style>...</style>`) and
// whose hash the Content-Security-Policy header names (`style-src 'sha256-<base64 of its SHA-256>'`,
// src/style.rs and src/web.rs), changed. Each side is named by the SHA-256 of the stylesheet's text, with
// the hash the build makes from it; `edits` are the exact changes of its text, each with its ruling,
// made in order (each `old` occurs exactly once in the text the edits before it leave). The old text is
// the one the baseline's items hold with that SHA-256; the edits must make exactly the text the entry
// names as new. Then, in every item of a listed case, the old text between `<style>` and `</style>`
// becomes the new, and `style-src '<old hash>'` becomes `style-src '<new hash>'`; nothing else.

const PAGE_STYLE = EXPECTED_0_4_0.pageStyle ?? [];
const styleHashOf = (sha256) => `sha256-${Buffer.from(sha256, 'hex').toString('base64')}`;
const sha256Hex = (text) => createHash('sha256').update(text).digest('hex');

/** The made asset entries, said for a finding: "the page script of ruling P3-H1 and the stylesheet of ruling U1". */
const assetSaid = (made) => made.map((m) => m.said).join(' and ');
const isAre = (made) => (made.length > 1 ? 'are' : 'is');

/**
 * One asset entry of a case, ready to be made: `apply` (an item's text), `rename` (an item's name),
 * `names` (whether an item names the new side already), or `finding` when the entry cannot be made.
 */
function assetOf(entry, style, items, c, filter) {
  const said = `${style ? 'the stylesheet' : 'the page script'} of ruling ${entry.ruling}`;
  const fail = (why) => ({ finding: { what: `${said} (${entry.name}): ${why}` } });
  const sides = ['old', 'new'];
  if (!style) {
    const wrong = sides.filter((side) => {
      const s = entry[side] ?? {};
      if (!/^[0-9a-f]{64}$/.test(s.sha256 ?? '')) return true;
      const made = scriptMadeFrom(s.sha256);
      return made.path !== s.path || made.integrity !== s.integrity;
    });
    if (wrong.length) return fail(`the ${wrong.join(' and ')} path and integrity are not the ones the build makes from the sha256 the entry gives`);
    const pairs = [
      [entry.old.path, entry.new.path],
      [`integrity="${entry.old.integrity}"`, `integrity="${entry.new.integrity}"`],
    ];
    return {
      entry,
      said,
      apply: (text) => pairs.reduce((t, [a, b]) => t.split(a).join(b), text),
      rename: (name) => name.split(entry.old.path).join(entry.new.path),
      names: (name, text) => `${name}\n${text}`.includes(entry.new.path) || text.includes(entry.new.integrity),
    };
  }
  const wrong = sides.filter((side) => {
    const s = entry[side] ?? {};
    return !/^[0-9a-f]{64}$/.test(s.sha256 ?? '') || styleHashOf(s.sha256) !== s.hash;
  });
  if (wrong.length) return fail(`the ${wrong.join(' and ')} hash is not the one the build makes from the sha256 the entry gives`);
  const edits = entry.edits ?? [];
  if (!edits.length || edits.some((e) => typeof e.ruling !== 'string' || typeof e.old !== 'string' || typeof e.new !== 'string' || e.old === '')) return fail('its edits are not each a ruling, an old text and a new one');
  // The old text: the one the baseline's items of the case hold with the SHA-256 the entry names.
  let oldText;
  for (const [k, text] of Object.entries(items)) {
    if (!filter(k) || oldText !== undefined) continue;
    for (const m of text.matchAll(/<style>([\s\S]*?)<\/style>/g)) if (sha256Hex(m[1]) === entry.old.sha256) oldText = m[1];
  }
  if (oldText === undefined) return fail(`no item of the baseline's ${c} holds the stylesheet ${entry.old.hash}`);
  let newText = oldText;
  for (const [i, e] of edits.entries()) {
    const at = onlyOnce(newText, e.old);
    if (at < 0) return fail(`edit ${i + 1} (ruling ${e.ruling}) does not occur exactly once in the stylesheet the edits before it leave`);
    newText = newText.slice(0, at) + e.new + newText.slice(at + e.old.length);
  }
  if (sha256Hex(newText) !== entry.new.sha256) return fail(`its edits make the stylesheet ${styleHashOf(sha256Hex(newText))}, not ${entry.new.hash}`);
  const pairs = [
    [`<style>${oldText}</style>`, `<style>${newText}</style>`],
    [`style-src '${entry.old.hash}'`, `style-src '${entry.new.hash}'`],
  ];
  return {
    entry,
    said,
    style: true,
    apply: (text) => pairs.reduce((t, [a, b]) => t.split(a).join(b), text),
    rename: (name) => name,
    names: (name, text) => text.includes(`'${entry.new.hash}'`) || text.includes(`<style>${newText}</style>`),
  };
}

/**
 * A case's items (those `filter` keeps) with the pageScript entries, then the pageStyle entries, that
 * list the case made, each in the list's order, before any plan step's or ruled edit of an item. A
 * script entry: in every text each `old.path` becomes `new.path` and each `integrity="<old.integrity>"`
 * becomes `integrity="<new.integrity>"`, and an item named by the old path is named by the new one; a
 * second entry of one release names, as its old side, the script the first one leaves (ruling U1 of the
 * page states, after P3-H1). A stylesheet entry: as said above. Returns the items, `touched` (for each
 * item an entry changed, by its name now: its name and text before, and the entries made, `made`) and
 * the findings of an entry that cannot be made.
 */
function withPageAssets(items, c, filter) {
  let out = items;
  const touched = new Map();
  const findings = [];
  const entries = [...PAGE_SCRIPT.map((e) => [e, false]), ...PAGE_STYLE.map((e) => [e, true])];
  for (const [entry, style] of entries) {
    if (!(entry.cases ?? []).includes(c)) continue;
    const m = assetOf(entry, style, out, c, filter);
    if (m.finding) {
      findings.push(m.finding);
      continue;
    }
    const next = {};
    let changed = 0;
    let already = false;
    for (const [k, text] of Object.entries(out)) {
      if (!filter(k)) {
        next[k] = text;
        continue;
      }
      if (m.names(k, text)) already = true;
      const name = m.rename(k);
      const now = m.apply(text);
      if (name !== k || now !== text) {
        changed += 1;
        const before = touched.get(k) ?? { key: k, text, made: [] };
        touched.delete(k);
        touched.set(name, { ...before, made: [...before.made, m] });
      }
      next[name] = now;
    }
    const what = style ? `the stylesheet ${entry.new.hash}` : `the new script ${entry.new.path}`;
    if (already) findings.push({ what: `${m.said} (${entry.name}): the baseline's items of ${c} name ${what} already` });
    else if (!changed) findings.push({ what: `${m.said} (${entry.name}): no item of the baseline's ${c} names ${style ? `the stylesheet ${entry.old.hash}` : `the script ${entry.old.path}`}` });
    out = next;
  }
  return { items: out, touched, findings };
}

/**
 * The asset entries an item's candidate lacks: the largest part of the entries made on the item (each
 * changing it when made in the list's order, so a second script entry never counts as made without the
 * first) that, with `edits` (the item's plan step's and ruled edits) made after, gives exactly what the
 * candidate holds, under the name that part gives. Null when no such part (the whole of them excepted)
 * gives it: then the item is otherwise different.
 */
function lacking(before, cand, edits = (t) => t) {
  const n = before.made.length;
  const masks = [...Array((1 << n) - 1).keys()].sort((a, b) => bits(b) - bits(a));
  for (const mask of masks) {
    let text = before.text;
    let name = before.key;
    let ok = true;
    for (const [i, m] of before.made.entries()) {
      if (!(mask & (1 << i))) continue;
      const now = m.apply(text);
      const renamed = m.rename(name);
      if (now === text && renamed === name) ok = false;
      text = now;
      name = renamed;
    }
    if (!ok) continue;
    const want = edits(text);
    if (want !== undefined && cand[name] !== undefined && cand[name] === want) return { missing: before.made.filter((_, i) => !(mask & (1 << i))), name };
  }
  return null;
}
const bits = (n) => n.toString(2).replaceAll('0', '').length;

/**
 * For each asset entry that changed items of the case, the expected finding: how many of those items
 * the candidate holds exactly as the list says (compareItems marks them `right`), and what the entry
 * changed in one of them. Each item it holds otherwise is a difference of its own.
 */
function assetIntended(s, c) {
  const findings = [];
  const all = [...new Set([...s.touched.values()].flatMap((b) => b.made))];
  for (const m of all) {
    const mine = [...s.touched].filter(([, b]) => b.made.includes(m));
    const right = mine.filter(([, b]) => b.right);
    if (!right.length) continue;
    // The item and its name and text before and after this entry (the entries before it made first).
    const at = (b) => {
      const i = b.made.indexOf(m);
      const name = b.made.slice(0, i).reduce((x, e) => e.rename(x), b.key);
      const text = b.made.slice(0, i).reduce((x, e) => e.apply(x), b.text);
      return { name, text, after: m.rename(name), now: m.apply(text) };
    };
    const shown = right.map(([, b]) => at(b));
    // Shown: the script's own response (renamed), or a page that holds the stylesheet's text.
    const one = shown.find((x) => x.after !== x.name) ?? (m.style ? shown.find((x) => x.text.includes('<style>')) : undefined) ?? shown[0];
    const count = `in ${right.length === mine.length ? 'each' : right.length} of the ${mine.length} items of ${c} that ${m.style ? 'hold it' : 'name it'}`;
    const e = m.entry;
    const what = m.style
      ? `${m.said}, as it intends: ${e.name}: the stylesheet ${e.old.hash} is ${e.new.hash}, its text changed by ${e.edits.length} edits (${e.edits.map((x) => `ruling ${x.ruling}`).join(', ')}), ${count}`
      : `${m.said}, as it intends: ${e.name}: ${e.old.path} (integrity ${e.old.integrity}) is ${e.new.path} (integrity ${e.new.integrity}) ${count}${one.after !== one.name ? `, the script's own response among them (${one.name} is ${one.after})` : ''}`;
    findings.push({ what, expected: e.ruling, ruling: e.ruling, diff: lineDiff(one.text, one.now) });
  }
  return findings;
}

/** compareItems with the pageScript and pageStyle entries made first (rulings P3-H1, U1 to U8). */
function compareWithScript(c, base, cand, filter, expected) {
  const s = withPageAssets(base, c, filter);
  const found = compareItems(s.items, cand, filter, '', expected, c, s.touched);
  return [...s.findings, ...found, ...assetIntended(s, c)];
}

/** How an intended finding is named: the plan step, or the rulings of the listed changes. */
const intent = (f) => (f.ruling ? `ruling ${f.ruling}` : `plan ${f.expected}`);

// ---- the statements, records and configurations the rulings change (REF-1, REF-3) ----------
//
// The list's "statements", "records" and "configs" are edits made to the baseline's clusters
// before they are compared, so that any other difference still shows. A session, round or
// record that an edit changed and that the candidate holds unchanged is a difference that names
// the ruling. "changedFiles" names test files whose expectations a ruling changed: their
// clusters are not compared, and the reason is said.

const STATEMENTS = EXPECTED_0_4_0.statements ?? [];
const RECORDS = EXPECTED_0_4_0.records ?? [];
const CONFIGS = EXPECTED_0_4_0.configs ?? [];
const CHANGED_FILES = EXPECTED_0_4_0.changedFiles ?? [];
const DOWNGRADE = EXPECTED_0_4_0.downgrade ?? [];
const ADDED_CASES = EXPECTED_0_4_0.addedCases ?? [];

/**
 * REF-1's check of the suite's results (the counts and the failed tests must be the baseline's), with the
 * list's "addedCases" (ruling R44 of the owner's decisions): cases a ruling added to a test file of the
 * baseline, by file and exact name. The run then has exactly that many tests and passes more, each such
 * case passed, by name (the capture keeps the names of the tests that passed), and everything else is as
 * the baseline's. A named case that did not run, did not pass or ran twice, another test more, or a run
 * whose capture keeps no names, is a difference. What each added case sends is compared as any session.
 */
function suiteResults(bm, cm) {
  const added = ADDED_CASES.flatMap((a) => a.cases.map((name) => ({ ruling: a.ruling, file: a.file, name })));
  const said = `baseline ${bm.tests} tests, ${bm.pass} pass, ${bm.skipped} skipped, failed [${bm.failed.join('; ')}]; this run ${cm.tests}, ${cm.pass}, ${cm.skipped}, failed [${cm.failed.join('; ')}]`;
  const rest = JSON.stringify(bm.failed) === JSON.stringify(cm.failed) && bm.skipped === cm.skipped;
  const n = added.length;
  const rulings = [...new Set(added.map((a) => a.ruling))].join(', ');
  const cases = added.map((a) => `${a.file}: ${a.name}`).join('; ');
  if (rest && cm.tests === bm.tests && cm.pass === bm.pass) return n ? [{ what: `the suite's results: the ${n === 1 ? 'case' : `${n} cases`} that ruling ${rulings} added to files of the baseline did not run (${cases}); ${said}` }] : [];
  if (!(rest && n && cm.tests === bm.tests + n && cm.pass === bm.pass + n)) return [{ what: `the suite's results differ${n ? ` (the list names ${n} added ${n === 1 ? 'case' : 'cases'}, of ruling ${rulings})` : ''}: ${said}` }];
  if (!Array.isArray(cm.passed)) return [{ what: `the suite's results: this run's capture keeps no names of the tests that passed, so the ${n === 1 ? 'case' : `${n} cases`} that ruling ${rulings} added cannot be checked (${cases}); ${said}` }];
  const absent = added.filter((a) => cm.passed.filter((name) => name === a.name).length !== 1);
  if (absent.length) return [{ what: `the suite's results: ${n} ${n === 1 ? 'test' : 'tests'} more than the baseline, but not the ${absent.length === 1 ? 'case' : 'cases'} the list names, each passed once: ${absent.map((a) => `${a.file}: ${a.name} (ruling ${a.ruling})`).join('; ')}; ${said}` }];
  return [{ what: `the suite's results: the baseline's ${bm.tests} tests and the ${n === 1 ? 'case' : `${n} cases`} that ruling ${rulings} added to files of the baseline, each passed (${cases}), as ruling ${rulings} ${rulings.includes(', ') ? 'intend' : 'intends'}; ${said}`, expected: rulings, ruling: rulings }];
}

/** Where one event of a round starts: a new line that begins with a level (DETAIL lines belong to the event before). */
const ROUND_EVENT = /\n(?=(?:LOG|ERROR|WARNING|NOTICE|INFO|FATAL|PANIC|DEBUG\d?): )/;

/**
 * One event with a "statement" entry's edit: its statement text `old` becomes `new`, and
 * `addParameter` is added to its parameters. An event the server logged as an error names its
 * statement on a "STATEMENT: " line (no parameters are logged there): with `errors`, that text is
 * edited too. Either form of such a line is taken (editedSession, roundForms): a statement that
 * failed ran nothing.
 */
function editStatement(event, entry, errors = true) {
  if (!event.startsWith('LOG: ')) {
    if (!errors) return event;
    const line = `\nSTATEMENT: ${entry.old}`;
    const at = event.indexOf(line);
    const end = at + line.length;
    if (at >= 0 && (end === event.length || event[end] === '\n')) return `${event.slice(0, at)}\nSTATEMENT: ${entry.new}${event.slice(end)}`;
    return event;
  }
  for (const prefix of ['LOG: execute <unnamed>: ', 'LOG: statement: ']) {
    const head = prefix + entry.old;
    if (event !== head && !event.startsWith(`${head}\n`)) continue;
    let rest = event.slice(head.length);
    if (entry.addParameter) {
      if (rest.startsWith('\nDETAIL: parameters: ')) {
        const newline = rest.indexOf('\n', 1);
        const end = newline < 0 ? rest.length : newline;
        rest = `${rest.slice(0, end)}, ${entry.addParameter}${rest.slice(end)}`;
      } else rest = `\nDETAIL: parameters: ${entry.addParameter}${rest}`;
    }
    return prefix + entry.new + rest;
  }
  return event;
}

/**
 * The statement text each "inside" entry names, once a text with its sha256 was seen: equal texts
 * have equal digests, so later events are compared with it instead of being hashed again.
 */
const INSIDE_TEXT = new WeakMap();

/**
 * One event with an "inside" entry's edit (round P3, rulings P3-A3 and P3-A2): when the whole text of
 * its statement (after "LOG: execute <unnamed>: " or "LOG: statement: ", up to its parameters; for an
 * error, after "STATEMENT: " to the event's end) has the entry's sha256, `old`, which occurs there
 * exactly once, becomes `new`. Any other event is left as it is, so one statement changes, in one
 * place, wherever it runs. The entries are made in the list's order, so an entry after another on the
 * same statement names the text the one before leaves (P3-C7 the privileges review as P3-A3 leaves
 * it, P3-C3 as P3-C7 leaves it).
 */
function editInside(event, entry) {
  if (!event.includes(entry.old)) return event;
  let start = -1;
  let end = event.length;
  for (const prefix of ['LOG: execute <unnamed>: ', 'LOG: statement: ']) {
    if (!event.startsWith(prefix)) continue;
    start = prefix.length;
    const params = event.indexOf('\nDETAIL: parameters: ', start);
    if (params >= 0) end = params;
  }
  if (start < 0 && !event.startsWith('LOG: ') && event.includes('\nSTATEMENT: ')) start = event.indexOf('\nSTATEMENT: ') + '\nSTATEMENT: '.length;
  if (start < 0) return event;
  const text = event.slice(start, end);
  const seen = INSIDE_TEXT.get(entry);
  const named = seen !== undefined ? text === seen : createHash('sha256').update(text).digest('hex') === entry.sha256;
  if (!named) return event;
  if (seen === undefined) INSIDE_TEXT.set(entry, text);
  const at = onlyOnce(text, entry.old);
  return at < 0 ? event : event.slice(0, start) + text.slice(0, at) + entry.new + text.slice(at + entry.old.length) + event.slice(end);
}

/** A role's or database's name as init writes it in a statement: in double quotes, a quote doubled. */
const quotedName = (name) => `"${name.replaceAll('"', '""')}"`;

/**
 * A session's events with an "existing-role" entry's edit (round P3, ruling P3-C3), in a session whose
 * who starts with `sessions`: each event that is one line, `old` with {role} a name in double quotes,
 * then the rest of the line (the password), becomes `new` with the same name and rest, and the
 * `insert` events follow it, with {role} that name and {database} the session's database (from its
 * who) in double quotes. Any other event, and any other session, is left as it is: a name written
 * otherwise, a statement that failed (its error is an event of its own, so no statement may follow
 * it), or the same words on another statement stay differences.
 */
function editExistingRole(events, entry, who) {
  if (who === undefined || !who.startsWith(entry.sessions)) return events;
  const database = /^.+? as .+? on (.+?)(?: over TLS)?$/.exec(who)?.[1];
  const [head, tail, extra] = entry.old.split('{role}');
  const [newHead, newTail] = entry.new.split('{role}');
  if (database === undefined || tail === undefined || extra !== undefined) return events;
  return events.flatMap((e) => {
    if (!e.startsWith(head) || e.includes('\n')) return [e];
    const role = /^"(?:[^"]|"")+"/.exec(e.slice(head.length))?.[0];
    if (role === undefined || !e.startsWith(tail, head.length + role.length)) return [e];
    const rest = e.slice(head.length + role.length + tail.length);
    return [newHead + role + newTail + rest, ...entry.insert.map((x) => x.replaceAll('{role}', role).replaceAll('{database}', quotedName(database)))];
  });
}

/** The names of the roles an "ALTER ROLE" event gives a password to, in the session's order. */
function rolesGivenPasswords(events, prefix) {
  const names = [];
  for (const e of events) {
    if (!e.startsWith(prefix)) continue;
    const m = /^"((?:[^"]|"")+)"/.exec(e.slice(prefix.length));
    if (m) names.push(m[1].replaceAll('""', '"'));
  }
  return names;
}

/** Whether a session is one the list names as an init whose COMMIT never returned (Addendum 3, D-4). */
const commitNotReturned = (entry, file, who) => (entry.commitNotReturned ?? []).some((n) => n.file === file && n.who === who);

/**
 * A list of events (a session's) with one statement entry made. `file`: the test file the session
 * is of. An "after-in-rounds" entry is for loop rounds only (`roundVariants`). An "inside" entry
 * edits error lines too, whatever `errors` says: its statement changes wherever it runs. An
 * "existing-role" entry edits only the sessions it names.
 */
function editEvents(events, entry, who, file, errors = true) {
  if (entry.kind === 'statement') return events.map((e) => editStatement(e, entry, errors));
  if (entry.kind === 'inside') return events.map((e) => editInside(e, entry));
  if (entry.kind === 'existing-role') return editExistingRole(events, entry, who);
  if (entry.kind === 'after') return events.flatMap((e) => (e === entry.after ? [e, entry.insert] : [e]));
  if (entry.kind === 'count-sessions') {
    // Only an init that gave an existing role a new password, and only once that committed and
    // its COMMIT returned to init.
    if (who === undefined || !who.startsWith(entry.sessions) || commitNotReturned(entry, file, who)) return events;
    const roles = rolesGivenPasswords(events, entry.roles);
    const last = events.lastIndexOf(entry.afterLast);
    if (roles.length === 0 || last < 0) return events;
    const insert = entry.insert.replaceAll('{reader}', roles[0]).replaceAll('{writer}', roles[1] ?? roles[0]);
    return [...events.slice(0, last + 1), insert, ...events.slice(last + 1)];
  }
  if (entry.kind === 'after-in-rounds') return events;
  // Who sends a loop's statements (ruling X1): made on a cluster's loops, not on its events (withLoopKinds).
  if (LOOP_KINDS.has(entry.kind)) return events;
  throw new Error(`tests/fixtures/proof-expected-0.4.0.json: a statement entry of an unknown kind, ${entry.kind}`);
}

/** At most this many forms of one round are tried (an "after-in-rounds" entry gives one of its inserts after each place). */
const MOST_FORMS = 64;

/**
 * The forms a round's events may take under one statement entry: one for most kinds; for an
 * "after-in-rounds" entry of this loop (Addendum 4, E1), right after each event that begins with
 * its "after", one of its "insert" events, in every combination.
 */
function roundForms(events, entry, who) {
  if (entry.kind === 'count-sessions') return [events];
  if (entry.kind === 'statement') {
    const [a, b] = [editEvents(events, entry, who, '', true), editEvents(events, entry, who, '', false)];
    return a.join('\n') === b.join('\n') ? [a] : [a, b];
  }
  if (entry.kind !== 'after-in-rounds') return [editEvents(events, entry, who)];
  if (!who.startsWith(entry.loops)) return [events];
  let forms = [[]];
  for (const e of events) {
    forms = forms.flatMap((f) => (e.startsWith(entry.after) ? entry.insert.map((x) => [...f, e, x]) : [[...f, e]]));
    if (forms.length > MOST_FORMS) forms = forms.slice(0, MOST_FORMS);
  }
  return forms;
}

/**
 * A session's events with the statement entries made; `skip`: the index of an entry left out;
 * `held`: the other side's sessions. A failed statement's line may carry either text: the form
 * `held` holds is taken, else the edited one.
 */
function editedSession(session, skip = -1, file = '', held = []) {
  const forms = [true, false].map((errors) => {
    let events = session.events;
    STATEMENTS.forEach((entry, i) => {
      if (i !== skip) events = editEvents(events, entry, session.who, file, errors);
    });
    return events;
  });
  return forms.find((f) => countSessions(held, session.who, f) > 0) ?? forms[0];
}

/**
 * A loop round's text with the statement entries made; `skip`: an entry left out; `who`: the
 * loop's name; `held`: the other side's rounds of that loop. Where an entry allows several forms,
 * the one `held` holds is taken, else the first.
 */
function editedRound(round, skip = -1, who = '', held = []) {
  let forms = [round.split(ROUND_EVENT)];
  STATEMENTS.forEach((entry, i) => {
    if (i !== skip) forms = forms.flatMap((events) => roundForms(events, entry, who)).slice(0, MOST_FORMS);
  });
  const texts = forms.map((events) => events.join('\n'));
  return texts.find((t) => held.includes(t)) ?? texts[0];
}

const isRecord = (path) => /(^|\/)changes\/[^/]+\.json$/.test(path);
const isConfig = (path) => /(^|\/)config\.json$/.test(path);

// ---- who sends a loop's statements (ruling X1 of the page states) ---------------------------------
//
// Two kinds of "statements" entry change no statement's text but who sends it, in a loop: a kind of
// session whose number depends on timing, which tools/capture-suite.mjs keeps as the set of its distinct
// rounds, each a whole session.
// - "loop-role": every loop whose name starts with `loops` and that runs as the role a configuration of
//   its cluster names `from` (its "roles", for the loop's database) runs as the role that configuration
//   names `to`, with the same rounds. A loop that no configuration names so, or that configurations name
//   with two roles, is left as it is, so it stays a difference.
// - "beside-loop": beside every loop whose name starts with `loops` (as the entries before it leave the
//   loops), sessions named `sessions` run as the role the configuration names `role`, on the same
//   database (over TLS when the loop is), each exactly `events`. How many run follows how many rounds the
//   loop ran, which is timing, so on both sides such sessions are compared as a loop's rounds are
//   (besideAsLoops): the set of distinct sessions, each whole. Beside each such loop at least one must
//   run, exactly so; anywhere else none may. Their number is not compared.
// The configurations are the baseline cluster's own (its config.json files as normalised: the role names
// and the database's name stay literal).

const LOOP_KINDS = new Set(['loop-role', 'beside-loop']);
const BESIDE = STATEMENTS.filter((e) => e.kind === 'beside-loop');

/** A session's or loop's name, split: what, the role, the database and " over TLS" or "". */
const splitWho = (who) => {
  const m = /^(.+?) as (.+?) on (.+?)( over TLS)?$/.exec(who);
  return m ? { what: m[1], role: m[2], database: m[3], tls: m[4] ?? '' } : null;
};

/** The roles each configuration of a cluster names, with its database's name: [{ reader, writer, database }]. */
function configRoles(cluster) {
  const string = (s) => JSON.parse(`"${s}"`);
  const out = [];
  for (const [path, text] of Object.entries(cluster.stored ?? {})) {
    if (!isConfig(path)) continue;
    const roles = /"roles"\s*:\s*\{\s*"reader"\s*:\s*"((?:[^"\\]|\\.)*)"\s*,\s*"writer"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/.exec(text);
    const database = /"database"\s*:\s*\{[^{}]*?"database"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
    if (roles && database) out.push({ reader: string(roles[1]), writer: string(roles[2]), database: string(database[1]) });
  }
  return out;
}

/** The one value `pick` gives among `configs`, or undefined when they give none or several. */
function onlyOne(configs, pick) {
  const values = [...new Set(configs.map(pick))];
  return values.length === 1 ? values[0] : undefined;
}

/**
 * A side's clusters with the sessions a "beside-loop" entry names taken out of the sessions and kept as a
 * loop's rounds are: under their name, the sorted set of their distinct texts ("(no statement)" for one
 * that sent none).
 */
function besideAsLoops(clusters) {
  if (!BESIDE.length) return clusters;
  const named = (who) => BESIDE.some((e) => who.startsWith(e.sessions));
  const out = {};
  for (const [name, c] of Object.entries(clusters)) {
    const moved = c.sessions.filter((s) => named(s.who));
    if (!moved.length) {
      out[name] = c;
      continue;
    }
    const loops = { ...c.loops };
    for (const s of moved) loops[s.who] = [...new Set([...(loops[s.who] ?? []), s.events.length ? s.events.join('\n') : '(no statement)'])].sort();
    out[name] = { ...c, sessions: c.sessions.filter((s) => !named(s.who)), loops: Object.fromEntries(Object.entries(loops).sort(([a], [b]) => a.localeCompare(b))) };
  }
  return out;
}

/**
 * A baseline cluster's loops (`loops`, its rounds already edited) with the "loop-role" and "beside-loop"
 * entries made, in the list's order. `theirs`: the candidate's cluster (its beside sessions kept as loops),
 * to name the ruling where it holds a loop as the entry left it or lacks the sessions beside it; `counts`:
 * for each entry made, how many loops it changed.
 */
function withLoopKinds(cluster, loops, theirs, where, findings, counts) {
  let out = loops;
  const configs = configRoles(cluster);
  const union = (a = [], b = []) => [...new Set([...a, ...b])].sort();
  STATEMENTS.forEach((entry, i) => {
    if (entry.kind === 'loop-role') {
      const next = {};
      for (const [who, rounds] of Object.entries(out)) {
        const w = who.startsWith(entry.loops) ? splitWho(who) : null;
        const to = w ? onlyOne(configs.filter((r) => r.database === w.database && r[entry.from] === w.role), (r) => r[entry.to]) : undefined;
        if (to === undefined) {
          next[who] = union(next[who], rounds);
          continue;
        }
        const now = `${w.what} as ${to} on ${w.database}${w.tls}`;
        next[now] = union(next[now], rounds);
        counts.set(i, (counts.get(i) ?? 0) + 1);
        if (theirs && now !== who && theirs.loops[who] !== undefined && theirs.loops[now] === undefined) {
          findings.push({ ...where, aspect: 'loops', who, what: `the "${who}" loop: the role of ruling ${entry.ruling} (${entry.name}) is missing: it runs as ${w.role}, not ${to}` });
        }
      }
      out = next;
    }
    if (entry.kind === 'beside-loop') {
      const round = entry.events.length ? entry.events.join('\n') : '(no statement)';
      for (const who of Object.keys(out)) {
        const w = who.startsWith(entry.loops) ? splitWho(who) : null;
        const role = w ? onlyOne(configs.filter((r) => r.database === w.database && (r.reader === w.role || r.writer === w.role)), (r) => r[entry.role]) : undefined;
        if (role === undefined) continue;
        const beside = `${entry.sessions}${role} on ${w.database}${w.tls}`;
        out[beside] = union(out[beside], [round]);
        counts.set(i, (counts.get(i) ?? 0) + 1);
        if (theirs && !(theirs.loops[beside] ?? []).length) {
          findings.push({ ...where, aspect: 'loops', who: beside, what: `the "${beside}" sessions of ruling ${entry.ruling} (${entry.name}) are missing beside the "${who}" loop` });
        }
      }
      out = Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
    }
  });
  return out;
}

/**
 * A record's text with the record entries made: each `old` replaced only where it occurs exactly
 * once; a "rolled-back" entry (Addendum 4, E1), in a record that holds an attempt, replaces every
 * `old` by `new` with {xid} the attempt's transaction id as the record gives it (after `xidFrom`).
 */
function editedRecord(text, skip = -1) {
  let out = text;
  RECORDS.forEach((entry, i) => {
    if (i === skip) return;
    if (entry.kind === 'rolled-back') {
      if (!out.includes('"attempt": {')) return;
      const at = out.indexOf(entry.xidFrom);
      const xid = at < 0 ? undefined : /^(\d+)"/.exec(out.slice(at + entry.xidFrom.length))?.[1];
      if (xid !== undefined) out = out.split(entry.old).join(entry.new.replaceAll('{xid}', xid));
      return;
    }
    if (entry.kind !== undefined) throw new Error(`tests/fixtures/proof-expected-0.4.0.json: a record entry of an unknown kind, ${entry.kind}`);
    const at = onlyOnce(out, entry.old);
    if (at >= 0) out = out.slice(0, at) + entry.new + out.slice(at + entry.old.length);
  });
  return out;
}

/** A configuration's text with a configs entry's field added at its end (pretty, or on one line), or undefined. */
function withConfigField(text, entry) {
  const [prettyOld, prettyNew] = entry.pretty;
  const [compactOld, compactNew] = entry.compact;
  if (text.endsWith(prettyOld)) return text.slice(0, -prettyOld.length) + prettyNew;
  const bare = prettyOld.replace(/\n$/, '');
  if (bare !== prettyOld && text.endsWith(bare)) return text.slice(0, -bare.length) + prettyNew.replace(/\n$/, '');
  if (text.endsWith(compactOld)) return text.slice(0, -compactOld.length) + compactNew;
  return undefined;
}

// ---- what the release is built from (REF-6; the version commit, RELEASE-0.4.0) -----------------------
//
// The list's "deps": the package's own version changed, and with it one line of each cargo tree and of the
// set of crates and features, and one entry of Cargo.lock. "line": in each tree and in the set, the whole
// line `old`, exactly once, becomes `new` (the set is sorted again, as capture-deps.mjs sorts it).
// "cargoLock": the baseline's Cargo.lock must have the sha256 `sha256.old` and the candidate's `sha256.new`;
// the new file is the old with `old` made `new`, once, which the tool's own tests check against the
// repository's Cargo.lock (the capture keeps only the digest). Any other change stays a difference.

const DEPS = EXPECTED_0_4_0.deps ?? [];

/** A tree's text (or the set's, `sorted`) with every "deps" entry's line made new, or undefined. */
function withDepsLines(text, sorted) {
  let lines = text.split('\n');
  for (const d of DEPS) {
    if (!d.line) continue;
    const at = lines.indexOf(d.line.old);
    if (at < 0 || lines.indexOf(d.line.old, at + 1) >= 0) return undefined;
    lines = [...lines.slice(0, at), d.line.new, ...lines.slice(at + 1)];
  }
  if (sorted) lines.sort();
  return lines.join('\n');
}
const depsSaid = (part) => [...new Set(DEPS.filter((d) => d[part]).map((d) => `the version line of ruling ${d.ruling} (${d.line.old} to ${d.line.new})`))].join(' and ');
const depsRulings = (part, bare = false) => {
  const r = [...new Set(DEPS.filter((d) => d[part]).map((d) => d.ruling))].join(', ');
  return bare ? r : `ruling ${r}`;
};

/** The text a captured session is named by in a changedFiles entry's "gone" list: the sha256 of its events, one per line. */
const sessionSha = (s) => createHash('sha256').update(s.events.join('\n')).digest('hex');

/**
 * A changed file's clusters (Addendum 4, E6), on one side, without what its changed cases touch:
 * stored paths under `storedUnder`; sessions and loops of a database in `newOn`; on the baseline's
 * side, the sessions and stored paths `gone` names. Everything else is compared as in any file.
 */
function withoutParts(clusters, parts, side) {
  const out = {};
  const newOn = (who) => (parts.newOn ?? []).some((db) => who.endsWith(` on ${db}`) || who.includes(` on ${db} over TLS`));
  // A folder's own line in the list of file modes has no slash at its end.
  const under = (path) => (parts.storedUnder ?? []).some((prefix) => path.startsWith(prefix) || `${path}/` === prefix);
  for (const [name, c] of Object.entries(clusters)) {
    let sessions = c.sessions.filter((x) => !newOn(x.who));
    let stored = Object.fromEntries(Object.entries(c.stored).filter(([path]) => !under(path)));
    if (side === 'base') {
      for (const g of parts.gone?.sessions ?? []) {
        const at = sessions.findIndex((x) => x.who === g.who && sessionSha(x) === g.sha256);
        if (at >= 0) sessions = [...sessions.slice(0, at), ...sessions.slice(at + 1)];
      }
      for (const path of parts.gone?.stored ?? []) delete stored[path];
      // Baseline sessions the changed cases run once more (ruling P3-B4): each copied once, so the
      // candidate must hold it one more time, exactly, with the list's edits made.
      for (const a of parts.again?.sessions ?? []) {
        const twin = sessions.find((x) => x.who === a.who && sessionSha(x) === a.sha256);
        if (twin) sessions = [...sessions, { who: twin.who, events: twin.events }];
      }
    }
    const loops = Object.fromEntries(Object.entries(c.loops).filter(([who]) => !newOn(who)));
    let modes = c.modes ?? '';
    if (typeof modes === 'string' && modes) {
      // The file kinds and modes, without what is under storedUnder. Where the parts take stored
      // files out ("gone"), each distinct line is compared once: every record is listed there as
      // <a record>.json, so a record taken out cannot be told from another; the records
      // themselves are compared as files.
      const lines = modes.split('\n').filter((l) => !under(l.split(' ').slice(2).join(' ')));
      modes = (parts.gone?.stored?.length ? [...new Set(lines)] : lines).join('\n');
    }
    out[name] = { ...c, sessions, loops, stored, modes };
  }
  return out;
}

/**
 * A changed file's cluster with its numbered names written in one order of their own (Addendum 4,
 * E6: taking parts out of a capture moves the numbers of what is left, <hex64-6> for <hex64-4>, and
 * an installation's names #2 for none). Each family of names (<hex64-N>, <uuid-N>; <name> and
 * <name#N> where some <name#N> appears) is numbered again by first appearance, in the stored files
 * by path, then the sessions, the loops and the logins refused. The renaming is one to one within a
 * family, so every equality and every difference between names stays as it was.
 */
function renumbered(cluster) {
  const blank = (t) => t.replace(/<([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)(?:-\d+|#\d+)>/g, '<$1>');
  const texts = [
    ...Object.keys(cluster.stored).sort().map((p) => cluster.stored[p]),
    ...[...cluster.sessions].sort((a, b) => (a.who + blank(a.events.join('\n'))).localeCompare(b.who + blank(b.events.join('\n')))).map((s) => s.events.join('\n')),
    ...Object.keys(cluster.loops).sort().flatMap((k) => [...cluster.loops[k]].sort((a, b) => blank(a).localeCompare(blank(b)))),
    ...(cluster.refused ?? []),
    cluster.modes ?? '',
  ];
  const TOKEN = /<([a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*)(?:-(\d+)|#(\d+))?>/g;
  const hashed = new Set();
  for (const t of texts) for (const m of t.matchAll(TOKEN)) if (m[3] !== undefined) hashed.add(m[1]);
  const maps = new Map();
  const canon = (m, name, dash, hash) => {
    const family = dash !== undefined ? `${name}-` : hashed.has(name) ? `${name}#` : null;
    if (!family) return m;
    const now = dash ?? hash ?? '1';
    const map = maps.get(family) ?? new Map();
    maps.set(family, map);
    if (!map.has(now)) map.set(now, String(map.size + 1));
    const n = map.get(now);
    return dash !== undefined ? `<${name}-${n}>` : n === '1' ? `<${name}>` : `<${name}#${n}>`;
  };
  for (const t of texts) for (const m of t.matchAll(TOKEN)) canon(m[0], m[1], m[2], m[3]);
  const apply = (t) => t.replace(TOKEN, (m, name, dash, hash) => canon(m, name, dash, hash));
  return {
    ...cluster,
    stored: Object.fromEntries(Object.entries(cluster.stored).map(([p, t]) => [apply(p), apply(t)])),
    sessions: cluster.sessions.map((s) => ({ who: s.who, events: s.events.map(apply) })),
    loops: Object.fromEntries(Object.entries(cluster.loops).map(([k, rounds]) => [k, rounds.map(apply)])),
    refused: (cluster.refused ?? []).map(apply),
    modes: apply(cluster.modes ?? ''),
  };
}

/** Whether a changed file's parts take something out of a capture, so that numbers can move. */
const takesOut = (parts) => Boolean(parts.newOn?.length || parts.gone?.sessions?.length || parts.gone?.stored?.length);

/** A changed file's clusters, numbered again where its parts took something out (both sides, before any edit). */
const numberedAgain = (clusters, parts) => (takesOut(parts) ? Object.fromEntries(Object.entries(clusters).map(([name, c]) => [name, renumbered(c)])) : clusters);

/** A changedFiles entry's parts, said for a person. */
function partsSaid(parts) {
  const said = [];
  if (parts.storedUnder?.length) said.push(`files under ${parts.storedUnder.join(', ')} are not compared`);
  if (parts.extraRounds?.length) said.push(`rounds of ${parts.extraRounds.map((p) => `"${p}…"`).join(', ')} loops may be added`);
  if (parts.newOn?.length) said.push(`sessions on database ${parts.newOn.join(', ')} are new`);
  if (parts.gone?.sessions?.length || parts.gone?.stored?.length) said.push(`${parts.gone.sessions?.length ?? 0} baseline sessions and ${parts.gone.stored?.length ?? 0} stored files are gone`);
  const again = parts.again?.sessions?.length ?? 0;
  if (again) said.push(`${again} baseline ${again === 1 ? 'session runs' : 'sessions run'} once more`);
  return said.join('; ');
}

/**
 * Whether a configuration of this file must carry a configs entry's field (Addendum 4, E6): every
 * config.json the build writes in the pretty form, in the suite's and the scenario's clusters (the
 * records run's configurations, which releases wrote, are compared unchanged or with the field).
 */
const configRequired = (file, text, entry) => file !== 'capture-records.mjs' && text.endsWith(entry.pretty[0]);

/**
 * The baseline's clusters with every edit of the list made, the candidate's clusters, what is
 * expected and what is missing. `recordsRun`: the records run's cluster, whose records releases
 * wrote, gets the statement edits only. A file of changedFiles is compared apart from the parts
 * its changed cases name (Addendum 4, E6).
 */
function editClusters(base, cand) {
  const findings = [];
  const touched = { statements: new Set(), records: new Set(), configs: new Set() };
  const out = { files: {} };
  const candOut = { files: {} };
  // How many loops each "loop-role" and "beside-loop" entry changed (ruling X1).
  const loopCounts = new Map();
  for (const [file, given] of Object.entries(cand.files)) {
    const changed = CHANGED_FILES.find((f) => f.file === file);
    // Sessions a "beside-loop" entry names are compared as a loop's rounds are, on both sides.
    const clusters = besideAsLoops(given);
    candOut.files[file] = changed ? numberedAgain(withoutParts(clusters, changed.parts ?? {}, 'cand'), changed.parts ?? {}) : clusters;
  }
  for (const [file, given] of Object.entries(base.files)) {
    const changed = CHANGED_FILES.find((f) => f.file === file);
    const all = besideAsLoops(given);
    let clusters = all;
    if (changed) {
      const parts = changed.parts ?? {};
      clusters = numberedAgain(withoutParts(all, parts, 'base'), parts);
      for (const aspect of ['cluster', 'stored']) {
        findings.push({ file, aspect, notComparable: true, what: `ruling ${changed.ruling} changed ${changed.cases?.length ?? 0} of its cases (${(changed.cases ?? []).join('; ')}); compared apart from what they touch: ${partsSaid(parts)}`, reason: changed.why });
      }
    }
    out.files[file] = {};
    for (const [name, c] of Object.entries(clusters)) {
      const theirs = candOut.files[file]?.[name];
      const where = { file, cluster: name };
      const sessions = c.sessions.map((s) => {
        const held = theirs?.sessions ?? [];
        const events = editedSession(s, -1, file, held);
        if (events.join('\n\u0000\n') !== s.events.join('\n\u0000\n')) {
          STATEMENTS.forEach((entry, i) => {
            if (editedSession(s, i, file, held).join('\n\u0000\n') !== events.join('\n\u0000\n')) touched.statements.add(i);
          });
          if (theirs) missingSession(s, events, theirs, where, findings, file);
        }
        return { who: s.who, events };
      });
      const edited = Object.fromEntries(
        Object.entries(c.loops).map(([who, rounds]) => [
          who,
          rounds.map((r) => {
            const held = theirs?.loops[who] ?? [];
            const edited = editedRound(r, -1, who, held);
            if (edited !== r) {
              STATEMENTS.forEach((entry, i) => {
                if (editedRound(r, i, who, held) !== edited) touched.statements.add(i);
              });
              if (theirs) missingRound(who, r, edited, theirs, where, findings);
            }
            return edited;
          }),
        ]),
      );
      // Then who runs a loop, and what runs beside it (ruling X1).
      const loops = withLoopKinds(c, edited, theirs, where, findings, loopCounts);
      // A changed case may add rounds to these loops; every baseline round must still be there.
      if (changed && theirs) {
        for (const prefix of changed.parts?.extraRounds ?? []) {
          for (const [who, rounds] of Object.entries(theirs.loops)) {
            if (who.startsWith(prefix)) theirs.loops[who] = rounds.filter((r) => (loops[who] ?? []).includes(r));
          }
        }
        theirs.loops = Object.fromEntries(Object.entries(theirs.loops).filter(([who, rounds]) => rounds.length > 0 || who in loops));
      }
      const stored = {};
      for (const [path, text] of Object.entries(c.stored)) {
        let edited = text;
        if (isRecord(path) && file !== 'capture-records.mjs') {
          edited = editedRecord(text);
          if (edited !== text) {
            RECORDS.forEach((entry, i) => {
              if (editedRecord(text, i) !== edited) touched.records.add(i);
            });
            const now = theirs?.stored[path];
            if (now !== undefined && now !== edited) {
              const kept = RECORDS.filter((_, i) => editedRecord(text, i) === now);
              if (now === text || kept.length) {
                const which = now === text ? RECORDS.filter((_, i) => editedRecord(text, i) !== edited) : kept;
                findings.push({ ...where, aspect: 'stored', path, what: `${path}: the new records of ${which.map((e) => `ruling ${e.ruling} (${e.name})`).join(' and ')} are missing` });
              }
            }
          }
        }
        if (isConfig(path)) {
          const now = theirs?.stored[path];
          for (const entry of CONFIGS) {
            const want = withConfigField(text, entry);
            if (want !== undefined && now === want) {
              edited = want;
              touched.configs.add(entry);
            } else if (configRequired(file, text, entry) && now === text) {
              findings.push({ ...where, aspect: 'stored', path, what: `${path}: the configuration's field ${entry.field ?? ''} = ${JSON.stringify(entry.value ?? null)} of ruling ${entry.ruling} (${entry.name}) is missing` });
            }
          }
        }
        stored[path] = edited;
      }
      out.files[file][name] = { ...c, sessions, loops, stored };
    }
  }
  for (const i of touched.statements) {
    const e = STATEMENTS[i];
    findings.push({ aspect: 'sessions', expected: e.ruling, ruling: e.ruling, what: `the statements of ruling ${e.ruling}, as it intends: ${e.name}` });
  }
  for (const [i, n] of loopCounts) {
    const e = STATEMENTS[i];
    const many = `${n} ${n === 1 ? 'loop' : 'loops'}`;
    findings.push({ aspect: 'loops', expected: e.ruling, ruling: e.ruling, what: `the statements of ruling ${e.ruling}, as it intends: ${e.name} (${e.kind === 'beside-loop' ? `beside ${many}` : many})` });
  }
  for (const i of touched.records) {
    const e = RECORDS[i];
    findings.push({ aspect: 'stored', expected: e.ruling, ruling: e.ruling, what: `the change records of ruling ${e.ruling}, as it intends: ${e.name}` });
  }
  for (const e of touched.configs) findings.push({ aspect: 'stored', expected: e.ruling, ruling: e.ruling, what: `the configurations of ruling ${e.ruling}, as it intends: ${e.name}` });
  return { base: out, cand: candOut, findings };
}

/** A held session's whole text, made once per session and list of events (it is asked for many times). */
const SESSION_TEXT = new WeakMap();
function sessionKey(s) {
  const known = SESSION_TEXT.get(s);
  if (known && known.events === s.events) return known.key;
  const key = s.events.join('\n\u0000\n');
  SESSION_TEXT.set(s, { events: s.events, key });
  return key;
}

/** How many of `list` equal `events` (a session's), by whole text. */
function countSessions(list, who, events) {
  const key = events.join('\n\u0000\n');
  return list.filter((s) => s.who === who && sessionKey(s) === key).length;
}

/**
 * A baseline session the edits changed, whose edited form the candidate does not hold: when the
 * candidate holds it with one entry's edit left out, or with none made, that names the ruling.
 */
function missingSession(orig, edited, theirs, where, findings, file = '') {
  if (countSessions(theirs.sessions, orig.who, edited) > 0) return;
  const left = STATEMENTS.filter((_, i) => {
    const without = editedSession(orig, i, file, theirs.sessions);
    return without.join('\n\u0000\n') !== edited.join('\n\u0000\n') && countSessions(theirs.sessions, orig.who, without) > 0;
  });
  const none = countSessions(theirs.sessions, orig.who, orig.events) > 0 ? STATEMENTS.filter((_, i) => editedSession(orig, i, file, theirs.sessions).join('\n\u0000\n') !== edited.join('\n\u0000\n')) : [];
  const which = left.length ? left : none;
  if (which.length) {
    findings.push({ ...where, aspect: 'sessions', who: orig.who, what: `a "${orig.who}" session: the new statements of ${which.map((e) => `ruling ${e.ruling} (${e.name})`).join(' and ')} are missing` });
  }
}

/** As missingSession, for a loop round. */
function missingRound(who, orig, edited, theirs, where, findings) {
  const held = theirs.loops[who] ?? [];
  if (held.includes(edited)) return;
  const left = STATEMENTS.filter((_, i) => editedRound(orig, i, who, held) !== edited && held.includes(editedRound(orig, i, who, held)));
  const none = held.includes(orig) ? STATEMENTS.filter((_, i) => editedRound(orig, i, who, held) !== edited) : [];
  const which = left.length ? left : none;
  if (which.length) {
    findings.push({ ...where, aspect: 'loops', who, what: `a "${who}" round: the new statements of ${which.map((e) => `ruling ${e.ruling} (${e.name})`).join(' and ')} are missing` });
  }
}

/**
 * REF-9 under a "downgrade" entry (ruling P2-A1): release 0.3.0 refuses the installation the build
 * made. Its item is exactly the refusal, the checks it names fail and the others pass, and the
 * items it names are not captured. Returns the findings, and the items and checks left for the
 * ordinary comparison.
 */
function downgraded(c, base, cand) {
  const entry = DOWNGRADE.find((d) => d.case === c);
  if (!entry) return { findings: failedChecks(cand.checks.map((x) => ({ ...x, id: c })), [c]), baseItems: base.items, candItems: cand.items };
  const findings = [];
  const said = `ruling ${entry.ruling} (${entry.name})`;
  const item = cand.items[entry.item];
  if (item === entry.text) findings.push({ what: `${entry.item}: release 0.3.0's refusal, as ${said} intends`, expected: entry.ruling, ruling: entry.ruling, diff: lineDiff(base.items[entry.item] ?? '', item) });
  else if (item === base.items[entry.item]) findings.push({ what: `${entry.item}: release 0.3.0 started as before; ${said} expects its refusal`, diff: lineDiff(entry.text, item ?? '', { max: 20 }) });
  else findings.push({ what: `${entry.item} is not release 0.3.0's refusal that ${said} expects`, diff: lineDiff(entry.text, item ?? '', { max: 20 }) });
  for (const check of cand.checks) {
    const named = entry.failingChecks.includes(check.name);
    if (named && check.ok) findings.push({ what: `check passed that ${said} expects to fail: ${check.name}` });
    else if (!named && !check.ok) findings.push({ what: `check failed: ${check.name}`, diff: check.detail ? `    ${check.detail}` : '' });
  }
  for (const name of entry.failingChecks) if (!cand.checks.some((x) => x.name === name)) findings.push({ what: `check not made that ${said} expects to fail: ${name}` });
  for (const name of entry.missingItems) if (name in cand.items) findings.push({ what: `${name}: captured, though ${said} expects 0.3.0 to run nothing more` });
  const drop = (items) => Object.fromEntries(Object.entries(items).filter(([k]) => k !== entry.item && !entry.missingItems.includes(k)));
  return { findings, baseItems: drop(base.items), candItems: drop(cand.items) };
}

/** `text` with a plan step's edit made (one `old`/`new`, or several in `edits`, each exactly once), or undefined. */
function planEdit(entry, text) {
  const edits = Array.isArray(entry.edits) ? entry.edits : [{ old: entry.old, new: entry.new }];
  for (const e of edits) {
    if (typeof e.old !== 'string' || typeof e.new !== 'string' || e.old === '') return undefined;
    const at = onlyOnce(text, e.old);
    if (at < 0) return undefined;
    text = text.slice(0, at) + e.new + text.slice(at + e.old.length);
  }
  return text;
}

/**
 * The items of one case compared. `script` (compareWithScript): the items the pageScript and pageStyle
 * entries changed in `base`, by their name now, with their name and text before and the entries made;
 * an item the candidate holds without some of them is named as missing those, and one it holds right is
 * marked `right`.
 */
function compareItems(base, cand, filter, label, expected = [], c = '', script = new Map()) {
  const findings = [];
  const keys = [...new Set([...Object.keys(base), ...Object.keys(cand)])].filter(filter);
  // An item a ruled change lists must be there: one that neither side holds cannot show it.
  for (const r of RULED) {
    for (const i of r.items) {
      if (i.case === c && !keys.includes(i.item)) findings.push({ what: `${label}${i.item}: not captured, so ${named([r])} cannot be checked` });
    }
  }
  // An item a script entry renamed (the script's own response) that the candidate holds only under an
  // earlier name: the finding on its new name says so, so the earlier name is not a finding of its own.
  const underOldName = new Set(
    [...script]
      .filter(([k]) => cand[k] === undefined)
      .map(([, b]) => lacking(b, cand)?.name)
      .filter((name) => name !== undefined),
  );
  for (const k of keys) {
    if (underOldName.has(k) && base[k] === undefined) continue;
    const before = script.get(k);
    const scriptNames = before ? ` and ${assetSaid(before.made)}` : '';
    // An item a ruled change lists is right only when it is the baseline with every listed
    // change made, exactly, in its one place. Without them, or with anything else changed, it is
    // different.
    const listed = RULED.filter((r) => r.items.some((i) => i.case === c && i.item === k));
    if (listed.length) {
      const rulings = [...new Set(listed.map((r) => r.ruling))].join(', ');
      // A plan step that edits the same item (tests/fixtures/refactor-expected.json) makes its edit
      // first, then the ruled ones (Addendum 1 of the stdio bridge's rulings); the item is right only
      // with both, and the finding names both.
      const plan = expected.filter((e) => !e.used && e.case === c && e.item === k);
      const edits = (text) => listed.reduce((t, r) => (t === undefined ? undefined : r.edit(t)), plan.reduce((t, e) => (t === undefined ? undefined : planEdit(e, t)), text));
      const planned = plan.reduce((text, e) => (text === undefined ? undefined : planEdit(e, text)), base[k]);
      const want = edits(base[k]);
      if (want !== undefined && cand[k] === want) {
        for (const e of plan) e.used = true;
        if (before) before.right = true;
        const steps = plan.map((e) => e.step).join(', ');
        const as = plan.length ? `as plan ${steps} and ruling ${rulings} intend` : `as ruling ${rulings} intends`;
        findings.push({ what: `${label}${k}, ${as}`, expected: rulings, ruling: rulings, ...(plan.length ? { plan: steps } : {}), diff: lineDiff(base[k], cand[k]) });
        continue;
      }
      // Without some of the page's asset entries (an earlier script or stylesheet), all else right.
      const short = before && cand[k] !== undefined ? lacking(before, cand, edits) : null;
      if (short && short.name === k) findings.push({ what: `${label}${k}: ${assetSaid(short.missing)} ${isAre(short.missing)} missing`, diff: lineDiff(want ?? '', cand[k], { max: 20 }) });
      else if (cand[k] !== undefined && (cand[k] === base[k] || (plan.length && cand[k] === planned))) findings.push({ what: `${label}${k}: ${named(listed)} ${listed.length > 1 || listed[0].kind === 'the new words' ? 'are' : 'is'} missing` });
      else if (want === undefined) findings.push({ what: `${label}${k}: the baseline does not hold, exactly once, the place of ${named(listed)}`, diff: lineDiff(base[k] ?? '', cand[k] ?? '', { max: 20 }) });
      else findings.push({ what: `${label}${k} is not the baseline with ${named(listed)}${scriptNames}`, diff: lineDiff(want, cand[k] ?? '', { max: 20 }) });
      continue;
    }
    if (base[k] === cand[k]) {
      if (before) before.right = true;
      continue;
    }
    if (before) {
      // An item the asset entries changed: held without some of them (under an earlier name, for the
      // script's own response), or held otherwise.
      const short = lacking(before, cand);
      if (short) {
        const where = short.name !== k ? ` (the candidate holds it as ${short.name})` : '';
        findings.push({ what: `${label}${k}: ${assetSaid(short.missing)} ${isAre(short.missing)} missing${where}`, diff: lineDiff(base[k], cand[short.name], { max: 20 }) });
      } else if (cand[k] === undefined) findings.push({ what: `${label}${k}: missing in the candidate`, diff: lineDiff(base[k], '', { max: 20 }) });
      else findings.push({ what: `${label}${k} is not the baseline with ${assetSaid(before.made)}`, diff: lineDiff(base[k], cand[k], { max: 20 }) });
      continue;
    }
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
    const steps = [...new Set([...intended.filter((f) => !f.ruling).map((f) => f.expected), ...intended.filter((f) => f.plan).flatMap((f) => f.plan.split(', '))])].sort().join(', ');
    // An item's finding names all its rulings in one text ("P1-3, P2-2"): each is said once.
    const rulings = [...new Set(intended.filter((f) => f.ruling).flatMap((f) => f.ruling.split(', ')))].sort().join(', ');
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
      // The baseline with the list's edits made (rulings P2-2, P2-3, P2-A3): any other difference still shows.
      const edits = editClusters(clusters(baseSuite, bSc, cRec ? bRec : null), clusters(cSuite, cSc, cRec));
      const compared = compareSuite(edits.base, edits.cand, NOT_COMPARABLE, expected);
      const differences = [...compared.differences, ...compared.expected, ...edits.findings.filter((f) => !f.notComparable)];
      const notComparable = [...compared.notComparable, ...edits.findings.filter((f) => f.notComparable)];
      const ref1 = (f) => ['sessions', 'loops', 'refused', 'file', 'cluster', 'capture'].includes(f.aspect);
      const results = [];
      const bm = bSuite.meta;
      const cm = cSuite.meta;
      if (!partial) results.push(...suiteResults(bm, cm));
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
      else set(c, compareWithScript(c, bSc.items, cSc.items, (k) => k.startsWith(`${c} `), expected));
    }
  }
  for (const c of ['REF-5', 'REF-9']) {
    if (!cases.includes(c)) continue;
    if (!bUp || !cUp) missing(c, 'the upgrade case was not captured, in the baseline or in this run');
    else {
      // REF-9 under ruling P2-A1: release 0.3.0's refusal is the expected result (downgraded).
      const d = downgraded(c, bUp[c], cUp[c]);
      set(c, [...d.findings, ...compareWithScript(c, d.baseItems, d.candItems, () => true, expected)]);
    }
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
      // The "deps" entries (the version commit, RELEASE-0.4.0): each tree, and the set of features, is the
      // baseline's with each entry's line made new, and Cargo.lock is the one file the entry names by sha256.
      const trees = [
        ['tree', 'cargo tree (this platform)', 'differs', (t) => t, false],
        ['treeAllTargets', 'cargo tree (every platform)', 'differs', (t) => t, false],
        ['features', 'the features in the tree (other than serde_json "raw_value")', 'differ', featuresWithoutRawValue, true],
      ];
      for (const [k, said, differ, view, sorted] of trees) {
        const [base, now] = [view(bDeps[k]), view(cDeps[k])];
        const want = withDepsLines(base, sorted);
        if (want !== undefined && now === want && want !== base) f.push({ what: `${said}: ${depsSaid('line')}, as ${depsRulings('line')} intends`, expected: depsRulings('line', true), ruling: depsRulings('line', true), diff: lineDiff(base, now) });
        else if (want !== undefined && now === want) continue;
        else if (DEPS.some((d) => d.line) && now === base) f.push({ what: `${said}: ${depsSaid('line')} is missing` });
        else if (want === undefined) f.push({ what: `${said}: the baseline does not hold, exactly once, the line of ${depsSaid('line')}`, diff: lineDiff(base, now) });
        else f.push({ what: `${said} ${differ}${DEPS.some((d) => d.line) ? ` from the baseline with ${depsSaid('line')}` : ''}`, diff: lineDiff(want, now) });
      }
      const lock = DEPS.find((d) => d.cargoLock);
      const lockSaid = `Cargo.lock (sha256 ${bDeps.cargoLockSha256} in B0, ${cDeps.cargoLockSha256} now)`;
      if (lock && bDeps.cargoLockSha256 === lock.cargoLock.sha256.old && cDeps.cargoLockSha256 === lock.cargoLock.sha256.new) {
        f.push({ what: `${lockSaid}: B0's file with ${JSON.stringify(lock.cargoLock.old)} made ${JSON.stringify(lock.cargoLock.new)}, as ruling ${lock.ruling} intends: ${lock.name}`, expected: lock.ruling, ruling: lock.ruling });
      } else if (lock && bDeps.cargoLockSha256 === cDeps.cargoLockSha256) f.push({ what: `${lockSaid}: the Cargo.lock of ruling ${lock.ruling} (${lock.name}) is missing` });
      else if (lock) f.push({ what: `${lockSaid} is not the file ruling ${lock.ruling} names (sha256 ${lock.cargoLock.sha256.new}, from B0's ${lock.cargoLock.sha256.old})` });
      else if (bDeps.cargoLockSha256 !== cDeps.cargoLockSha256) f.push({ what: `Cargo.lock differs (sha256 ${bDeps.cargoLockSha256} in B0, ${cDeps.cargoLockSha256} now)` });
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
