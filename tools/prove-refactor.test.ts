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
// PROOF-P2-01 to -13 (P2-rulings-postgres-0.4.0.md; engines/T12/RULINGS-T12.md, written by the test
//   author before the build): the entries of rulings P2-2 and P2-3: init's statement that adds the
//   seal column and its count of statements (REF-7, REF-9), serve's sentence on a table without the
//   column (REF-5), the statements the build sends (REF-1: the sealed INSERT, the marker read, init's
//   ALTER and its count of the roles' sessions), the attempt on record (REF-3), the files written
//   after the baseline, and the file whose expectations ruling P2-2 changed. Each is required, a
//   wrong word fails, and anything unnamed still fails.
// PROOF-PA1-01 to -05, PROOF-PA3-01 to -04 (Addendum 1 of the P2 rulings, A1 and A3): REF-9's named
//   result, release 0.3.0's refusal of an installation the build sealed; the configuration's new field.
// PROOF-S1-01 to -07 (S1-rulings-stdio-bridge.md, ruling S1-10; engines/T13/RULINGS-T13.md, written by the
//   test author before the build): `chopmark help` lists the command mcp, as three "sentences" entries of
//   REF-7's help item, which also carries plan step R9's line. The entries are required, a wrong word
//   fails, the plan's line is still required, and anything unnamed still fails.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SEPARATE_USER_LINES, SEPARATE_USER_PARAGRAPH } from '../conformance/test/helpers/separate-user.ts';
// @ts-ignore: JavaScript modules of the proof tool.
import { packScenarios, unpackScenarios } from './capture-scenarios.mjs';
// @ts-ignore: JavaScript modules of the proof tool.
import { pack, unpack } from './capture-suite.mjs';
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

/** Ruling S1-10: the help's three changes, each `old` with lines added right after it. */
const HELP_ITEM = { case: 'REF-7', item: 'REF-7 chopmark help' };
const HELP_EDITS: [string, string][] = [
  [
    '  chopmark serve [options]   serve the MCP endpoint and the review page\n',
    '  chopmark serve [options]   serve the MCP endpoint and the review page\n  chopmark mcp [options]     connect an agent over stdio to a running serve\n',
  ],
  [
    "  --port <n>               port (default: CHOPMARK_PORT, else init's port)\n",
    "  --port <n>               port (default: CHOPMARK_PORT, else init's port)\n\nOptions for mcp\n  --url <address>          serve's MCP address (default: CHOPMARK_MCP_URL)\n",
  ],
  [
    '  CHOPMARK_PORT            port for serve\n',
    "  CHOPMARK_PORT            port for serve\n  CHOPMARK_MCP_URL         serve's address for mcp (default port 7420)\n  CHOPMARK_AGENT_TOKEN     agent token for mcp (never as an argument)\n  CHOPMARK_AGENT_TOKEN_FILE   a file that holds the agent token, for mcp\n",
  ],
];

/** The help with ruling S1-10's lines (or `edits`). */
function withMcpHelp(text: string, edits: [string, string][] = HELP_EDITS): string {
  return edits.reduce((t, [old, replacement]) => once(t, old, replacement, HELP_ITEM.item), text);
}

/**
 * A run kept as prove-refactor.mjs keeps one (`--from`): the baseline's scenario and upgrade
 * captures, with the help as `editHelp` makes it (by default R9's line, as the refactored build
 * prints it (tests/fixtures/refactor-expected.json), and the lines of ruling S1-10), each init item as `editInit` makes it, each item of the words at
 * connect as `editConnect` makes it (by default, as ruling B6 has them) and each tools/list item
 * as `editTools` makes it (by default, as ruling C1 has it).
 */
