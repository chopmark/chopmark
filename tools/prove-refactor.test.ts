// The refactor proof's own tests (tools/prove-refactor.mjs and the conformance runner's leave-out
// list), apart from the ordinary suite (P1-rulings-postgres-0.4.0.md, Addendum 2, B2): they need
// the baseline in tests/fixtures/refactor-baseline/, which is not in the repository. Run them where
// the baseline is, after the proof's own run or before it:
//
//   node --test tools/prove-refactor.test.ts
//
// They need no database and no binary, take a few seconds, and leave nothing behind. Each proof
// case builds a run from the baseline's own captures, changes the listed items the way the case
// says, and runs `node tools/prove-refactor.mjs --from <run> --cases ...`.
//
// The list: tests/fixtures/proof-expected-0.4.0.json.
// - "paragraphs" (ruling P1-3, with B1): "ruling", "name", "lines" (the paragraph, each line exactly
//   as init prints it through a pipe), "after" (the text the paragraph follows; it occurs once in
//   each item) and "items" (by case and item name). A listed item is right only when it is the
//   baseline's text with "\n" + the lines joined by "\n" + "\n" put right after "after".
// - "sentences" (ruling B6): "ruling", "name", "old", "new" and "items". A listed item is right only
//   when it is the baseline's text with "old", which occurs there once, replaced by "new".
// Anything else in a listed item, and any difference elsewhere, still fails the proof.
//
// PROOF-P13-00 to -07: init's paragraph, moved here from conformance/test/proof-paragraphs.test.ts
//   with their checks as they were; only PROOF-P13-00's words follow B1's new last sentence.
// PROOF-B6-01 to -06: the words an agent gets when it connects (REF-4's initialize in both 2025
//   revisions and server/discover).
// PROOF-C1-01 to -04: the propose tool's description, sent in tools/list at connect (Addendum 3).
// PROOF-B2-01: the leave-out list names only files of the ordinary Postgres suite, and this file
//   is not one of them.
// RUNNER-B10-01 to -03: the runner takes CHOPMARK_TEST_LEAVE_OUT only together with the proof's
//   capture variable, CHOPMARK_TEST_CAPTURE; alone it is refused, with a sentence that says why.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SEPARATE_USER_LINES, SEPARATE_USER_PARAGRAPH } from '../conformance/test/helpers/separate-user.ts';
// @ts-ignore: JavaScript modules of the proof tool.
import { packScenarios, unpackScenarios } from './capture-scenarios.mjs';
// @ts-ignore: JavaScript modules of the proof tool.
import { packUpgrade, unpackUpgrade } from './capture-upgrade.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE = join(ROOT, 'tests', 'fixtures', 'refactor-baseline');
const LIST = join(ROOT, 'tests', 'fixtures', 'proof-expected-0.4.0.json');
const GUIDE = join(ROOT, 'docs', 'SEPARATE-USER.md');
const AFTER = '     with your passphrase.\n';
const INIT_ITEMS = [
  { case: 'REF-7', item: 'REF-7 init: success, with a table Chopmark cannot support (a trigger on update)' },
  { case: 'REF-7', item: 'REF-7 init --replace' },
  { case: 'REF-9', item: 'init by the build under test' },
];
/** Ruling B6: the first two sentences of what the agent is told when it connects, before and after. */
const CONNECT_OLD = 'You cannot write to the database. A person approves every change on a page you cannot use.';
const CONNECT_NEW = 'You have no tool that writes to the database. A person approves every change with a passphrase you do not have.';
const CONNECT_ITEMS = [
  { case: 'REF-4', item: 'REF-4 mcp legacy initialize 2025-06-18' },
  { case: 'REF-4', item: 'REF-4 mcp legacy initialize 2025-11-25' },
  { case: 'REF-4', item: 'REF-4 mcp modern server/discover' },
];
/** Ruling C1: the propose tool's description, sent in tools/list at connect, before and after. */
const PROPOSE_OLD = 'Nothing is written until a person approves it on a page you cannot use;';
const PROPOSE_NEW = 'Nothing is written until a person approves it with a passphrase you do not have;';
const TOOLS_ITEMS = [
  { case: 'REF-4', item: 'REF-4 mcp legacy tools/list' },
  { case: 'REF-4', item: 'REF-4 mcp modern tools/list' },
];

