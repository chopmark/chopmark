// Comparison for the refactor's proof: a baseline capture (B0) against a candidate's, after
// both were normalised by tools/normalize-capture.mjs. Every difference is reported with a
// readable diff. A difference covered by an entry of NOT_COMPARABLE is reported as "not
// comparable" with its reason instead of failing, and each entry says how much is still
// compared; an entry never hides a difference outside what it names.

import { lineDiff } from './normalize-capture.mjs';

/**
 * What two runs of the same binary (B0, captured twice) showed to differ, and how it is
 * compared instead. `compare: 'set'` compares the set of distinct statements of the sessions
 * named (what they did, not how many times or in which session); `compare: 'skip'` compares
 * nothing for what is named. Filled from B0 against B0 (tools/README-refactor-proof.md).
 */
export const NOT_COMPARABLE = [
  {
    match: { file: 'e2e.test.ts', aspect: 'stored', path: /changes\/<(?:record [^>]*|uuid-\d+)>\.json$/ },
    compare: 'skip',
    reason:
      "the test's retention case ages the applied record its folder listing gives first, and records are named by random ids, so which applied record is removed, and so which records are left, changes from run to run (the configuration and the client file are still compared, and the capture-scenarios case covers the same flow with fixed data)",
  },
  {
    match: { file: 'flood.test.ts', aspect: 'stored', path: /changes\/<(?:record [^>]*|uuid-\d+)>\.json$/ },
    compare: 'skip',
    reason:
      "the test rejects the first pending record its folder listing gives, and records are named by random ids, so which record ends up rejected changes from run to run (its statements, its configuration and its client file are still compared)",
  },
];

/**
 * Whether `cand` is `base` with an expected entry's `old` replaced by its `new`: `old` must
 * occur exactly once in `base`, and the result must equal `cand` exactly.
 */
export function matchesEdit(entry, base, cand) {
  if (base === undefined || cand === undefined) return false;
  // One edit ({ old, new }) or several ({ edits: [...] }), applied in order, each exactly once.
  const edits = Array.isArray(entry.edits) ? entry.edits : [{ old: entry.old, new: entry.new }];
  let text = base;
  for (const e of edits) {
    if (typeof e.old !== 'string' || typeof e.new !== 'string' || e.old === '') return false;
    const at = text.indexOf(e.old);
    if (at < 0 || text.indexOf(e.old, at + 1) >= 0) return false;
    text = text.slice(0, at) + e.new + text.slice(at + e.old.length);
  }
  return text === cand;
}

/** The entry of `expected` (unused so far) for this place that `test` accepts, marked used. */
function takeExpected(expected, place, test) {
  const entry = expected.find((e) => !e.used && Object.entries(place).every(([k, v]) => e[k] === v) && test(e));
  if (entry) entry.used = true;
  return entry;
}

function covered(rule, where) {
  return Object.entries(rule.match).every(([k, v]) => (v instanceof RegExp ? v.test(where[k] ?? '') : where[k] === v));
}

export function ruleFor(rules, where) {
  return rules.find((r) => covered(r, where));
}

function multisetDiff(a, b, key) {
  const counts = new Map();
  for (const x of a) counts.set(key(x), (counts.get(key(x)) ?? 0) + 1);
  const onlyB = [];
  for (const x of b) {
    const k = key(x);
    const n = counts.get(k) ?? 0;
    if (n > 0) counts.set(k, n - 1);
    else onlyB.push(x);
  }
  const onlyA = [];
  const left = new Map(counts);
  for (const x of a) {
    const k = key(x);
    const n = left.get(k) ?? 0;
    if (n > 0) {
      onlyA.push(x);
      left.set(k, n - 1);
    }
  }
  return { onlyA, onlyB };
}

const eventsKey = (s) => s.who + '\n' + s.events.join('\n\u0000\n');
const sessionText = (s) => s.events.join('\n');