function runWith(
  editInit: (text: string, item: Item) => string,
  editConnect: (text: string, item: Item) => string = withNewWords,
  editTools: (text: string, item: Item) => string = withNewPropose,
  editSeal: (text: string, item: Item) => string = withSealColumn,
  editServe: (text: string, item: Item) => string = (text) => text,
  downgrade: (ref9: Ref9) => void = refusedBy030,
  editHelp: (baseline: string, withR9: (text: string) => string) => string = (text, withR9) => withMcpHelp(withR9(text)),
): string {
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const r9 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'refactor-expected.json'), 'utf8')).expected.find((e: { step: string }) => e.step === 'R9');
  // The help: R9's line (the plan) and, by default, the command mcp (ruling S1-10).
  scenarios.items[r9.item] = editHelp(scenarios.items[r9.item], (text) => once(text, r9.old, r9.new, r9.item));
  for (const item of INIT_ITEMS) {
    const items = item.case === 'REF-7' ? scenarios.items : upgrade['REF-9'].items;
    assert.equal(typeof items[item.item], 'string', `the baseline has no item ${item.item}`);
    items[item.item] = editSeal(editInit(items[item.item], item), item);
  }
  // Addendum 1 of the P2 rulings, A1: 0.3.0 refuses the installation the build sealed.
  downgrade(upgrade['REF-9']);
  for (const item of SERVE_ITEMS) {
    assert.equal(typeof upgrade['REF-5'].items[item.item], 'string', `the baseline has no item ${item.item}`);
    upgrade['REF-5'].items[item.item] = editServe(upgrade['REF-5'].items[item.item], item);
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
  // Ruling P2-2 adds a paragraph of its own (serve's sentence on a table without the seal column).
  assert.equal(list.paragraphs?.filter((p: { ruling: string }) => p.ruling === 'P1-3').length, 1, 'the list holds one paragraph of ruling P1-3');
  const entry = list.paragraphs.find((p: { ruling: string }) => p.ruling === 'P1-3');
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
  // Ruling P2-2 adds sentences of its own (init's statements); B6 and C1 have one entry each.
  assert.deepEqual(list.sentences?.filter((e: { ruling: string }) => e.ruling === 'B6' || e.ruling === 'C1').map((e: { ruling: string }) => e.ruling).sort(), ['B6', 'C1'], 'the list holds one entry of words said instead of others ("sentences") for B6 and one for C1');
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

// ---- rulings P2-2 and P2-3 (engines/T12/RULINGS-T12.md) -----------------------------------------------

/** init's statement that adds the seal column, right after it makes chopmark.applied (ruling P2-2). */
const ADD_COLUMN_OLD = 'pg_catalog.pg_current_xact_id()\n  );\n  COMMENT ON TABLE chopmark.applied';
const ADD_COLUMN_NEW = 'pg_catalog.pg_current_xact_id()\n  );\n  ALTER TABLE chopmark.applied ADD COLUMN IF NOT EXISTS mac pg_catalog.text;\n  COMMENT ON TABLE chopmark.applied';
/** The count of statements in each init item, before and after (one more: the column). */
const STATEMENT_COUNTS: Record<string, [string, string]> = {
  [INIT_ITEMS[0]!.item]: ['  30 statements as app_owner on app.', '  31 statements as app_owner on app.'],
  [INIT_ITEMS[1]!.item]: ['  41 statements as app_owner on app.', '  42 statements as app_owner on app.'],
  [INIT_ITEMS[2]!.item]: ['  21 statements as app_owner on app.', '  22 statements as app_owner on app.'],
};
/** serve's sentence on a table without the seal column, as it prints it through a pipe (ruling P2-2). */
const UNSEALED_LINES = [
  "chopmark.applied has no column for Chopmark's seal, so the marker rows",
  'Chopmark writes now carry none and prove a change applied by their digest',
  'alone, as in release 0.3.0, until chopmark init --replace (with the same',
  '--dir) adds the column.',
];
const SERVE_ITEMS = [
  { case: 'REF-5', item: 'serve: the ready lines' },
  { case: 'REF-5', item: 'serve: everything it printed' },
];
const P2_STATEMENTS = {
  insertOld: 'INSERT INTO chopmark.applied (change_id, digest, approver) VALUES ($1, $2, $3) ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at',
  insertNew: 'INSERT INTO chopmark.applied (change_id, digest, approver, mac) VALUES ($1, $2, $3, $4) ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at',
  seal: "$4 = '<seal>'",
  readOld: 'SELECT digest, xact_id, applied_at FROM chopmark.applied WHERE change_id = $1',
  // Addendum 6, G2: the row's xmin is read with it.
  readNew: 'SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1',
  create:
    'LOG: statement: CREATE TABLE IF NOT EXISTS chopmark.applied (\n      change_id  pg_catalog.text PRIMARY KEY,\n      digest     pg_catalog.text NOT NULL,\n      applied_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),\n      approver   pg_catalog.text NOT NULL,\n      xact_id    pg_catalog.xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id()\n  )',
  alter: 'LOG: statement: ALTER TABLE chopmark.applied ADD COLUMN IF NOT EXISTS mac pg_catalog.text',
  count: 'LOG: execute <unnamed>: SELECT a.usename::pg_catalog.text, pg_catalog.count(*)::pg_catalog.text FROM pg_catalog.pg_stat_activity a WHERE a.usename IN ($1, $2) AND a.pid <> pg_catalog.pg_backend_pid() GROUP BY 1 ORDER BY 1\nDETAIL: parameters: $1 = \'{reader}\', $2 = \'{writer}\'',
};
const RECORD_OLD = '"attempt": {\n    "startedAt": ';
const RECORD_NEW = '"attempt": {\n    "markerSealed": true,\n    "startedAt": ';
const AFTER_P2 = [
  { file: 'value-limit.test.ts', ruling: 'P2-1' },
  { file: 'sealed-marker.test.ts', ruling: 'P2-2' },
  { file: 'seal-upgrade.test.ts', ruling: 'P2-2' },
  { file: 'replace-sessions.test.ts', ruling: 'P2-3' },
  { file: 'two-witnesses.test.ts', ruling: 'P2-E1' },
];

/** An init item with ruling P2-2's two edits: the statement that adds the column, and one statement more. */
function withSealColumn(text: string, item: Item, count = true, column = true): string {
  let out = column ? once(text, ADD_COLUMN_OLD, ADD_COLUMN_NEW, item.item) : text;
  if (count) out = once(out, STATEMENT_COUNTS[item.item]![0], STATEMENT_COUNTS[item.item]![1], item.item);
  return out;
}

/** A REF-5 serve item with serve's sentence where ruling P2-2's entry puts it: right after the title. */
function withUnsealedSentence(text: string, item: Item, lines = UNSEALED_LINES): string {
  return once(text, 'Chopmark 0.3.0\n', `Chopmark 0.3.0\n\n${lines.join('\n')}\n`, item.item);
}

/** One event (or a loop round's text) with the statement edits of ruling P2-2 made. */
function sealedStatements(text: string, seal = P2_STATEMENTS.seal): string {
  const insert = `LOG: execute <unnamed>: ${P2_STATEMENTS.insertOld}\nDETAIL: parameters: `;
  let out = text;
  for (let at = out.indexOf(insert); at >= 0; at = out.indexOf(insert, at + 1)) {
    const end = out.indexOf('\n', at + insert.length);
    const params = out.slice(at + insert.length, end < 0 ? out.length : end);
    out = `${out.slice(0, at)}LOG: execute <unnamed>: ${P2_STATEMENTS.insertNew}\nDETAIL: parameters: ${params}, ${seal}${end < 0 ? '' : out.slice(end)}`;
  }
  return out.replaceAll(`LOG: execute <unnamed>: ${P2_STATEMENTS.readOld}`, `LOG: execute <unnamed>: ${P2_STATEMENTS.readNew}`);
}

/** A session's events with every edit of the list made: the statements, init's ALTER and its count of sessions. */
/** Addendum 3, D-4: the init sessions whose COMMIT never returned (the test killed init), by file and who. */
const COMMIT_NOT_RETURNED = [{ file: 'init-replace-order.test.ts', who: 'init as app_owner on slowcommit' }];

function editedSession(session: { who: string; events: string[] }, options: { count?: boolean; seal?: string } = {}): { who: string; events: string[] } {
  const events: string[] = [];
  for (const e of session.events) {
    events.push(sealedStatements(e, options.seal));
    if (e === P2_STATEMENTS.create) events.push(P2_STATEMENTS.alter);
  }
  const roles = session.events.filter((e) => e.startsWith('LOG: statement: ALTER ROLE ')).map((e) => /^LOG: statement: ALTER ROLE "((?:[^"]|"")+)"/.exec(e)![1]!.replaceAll('""', '"'));
  if ((options.count ?? true) && session.who.startsWith('init as ') && roles.length > 0) {
    // Only where the new passwords were committed: an init that rolled back changed none.
    const last = events.lastIndexOf('LOG: statement: COMMIT');
    if (last >= 0) events.splice(last + 1, 0, P2_STATEMENTS.count.replace('{reader}', roles[0]!).replace('{writer}', roles[1] ?? roles[0]!));
  }
  return { who: session.who, events };
}

