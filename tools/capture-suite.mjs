// Cases REF-1 and REF-3 of the refactor's proof (plan section 8.1): the whole conformance
// suite, run against one binary with CHOPMARK_TEST_CAPTURE set, so that every throwaway
// cluster logs every statement and keeps its files (conformance/test/helpers/cluster.ts).
//
// REF-1: for each test file and cluster, the statements of each of Chopmark's sessions, in
//   order, with their parameters and any error they raised; the sessions compared as a
//   multiset (which session ran first may vary, what each did may not). The sessions of
//   Chopmark's loops (recovery, health, estimate), whose number depends on timing, are
//   compared as the set of distinct sessions, each still in order.
// REF-3: every file Chopmark wrote under the cluster's directory (configuration, change
//   records, the agent's client file, the .gitignore files) and every path's permission
//   bits, compared after normalisation, key order and white space included.
//
//   node tools/capture-suite.mjs --binary <path> --out <file.json.gz> [--raw <dir>] [--keep-raw]
//   node tools/capture-suite.mjs --from-raw <dir> --out <file.json.gz>   (normalise an earlier run again)

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { checkDigests, countdowns, KnownValues, loopCounts, Namer, runDateValues, sha256Hex, normalizeEvent, normalizeText, parsePostgresLog, sessionEvents, withoutConnectionNoise } from './normalize-capture.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A normalised file longer than this is kept as its digest and its start (a write-deadline test's record is megabytes). */
const LARGE = 256 * 1024;

/** Sessions whose number depends on timing: compared as the set of distinct sessions, each in order. */
export const LOOP_PURPOSES = new Set(['recovery', 'health', 'estimate']);

/** Files under a cluster's directory that are not Chopmark's output, or are random by design. */
function ignoredFile(path) {
  return (
    // Postgres's logs (the cluster's own, a standby's): not Chopmark's output.
    /\.log$/.test(path) ||
    path === 'pw' ||
    /(^|\/)serve\.lock$/.test(path) ||
    /^\.s\.PGSQL\.\d+\.lock$/.test(path) ||
    // A test's own git repository: the index and objects hold times; its other files are git's.
    /(^|\/)\.git\/(index|objects\/|logs\/|COMMIT_EDITMSG|ORIG_HEAD)/.test(path) ||
    /\.(pem|key|crt|csr|srl|cnf|der|p12)$/.test(path)
  );
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * The run's summary lines from a node:test TAP report, and the names of the tests that failed and of
 * those that passed (not skipped): the proof checks by name that each case a ruling added to a file
 * of the baseline passed ("addedCases" in tests/fixtures/proof-expected-0.4.0.json).
 */
export function suiteCounts(report) {
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)`, 'm').exec(report)?.[1] ?? 'NaN');
  const failed = [...report.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map((m) => m[1].trim());
  const passed = [...report.matchAll(/^\s*ok \d+ - (.*)$/gm)].map((m) => m[1].trim()).filter((name) => !/ # (?:SKIP|TODO)\b/i.test(name));
  return { tests: count('tests'), pass: count('pass'), fail: count('fail'), skipped: count('skipped'), cancelled: count('cancelled'), failed, passed };
}

/**
 * Runs the suite against `binary` with capture into `raw` (which must not exist). `leaveOut`
 * names test files (whole names) that are not run: files written after the baseline, which has
 * nothing to compare them with (AFTER_BASELINE in tools/prove-refactor.mjs). The conformance
 * runner leaves them out through CHOPMARK_TEST_LEAVE_OUT; the names left out that `only` would
 * have run are kept in the run's meta.
 */
export function runSuite({ binary, raw, earlier, only = [], leaveOut = [] }) {
  // An earlier run's captures in the same folder would be merged with this run's (each test
  // file's records twice, and read-only files that cannot be copied over).
  if (existsSync(join(raw, 'capture'))) throw new Error(`${raw} holds an earlier run's captures; give the proof a new --work folder.`);
  const leftOut = readdirSync(join(ROOT, 'conformance', 'test'))
    .filter((n) => n.endsWith('.test.ts') && leaveOut.includes(n) && (only.length === 0 || only.some((o) => n.includes(o))))
    .sort();
  mkdirSync(join(raw, 'capture'), { recursive: true });
  const started = Date.now();
  const result = spawnSync(process.execPath, [join(ROOT, 'conformance', 'run.mjs'), ...only], {
    cwd: ROOT,
    env: {
      ...process.env,
      CHOPMARK_TEST_LEAVE_OUT: leaveOut.join(','),
      CHOPMARK_TEST_CAPTURE: join(raw, 'capture'),
      // Each test file's captures under its own name, whatever an earlier tool of this process set.
      CHOPMARK_TEST_CAPTURE_NAME: '',
      CHOPMARK_TEST_COMMAND: binary,
      ...(earlier ? { CHOPMARK_TEST_EARLIER_COMMAND: earlier } : {}),
    },
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  const ended = Date.now();
  const report = (result.stdout ?? '') + (result.stderr ?? '');
  writeFileSync(join(raw, 'run.log'), report);
  const meta = { binary, binarySha256: sha256File(binary), started, ended, exit: result.status, only, ...(leftOut.length ? { leftOut } : {}), ...suiteCounts(report) };
  writeFileSync(join(raw, 'meta.json'), JSON.stringify(meta, null, 2));
  return meta;
}

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, base, out);
    else out.push(relative(base, path));
  }
  return out;
}

