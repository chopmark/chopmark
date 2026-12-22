// Normalisation for the refactor's proof (tools/prove-refactor.mjs, plan section 8.1).
//
// A capture holds what a run of Chopmark did: the statements Postgres logged for each of
// Chopmark's sessions, the files Chopmark wrote, the pages and answers it served and what it
// printed. Two runs of the same binary differ in values that are random or depend on the
// clock and the machine: ports, process ids, times, ids, digests over those ids, tokens,
// passwords, salts, the cluster's system identifier, temporary paths. This module replaces
// exactly those values, and nothing else, so that two runs of the same binary compare equal
// and any other difference shows.
//
// How a value is replaced, strictest first:
//   1. A value Chopmark or the test made at random and wrote in a file we captured (a role's
//      password, the agent token, the lock secret, the cluster's system identifier, a port)
//      is replaced wherever it appears, by name: <reader-password>, <serve-port>.
//   2. A value of a random kind (a uuid, a 64-digit hex digest, an advisory lock key) is
//      replaced by its kind and the order in which it first appears in its scope:
//      <uuid-1>, <uuid-2>, <uuid-1>. The pattern of equal values stays compared: if a
//      change id is used twice, it must be the same id twice.
//   3. A time within 60 days of the capture is replaced by <time>. A time far from the
//      capture (fixture data such as 2026-01-01) stays as it is. A bare date is never
//      replaced by these rules; runDateValues replaces only the run's own UTC dates, only as
//      whole values in a row (see there).
// Rules that hold only for one case (a page's anti-forgery token) live with that case.
//
//   node tools/normalize-capture.mjs log <postgres.log>     print a log's Chopmark sessions, normalised
//   node tools/normalize-capture.mjs text <file>            print a file, normalised

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX64 = /\b[0-9a-f]{64}\b/g;
const SCRAM = /SCRAM-SHA-256\$(\d+):[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+/g;
const ISO_TIME = /\b(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|[+-]\d{2}:?\d{2})?(?![\d.])/g;
// Postgres's text of timestamp and timestamptz (with or without a zone), and of date.
const PG_TIME = /\b(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d+)?([+-]\d{2}(?::?\d{2})?)?(?![\d.:])/g;
const EPOCH_MS = /(?<!\d)1\d{12}(?!\d)/g;
// A temporary directory of the suite (os.tmpdir() and a mkdtemp suffix), and macOS's own forms of it.
const TEMP_PATH = /(?:\/private)?(?:\/var\/folders\/[A-Za-z0-9_+-]+\/[A-Za-z0-9_+-]+\/T|\/tmp)\/chopmark-test-[A-Za-z0-9]{6}/g;
// The same, percent-encoded inside a connection string (sslrootcert=...).
const TEMP_PATH_ENCODED = /(?:%2Fprivate)?(?:%2Fvar%2Ffolders%2F[A-Za-z0-9_+-]+%2F[A-Za-z0-9_+-]+%2FT|%2Ftmp)%2Fchopmark-test-[A-Za-z0-9]{6}/gi;
export const MOVED_ASIDE = /moved-aside-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(?:-\d+)?/g;
const DAY_MS = 24 * 60 * 60 * 1000;
// How far from the capture a time may be and still count as made by the run: tests write
// times such as "now less 40 days" (the retention test). Fixture data uses times further away.
const NEAR_MS = 60 * DAY_MS;

/**
 * The kinds numbered across a whole cluster, not within one session or file: the digests and
 * the advisory lock keys. The equalities that carry the guarantee cross sessions and files:
 * apply and recovery take the same key for one change; the digest apply writes into
 * chopmark.applied is the record's; a receipt's row digests are those of the rows read back
 * (audit R1, the proof tool, point 2).
 */
export const CLUSTER_KINDS = new Set(['hex64', 'lock-key']);

/**
 * Numbers values of one kind in the order they first appear, within one scope. With `shared`,
 * the kinds of CLUSTER_KINDS are numbered by it instead, across every scope that shares it.
 */
export class Namer {
  constructor(shared = null) {
    this.maps = new Map();
    this.shared = shared;
  }
  name(kind, value) {
    if (this.shared && CLUSTER_KINDS.has(kind)) return this.shared.name(kind, value);
    let map = this.maps.get(kind);
    if (!map) this.maps.set(kind, (map = new Map()));
    let n = map.get(value);
    if (n === undefined) map.set(value, (n = map.size + 1));
    return `<${kind}-${n}>`;
  }
}

/**
 * Exact values to replace by name, collected from the files a capture holds: Chopmark's
 * configuration (config.json) and the agent's client file (.mcp.json). Longer values first,
 * so that no value is cut by a shorter one inside it.
 */
export class KnownValues {
  constructor() {
    this.values = new Map(); // value -> name
    this.used = new Map(); // name -> how many values carry it
  }
  /**
   * The first value learned under a name is <name>; a different value under the same name
   * (a second install in one test) is <name#2>, and so on, in the order learned.
   */
  add(value, name) {
    if (typeof value !== 'string' && typeof value !== 'number') return;
    const text = String(value);
    // Short values would match by chance (a port of 5 digits is the shortest kept).
    if (text.length < 5) return;
    if (this.values.has(text)) return;
    const n = (this.used.get(name) ?? 0) + 1;
    this.used.set(name, n);
    this.values.set(text, n === 1 ? name : `${name}#${n}`);
  }
  copy() {
    const other = new KnownValues();
    other.values = new Map(this.values);
    other.used = new Map(this.used);
    return other;
  }
  /** Learns the random values of one Chopmark configuration file's text. */
  fromConfig(text) {
    let config;
    try {
      config = JSON.parse(text);
    } catch {
      return;
    }
    const db = config.database ?? {};
    this.add(db.systemIdentifier, 'system-identifier');
    this.add(db.installationId, 'installation-id');
    this.add(db.port, 'db-port');
    this.add(config.port, 'serve-port');
    this.add(config.lockSecret, 'lock-secret');
    this.add(config.passphrase?.salt, 'passphrase-salt');
    this.add(config.passphrase?.hash, 'passphrase-hash');
    for (const [key, role] of [
      ['readerUrl', 'reader'],
      ['writerUrl', 'writer'],
    ]) {
      const m = /^[a-z]+:\/\/[^:@/]*:([^@/]+)@(?:\[[^\]]*\]|[^:/?]*)(?::(\d+))?/.exec(config[key] ?? '');
      if (m) {
        this.add(decodeURIComponent(m[1]), `${role}-password`);
        this.add(m[2], `${role}-port`);
      }
    }
  }
  /** Learns the agent token of an MCP client file's text. */
  fromClientFile(text) {
    const m = /Bearer ([A-Za-z0-9_-]{20,})/.exec(text);
    if (m) this.add(m[1], 'token');
    const port = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d+)\//.exec(text);
    if (port) this.add(port[1], 'serve-port');
  }
  replace(text) {
    const entries = [...this.values.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [value, name] of entries) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Digits are replaced only where they are not part of a longer number; a port only where a
      // port stands, after a host and a colon or after the word "port" (Addendum 3 of the second
      // Postgres round), and in the name of the review app's session cookie, which Chopmark makes
      // from its port (chopmark_session_<port>); never digits inside another value.
      const digits = /^\d+$/.test(value);
      const port = digits && /(^|-)port(#\d+)?$/.test(name);
      const pattern = port
        ? new RegExp(`(?:(?<=[A-Za-z0-9.\\]-]:)|(?<=[Pp]ort(?:"?\\s*[:=]\\s*"?|\\s+))|(?<=chopmark_session_))${escaped}(?![0-9])`, 'g')
        : digits
          ? new RegExp(`(?<![0-9])${escaped}(?![0-9])`, 'g')
          : new RegExp(escaped, 'g');
      text = text.replace(pattern, `<${name}>`);
    }
    return text;
  }
}