type Cluster = { sessions: { who: string; events: string[] }[]; loops: Record<string, string[]>; stored: Record<string, string>; [k: string]: unknown };

/** A cluster with every edit of rulings P2-2 and P2-3 made; `records`: also the attempt's new field. */
function editedCluster(c: Cluster, records = true, file = ''): Cluster {
  return {
    ...c,
    sessions: c.sessions.map((x) => editedSession(x, { count: !(file && COMMIT_NOT_RETURNED.some((n) => n.file === file && n.who === x.who)) })),
    loops: Object.fromEntries(Object.entries(c.loops).map(([k, rounds]) => [k, rounds.map((r) => (k.startsWith('recovery as ') ? withStatusQuery(sealedStatements(r)) : sealedStatements(r)))])),
    stored: Object.fromEntries(
      Object.entries(c.stored).map(([path, text]) => [path, records && /(^|\/)changes\/[^/]+\.json$/.test(path) && text.includes(RECORD_OLD) ? rolledBackWords(once(text, RECORD_OLD, RECORD_NEW, path)) : text]),
    ),
  };
}

// ---- Addendum 4 of the P2 rulings, E1: the status of the attempt's transaction ----------------------------

const MARKER_READ = "LOG: execute <unnamed>: SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1\nDETAIL: parameters: $1 = '<uuid-";
const MARKER_READ_EVENT = /(LOG: execute <unnamed>: SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog\.text FROM chopmark\.applied WHERE change_id = \$1\nDETAIL: parameters: \$1 = '<uuid-\d+>')/g;
const STATUS_EVENT = "LOG: execute <unnamed>: SELECT pg_catalog.pg_xact_status($1::pg_catalog.xid8)::pg_catalog.text\nDETAIL: parameters: $1 = '<xid>'";
const ENDED_OLD = 'The transaction ended without committing (no marker row). Nothing was written.';
const rolledBackNew = (xid: string) => `The database rolled this attempt back: Postgres reports its transaction ${xid} as aborted, and chopmark.applied holds no row for this change.`;

/** A recovery round with the status query right after each marker read (E1). */
function withStatusQuery(round: string): string {
  return round.replace(MARKER_READ_EVENT, (read) => `${read}\n${STATUS_EVENT}`);
}

/** A change record that holds an attempt, with 0.3.0's words for a rolled-back transaction replaced (E1). */
function rolledBackWords(text: string): string {
  const xid = /"transactionId": "(\d+)"/.exec(text)?.[1];
  return xid && text.includes('"attempt": {') ? text.split(ENDED_OLD).join(rolledBackNew(xid)) : text;
}

/** Addendum 3, D-3 and Addendum 4, E6: old-record's third case, as a build that runs it now leaves the capture. */
function oldRecordAsNow(files: Record<string, Record<string, Cluster>>): void {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const entry = list.changedFiles.find((f: { file: string }) => f.file === 'old-record.test.ts');
  const c = Object.values(files['old-record.test.ts']!)[0]!;
  for (const gone of entry.parts.gone.sessions as { who: string; sha256: string }[]) {
    const at = c.sessions.findIndex((x) => x.who === gone.who && createHash('sha256').update(x.events.join('\n')).digest('hex') === gone.sha256);
    if (at >= 0) c.sessions.splice(at, 1);
  }
  for (const path of entry.parts.gone.stored as string[]) delete c.stored[path];
  c.sessions.push({ who: 'init as app_owner on earlier', events: ['LOG: statement: BEGIN'] }, { who: 'apply as earlier_writer on earlier', events: ['LOG: statement: COMMIT'] });
  c.stored['earlier-project/.chopmark/config.json'] = '{\n  "version": 1\n}\n';
}

/**
 * A run kept as prove-refactor.mjs keeps one, with the suite's capture too: the baseline's suite,
 * scenario and upgrade captures with every listed change made (P1-3, B6, C1 and R9 as runWith makes
 * them; P2-2 and P2-3 in the suite's and the scenario's clusters), then `tamper` changes the suite
 * (or the scenario's cluster, as file "capture-scenarios.mjs") the way a case says.
 */
function runWithSuite(tamper: (files: Record<string, Record<string, Cluster>>) => void = () => {}): string {
  const work = runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, withUnsealedSentence);
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  oldRecordAsNow(suite.files);
  for (const [file, clusters] of Object.entries(suite.files) as [string, Record<string, Cluster>][]) {
    for (const name of Object.keys(clusters)) clusters[name] = editedCluster(clusters[name]!, true, file);
  }
  const scenarios = unpackScenarios(readFileSync(join(work, 'scenarios.json.gz')));
  scenarios.cluster = editedCluster(scenarios.cluster);
  const files = { ...suite.files, 'capture-scenarios.mjs': { 'cluster-1': scenarios.cluster } } as Record<string, Record<string, Cluster>>;
  // Addendum 1, A3: every configuration the build writes says the installation is sealed.
  for (const clusters of Object.values(files)) for (const c of Object.values(clusters)) sealedConfigs(c);
  tamper(files);
  scenarios.cluster = files['capture-scenarios.mjs']!['cluster-1'];
  delete files['capture-scenarios.mjs'];
  writeFileSync(join(work, 'suite.json.gz'), pack({ ...suite, files }));
  writeFileSync(join(work, 'scenarios.json.gz'), packScenarios(scenarios));
  return work;
}

/** The first session of `who` (a prefix) in `file` that holds `event`, or that holds any event when none is given. */
function sessionOf(files: Record<string, Record<string, Cluster>>, file: string, who: string, event?: (e: string) => boolean): { who: string; events: string[] } {
  for (const c of Object.values(files[file]!)) {
    const s = c.sessions.find((x) => x.who.startsWith(who) && (!event || x.events.some(event)));
    if (s) return s;
  }
  throw new Error(`no ${who} session in ${file}`);
}