/** A run's own binary, by the path given and by the path it resolves to: printed in commands. */
export function addBinary(known, binary) {
  if (!binary) return;
  known.add(binary, 'binary');
  try {
    known.add(realpathSync(binary), 'binary');
  } catch {}
}

/**
 * Change records are named by what they are, not by their random ids, so that a record
 * missing or added in one run moves no other record's name: "<record ACTION TABLE 'REASON'>",
 * with " #k" when several records share those (k in the order of their content). The name
 * then stands for the id wherever the id appears in the cluster: the record's file name, an
 * undo's undoOf, a statement's parameter. A record whose id is already known by name (a
 * fixture) keeps that name; a record that is not JSON gets no name.
 */
function nameRecords(records, known, window) {
  const groups = new Map();
  for (const r of records) {
    let record;
    try {
      record = JSON.parse(r.text);
    } catch {
      continue;
    }
    if (typeof record?.id !== 'string' || known.values.has(record.id)) continue;
    const table = record.table && typeof record.table === 'object' ? `${record.table.schema}.${record.table.name}` : String(record.table);
    const reason = String(record.reason ?? '').slice(0, 60);
    const summary = normalizeText(`${record.action ?? 'update'} ${table} '${reason}'`, { known, window }).replace(/<(uuid|hex64)-\d+>/g, '<$1>');
    if (!groups.has(summary)) groups.set(summary, []);
    groups.get(summary).push({ id: record.id, key: r.key, createdAt: r.createdAt });
  }
  for (const [summary, list] of groups) {
    list.sort((a, b) => a.key.localeCompare(b.key) || a.createdAt.localeCompare(b.createdAt));
    list.forEach((x, i) => known.add(x.id, `record ${summary}${list.length > 1 ? ` #${i + 1}` : ''}`));
  }
}

/**
 * One cluster's capture, normalised. `options.binary` is the binary the run used (its path is
 * printed in commands); `options.known` adds values to replace by name ([value, name] pairs).
 * Every value numbered (<uuid-1>) is numbered within one session, one file or one line, so a
 * difference stays where it is; digests and lock keys (<hex64-1>, <lock-key-1>) across the
 * cluster, so that the equalities between sessions and files stay compared.
 */
export function normalizeCluster(dir, window, options = {}) {
  const filesDir = join(dir, 'files');
  const paths = existsSync(filesDir) ? walk(filesDir) : [];
  const known = new KnownValues();
  for (const [value, name] of options.known ?? []) known.add(value, name);
  addBinary(known, options.binary);
  for (const path of paths) {
    if (/(^|\/)config\.json$/.test(path)) known.fromConfig(readFileSync(join(filesDir, path), 'utf8'));
    if (/mcp\.json$/.test(path)) known.fromClientFile(readFileSync(join(filesDir, path), 'utf8'));
  }
  const out = { sessions: [], loops: {}, refused: [], stored: {}, modes: '', problems: [] };
  if (existsSync(join(dir, 'capture-error.txt'))) out.problems.push(readFileSync(join(dir, 'capture-error.txt'), 'utf8'));
  if (existsSync(join(dir, 'too-large.txt'))) out.problems.push(`files too large to copy, so not compared: ${readFileSync(join(dir, 'too-large.txt'), 'utf8').trim().split('\n').join(', ')}`);

  // The change records first: their names stand for their ids everywhere else.
  const blank = (text) => loopCounts(normalizeText(text, { known, window })).replace(/<(uuid|hex64)-\d+>/g, '<$1>');
  // A Postgres data directory a test made under its cluster's folder (a standby's) is Postgres's.
  const pgDirs = paths.filter((p) => /(^|\/)PG_VERSION$/.test(p)).map((p) => p.slice(0, -'PG_VERSION'.length));
  const kept = paths.filter((p) => !ignoredFile(p) && !pgDirs.some((d) => p.startsWith(d)));
  const plain = kept.filter((p) => !/(^|\/)changes\/[^/]+\.json$/.test(p));
  const records = kept
    .filter((p) => /(^|\/)changes\/[^/]+\.json$/.test(p))
    .map((p) => {
      const text = readFileSync(join(filesDir, p), 'utf8');
      const createdAt = /"createdAt": "([^"]*)"/.exec(text)?.[1] ?? '';
      return { p, text, key: blank(text), createdAt };
    });
  // Record names stand for record ids in the stored files only. Statements keep their ids
  // numbered within their session: a test that deletes one of two records at random would
  // otherwise change the statements' text.
  const storeKnown = known.copy();
  nameRecords(records, storeKnown, window);
  // The records in the order of their names, which do not depend on what a record holds: a
  // record a build saves differently (an expected difference) keeps its place.
  const named = (r) => normalizeText(r.p, { namer: new Namer(), known: storeKnown, window });
  for (const r of records) r.name = named(r);
  records.sort((a, b) => a.name.localeCompare(b.name) || a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key));
  // Digests and lock keys are numbered across the cluster (CLUSTER_KINDS), as they first
  // appear: in the sessions, in the order of the log, then in the other files, then in the
  // records in the order of their names. A digest apply writes is numbered by its session,
  // whichever record a test keeps afterwards.
  const clusterNamer = new Namer();

  // REF-1: the statements.
  const logPath = join(filesDir, 'postgres.log');
  if (existsSync(logPath)) {
    const { sessions, unattributed } = parsePostgresLog(readFileSync(logPath, 'utf8'));
    const loops = {};
    for (const session of sessions) {
      if (!session.application.startsWith('chopmark ')) continue;
      const purpose = session.application.slice('chopmark '.length);
      const who = `${purpose} as ${session.user} on ${session.database}${session.ssl ? ' over TLS' : ''}`;
      const scope = { namer: new Namer(clusterNamer), known, window };
      const events = countdowns(withoutConnectionNoise(sessionEvents(session.lines))).map((e) => runDateValues(normalizeEvent(withPlacesNamed(e), scope), window));
      if (LOOP_PURPOSES.has(purpose)) {
        // Each round whole, in order (recovery locks before it looks); which rounds ran how
        // often is timing, so the set of distinct rounds is compared.
        loops[who] ??= new Set();
        loops[who].add(events.length ? events.join('\n') : '(no statement)');
      } else out.sessions.push({ who, events });
    }
    out.sessions.sort((a, b) => sessionKey(a).localeCompare(sessionKey(b)));
    for (const [who, set] of Object.entries(loops).sort()) out.loops[who] = [...set].sort();
    // Logins the server refused carry no application name (it is logged only once a login
    // is authorised); kept as a multiset of their FATAL lines, whoever made them.
    for (const lines of unattributed) {
      for (const line of lines) {
        if (line.level === 'FATAL' && /authentication failed|does not exist|not permitted|no pg_hba\.conf entry|SSL/.test(line.text)) {
          out.refused.push(normalizeText(line.text, { known, window }));
        }
      }
    }
    out.refused.sort();
  } else out.problems.push('no postgres.log was captured');

  // REF-3: the files. Each is numbered on its own.
  const scope = () => ({ namer: new Namer(clusterNamer), known: storeKnown, window });
  // Two paths can read the same once normalised (two folders moved aside, two records that
  // are not JSON): the later is kept as "<path> [2]", in the order of their content.
  const put = (path, text) => {
    const base = normalizeText(path, scope());
    let key = base;
    for (let n = 2; key in out.stored; n++) key = `${base} [${n}]`;
    out.stored[key] = text.length > LARGE ? `# large file: sha256 ${sha256Hex(text)} of its ${text.length} normalised characters; the first 2000 follow\n${text.slice(0, 2000)}` : text;
  };
  for (const p of plain) put(p, normalizeText(readFileSync(join(filesDir, p), 'utf8'), scope()));
  // Each record's digest and row digests, recomputed from its own text (interface section
  // 10), head its normalised text: digests are numbered like any random value, so without
  // this line a build that digested differently would compare equal.
  for (const r of records) put(r.p, `${checkDigests(r.text).map((l) => `# ${l}`).join('\n')}\n${runDateValues(loopCounts(normalizeText(r.text, scope())), window)}`);
  const modesPath = join(dir, 'modes.txt');
  if (existsSync(modesPath)) {
    out.modes = readFileSync(modesPath, 'utf8')
      .split('\n')
      .filter((line) => {
        const path = line.split(' ').slice(2).join(' ');
        return line && !ignoredFile(path) && !pgDirs.some((d) => path.startsWith(d) || `${path}/` === d);
      })
      // Each record file's mode is compared; which record is which is REF-3's files' business.
      .map((line) => normalizeText(line, scope()).replace(/<record [^>]*>\.json$/, '<a record>.json'))
      .sort()
      .join('\n');
  } else out.problems.push('no modes.txt was captured');
  return out;
}