/** True when the parts of a time (or of a date: hours absent) fall near the capture's window. */
function nearCapture(parts, window) {
  if (!window) return true;
  const [y, mo, d, h, mi, s] = parts.map((p) => Number(p ?? 0));
  const t = Date.UTC(y, mo - 1, d, h, mi, s);
  return t >= window.start - NEAR_MS && t <= window.end + NEAR_MS;
}

function nearEpoch(ms, window) {
  return !window || (ms >= window.start - NEAR_MS && ms <= window.end + NEAR_MS);
}

/**
 * The rules every case shares. `namer` holds the scope's numbering; `known` the exact values;
 * `window` the capture's start and end (milliseconds), for times.
 */
export function normalizeText(text, { namer, known, window } = {}) {
  namer ??= new Namer();
  if (known) text = known.replace(text);
  text = text.replace(TEMP_PATH, '<tmp>');
  text = text.replace(TEMP_PATH_ENCODED, '<tmp-encoded>');
  // Folders `init --replace` moves records into are named by the second of the move, with
  // "-2" and so on when two moves fall in one second, and a test makes such names ahead of
  // time: the names are timing. Their form is kept checked (another form is left as it is).
  text = text.replace(MOVED_ASIDE, 'moved-aside-<when>');
  text = text.replace(SCRAM, (_m, iterations) => `SCRAM-SHA-256$${iterations}:<salt>$<stored-key>:<server-key>`);
  text = text.replace(UUID, (m) => namer.name('uuid', m.toLowerCase()));
  text = text.replace(HEX64, (m) => namer.name('hex64', m));
  text = text.replace(ISO_TIME, (m, ...p) => (nearCapture(p.slice(0, 6), window) ? '<time>' : m));
  text = text.replace(PG_TIME, (m, ...p) => (nearCapture(p.slice(0, 6), window) ? '<time>' : m));
  text = text.replace(EPOCH_MS, (m) => (nearEpoch(Number(m), window) ? '<epoch-ms>' : m));
  return text;
}