test('PROOF-P2-01: the list holds the entries of rulings P2-2 and P2-3, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const p22 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'P2-2');
  const column = p22.find((e: { old: string }) => e.old === ADD_COLUMN_OLD);
  assert.ok(column, 'no entry for the statement that adds the seal column');
  assert.equal(column.new, ADD_COLUMN_NEW);
  assert.deepEqual(column.items, INIT_ITEMS);
  for (const item of INIT_ITEMS) {
    const [old, now] = STATEMENT_COUNTS[item.item]!;
    const e = p22.find((x: { old: string }) => x.old === old);
    assert.ok(e, `no entry for the count of statements of ${item.item}`);
    assert.equal(e.new, now);
    assert.deepEqual(e.items, [item]);
  }
  const serve = list.paragraphs.find((p: { ruling: string }) => p.ruling === 'P2-2');
  assert.ok(serve, "no paragraph for serve's sentence");
  assert.deepEqual(serve.lines, UNSEALED_LINES);
  assert.equal(serve.after, 'Chopmark 0.3.0\n');
  assert.deepEqual(serve.items, SERVE_ITEMS);
  const statements = list.statements ?? [];
  assert.deepEqual(
    statements.map((e: { ruling: string; kind: string }) => [e.ruling, e.kind]),
    [
      ['P2-2', 'statement'],
      ['P2-2', 'statement'],
      ['P2-2', 'after'],
      ['P2-3', 'count-sessions'],
      ['P2-E1', 'after-in-rounds'],
    ],
  );
  assert.equal(statements[0].old, P2_STATEMENTS.insertOld);
  assert.equal(statements[0].new, P2_STATEMENTS.insertNew);
  assert.equal(statements[0].addParameter, P2_STATEMENTS.seal);
  assert.equal(statements[1].old, P2_STATEMENTS.readOld);
  assert.equal(statements[1].new, P2_STATEMENTS.readNew);
  assert.equal(statements[2].after, P2_STATEMENTS.create);
  assert.equal(statements[2].insert, P2_STATEMENTS.alter);
  assert.equal(statements[3].insert, P2_STATEMENTS.count);
  assert.deepEqual([statements[3].sessions, statements[3].roles, statements[3].afterLast], ['init as ', 'LOG: statement: ALTER ROLE ', 'LOG: statement: COMMIT']);
  // Ruling P2-2's own record entry (Addendum 4 adds P2-E1's, which PROOF-E1-01 checks).
  assert.deepEqual(list.records?.filter((r: { ruling: string }) => r.ruling === 'P2-2').map((r: { ruling: string; old: string; new: string }) => [r.ruling, r.old, r.new]), [['P2-2', RECORD_OLD, RECORD_NEW]]);
  assert.deepEqual(list.changedFiles?.map((f: { ruling: string; file: string }) => [f.ruling, f.file]), [
    ['P2-2', 'marker-first.test.ts'],
    ['P2-2', 'once.test.ts'],
    ['P2-2', 'old-record.test.ts'],
  ]);
  assert.deepEqual(statements[3].commitNotReturned?.map((n: { file: string; who: string }) => ({ file: n.file, who: n.who })), COMMIT_NOT_RETURNED);
  for (const f of list.changedFiles) assert.ok(typeof f.why === 'string' && f.why.length > 40, 'a changed file says why');
});

test('PROOF-P2-02: the suite run leaves out the files written for rulings P2-1 to P2-3 and E1, and each is a file of the ordinary suite', () => {
  const source = readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8');
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(source);
  assert.ok(block, 'tools/prove-refactor.mjs has no AFTER_BASELINE list');
  const named = [...block![1]!.matchAll(/\{ file: '([^']+)', ruling: '([^']+)' \}/g)].map((m) => ({ file: m[1]!, ruling: m[2]! }));
  const suite = readdirSync(join(ROOT, 'conformance', 'test'));
  for (const after of AFTER_P2) {
    assert.ok(suite.includes(after.file), `${after.file} is not a file of conformance/test/`);
    assert.deepEqual(named.find((n) => n.file === after.file), after, `AFTER_BASELINE does not name ${after.file} with ruling ${after.ruling}`);
  }
  assert.ok(!named.some((n) => n.file === 'marker-first.test.ts'), 'marker-first.test.ts runs in the proof (its expectations changed, it was not written after the baseline)');
});

test('PROOF-P2-03: init items with the seal column and one statement more pass, and the proof names P2-2', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item)));
  assert.equal(code, 0, out);
  assert.match(out, /^REF-7\s+expected\b.*P2-2/m, out);
  assert.match(out, /^REF-9\s+expected\b.*P2-2/m, out);
});

test('PROOF-P2-04: an init item without the statement that adds the column, or without the count raised, fails the proof, which names P2-2', () => {
  for (const [what, edit] of [
    ['the column statement missing in init --replace', (text: string, item: Item) => withSealColumn(text, item, true, item.item !== INIT_ITEMS[1]!.item)],
    ['the count unchanged in the first init', (text: string, item: Item) => withSealColumn(text, item, item.item !== INIT_ITEMS[0]!.item, true)],
    ['the column in another type', (text: string, item: Item) => withSealColumn(text, item).replace('ADD COLUMN IF NOT EXISTS mac pg_catalog.text;', 'ADD COLUMN IF NOT EXISTS mac pg_catalog.bytea;')],
  ] as const) {
    const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, edit), 'REF-7');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-7\s+different\b/m, `${what}: ${out}`);
    if (what !== 'the column in another type') assert.match(out, /P2-2/, `${what}: ${out}`);
  }
});

test("PROOF-P2-05: serve's sentence on the 0.3.0 table passes REF-5 when exact; missing or with another word it fails, naming P2-2", () => {
  const exact = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, withUnsealedSentence), 'REF-5');
  assert.equal(exact.code, 0, exact.out);
  assert.match(exact.out, /^REF-5\s+expected\b.*P2-2/m, exact.out);
  const missing = prove(runWith((text, item) => withParagraph(text, item)), 'REF-5');
  assert.equal(missing.code, 1, missing.out);
  assert.match(missing.out, /^REF-5\s+different\b/m, missing.out);
  assert.match(missing.out, /P2-2/, missing.out);
  const wrong = UNSEALED_LINES.map((l) => l.replace('digest', 'digests'));
  const changed = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text, item) => withUnsealedSentence(text, item, wrong)), 'REF-5');
  assert.equal(changed.code, 1, changed.out);
  assert.match(changed.out, /^REF-5\s+different\b/m, changed.out);
});

test('PROOF-P2-06: the suite and the scenario with every statement and record edit of P2-2 and P2-3 pass REF-1 and REF-3, which name the rulings', () => {
  const { code, out } = prove(runWithSuite(), 'REF-1,REF-3,REF-4,REF-5,REF-7,REF-9');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-1\s+expected\b.*P2-2.*P2-3/m, out);
  assert.match(out, /^REF-3\s+expected\b.*P2-2/m, out);
  assert.match(out, /marker-first\.test\.ts/, 'the file whose expectations ruling P2-2 changed is named');
});