function sessionKey(s) {
  return s.who + '\n' + s.events.join('\n\u0000\n');
}

/** The marker INSERT that carries the seal (ruling P2-2), as Postgres logs it. */
const SEALED_INSERT = 'LOG: execute <unnamed>: INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4) ';
/** Recovery's question for the status of the attempt's transaction (ruling E1), as Postgres logs it. */
const STATUS_QUERY = 'LOG: execute <unnamed>: SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text';
const PARAMETERS = '\nDETAIL: parameters: ';

/** The parameter list of a logged event: [start, end] of the text after "DETAIL: parameters: ", or undefined. */
function parameterSpan(event) {
  const at = event.indexOf(PARAMETERS);
  if (at < 0) return undefined;
  const start = at + PARAMETERS.length;
  const newline = event.indexOf('\n', start);
  return [start, newline < 0 ? event.length : newline];
}

/**
 * The raw event with the seal of a marker INSERT named by its place (Addendum 3, D-5): in the
 * parameters of that INSERT, a $4 of 64 lowercase hex digits is written <seal>, before 64-digit
 * values are numbered, so no number moves. Nothing is worked out from a configuration. The same
 * digits anywhere else, and any other $4, are left as they are.
 */
export function withSealNamed(event) {
  if (!event.startsWith(SEALED_INSERT)) return event;
  const span = parameterSpan(event);
  if (!span) return event;
  const detail = event.slice(span[0], span[1]);
  const named = detail.replace(/(^|, )\$4 = '[0-9a-f]{64}'(?=, |$)/, (_, lead) => `${lead}$4 = '<seal>'`);
  return `${event.slice(0, span[0])}${named}${event.slice(span[1])}`;
}