type Item = { case: string; item: string };

/** `text` with `old` replaced by `replacement`, where `old` occurs exactly once. */
function once(text: string, old: string, replacement: string, what: string): string {
  const at = text.indexOf(old);
  assert.ok(at >= 0 && text.indexOf(old, at + 1) < 0, `${what}: ${JSON.stringify(old)} does not occur exactly once`);
  return text.slice(0, at) + replacement + text.slice(at + old.length);
}

/** The item with the paragraph (or `paragraph`) put right after AFTER. */
function withParagraph(text: string, item: Item, paragraph = SEPARATE_USER_PARAGRAPH): string {
  return once(text, AFTER, `${AFTER}\n${paragraph}\n`, item.item);
}

/** The item with the words at connect as ruling B6 has them (or `words`). */
function withNewWords(text: string, item: Item, words = CONNECT_NEW): string {
  return once(text, CONNECT_OLD, words, item.item);
}

/** The item with the propose description as ruling C1 has it (or `words`). */
function withNewPropose(text: string, item: Item, words = PROPOSE_NEW): string {
  return once(text, PROPOSE_OLD, words, item.item);
}

/**
 * A run kept as prove-refactor.mjs keeps one (`--from`): the baseline's scenario and upgrade
 * captures, with R9's help line as the refactored build prints it (tests/fixtures/
 * refactor-expected.json), each init item as `editInit` makes it, each item of the words at
 * connect as `editConnect` makes it (by default, as ruling B6 has them) and each tools/list item
 * as `editTools` makes it (by default, as ruling C1 has it).
 */
function runWith(editInit: (text: string, item: Item) => string, editConnect: (text: string, item: Item) => string = withNewWords, editTools: (text: string, item: Item) => string = withNewPropose): string {
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const r9 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'refactor-expected.json'), 'utf8')).expected.find((e: { step: string }) => e.step === 'R9');
  scenarios.items[r9.item] = once(scenarios.items[r9.item], r9.old, r9.new, r9.item);
  for (const item of INIT_ITEMS) {
    const items = item.case === 'REF-7' ? scenarios.items : upgrade['REF-9'].items;
    assert.equal(typeof items[item.item], 'string', `the baseline has no item ${item.item}`);
    items[item.item] = editInit(items[item.item], item);
  }
  for (const item of CONNECT_ITEMS) {
    assert.equal(typeof scenarios.items[item.item], 'string', `the baseline has no item ${item.item}`);
    scenarios.items[item.item] = editConnect(scenarios.items[item.item], item);
  }
  for (const item of TOOLS_ITEMS) {
    assert.equal(typeof scenarios.items[item.item], 'string', `the baseline has no item ${item.item}`);
    scenarios.items[item.item] = editTools(scenarios.items[item.item], item);
  }
  const work = mkdtempSync(join(tmpdir(), 'chopmark-test-proof-'));
  writeFileSync(join(work, 'scenarios.json.gz'), packScenarios(scenarios));
  writeFileSync(join(work, 'upgrade.json.gz'), packUpgrade(upgrade));
  return work;
}