test('PROOF-P2-07: one apply session that still sends the old INSERT fails REF-1, which names P2-2', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const s = sessionOf(files, 'lost-answer.test.ts', 'apply as ', (e) => e.includes(P2_STATEMENTS.insertNew));
      s.events = s.events.map((e) => (e.includes(P2_STATEMENTS.insertNew) ? e.replace(P2_STATEMENTS.insertNew, P2_STATEMENTS.insertOld).replace(`, ${P2_STATEMENTS.seal}`, '') : e));
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
  assert.match(out, /P2-2/, out);
});

test('PROOF-P2-08: a marker INSERT whose $4 is not named <seal> (a numbered 64-digit value) fails REF-1', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const s = sessionOf(files, 'once.test.ts', 'apply as ', (e) => e.includes(P2_STATEMENTS.insertNew));
      s.events = s.events.map((e) => e.replace(P2_STATEMENTS.seal, "$4 = '<hex64-99>'"));
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
});

test('PROOF-P2-09: an init that gave the roles new passwords without counting their sessions, or counting them with the roles the other way round, fails REF-1; the first names P2-3', () => {
  const isCount = (e: string) => e.startsWith(P2_STATEMENTS.count.slice(0, 60));
  const without = prove(
    runWithSuite((files) => {
      const s = sessionOf(files, 'init-replace.test.ts', 'init as ', isCount);
      s.events = s.events.filter((e) => !isCount(e));
    }),
    'REF-1',
  );
  assert.equal(without.code, 1, without.out);
  assert.match(without.out, /^REF-1\s+different\b/m, without.out);
  assert.match(without.out, /P2-3/, without.out);
  const swapped = prove(
    runWithSuite((files) => {
      const s = sessionOf(files, 'init-replace.test.ts', 'init as ', isCount);
      s.events = s.events.map((e) => (isCount(e) ? e.replace(/\$1 = '([^']*)', \$2 = '([^']*)'/, "$1 = '$2', $2 = '$1'") : e));
    }),
    'REF-1',
  );
  assert.equal(swapped.code, 1, swapped.out);
  assert.match(swapped.out, /^REF-1\s+different\b/m, swapped.out);
});

test('PROOF-P2-10: a change record without the attempt\'s new field, or with it false, fails REF-3; the first names P2-2', () => {
  for (const [what, to] of [
    ['without the field', RECORD_OLD],
    ['with the field false', '"attempt": {\n    "markerSealed": false,\n    "startedAt": '],
  ] as const) {
    const { code, out } = prove(
      runWithSuite((files) => {
        const c = Object.values(files['lost-answer.test.ts']!)[0]!;
        const path = Object.keys(c.stored).find((p) => c.stored[p]!.includes(RECORD_NEW))!;
        c.stored[path] = c.stored[path]!.replace(RECORD_NEW, to);
      }),
      'REF-3',
    );
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-3\s+different\b/m, `${what}: ${out}`);
    if (to === RECORD_OLD) assert.match(out, /P2-2/, `${what}: ${out}`);
  }
});

test('PROOF-P2-11: anything the list does not name still fails: another statement of the marker table changed in one session', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const s = sessionOf(files, 'stale.test.ts', 'apply as ', (e) => e === 'LOG: statement: LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE');
      s.events = s.events.map((e) => (e === 'LOG: statement: LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE' ? 'LOG: statement: LOCK TABLE chopmark.applied IN SHARE MODE' : e));
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
});

test('PROOF-P2-12: a recovery round added in marker-first.test.ts (a part its changed case names) passes; the same round in another file fails', () => {
  const round = (files: Record<string, Record<string, Cluster>>, file: string) => {
    const c = Object.values(files[file]!)[0]!;
    const key = Object.keys(c.loops).find((k) => k.startsWith('recovery as ')) ?? 'recovery as chopmark_writer on app';
    c.loops[key] = [...(c.loops[key] ?? []), 'LOG: statement: BEGIN ISOLATION LEVEL READ COMMITTED\nLOG: statement: ROLLBACK -- a round B0 never ran'];
  };
  // Addendum 4, E6: a round added by the changed case is one of the parts it names ("extraRounds").
  const inFirst = prove(runWithSuite((files) => round(files, 'marker-first.test.ts')), 'REF-1');
  assert.equal(inFirst.code, 0, inFirst.out);
  const elsewhere = prove(runWithSuite((files) => round(files, 'lost-answer.test.ts')), 'REF-1');
  assert.equal(elsewhere.code, 1, elsewhere.out);
  assert.match(elsewhere.out, /^REF-1\s+different\b/m, elsewhere.out);
});

test('PROOF-P2-13: the suite run as B0 made it (no edit of P2-2 or P2-3 at all) fails REF-1 and REF-3, naming the rulings', () => {
  const work = runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, withUnsealedSentence);
  writeFileSync(join(work, 'suite.json.gz'), readFileSync(join(BASELINE, 'suite.json.gz')));
  const { code, out } = prove(work, 'REF-1,REF-3');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
  assert.match(out, /^REF-3\s+different\b/m, out);
  assert.match(out, /P2-2/, out);
});


// ---- Addendum 1 of the P2 rulings: A1 (going back to 0.3.0) and A3 (the configuration) ---------------

type Ref9 = { items: Record<string, string>; checks: { name: string; ok: boolean; detail?: string }[] };
/** Release 0.3.0's refusal of a marker table with the seal column, as it prints it (engines/T12/ev/a-fix8.jsonl). */
const REFUSAL_030 =
  'chopmark: chopmark.applied and chopmark.installation are not as init made them, so Chopmark will not start:\n  NO:  chopmark.applied has a column Chopmark did not make: mac.\nTo put them right, an administrator can run:\n  ALTER TABLE chopmark.applied DROP COLUMN mac;\nWhether a change was applied is read from these tables, so they must be ordinary, logged tables with their columns and constraints, and no triggers, rules or row security.\n';
const FAILING_030 = ['0.3.0 loads the configuration and starts', '0.3.0 loads the record as pending', '0.3.0 takes the approval', '0.3.0 applies the change', 'its row changed'];

/** REF-9 as the capture gives it when 0.3.0 refuses: its words as the item, the five checks failed, no status item. */
function refusedBy030(ref9: Ref9, text = REFUSAL_030): void {
  ref9.items['0.3.0 serve: the ready lines'] = text;
  delete ref9.items['0.3.0 status'];
  ref9.checks = ref9.checks.map((c) => (FAILING_030.includes(c.name) ? { ...c, ok: false, detail: '0.3.0 did not start' } : c));
}