/**
 * The raw event with the transaction id recovery asks the status of named by its place (Addendum 4,
 * E1): the $1 of that statement, when it is digits, is written <xid>; NULL stays NULL.
 */
export function withXidNamed(event) {
  if (event !== STATUS_QUERY && !event.startsWith(`${STATUS_QUERY}\n`)) return event;
  const span = parameterSpan(event);
  if (!span) return event;
  const detail = event.slice(span[0], span[1]);
  const named = detail.replace(/^\$1 = '\d+'$/, () => "$1 = '<xid>'");
  return `${event.slice(0, span[0])}${named}${event.slice(span[1])}`;
}

/** The values the proof names by their place in a statement: the seal, and the status query's transaction id. */
export const withPlacesNamed = (event) => withXidNamed(withSealNamed(event));

/** The whole run's capture, normalised: test file -> cluster -> what it holds. */
export function normalizeSuite(raw) {
  const meta = JSON.parse(readFileSync(join(raw, 'meta.json'), 'utf8'));
  const window = { start: meta.started, end: meta.ended };
  const files = {};
  const captureDir = join(raw, 'capture');
  for (const file of existsSync(captureDir) ? readdirSync(captureDir).sort() : []) {
    files[file] = {};
    for (const cluster of readdirSync(join(captureDir, file)).sort((a, b) => Number(a.split('-')[1]) - Number(b.split('-')[1]))) {
      files[file][cluster] = normalizeCluster(join(captureDir, file, cluster), window, { binary: meta.binary });
    }
  }
  return { case: 'suite', meta, files };
}