/** Runs the proof on a kept run, for `cases`; its exit status and what it printed. */
function prove(work: string, cases = 'REF-7,REF-9'): { code: number | null; out: string } {
  try {
    const run = spawnSync(process.execPath, [join(ROOT, 'tools', 'prove-refactor.mjs'), '--from', work, '--cases', cases], { cwd: ROOT, encoding: 'utf8', timeout: 120_000 });
    return { code: run.status, out: `${run.stdout}\n${run.stderr}` };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---- init's paragraph (ruling P1-3; B1) ------------------------------------------------------------

test('PROOF-P13-00: the paragraph is at most four lines of 80 columns and names the limit, the fix and the guide', () => {
  assert.ok(SEPARATE_USER_LINES.length <= 4, `${SEPARATE_USER_LINES.length} lines`);
  for (const line of SEPARATE_USER_LINES) {
    assert.ok([...line].length <= 80, `wider than 80 columns: ${line}`);
    assert.ok(line.startsWith('  ') && !line.startsWith('   '), `not at init's indent of two spaces: ${JSON.stringify(line)}`);
    assert.equal(line, line.trimEnd(), `white space at the end: ${JSON.stringify(line)}`);
  }
  const words = SEPARATE_USER_LINES.map((l) => l.trim()).join(' ');
  // B1 changed the last sentence to the ruled text; the limit is said as before, in fewer words.
  for (const said of ['database passwords', 'configuration file', 'same operating-system user', 'use them', 'Running Chopmark as a separate user stops that; the guide has the steps and their limits:']) {
    assert.ok(words.includes(said), `the paragraph does not say ${JSON.stringify(said)}`);
  }
  assert.ok(words.endsWith('https://github.com/chopmark/chopmark/blob/main/docs/SEPARATE-USER.md'), 'the paragraph does not end with the link to the guide');
});

test('PROOF-P13-01: the list of expected differences is in the repository and holds exactly the paragraph', () => {
  assert.ok(existsSync(LIST), `no list of expected differences at ${LIST} (ruling P1-3)`);
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  assert.ok(Array.isArray(list.about) && list.about.length > 0, 'the list says what it is ("about")');
  assert.equal(list.paragraphs?.length, 1, 'the list holds one paragraph');
  const entry = list.paragraphs[0];
  assert.equal(entry.ruling, 'P1-3');
  assert.equal(typeof entry.name, 'string');
  assert.deepEqual(entry.lines, SEPARATE_USER_LINES, "the list's paragraph is not init's, word for word");
  assert.equal(entry.after, AFTER);
  assert.deepEqual(entry.items, INIT_ITEMS);
  assert.ok(existsSync(GUIDE), `the paragraph links to docs/SEPARATE-USER.md, which is not in the repository`);
});

test('PROOF-P13-02: with the exact paragraph after Next in each init item, the proof passes and names P1-3', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item)));
  assert.equal(code, 0, out);
  assert.match(out, /^REF-7\s+expected\b.*P1-3/m, out);
  assert.match(out, /^REF-9\s+expected\b.*P1-3/m, out);
});

test('PROOF-P13-03: one word of the paragraph changed in one item fails the proof', () => {
  const wrong = SEPARATE_USER_PARAGRAPH.replace('separate user', 'different user');
  assert.notEqual(wrong, SEPARATE_USER_PARAGRAPH);
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item, item.item === 'REF-7 init --replace' ? wrong : SEPARATE_USER_PARAGRAPH)));
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
  assert.match(out, /REF-7 init --replace/, out);
});

test('PROOF-P13-04: a build that prints no paragraph fails the proof, which names P1-3', () => {
  const { code, out } = prove(runWith((text) => text));
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
  assert.match(out, /^REF-9\s+different\b/m, out);
  assert.match(out, /P1-3/, out);
});

test('PROOF-P13-05: the paragraph missing from one item fails the proof, which names P1-3', () => {
  for (const missing of ['REF-7 init --replace', 'init by the build under test']) {
    const { code, out } = prove(runWith((text, item) => (item.item === missing ? text : withParagraph(text, item))));
    assert.equal(code, 1, `${missing}: ${out}`);
    assert.match(out, new RegExp(`^${missing.startsWith('REF-7') ? 'REF-7' : 'REF-9'}\\s+different\\b`, 'm'), `${missing}: ${out}`);
    assert.match(out, /P1-3/, `${missing}: ${out}`);
  }
});