/** A config.json with the field the build writes last (pretty or on one line). */
function withSealedConfig(text: string, value = 'true'): string {
  if (text.endsWith('\n}\n')) return `${text.slice(0, -3)},\n  "markerSealed": ${value}\n}\n`;
  if (text.endsWith('\n}')) return `${text.slice(0, -2)},\n  "markerSealed": ${value}\n}`;
  if (text.endsWith('}')) return `${text.slice(0, -1)},"markerSealed":${value}}`;
  return text;
}

/** Every config.json of a cluster with the field (or as `edit` makes it). */
function sealedConfigs(c: Cluster, edit: (text: string) => string = (t) => withSealedConfig(t)): void {
  for (const path of Object.keys(c.stored)) if (/(^|\/)config\.json$/.test(path)) c.stored[path] = edit(c.stored[path]!);
}

test('PROOF-PA1-01: the list holds REF-9\'s named result, 0.3.0\'s refusal of a sealed installation, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  assert.equal(list.downgrade?.length, 1);
  const e = list.downgrade[0];
  assert.deepEqual([e.ruling, e.case, e.item, e.text], ['P2-A1', 'REF-9', '0.3.0 serve: the ready lines', REFUSAL_030]);
  assert.deepEqual(e.failingChecks, FAILING_030);
  assert.deepEqual(e.missingItems, ['0.3.0 status']);
});

test('PROOF-PA1-02: REF-9 with 0.3.0\'s exact refusal and the five checks failed passes, naming P2-A1', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item)), 'REF-9');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-9\s+expected\b.*P2-A1/m, out);
});

test('PROOF-PA1-03: REF-9 with 0.3.0 starting on the installation (as before the seal) fails, naming P2-A1', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text) => text, () => {}), 'REF-9');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-9\s+different\b/m, out);
  assert.match(out, /P2-A1/, out);
});

test('PROOF-PA1-04: REF-9 with a word of the refusal changed fails', () => {
  const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text) => text, (r) => refusedBy030(r, REFUSAL_030.replace('DROP COLUMN mac', 'DROP COLUMN seal'))), 'REF-9');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-9\s+different\b/m, out);
});

test('PROOF-PA1-05: REF-9 with one of the five checks passing, or with 0.3.0\'s status still captured, fails', () => {
  for (const [what, edit] of [
    ['a check passing', (r: Ref9) => (refusedBy030(r), (r.checks = r.checks.map((c) => (c.name === 'its row changed' ? { ...c, ok: true } : c))))],
    ['the status item still there', (r: Ref9) => {
      const status = r.items['0.3.0 status'];
      refusedBy030(r);
      r.items['0.3.0 status'] = status!;
    }],
  ] as const) {
    const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text) => text, edit as (r: Ref9) => void), 'REF-9');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-9\s+different\b/m, `${what}: ${out}`);
  }
});

test('PROOF-PA3-01: the list holds the configuration\'s new field, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  assert.equal(list.configs?.length, 1);
  const e = list.configs[0];
  assert.equal(e.ruling, 'P2-A3');
  assert.deepEqual(e.pretty, ['\n}\n', ',\n  "markerSealed": true\n}\n']);
  assert.deepEqual(e.compact, ['}', ',"markerSealed":true}']);
  // Addendum 4, E6: the entry names the field and its value, and is required in every configuration
  // the build writes in the pretty form, in every cluster (A3 asked it of the scenario's).
  assert.deepEqual([e.field, e.value], ['markerSealed', true]);
  assert.equal(e.requiredIn, 'every config.json written in the pretty form (ending in "\\n}\\n") in the suite\'s and the scenario\'s clusters');
});

test('PROOF-PA3-02: every configuration with the field last passes REF-3, naming P2-A3', () => {
  const { code, out } = prove(runWithSuite(), 'REF-3');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-3\s+expected\b.*P2-A3/m, out);
});

test('PROOF-PA3-03: the scenario\'s configuration without the field fails REF-3, naming P2-A3', () => {
  const { code, out } = prove(
    runWithSuite((files) => sealedConfigs(files['capture-scenarios.mjs']!['cluster-1']!, (t) => t.replace(',\n  "markerSealed": true\n}\n', '\n}\n'))),
    'REF-3',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-3\s+different\b/m, out);
  assert.match(out, /P2-A3/, out);
});

test('PROOF-PA3-04: a configuration with the field false, or not last, fails REF-3', () => {
  for (const [what, edit] of [
    ['false', (t: string) => withSealedConfig(t, 'false')],
    ['not last', (t: string) => t.replace('{\n  "version"', '{\n  "markerSealed": true,\n  "version"')],
  ] as const) {
    const { code, out } = prove(
      runWithSuite((files) => sealedConfigs(files['capture-scenarios.mjs']!['cluster-1']!, (t) => edit(t.replace(',\n  "markerSealed": true\n}\n', '\n}\n')))),
      'REF-3',
    );
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-3\s+different\b/m, `${what}: ${out}`);
  }
});


// ---- Addendum 3 of the P2 rulings: D-4 (a COMMIT that never returned), D-5 (the seal's place, ports) ----

test('PROOF-PD4-01: the init whose COMMIT never returned (slowcommit) passes without a count, and fails with one', () => {
  const pass = prove(runWithSuite(), 'REF-1');
  assert.equal(pass.code, 0, pass.out);
  const withCount = prove(
    runWithSuite((files) => {
      for (const c of Object.values(files['init-replace-order.test.ts']!)) {
        for (const x of c.sessions) if (x.who === COMMIT_NOT_RETURNED[0]!.who && x.events.at(-1) === 'LOG: statement: COMMIT') x.events.push(P2_STATEMENTS.count.replace('{reader}', 'chopmark_reader').replace('{writer}', 'chopmark_writer'));
      }
    }),
    'REF-1',
  );
  assert.equal(withCount.code, 1, withCount.out);
  assert.match(withCount.out, /^REF-1\s+different\b/m, withCount.out);
});

/** The marker INSERT as Postgres logs it, with these parameters. */
const sealedInsert = (params: string) => `LOG: execute <unnamed>: ${P2_STATEMENTS.insertNew}\nDETAIL: parameters: ${params}`;