/** The sessions of one cluster, compared as a multiset, with a diff for each pair that differs. */
function compareSessions(base, cand, where, rules, report, expected = []) {
  // Sessions a rule weakens are taken out and compared as sets of distinct statements.
  const weak = (s) => ruleFor(rules, { ...where, aspect: 'sessions', who: s.who });
  const strictBase = base.filter((s) => !weak(s));
  const strictCand = cand.filter((s) => !weak(s));
  const diff = multisetDiff(strictBase, strictCand, eventsKey);
  // A session of the baseline that a plan step removes on purpose (tests/fixtures/
  // refactor-expected.json), matched by its whole text, before any pairing.
  const onlyA = diff.onlyA.filter((x) => {
    const entry = takeExpected(expected, { case: 'REF-1', file: where.file, cluster: where.cluster, who: x.who }, (e) => e.disappears === sessionText(x));
    if (entry) report.push({ ...where, aspect: 'sessions', who: x.who, expected: entry.step, what: `a "${x.who}" session of the baseline is gone, as plan ${entry.step} intends (${x.events.length} statements)`, diff: lineDiff(sessionText(x), '') });
    return !entry;
  });
  const onlyB = diff.onlyB;
  const byWho = (list) => {
    const m = new Map();
    for (const s of list) m.set(s.who, [...(m.get(s.who) ?? []), s]);
    return m;
  };
  const a = byWho(onlyA);
  const b = byWho(onlyB);
  for (const who of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const xs = a.get(who) ?? [];
    const ys = b.get(who) ?? [];
    const pairs = Math.min(xs.length, ys.length);
    for (let i = 0; i < pairs; i++) {
      report.push({ ...where, aspect: 'sessions', who, what: `a "${who}" session ran other statements`, diff: lineDiff(sessionText(xs[i]), sessionText(ys[i])) });
    }
    for (const s of xs.slice(pairs)) report.push({ ...where, aspect: 'sessions', who, what: `a "${who}" session of the baseline has no match (${s.events.length} statements)`, diff: lineDiff(sessionText(s), '') });
    for (const s of ys.slice(pairs)) report.push({ ...where, aspect: 'sessions', who, what: `a "${who}" session the baseline does not have (${s.events.length} statements)`, diff: lineDiff('', sessionText(s)) });
  }
  // The weakened ones: the set of distinct statements per kind of session.
  const sets = (list) => {
    const m = new Map();
    for (const s of list) {
      if (!weak(s)) continue;
      const set = m.get(s.who) ?? new Set();
      for (const e of s.events) set.add(e);
      if (s.events.length === 0) set.add('(no statement)');
      m.set(s.who, set);
    }
    return m;
  };
  compareSets(sets(base), sets(cand), { ...where, aspect: 'sessions' }, report, (who) => weak({ who }));
}

/** The line a round ends with when its client went away with a transaction open (a test stopping the server). */
const CUT_END = 'LOG: unexpected EOF on client connection with an open transaction';
/** The start of an event in a round's text (DETAIL, HINT, CONTEXT and STATEMENT lines belong to the event before). */
const EVENT_HEAD = /^(LOG|ERROR|WARNING|NOTICE|INFO|FATAL|PANIC|DEBUG\d?): /;

/**
 * Whether `round` is a loop round cut short: it ends with CUT_END, and its events before that line
 * are a strict beginning, event by event, of a whole round in `others` (the same loop of the same
 * cluster, on the other side). Such a round is the start of a round the other side holds whole.
 */
export function isCutBeginningOf(round, others) {
  if (!round.endsWith(`\n${CUT_END}`)) return false;
  const head = round.slice(0, -(CUT_END.length + 1));
  if (head === '') return false;
  for (const other of others) {
    if (other === CUT_END || other.endsWith(`\n${CUT_END}`)) continue;
    if (other.length > head.length + 1 && other.startsWith(`${head}\n`) && EVENT_HEAD.test(other.slice(head.length + 1))) return true;
  }
  return false;
}

function compareSets(a, b, where, report, ruleOf) {
  const loops = where.aspect === 'loops';
  for (const who of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    const xs = a.get(who) ?? new Set();
    const ys = b.get(who) ?? new Set();
    // A loop round cut short by a test stopping the server is not a difference when it is the
    // beginning of a round the other side holds whole (tools/README-refactor-proof.md).
    const missing = [...xs].filter((e) => !ys.has(e) && !(loops && isCutBeginningOf(e, ys)));
    const extra = [...ys].filter((e) => !xs.has(e) && !(loops && isCutBeginningOf(e, xs)));
    if (missing.length === 0 && extra.length === 0) continue;
    const rule = ruleOf?.(who);
    const note = rule ? ` (compared as the set of distinct statements: ${rule.reason})` : '';
    const kind = where.aspect === 'loops' ? 'rounds (sessions, each in order)' : 'statements';
    report.push({
      ...where,
      who,
      what: `the "${who}" sessions ran a different set of distinct ${kind}${note}`,
      diff: [...missing.map((e) => `- ${e.replaceAll('\n', '\n- ')}`), ...extra.map((e) => `+ ${e.replaceAll('\n', '\n+ ')}`)].slice(0, 60).join('\n'),
    });
  }
}