test('PROOF-P13-06: the exact paragraph in another place (before Next) fails the proof', () => {
  const { code, out } = prove(runWith((text, item) => once(text, '\n\nNext\n', `\n\n${SEPARATE_USER_PARAGRAPH}\n\nNext\n`, item.item)));
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
});

test('PROOF-P13-07: the exact paragraph and one other changed line in the same item fail the proof', () => {
  const { code, out } = prove(
    runWith((text, item) => {
      const right = withParagraph(text, item);
      return item.item === INIT_ITEMS[0]!.item ? once(right, 'Start Chopmark and leave it running:', 'Start Chopmark and keep it running:', item.item) : right;
    }),
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
});

// ---- the words at connect (ruling B6) ----------------------------------------------------------------

test('PROOF-B6-01: the list holds the words at connect as a second named entry, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  assert.equal(list.sentences?.length, 2, 'the list holds two entries of words said instead of others ("sentences"): B6 and C1');
  const entry = list.sentences.find((e: { ruling: string }) => e.ruling === 'B6');
  assert.ok(entry, 'no entry for ruling B6');
  assert.equal(entry.ruling, 'B6');
  assert.equal(typeof entry.name, 'string');
  assert.equal(entry.old, CONNECT_OLD);
  assert.equal(entry.new, CONNECT_NEW);
  assert.deepEqual(entry.items, CONNECT_ITEMS);
});

test('PROOF-B6-02: with the new words in each of the three items, the proof passes and names B6', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item)), 'REF-4,REF-7,REF-9');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected\b.*B6/m, out);
});

test('PROOF-B6-03: one word of the new words changed in one item fails the proof', () => {
  const wrong = CONNECT_NEW.replace('you do not have', 'you never have');
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), (text, item) => withNewWords(text, item, item.item === CONNECT_ITEMS[1]!.item ? wrong : CONNECT_NEW)), 'REF-4');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
  assert.match(out, /REF-4 mcp legacy initialize 2025-11-25/, out);
});

test('PROOF-B6-04: a build that still says the old words fails the proof, which names B6', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), (text) => text), 'REF-4');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
  assert.match(out, /B6/, out);
});

test('PROOF-B6-05: the new words in two of the three items fail the proof, which names B6', () => {
  const kept = CONNECT_ITEMS[2]!.item;
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), (text, item) => (item.item === kept ? text : withNewWords(text, item))), 'REF-4');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
  assert.match(out, /B6/, out);
});

test('PROOF-B6-06: the new words and another change in the same item fail the proof', () => {
  const { code, out } = prove(
    runWith(
      (text, item) => withParagraph(text, item),
      (text, item) => {
        const right = withNewWords(text, item);
        return item.item === CONNECT_ITEMS[0]!.item ? once(right, 'Call describe first.', 'Call describe at once.', item.item) : right;
      },
    ),
    'REF-4',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
});

// ---- the propose tool's description (ruling C1) -------------------------------------------------------

test('PROOF-C1-01: the list holds the propose description as a further named entry, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const entry = list.sentences?.find((e: { ruling: string }) => e.ruling === 'C1');
  assert.ok(entry, 'no entry for ruling C1');
  assert.equal(typeof entry.name, 'string');
  assert.equal(entry.old, PROPOSE_OLD);
  assert.equal(entry.new, PROPOSE_NEW);
  assert.deepEqual(entry.items, TOOLS_ITEMS);
});

test('PROOF-C1-02: with the new description in both tools/list items, the proof passes and names C1', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item)), 'REF-4');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected\b.*C1/m, out);
});

test('PROOF-C1-03: a build whose propose still says the old words fails the proof, which names C1', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, (text) => text), 'REF-4');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
  assert.match(out, /C1/, out);
});