test('PROOF-PD5-01: the normaliser names the seal by its place: $4 of the marker INSERT, 64 lowercase hex digits, whatever secret made it; the same digits elsewhere stay digits; no number moves', async () => {
  // @ts-ignore: JavaScript module of the proof tool.
  const { withSealNamed } = await import('./capture-suite.mjs');
  // @ts-ignore: JavaScript module of the proof tool.
  const { normalizeText, Namer } = await import('./normalize-capture.mjs');
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const digest = 'a'.repeat(64);
  const seal = 'f46f0c35a2102f4a2b3c98559ea51f802ddf33760b86c5a009541ed22cb2700a';
  // No configuration is given: the place decides (a secret a test removed later cannot matter).
  const named = withSealNamed(sealedInsert(`$1 = '${id}', $2 = '${digest}', $3 = 'test reviewer', $4 = '${seal}'`));
  assert.equal(named, sealedInsert(`$1 = '${id}', $2 = '${digest}', $3 = 'test reviewer', $4 = '<seal>'`));
  // Not a seal's form: left as it is (and so a difference).
  const odd = sealedInsert(`$1 = '${id}', $2 = '${digest}', $3 = 'x', $4 = 'not a seal'`);
  assert.equal(withSealNamed(odd), odd);
  // The same 64 digits in another statement, or as another parameter, are not named <seal>.
  const elsewhere = `LOG: execute <unnamed>: SELECT digest, xact_id, applied_at, mac, xmin::pg_catalog.text FROM chopmark.applied WHERE change_id = $1\nDETAIL: parameters: $1 = '${seal}'`;
  assert.equal(withSealNamed(elsewhere), elsewhere);
  const asDigest = sealedInsert(`$1 = '${id}', $2 = '${seal}', $3 = 'x', $4 = '${digest}'`);
  assert.ok(withSealNamed(asDigest).includes(`$2 = '${seal}'`), 'a seal-like $2 is a digest, not the seal');
  // Numbering: the seal takes no number, so the digest after it keeps the one it has without a seal.
  const other = 'b'.repeat(64);
  const run = (events: string[]) => {
    const namer = new Namer();
    return events.map((e) => normalizeText(withSealNamed(e), { namer }));
  };
  const sealed = run([named.replace("'<seal>'", `'${seal}'`), `LOG: statement: SELECT '${other}'`]);
  assert.ok(sealed[0]!.includes("$4 = '<seal>'"), sealed[0]);
  assert.ok(sealed[1]!.endsWith("'<hex64-2>'"), `the next digest is numbered as if the seal were not there: ${sealed[1]}`);
});

test('PROOF-PD5-02: the normaliser rewrites a port only where a port stands: after a host and a colon, or after the word "port"; never digits inside another value', async () => {
  // @ts-ignore: JavaScript module of the proof tool.
  const { KnownValues } = await import('./normalize-capture.mjs');
  const known = new KnownValues();
  known.add('54321', 'db-port');
  for (const [text, want] of [
    ['app on 127.0.0.1:54321, Postgres 16', 'app on 127.0.0.1:<db-port>, Postgres 16'],
    ['postgres://u:p@localhost:54321/app', 'postgres://u:p@localhost:<db-port>/app'],
    ['the server on port 54321', 'the server on port <db-port>'],
    ['"port": "54321"', '"port": "<db-port>"'],
    ['"port": 54321', '"port": <db-port>'],
    ['--port 54321', '--port <db-port>'],
    ['port=54321', 'port=<db-port>'],
  ]) {
    assert.equal(known.replace(text), want, `a port where a port stands: ${text}`);
  }
  for (const text of ['a54321b', 'id 54321', "$3 = '54321'", 'transaction 54321', 'c0ffee54321deadbeef', '"databaseOid": "54321"', 'xact_id 54321']) {
    assert.equal(known.replace(text), text, `digits inside another value are not a port: ${text}`);
  }
});


// ---- Addendum 4 of the P2 rulings: E1 (the status query, the rolled-back words), E6 (changed cases, configs) ----

test('PROOF-E1-01: the list holds the status query in recovery rounds and the rolled-back words, exactly', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const q = list.statements.find((e: { ruling: string }) => e.ruling === 'P2-E1');
  assert.ok(q, 'no entry of ruling P2-E1 among the statements');
  assert.deepEqual([q.kind, q.loops, q.after], ['after-in-rounds', 'recovery as ', MARKER_READ]);
  assert.deepEqual(q.insert, [STATUS_EVENT, STATUS_EVENT.replace("'<xid>'", 'NULL')]);
  const r = list.records.find((e: { ruling: string }) => e.ruling === 'P2-E1');
  assert.ok(r, 'no entry of ruling P2-E1 among the records');
  assert.deepEqual([r.kind, r.old, r.new], ['rolled-back', ENDED_OLD, rolledBackNew('{xid}')]);
});

test('PROOF-E1-02: a recovery round without the status query after its marker read fails REF-1, naming P2-E1', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const c = Object.values(files['lost-answer.test.ts']!)[0]!;
      const key = Object.keys(c.loops).find((k) => k.startsWith('recovery as '))!;
      const at = c.loops[key]!.findIndex((r) => r.includes(STATUS_EVENT));
      c.loops[key]![at] = c.loops[key]![at]!.replace(`\n${STATUS_EVENT}`, '');
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
  assert.match(out, /P2-E1/, out);
});

test("PROOF-E1-03: a record of a rolled-back attempt that keeps 0.3.0's words fails REF-3, naming P2-E1", () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const c = Object.values(files['lost-answer.test.ts']!)[0]!;
      const path = Object.keys(c.stored).find((p) => c.stored[p]!.includes('The database rolled this attempt back'))!;
      const xid = /"transactionId": "(\d+)"/.exec(c.stored[path]!)![1]!;
      c.stored[path] = c.stored[path]!.split(rolledBackNew(xid)).join(ENDED_OLD);
    }),
    'REF-3',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-3\s+different\b/m, out);
  assert.match(out, /P2-E1/, out);
});