/** Compares two normalised suite captures (tools/capture-suite.mjs). */
export function compareSuite(base, cand, rules = NOT_COMPARABLE, expected = []) {
  const findings = [];
  const files = [...new Set([...Object.keys(base.files), ...Object.keys(cand.files)])].sort();
  for (const file of files) {
    const bf = base.files[file];
    const cf = cand.files[file];
    if (!bf || !cf) {
      findings.push({ file, aspect: 'file', what: bf ? 'captured in the baseline only' : 'captured in the candidate only' });
      continue;
    }
    const clusters = [...new Set([...Object.keys(bf), ...Object.keys(cf)])];
    for (const cluster of clusters) {
      const where = { file, cluster };
      const b = bf[cluster];
      const c = cf[cluster];
      if (!b || !c) {
        findings.push({ ...where, aspect: 'cluster', what: b ? 'cluster captured in the baseline only' : 'cluster captured in the candidate only' });
        continue;
      }
      for (const p of c.problems) findings.push({ ...where, aspect: 'capture', what: `capture problem in the candidate: ${p}` });
      for (const p of b.problems) findings.push({ ...where, aspect: 'capture', what: `capture problem in the baseline: ${p}` });
      // REF-1
      compareSessions(b.sessions, c.sessions, where, rules, findings, expected);
      compareSets(
        new Map(Object.entries(b.loops).map(([k, v]) => [k, new Set(v)])),
        new Map(Object.entries(c.loops).map(([k, v]) => [k, new Set(v)])),
        { ...where, aspect: 'loops' },
        findings,
      );
      const refused = multisetDiff(b.refused, c.refused, (x) => x);
      if (refused.onlyA.length || refused.onlyB.length) {
        findings.push({ ...where, aspect: 'refused', what: 'the logins the server refused differ', diff: [...refused.onlyA.map((x) => `- ${x}`), ...refused.onlyB.map((x) => `+ ${x}`)].join('\n') });
      }
      // REF-3
      for (const path of [...new Set([...Object.keys(b.stored), ...Object.keys(c.stored)])].sort()) {
        const x = b.stored[path];
        const y = c.stored[path];
        if (x === y) continue;
        if (x === undefined) findings.push({ ...where, aspect: 'stored', path, what: `${path} was written by the candidate only`, diff: lineDiff('', y) });
        else if (y === undefined) findings.push({ ...where, aspect: 'stored', path, what: `${path} was written by the baseline only`, diff: lineDiff(x, '') });
        else {
          const entry = takeExpected(expected, { case: 'REF-3', file, cluster, path }, (e) => matchesEdit(e, x, y));
          findings.push({ ...where, aspect: 'stored', path, ...(entry ? { expected: entry.step } : {}), what: entry ? `${path} differs, as plan ${entry.step} intends` : `${path} differs`, diff: lineDiff(x, y) });
        }
      }
      if (b.modes !== c.modes) findings.push({ ...where, aspect: 'modes', what: 'file kinds or permission bits differ', diff: lineDiff(b.modes, c.modes) });
    }
  }
  return classify(findings, rules);
}

/** Splits findings into differences and those a rule covers (reported as not comparable). */
export function classify(findings, rules) {
  const differences = [];
  const notComparable = [];
  const expectedFound = [];
  for (const f of findings) {
    if (f.expected) {
      expectedFound.push(f);
      continue;
    }
    const rule = f.aspect === 'sessions' && /set of distinct/.test(f.what) ? null : ruleFor(rules, f);
    if (rule && rule.compare === 'skip') notComparable.push({ ...f, reason: rule.reason });
    else differences.push(f);
  }
  return { differences, notComparable, expected: expectedFound };
}

/** A finding as text for a person. */
export function describe(f) {
  const where = [f.file, f.cluster, f.path && !f.what.startsWith(f.path) ? f.path : null].filter(Boolean).join(' / ');
  const head = `${where ? where + ': ' : ''}${f.what}${f.reason ? ` [not comparable: ${f.reason}]` : ''}`;
  return f.diff ? `${head}\n${f.diff.replace(/^/gm, '    ')}` : head;
}