// ---- Postgres's log ---------------------------------------------------------------------

const ENTRY = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \S+ \[(\d+)\] ([A-Z]+):  ([\s\S]*)$/;

/**
 * Reads a log written with the default line prefix ("%m [%p] ") and log_connections,
 * log_disconnections and log_statement=all, and returns every session that logged in, in
 * the order it started, with the lines it logged. A session is a backend process between
 * its "connection authorized" and its "disconnection" lines; the application name that
 * line carries says whose session it is (Chopmark names each "chopmark <purpose>").
 * Lines of processes that never logged in (the server's own, a cancel request, a refused
 * login) are kept apart in `unattributed`, per process.
 */
export function parsePostgresLog(text) {
  const entries = [];
  for (const line of text.split('\n')) {
    const m = ENTRY.exec(line);
    if (m) entries.push({ pid: m[1], level: m[2], text: m[3] });
    else if (entries.length > 0 && line !== '') entries[entries.length - 1].text += '\n' + (line.startsWith('\t') ? line.slice(1) : line);
  }
  const sessions = [];
  const open = new Map();
  const unattributed = new Map();
  for (const entry of entries) {
    const authorized = entry.level === 'LOG' && /^connection authorized: (.*)$/s.exec(entry.text);
    if (authorized) {
      const fields = authorized[1];
      const session = {
        user: /user=(\S+)/.exec(fields)?.[1] ?? '',
        database: /database=(\S+)/.exec(fields)?.[1] ?? '',
        application: /application_name=(.*?)(?: SSL enabled \(.*\))?$/s.exec(fields)?.[1] ?? '',
        ssl: / SSL enabled \(/.test(fields),
        lines: [],
      };
      sessions.push(session);
      open.set(entry.pid, session);
      continue;
    }
    if (entry.level === 'LOG' && /^disconnection: /.test(entry.text)) {
      open.delete(entry.pid);
      continue;
    }
    if (entry.level === 'LOG' && /^connection (received|authenticated): /.test(entry.text)) continue;
    const session = open.get(entry.pid);
    if (session) session.lines.push(entry);
    else {
      if (!unattributed.has(entry.pid)) unattributed.set(entry.pid, []);
      unattributed.get(entry.pid).push(entry);
    }
  }
  return { sessions, unattributed: [...unattributed.values()] };
}

/**
 * A session's lines as events: each statement with the lines that belong to it (its
 * parameters, an error it raised and that error's detail) joined to it, in order.
 */
export function sessionEvents(lines) {
  const events = [];
  for (const { level, text } of lines) {
    const attach = (level === 'DETAIL' || level === 'HINT' || level === 'CONTEXT' || level === 'STATEMENT') && events.length > 0;
    if (attach) events[events.length - 1] += `\n${level}: ${text}`;
    else events.push(`${level}: ${text}`);
  }
  return events;
}

/** Parameter values of a statement that takes an advisory lock: keys derived from the lock secret. */
function lockKeys(event, namer) {
  if (!/pg_advisory/.test(event)) return event;
  return event.replace(/(\$\d+ = ')(-?\d{6,})(')/g, (_m, a, key, b) => `${a}${namer.name('lock-key', key)}${b}`);
}

export function normalizeEvent(event, scope) {
  return normalizeText(lockKeys(event, scope.namer), scope);
}

// ---- digests, recomputed from a record's own text (interface section 10) --------------------

/** The fields a change's digest covers, as release 0.3 and B0 define them. */
export const DIGESTED = ['format', 'id', 'kind', 'undoOf', 'createdAt', 'database', 'table', 'reason', 'shape', 'columns', 'primaryKey', 'action', 'undoNote', 'undoSummary', 'utcTimes', 'operations', 'rows'];
/**
 * Covered too when present: by records made before release 0.1, which hold the first three;
 * and, from plan step R4 on (plan section 3.1), `engine` and `documents`, which a Postgres
 * record never holds, so its digest is the same under both definitions.
 */
const EARLIER_DIGESTED = ['automaticColumns', 'acknowledgedTriggers', 'acceptUnseenEffects', 'engine', 'documents'];

/** JSON.stringify of the value with object keys sorted at every level (interface section 10). */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const sorted = {};
  for (const key of Object.keys(value).sort()) sorted[key] = value[key];
  // An object's own keys come out with array-index keys first, as JavaScript orders them.
  return `{${Object.keys(sorted)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(sorted[k])}`)
    .join(',')}}`;
}

export const sha256Hex = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Whether a stored change record's digest is the digest of its own content, and each row
 * digest of its receipt that of the row it names. Returns the lines that say so; a line
 * starting "MISMATCH" is a finding whatever the baseline holds.
 */
export function checkDigests(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return ['digest: the record is not JSON'];
  }
  if (!record || typeof record !== 'object' || !('digest' in record)) return [];
  const content = {};
  for (const name of [...DIGESTED, ...EARLIER_DIGESTED]) if (name in record) content[name] = record[name];
  const out = [record.digest === sha256Hex(canonicalJson(content)) ? 'digest: matches the content' : 'MISMATCH digest: not the digest of the content'];
  const rows = record.execution?.rowDigests ?? [];
  const applied = record.appliedRows ?? [];
  rows.forEach((r, i) => {
    const ok = Array.isArray(applied[i]) && r.digest === sha256Hex(canonicalJson(applied[i]));
    out.push(ok ? `row digest ${i + 1}: matches the row applied` : `MISMATCH row digest ${i + 1}: not the digest of appliedRows[${i}]`);
  });
  return out;
}

/** The UTC dates a run spanned, as Postgres writes a date ("2026-12-18"). */
export function runDates(window) {
  const dates = new Set();
  if (!window) return dates;
  const day = (t) => new Date(t).toISOString().slice(0, 10);
  for (let t = window.start; t < window.end; t += DAY_MS / 4) dates.add(day(t));
  dates.add(day(window.end));
  return dates;
}

/**
 * A date a database default puts in a row (`date DEFAULT now()`, `current_date`) is the UTC
 * date it ran on (Chopmark's sessions use TimeZone UTC), so two runs a midnight apart differ.
 * Replaced, by "<run-date>", only (1) where it is a whole value of a row, as a statement
 * parameter (`$4 = '2026-12-18'`) or as a whole JSON string in a record ("2026-12-18"), and
 * (2) only when it is one of the run's own UTC dates. Any other date, and a run date inside
 * other text, stays as it is, so a wrong date is still a difference.
 */
export function runDateValues(text, window) {
  const dates = runDates(window);
  if (dates.size === 0) return text;
  return text
    .replace(/(\$\d+ = ')(\d{4}-\d{2}-\d{2})(')/g, (m, a, d, b) => (dates.has(d) ? `${a}<run-date>${b}` : m))
    .replace(/"(\d{4}-\d{2}-\d{2})"/g, (m, d) => (dates.has(d) ? '"<run-date>"' : m));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Times as the review app shows them, in the machine's local time: "18 Dec 2026" when it is
 * within a day of the capture, and "04:33" or "04:33:58" when that minute fell inside the
 * capture (two minutes either side). A clock time outside the run stays as it is.
 */
export function displayTimes(text, window) {
  if (!window) return text;
  const pad = (n) => String(n).padStart(2, '0');
  const minutes = new Set();
  // The run's own minutes, and the same minutes 12 hours on: when a session unlocked during
  // the run locks again ("This session locks at 16:33", design section 26.12).
  for (const shift of [0, 12 * 60 * 60 * 1000]) {
    for (let t = window.start - 120_000 + shift; t <= window.end + 120_000 + shift; t += 60_000) {
      const d = new Date(t);
      minutes.add(`${pad(d.getHours())}:${pad(d.getMinutes())}`);
    }
  }
  const days = new Set();
  for (let t = window.start - DAY_MS; t <= window.end + DAY_MS; t += DAY_MS / 2) {
    const d = new Date(t);
    days.add(`${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`);
  }
  return text
    .replace(/\b(\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4})\b/g, (m) => (days.has(m) ? '<day>' : m))
    // Not a CSS length such as the stylesheet's `--fs-13:13px` (dispute D-3 of fix round 5: a run
    // that crossed 13:13 made a false difference).
    .replace(/(?<![\d:])(\d{2}:\d{2})(:\d{2})?(?![\d:]|px)/g, (m, hm) => (minutes.has(hm) ? '<clock>' : m));
}

/**
 * Short forms the pages show of values already numbered by `namer`: a change id's first
 * eight characters, a digest's first seventeen and last six around an ellipsis. Each
 * becomes the full value's placeholder with ":short", so it must still match its own value.
 */
export function shortForms(text, namer) {
  const ids = namer.maps.get('uuid') ?? new Map();
  for (const [uuid, n] of ids) text = text.replace(new RegExp(`(?<![0-9a-f])${uuid.slice(0, 8)}(?![0-9a-f])`, 'g'), `<uuid-${n}:short>`);
  const digests = namer.maps.get('hex64') ?? new Map();
  for (const [hex, n] of digests) text = text.replaceAll(`${hex.slice(0, 17)}…${hex.slice(-6)}`, `<hex64-${n}:short>`);
  return text;
}

/**
 * Lines a session's end leaves in the log that say how the TCP connection ended, not what
 * Chopmark sent: whether the server saw a reset or an orderly close depends on timing when
 * a test's proxy cuts a connection, a process is killed or a statement is cancelled. The line
 * about an open transaction at the end ("unexpected EOF ... with an open transaction") is kept.
 */
export function withoutConnectionNoise(events) {
  return events.filter(
    (e) =>
      !/^LOG: could not (receive data from|send data to) client: (Connection reset by peer|Broken pipe)$/.test(e) &&
      // After a cancel, whether the client had gone before the server wrote to it.
      !/^FATAL: connection to client lost$/.test(e),
  );
}

/**
 * Counts that depend on how many rounds a loop ran before a test looked: a record's
 * recovery attempts. Any count of one or more becomes <n>; zero stays.
 */
export function loopCounts(text) {
  return text.replace(/("recovery": \{\s*"attempts": )([1-9]\d*)/g, '$1<n>');
}

/**
 * A session that works to a deadline sets statement_timeout to the whole budget first, then,
 * before each later statement, to what is left of it, counted by the clock. Each later value
 * at or below the first is replaced by "<left of Nms>"; the first value, and any later value
 * above it, stay as they are.
 */
export function countdowns(events) {
  // lock_timeout too: it is set to what is left of the deadline when that is less.
  const first = new Map();
  return events.map((event) =>
    event.replace(/\b(statement_timeout|lock_timeout) = '(\d+)ms'/g, (m, setting, value) => {
      const n = Number(value);
      if (!first.has(setting)) {
        first.set(setting, n);
        return m;
      }
      const whole = first.get(setting);
      return n <= whole && n > 0 ? `${setting} = '<left of ${whole}ms>'` : m;
    }),
  );
}

// ---- small helpers shared by the tools ----------------------------------------------------

/** Lines of `a` and `b` as a unified-style diff, at most `max` lines of output. */
export function lineDiff(a, b, { max = 60, context = 2 } = {}) {
  const x = a.split('\n');
  const y = b.split('\n');
  // Trim the common start and end, then an LCS table over what is left (bounded in size).
  let start = 0;
  while (start < x.length && start < y.length && x[start] === y[start]) start++;
  let endX = x.length;
  let endY = y.length;
  while (endX > start && endY > start && x[endX - 1] === y[endY - 1]) {
    endX--;
    endY--;
  }
  const xs = x.slice(start, endX);
  const ys = y.slice(start, endY);
  const ops = [];
  if (xs.length * ys.length > 4_000_000) {
    for (const l of xs) ops.push(['-', l]);
    for (const l of ys) ops.push(['+', l]);
  } else {
    const n = xs.length;
    const m = ys.length;
    const t = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i][j] = xs[i] === ys[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && xs[i] === ys[j]) {
        ops.push([' ', xs[i]]);
        i++;
        j++;
      } else if (j < m && (i === n || t[i][j + 1] >= t[i + 1][j])) {
        ops.push(['+', ys[j]]);
        j++;
      } else {
        ops.push(['-', xs[i]]);
        i++;
      }
    }
  }
  const out = [];
  // Lines that are the same on both sides are cut; lines that differ are shown whole.
  const same = (l) => `  ${l.length > 160 ? l.slice(0, 160) + ' ...' : l}`;
  const before = x.slice(Math.max(0, start - context), start);
  if (start - context > 0) out.push(`@@ line ${start - context + 1}`);
  for (const l of before) out.push(same(l));
  let pendingSame = [];
  for (const [op, l] of ops) {
    if (op === ' ') {
      pendingSame.push(l);
      continue;
    }
    if (pendingSame.length > context * 2) {
      out.push(...pendingSame.slice(0, context).map(same), '  ...', ...pendingSame.slice(-context).map(same));
    } else out.push(...pendingSame.map(same));
    pendingSame = [];
    out.push(`${op} ${l}`);
  }
  out.push(...pendingSame.slice(0, context).map(same));
  for (const l of x.slice(endX, endX + context)) out.push(same(l));
  if (out.length > max) return [...out.slice(0, max), `  ... (${out.length - max} more lines of difference)`].join('\n');
  return out.join('\n');
}

// ---- command line -----------------------------------------------------------------------

if (import.meta.url === `file://${process.argv[1]}`) {
  const [what, file] = process.argv.slice(2);
  const text = readFileSync(file, 'utf8');
  if (what === 'log') {
    const { sessions } = parsePostgresLog(text);
    for (const s of sessions) {
      if (!s.application.startsWith('chopmark ')) continue;
      const scope = { namer: new Namer() };
      console.log(`=== ${s.application} as ${s.user}${s.ssl ? ' (TLS)' : ''}`);
      for (const e of sessionEvents(s.lines)) console.log(normalizeEvent(e, scope).replace(/^/gm, '  '));
    }
  } else if (what === 'text') {
    process.stdout.write(normalizeText(text));
  } else {
    console.error('usage: node tools/normalize-capture.mjs log <postgres.log> | text <file>');
    process.exit(2);
  }
}