test('PROOF-E6-01: each changed file names its changed cases, which are tests of that file, and the parts they touch', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  for (const f of list.changedFiles) {
    const source = readFileSync(join(ROOT, 'conformance', 'test', f.file), 'utf8');
    assert.ok(Array.isArray(f.cases) && f.cases.length >= 1, `${f.file}: no changed case is named`);
    for (const name of f.cases) assert.ok(source.includes(`test('${name.replaceAll("'", "\\'")}'`) || source.includes(`test("${name}"`), `${f.file} has no test named ${JSON.stringify(name)}`);
    assert.ok(f.parts && typeof f.parts === 'object', `${f.file}: no parts`);
  }
  const old = list.changedFiles.find((f: { file: string }) => f.file === 'old-record.test.ts');
  assert.equal(old.parts.gone.sessions.length, 6, "old-record's third case of B0: six sessions");
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  const c = Object.values(suite.files['old-record.test.ts'] as Record<string, Cluster>)[0]!;
  for (const g of old.parts.gone.sessions) {
    assert.ok(c.sessions.some((x) => x.who === g.who && createHash('sha256').update(x.events.join('\n')).digest('hex') === g.sha256), `no baseline session ${g.who} ${g.sha256}`);
  }
});

test('PROOF-E6-02: a difference in a changed file outside the parts its changed cases name fails REF-1', () => {
  for (const file of ['once.test.ts', 'marker-first.test.ts', 'old-record.test.ts']) {
    const { code, out } = prove(
      runWithSuite((files) => {
        const s = Object.values(files[file]!)[0]!.sessions.find((x) => x.who.startsWith('serve check as ') && x.who.endsWith(' on app'))!;
        s.events = [...s.events, 'LOG: statement: SELECT 1'];
      }),
      'REF-1',
    );
    assert.equal(code, 1, `${file}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${file}: ${out}`);
  }
});

test('PROOF-E6-03: old-record without one more of its B0 sessions than the changed case names fails REF-1', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const c = Object.values(files['old-record.test.ts']!)[0]!;
      c.sessions.splice(c.sessions.findIndex((x) => x.who.startsWith('apply as ')), 1);
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
});

test('PROOF-E6-04: the configs entry names the field and its value; a configuration the build wrote without them fails REF-3 in any cluster', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  assert.deepEqual([list.configs[0].field, list.configs[0].value], ['markerSealed', true]);
  for (const [what, edit] of [
    ['without the field', (t: string) => t.replace(',\n  "markerSealed": true\n}\n', '\n}\n')],
    ['with the value false', (t: string) => t.replace('"markerSealed": true', '"markerSealed": false')],
  ] as const) {
    const { code, out } = prove(
      runWithSuite((files) => {
        const c = Object.values(files['lost-answer.test.ts']!)[0]!;
        const path = Object.keys(c.stored).find((p) => /config\.json$/.test(p) && c.stored[p]!.endsWith('\n}\n'))!;
        c.stored[path] = edit(c.stored[path]!);
      }),
      'REF-3',
    );
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-3\s+different\b/m, `${what}: ${out}`);
  }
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

// ---- the help lists the command mcp (ruling S1-10; engines/T13/RULINGS-T13.md) ------------------------

/** The baseline's help item. */
function baselineHelp(): string {
  return unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz'))).items[HELP_ITEM.item];
}

/** A run whose help item is `edit` of the baseline's (R9's edit given), with everything else as the build makes it. */
function runWithHelp(editHelp: (baseline: string, withR9: (text: string) => string) => string): string {
  return runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text) => text, refusedBy030, editHelp);
}

test('PROOF-S1-01: the list holds the help\'s three changes under ruling S1-10, exactly, each in its one place', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const entries = list.sentences.filter((e: { ruling: string }) => e.ruling === 'S1-10');
  assert.equal(entries.length, 3, 'three "sentences" entries of ruling S1-10');
  assert.deepEqual(
    entries.map((e: { old: string; new: string }) => [e.old, e.new]),
    HELP_EDITS,
  );
  const help = baselineHelp();
  for (const e of entries) {
    assert.equal(typeof e.name, 'string');
    assert.deepEqual(e.items, [HELP_ITEM]);
    assert.ok(e.new.startsWith(e.old) && e.new.length > e.old.length, `${e.name}: lines are added after the place, nothing is changed`);
    for (const line of e.new.split('\n')) assert.ok([...line].length <= 78, `${e.name}: ${[...line].length} columns: ${line}`);
    const at = help.indexOf(e.old);
    assert.ok(at >= 0 && help.indexOf(e.old, at + 1) < 0, `${e.name}: its place is not in the baseline's help exactly once`);
  }
});

test('PROOF-S1-02: with R9\'s line and the three changes in the help, the proof passes and names both', () => {
  const { code, out } = prove(runWithHelp((text, withR9) => withMcpHelp(withR9(text))), 'REF-7');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-7\s+expected\b.*S1-10/m, out);
  assert.match(out, /REF-7 chopmark help, as plan R9 and ruling S1-10 intend/, out);
});

test('PROOF-S1-03: one word of a new help line changed fails the proof, which names the help', () => {
  const wrong = HELP_EDITS.map(([old, replacement], i): [string, string] => [old, i === 0 ? replacement.replace('connect an agent', 'connect any agent') : replacement]);
  const { code, out } = prove(runWithHelp((text, withR9) => withMcpHelp(withR9(text), wrong)), 'REF-7');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
  assert.match(out, /REF-7 chopmark help/, out);
});

test('PROOF-S1-04: a build whose help does not list the command fails the proof, which names S1-10', () => {
  const { code, out } = prove(runWithHelp((text, withR9) => withR9(text)), 'REF-7');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
  assert.match(out, /S1-10/, out);
});

test('PROOF-S1-05: the command\'s lines without R9\'s line fail the proof: the plan\'s line is still required', () => {
  const { code, out } = prove(runWithHelp((text) => withMcpHelp(text)), 'REF-7');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
  assert.match(out, /REF-7 chopmark help/, out);
});

test('PROOF-S1-06: the three changes and another changed line in the help fail the proof', () => {
  const { code, out } = prove(
    runWithHelp((text, withR9) => once(withMcpHelp(withR9(text)), '  --dir <path>             data directory (default ./.chopmark)\n', '  --dir <path>             data directory (default ./.chopmark or CHOPMARK_DIR)\n', HELP_ITEM.item)),
    'REF-7',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
});

test('PROOF-S1-07: the command\'s row in another place in Usage fails the proof', () => {
  const row = '  chopmark mcp [options]     connect an agent over stdio to a running serve\n';
  const moved = (text: string) => once(once(text, row, '', HELP_ITEM.item), '  chopmark version           the version (also --version)\n', `  chopmark version           the version (also --version)\n${row}`, HELP_ITEM.item);
  const { code, out } = prove(runWithHelp((text, withR9) => moved(withMcpHelp(withR9(text)))), 'REF-7');
  assert.equal(code, 1, out);
  assert.match(out, /^REF-7\s+different\b/m, out);
});