// ---- storage: every distinct text once, then gzip ------------------------------------------

export function pack(value) {
  const texts = [];
  const index = new Map();
  const ref = (t) => {
    let i = index.get(t);
    if (i === undefined) {
      index.set(t, (i = texts.length));
      texts.push(t);
    }
    return i;
  };
  const files = {};
  for (const [file, clusters] of Object.entries(value.files)) {
    files[file] = {};
    for (const [cluster, c] of Object.entries(clusters)) {
      files[file][cluster] = {
        sessions: c.sessions.map((s) => ({ who: s.who, events: s.events.map(ref) })),
        loops: Object.fromEntries(Object.entries(c.loops).map(([k, v]) => [k, v.map(ref)])),
        refused: c.refused,
        stored: Object.fromEntries(Object.entries(c.stored).map(([k, v]) => [k, ref(v)])),
        modes: c.modes,
        problems: c.problems,
      };
    }
  }
  return gzipSync(JSON.stringify({ case: value.case, meta: value.meta, texts, files }), { level: 9 });
}

export function unpack(buffer) {
  const packed = JSON.parse(gunzipSync(buffer).toString('utf8'));
  const t = packed.texts;
  const files = {};
  for (const [file, clusters] of Object.entries(packed.files)) {
    files[file] = {};
    for (const [cluster, c] of Object.entries(clusters)) {
      files[file][cluster] = {
        sessions: c.sessions.map((s) => ({ who: s.who, events: s.events.map((i) => t[i]) })),
        loops: Object.fromEntries(Object.entries(c.loops).map(([k, v]) => [k, v.map((i) => t[i])])),
        refused: c.refused,
        stored: Object.fromEntries(Object.entries(c.stored).map(([k, v]) => [k, t[v]])),
        modes: c.modes,
        problems: c.problems,
      };
    }
  }
  return { case: packed.case, meta: packed.meta, files };
}

// ---- command line -----------------------------------------------------------------------

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = arg('--out');
  let raw = arg('--from-raw');
  if (!out) {
    console.error('usage: node tools/capture-suite.mjs --binary <path> --out <file.json.gz> [--raw <dir>] | --from-raw <dir> --out <file.json.gz>');
    process.exit(2);
  }
  if (!raw) {
    const binary = arg('--binary');
    raw = arg('--raw') ?? join(dirname(out), 'raw-suite');
    if (existsSync(raw)) rmSync(raw, { recursive: true, force: true });
    const earlier = arg('--earlier') ?? join(homedir(), '.cache', 'chopmark-test', 'chopmark-0.2.0');
    const meta = runSuite({ binary, raw, earlier: existsSync(earlier) ? earlier : undefined });
    console.error(`Suite: ${meta.tests} tests, ${meta.pass} pass, ${meta.fail} fail, ${meta.skipped} skipped (exit ${meta.exit}).`);
  }
  writeFileSync(out, pack(normalizeSuite(raw)));
  console.error(`Wrote ${out}.`);
}