test('PROOF-C1-04: a word of the new description changed in one item fails the proof', () => {
  const wrong = PROPOSE_NEW.replace('do not have', 'lack');
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, (text, item) => withNewPropose(text, item, item.item === TOOLS_ITEMS[1]!.item ? wrong : PROPOSE_NEW)), 'REF-4');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-4\s+different\b/m, out);
});

// ---- the leave-out list (B2, B10) ------------------------------------------------------------------

test('PROOF-B2-01: the leave-out list names only files of the ordinary Postgres suite, and the proof\'s own tests are not one', () => {
  const source = readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8');
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(source);
  assert.ok(block, 'tools/prove-refactor.mjs has no AFTER_BASELINE list');
  const named = [...block![1]!.matchAll(/file: '([^']+)'/g)].map((m) => m[1]!);
  const suite = readdirSync(join(ROOT, 'conformance', 'test')).filter((n) => n.endsWith('.test.ts'));
  for (const file of named) assert.ok(suite.includes(file), `AFTER_BASELINE names ${file}, which is not a file of the ordinary Postgres suite (conformance/test/)`);
  assert.ok(!suite.includes('proof-paragraphs.test.ts'), "the proof's own tests are still in the ordinary suite (conformance/test/proof-paragraphs.test.ts)");
  assert.ok(named.includes('init-closing.test.ts'), 'init-closing.test.ts, written after the baseline, is left out of the proof\'s suite run');
});

/** Runs conformance/run.mjs with only these CHOPMARK_* variables; it is given a filter that matches one file, the one left out, so it never runs a test. */
function runner(env: Record<string, string>, filter: string): { code: number | null; out: string; err: string } {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('CHOPMARK_')) clean[k] = v;
  const run = spawnSync(process.execPath, [join(ROOT, 'conformance', 'run.mjs'), filter], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, env: { ...clean, CHOPMARK_TEST_COMMAND: `${process.execPath} -e 0`, ...env } });
  return { code: run.status, out: run.stdout, err: run.stderr };
}

for (const [id, engine, file] of [
  ['RUNNER-B10-01', 'postgres', 'init-closing.test.ts'],
  ['RUNNER-B10-02', 'mongodb', 'e2e.test.ts'],
] as const) {
  test(`${id}: on ${engine}, the leave-out list alone is refused, with a sentence that says why`, () => {
    const r = runner({ CHOPMARK_TEST_ENGINE: engine, CHOPMARK_TEST_LEAVE_OUT: file }, file);
    assert.notEqual(r.code, 0, `the run went on: ${r.err}`);
    assert.doesNotMatch(r.err, /Left out \(CHOPMARK_TEST_LEAVE_OUT\)/, `the list was taken: ${r.err}`);
    assert.match(r.err, /CHOPMARK_TEST_LEAVE_OUT/, `the refusal names the variable: ${r.err}`);
    assert.match(r.err, /CHOPMARK_TEST_CAPTURE/, `the refusal names the proof's capture variable it needs: ${r.err}`);
    assert.match(r.err, /proof/i, `the refusal says why (only the refactor proof leaves files out): ${r.err}`);
    assert.doesNotMatch(r.out, /^# tests/m, 'no test ran');
  });
}

test('RUNNER-B10-03: with the proof\'s capture variable set too, the list is taken, as the proof uses it', () => {
  const capture = mkdtempSync(join(tmpdir(), 'chopmark-test-capture-'));
  try {
    const r = runner({ CHOPMARK_TEST_LEAVE_OUT: 'init-closing.test.ts', CHOPMARK_TEST_CAPTURE: capture }, 'init-closing.test.ts');
    assert.match(r.err, /Left out \(CHOPMARK_TEST_LEAVE_OUT\): init-closing\.test\.ts/, r.err);
    assert.doesNotMatch(r.out, /^# tests/m, 'no test ran');
  } finally {
    rmSync(capture, { recursive: true, force: true });
  }
});
