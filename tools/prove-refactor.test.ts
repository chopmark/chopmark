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
// PROOF-P3-01 to -07 (P3-rulings-postgres-13-15.md, Addendum 1 and 2): the statements round P3 changes
//   on purpose, wherever they run: the privileges review's part on schemas where everyone may create
//   (P3-A3) and the code query's part for generated columns on Postgres 14 (P3-A2), each an "inside"
//   entry (one statement, named by its sha256; one place in it); the query of the columns a generated
//   column reads (P3-A2) and init's query of the existing roles (P3-2), each a "statement" entry; and
//   cold-review.test.ts, whose second guess runs B0's preview of public.gen_in once more (P3-B4, the
//   part "again"). The exact change passes; one character more, the old text kept in one session, the
//   part in another place, an extra statement, or a preview session missing, added twice, changed or in
//   another file, fails.
// PROOF-P3-08 to -13 (P3-rulings-postgres-13-15.md, Addendum 3, rulings C3, C6 and C7; Addendum 5, E1):
//   the statements the build of C1 to C10 sends otherwise on Postgres 16, wherever they run: the
//   privileges review's part on schemas where everyone may create gives one row per role that granted
//   it, with the owners (P3-C7), and a part on the settings Chopmark's roles carry follows it (P3-C3),
//   each an "inside" entry on the text the entries before it leave; init's question about the schema
//   chopmark (P3-C6), a "statement" entry; init's ALTER ROLE of a role that exists, which restates no
//   connection limit and no end of validity and is followed by two statements that reset the role's
//   settings, for all databases and for the session's database (P3-C3), an "existing-role" entry, the
//   kind made for it; and init --replace, which prints that SQL and counts four statements more (REF-7,
//   three "sentences" entries of P3-C3). The exact change passes and names the rulings; a session that
//   still sends a statement as before, one character more, a part in another place, the resets in the
//   other order, for another database or another role, only one of them, after a role init made, or
//   the printed SQL without them, fails. From PROOF-P3-01 on, P3-A3's part is checked as C7 and C3 leave
//   it, since a build of this round sends it so.
// PROOF-P3-14 to -17 (P3-rulings-postgres-13-15.md, Addendum 9, H1 and H2; Addendum 6, F6, with Addendum
//   10, K4): the last pass of round P3, in which no statement changes. init --replace's summary of its SQL
//   gains a line on removing the roles' own settings and limits (P3-F6, a "sentences" entry after P3-C3's),
//   and the review app's one script changed, so its path and its integrity value change in every response
//   of REF-4 and REF-5 that names them, and its own response is captured under its new path (P3-H1, a
//   "pageScript" entry, the kind made for it: the exact old and new script, each named by the SHA-256 its
//   path and integrity are made from). The exact change passes and names both rulings; the line missing,
//   with one character more, with the words before K4, unwrapped, in another place, twice or where init
//   made the roles, fails; the old script anywhere, another script, a path and an integrity of two
//   different scripts, the new script in only some responses, or the old script's response kept, fails.
//   From here on runWith makes both changes by default, as a build of this pass does.
// PROOF-U-01 to -05 (U1-rulings-page-states.md, rulings U1 to U8; Addendum 1, V1 to V4): the page states,
//   in which no statement changes. The review app's script changed a second time in this release (U1, a
//   second "pageScript" entry after P3-H1's, whose old side is the script P3-H1 names as new); its one
//   stylesheet changed in four rules (U1, U4, U7, U8: a "pageStyle" entry, the kind made for it: the exact
//   old and new text, each named by its SHA-256 and the hash the Content-Security-Policy header names,
//   and the edits between them, each with its ruling); and the Agent page's two refused calls whose
//   reason Chopmark knows say it (U8, two "sentences" entries). page-states.test.ts is left out of the
//   suite run. The exact change passes and names the rulings; P3-H1's script alone, another script, a
//   path and an integrity of two scripts, U1's script in only some responses or its own response under
//   P3-H1's path; the old stylesheet, its new hash with the old text or the other way round, another
//   hash, an edit left out or with one character more, or the old stylesheet in one page; the Agent page
//   without the reasons, with one, with a word changed, swapped, or with a reason for another call too,
//   fails. From here on runWith makes these changes by default (`page`, withPageStates), and P3-17's
//   messages name U1's script too where the old script is kept.
// PROOF-X-01 to -05 (U1-rulings-page-states.md, Addendum 2, X1 and X2; Addendum 3, X6; Addendum 4, Y1 and
//   Y2): the decide path. On Postgres the health check runs as the writer instead of the reader, sending what
//   it sent, and a session of its own, "reader check", runs as the reader beside it and sends only the
//   settings (X1, two "statements" entries of kinds made for them: "loop-role" and "beside-loop"; how many
//   run depends on timing, so the reader checks are compared as a loop's rounds are). The review app's
//   script changed a third time (X1, a third "pageScript" entry after U1's); the Agent page gives the six
//   refused proposes of the scenario their short reasons (X6, six "sentences" entries after U8's, each named
//   by the reason before it); the health answer has a field for the reader (Y1, a "sentences" entry). The
//   suite run leaves out page-decide.test.ts. The exact change passes and names the rulings; the health
//   check as the reader or another role or with a statement more, the reader check missing, as the writer,
//   with a statement more, where no health check runs or on another database, a health check the baseline
//   lacks; U1's script kept, another script, two scripts' path and integrity, X1's script in REF-4 only; the
//   Agent page without X6's reasons, with one changed, swapped, unescaped, left out or given to a refused
//   read; the health answer without the field, with it false or in another place, fails. From here on
//   runWith makes these changes by default (`decide`, withDecideStates), runWithSuite makes X1's sessions
//   (decideAsNow), and the earlier tests' messages name X1's script and X6's words where theirs are left out.
// PROOF-R-01 to -05 (R1-rulings-owner-decisions.md, R1 to R31, and the version commit of 0.4.0): no statement
//   changes on Postgres. The review app's script changed a fourth time (R1 and R2, a fourth "pageScript" entry
//   after X1's); its stylesheet a second time (R1, a second "pageStyle" entry after the page states', three
//   edits); the help's last line names MySQL as a preview on the build that ships (R8, a "sentences" entry on
//   plan R9's line); the build says 0.4.0 where B0 says 0.3.0, in five forms (RELEASE-0.4.0, five "sentences"
//   entries, each listing exactly the items of B0 that hold its form), and in what the release is built from
//   (REF-6, a "deps" entry, the kind made for it); close-unknown, close-outage and preview-notice are left out
//   of the suite run; X1's reader check beside a decision is now an approval's (Z2 after R2). The exact change
//   passes and names the rulings; X1's script kept, another script, two scripts' path and integrity, the new
//   script in REF-4 only; the page states' stylesheet kept, an edit left out or changed, one page without it;
//   0.3.0 kept anywhere, another version, the version said another way; the help without its MySQL line or
//   without "(preview)"; B0's deps, another Cargo.lock, another version, a crate or a feature more, fails. From
//   here on runWith makes these changes by default (`owner`, withOwnerDecisions; `version`, withVersion, last),
//   and the earlier tests' messages name R1 and R2's script and R1's stylesheet where theirs are left out.
// PROOF-A10-01 to -04 (R1-rulings-owner-decisions.md, Addenda 9 and 10, R32 to R45): no statement changes on
//   Postgres. The review app's script changed a fifth time (R36, a fifth "pageScript" entry after R1 and R2's);
//   its stylesheet a third time (R36, R38, R43, a third "pageStyle" entry after R1's, four edits that add rules
//   at its end); ruling R44 added a case to setup-pages.test.ts, a file of the baseline (an "addedCases" entry,
//   the kind made for it: the run has that case more, passed, by name); close-lock-held and inbox-order are
//   left out of the suite run. The exact change passes and names the rulings; R1 and R2's script kept, R36's in
//   REF-4 only or with the old integrity; R1's stylesheet kept, an edit left out or changed, one page without
//   it; the added case not run, failed, replaced by another, beside another test more, or a capture without
//   names, fails. From here on runWith makes these changes by default (`later`, withLaterDecisions) and
//   runWithSuite gives the suite R44's case (suiteMetaAsNow).
// PROOF-A11-01 to -03 (R1-rulings-owner-decisions.md, Addenda 11 and 12, R46 to R57): no statement changes on
//   Postgres. The review app's script changed a sixth time (R50 and R52, a sixth "pageScript" entry after R36's);
//   its stylesheet a fourth time (R53, R56, R57, a fourth "pageStyle" entry, six edits); the Database page's box
//   of the table of tables is a named region (R52, a "sentences" entry); R52 added a case each to app-script.test.ts
//   and setup-pages.test.ts (two "addedCases" entries, which PROOF-A10-04 checks with R44's). The exact change
//   passes and names the rulings; R36's script kept or the new one in REF-4 only; the third stylesheet kept, an edit
//   left out or changed, one page without it; the Database page without the region or without its tabindex,
//   fails. From here on runWith makes these changes by default (`last3`, withLastDecisions) and runWithSuite gives
//   the suite every added case.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SEPARATE_USER_LINES, SEPARATE_USER_PARAGRAPH } from '../conformance/test/helpers/separate-user.ts';
// @ts-ignore: JavaScript modules of the proof tool.
import { packScenarios, unpackScenarios } from './capture-scenarios.mjs';
// @ts-ignore: JavaScript modules of the proof tool.
import { unpackRecords } from './capture-records.mjs';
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
 * as `editTools` makes it (by default, as ruling C1 has it). `last` (the last pass of round P3):
 * `summary` edits each init item after the others (by default the line of ruling P3-F6 in init
 * --replace) and `script` edits the scenario's items (REF-4's and REF-7's) and REF-5's (by default
 * the new page script of ruling P3-H1 wherever a response of REF-4 or REF-5 names the script). `page`
 * (the page states, rulings U1 to U8 and V1 to V4) edits them after `script` (by default as the build
 * of this round serves them: the second new script, the new stylesheet and the pages' changed markup
 * and words, withPageStates). `decide` (the decide path, rulings X1, X6 and Y1) edits them after `page`
 * (by default as the build of those rulings serves them: the third new script, the Agent page's six
 * reasons and the health answer's field for the reader, withDecideStates). `owner` (the owner's decisions,
 * rulings R1, R2 and R8) edits them after `decide` (by default as the build that ships serves them: the
 * fourth new script, the stylesheet's second change and the help's line on MySQL, withOwnerDecisions), `later`
 * (Addenda 9 and 10 of those rulings, R36, R38 and R43) after `owner` (by default the fifth new script and the
 * stylesheet's third change, withLaterDecisions), `last3` (Addenda 11 and 12, R50 to R57) after `later` (by
 * default the sixth new script, the stylesheet's fourth change and the Database page's region, withLastDecisions),
 * and
 * `version` (the version commit, RELEASE-0.4.0) edits every item last, REF-9's too (by default 0.4.0 in each
 * of its five forms, withVersion).
 */
function runWith(
  editInit: (text: string, item: Item) => string,
  editConnect: (text: string, item: Item) => string = withNewWords,
  editTools: (text: string, item: Item) => string = withNewPropose,
  editSeal: (text: string, item: Item) => string = withSealColumn,
  editServe: (text: string, item: Item) => string = (text) => text,
  downgrade: (ref9: Ref9) => void = refusedBy030,
  editHelp: (baseline: string, withR9: (text: string) => string) => string = (text, withR9) => withMcpHelp(withR9(text)),
  editRoles: (text: string, item: Item) => string = withRoleResets,
  last: {
    summary?: (text: string, item: Item) => string;
    script?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    page?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    decide?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    owner?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    later?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    last3?: (scenario: Record<string, string>, ref5: Record<string, string>) => void;
    version?: (scenario: Record<string, string>, ref5: Record<string, string>, ref9: Record<string, string>) => void;
  } = {},
): string {
  const { summary = withSettingsBullet, script = withNewScript, page = withPageStates, decide = withDecideStates, owner = withOwnerDecisions, later = withLaterDecisions, last3 = withLastDecisions, version = withVersion } = last;
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const r9 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'refactor-expected.json'), 'utf8')).expected.find((e: { step: string }) => e.step === 'R9');
  // The help: R9's line (the plan) and, by default, the command mcp (ruling S1-10).
  scenarios.items[r9.item] = editHelp(scenarios.items[r9.item], (text) => once(text, r9.old, r9.new, r9.item));
  for (const item of INIT_ITEMS) {
    const items = item.case === 'REF-7' ? scenarios.items : upgrade['REF-9'].items;
    assert.equal(typeof items[item.item], 'string', `the baseline has no item ${item.item}`);
    // Ruling P3-C3 after P2-2's edits: init --replace prints the ALTER ROLE with no limit and the two
    // resets; then ruling P3-F6's line in its summary of the SQL.
    items[item.item] = summary(editRoles(editSeal(editInit(items[item.item], item), item), item), item);
  }
  // Ruling P3-H1: the page script's new path and integrity in REF-4's responses and REF-5's.
  script(scenarios.items, upgrade['REF-5'].items);
  // The page states (U1 to U8, V1 to V4): the script once more, the stylesheet, the pages' markup and words.
  page(scenarios.items, upgrade['REF-5'].items);
  // The decide path (X1, X6, Y1): the script a third time, the Agent page's reasons, the health answer's field.
  decide(scenarios.items, upgrade['REF-5'].items);
  // The owner's decisions (R1, R2, R8): the script a fourth time, the stylesheet a second time, the help's line on MySQL.
  owner(scenarios.items, upgrade['REF-5'].items);
  // Addenda 9 and 10 of the owner's decisions (R36, R38, R43): the script a fifth time, the stylesheet a third time.
  later(scenarios.items, upgrade['REF-5'].items);
  // Addenda 11 and 12 (R50, R52, R53, R56, R57): the script a sixth time, the stylesheet a fourth, the Database page's region.
  last3(scenarios.items, upgrade['REF-5'].items);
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
  // The version commit (RELEASE-0.4.0), last: every item that names the version says 0.4.0.
  version(scenarios.items, upgrade['REF-5'].items, upgrade['REF-9'].items);
  const work = mkdtempSync(join(tmpdir(), 'chopmark-test-proof-'));
  writeFileSync(join(work, 'scenarios.json.gz'), packScenarios(scenarios));
  writeFileSync(join(work, 'upgrade.json.gz'), packUpgrade(upgrade));
  return work;
}

/**
 * Runs the proof on a kept run, for `cases`; its exit status and what it printed (with `diffs`, that many
 * differences printed per case). What it prints goes to a file in the run, read afterwards: a pipe on macOS
 * loses what is still unwritten when the proof exits, and since the version commit (RELEASE-0.4.0) every
 * page of REF-4 is an expected item printed whole, so even a passing run prints hundreds of kilobytes.
 */
function prove(work: string, cases = 'REF-7,REF-9', diffs?: number): { code: number | null; out: string } {
  try {
    const args = [join(ROOT, 'tools', 'prove-refactor.mjs'), '--from', work, '--cases', cases, ...(diffs ? ['--diffs', String(diffs)] : [])];
    const file = join(work, 'printed.txt');
    const fd = openSync(file, 'w');
    try {
      const run = spawnSync(process.execPath, args, { cwd: ROOT, stdio: ['ignore', fd, fd], timeout: 120_000 });
      return { code: run.status, out: readFileSync(file, 'utf8') };
    } finally {
      closeSync(fd);
    }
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

/**
 * Ruling P3-C3 (Addendum 3 of the P3 rulings): init's ALTER ROLE of a role that exists restates that
 * the role has no connection limit and no end of validity, and two statements right after it reset the
 * role's settings, for all databases and for the session's database.
 */
const C3_ALTER_OLD = ' WITH LOGIN NOINHERIT PASSWORD ';
const C3_ALTER_NEW = " WITH LOGIN NOINHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD ";
const C3_RESETS = (role: string, database: string) => [`ALTER ROLE ${role} RESET ALL`, `ALTER ROLE ${role} IN DATABASE ${database} RESET ALL`];
const C3_EVENT = /^LOG: statement: ALTER ROLE ("(?:[^"]|"")+") WITH LOGIN NOINHERIT PASSWORD ([^\n]*)$/;

/** An init session's events as a build of ruling C3 sends them; `resets` makes the two resets of one role (by default both, in order). */
function withRoleResetEvents(who: string, events: string[], resets = (role: string, database: string) => C3_RESETS(role, database)): string[] {
  const db = /^init as .+? on (.+?)(?: over TLS)?$/.exec(who)?.[1];
  if (db === undefined) return events;
  return events.flatMap((e) => {
    const m = C3_EVENT.exec(e);
    if (!m) return [e];
    return [`LOG: statement: ALTER ROLE ${m[1]}${C3_ALTER_NEW}${m[2]}`, ...resets(m[1]!, `"${db.replaceAll('"', '""')}"`).map((s) => `LOG: statement: ${s}`)];
  });
}

/** REF-7's init --replace as it prints the SQL of ruling C3: each existing role's ALTER and resets, and four statements more. */
const C3_PRINTED = (role: string) => `  ALTER ROLE "${role}"${C3_ALTER_OLD}'(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)';\n`;
const C3_PRINTED_NEW = (role: string) =>
  `  ALTER ROLE "${role}"${C3_ALTER_NEW}'(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)';\n${C3_RESETS(`"${role}"`, '"app"').map((s) => `  ${s};\n`).join('')}`;
const C3_COUNT: [string, string] = ['  42 statements as app_owner on app.', '  46 statements as app_owner on app.'];
const C3_REPLACE_ITEM = 'REF-7 init --replace';

/** An init item with ruling P3-C3's printed SQL, in REF-7's init --replace only; `parts`: which of its three edits (all by default). */
function withRoleResets(text: string, item: Item, parts: ('count' | 'chopmark_reader' | 'chopmark_writer')[] = ['count', 'chopmark_reader', 'chopmark_writer']): string {
  if (item.item !== C3_REPLACE_ITEM) return text;
  let out = text;
  // After ruling P2-2's count: a test that leaves that count out leaves this one out too.
  if (parts.includes('count') && out.includes(C3_COUNT[0])) out = once(out, C3_COUNT[0], C3_COUNT[1], item.item);
  for (const role of ['chopmark_reader', 'chopmark_writer'] as const) if (parts.includes(role)) out = once(out, C3_PRINTED(role), C3_PRINTED_NEW(role), item.item);
  return out;
}

/**
 * Ruling P3-F6 with K4's words (Addendum 6 and 10 of the P3 rulings; Addendum 9, H2): init's summary of
 * its SQL says that it removes the roles' own settings and limits, as a line right after the one on the
 * existing roles' new passwords, wrapped as init prints it through a pipe (78 columns).
 */
const F6_SENTENCE = "remove the roles' own settings and limits (each setting, the connection limit, the date the password stops working): Chopmark's roles must have none";
const F6_PLACE = '  - give the existing roles new passwords: chopmark_reader (reads the tables\n    above) and chopmark_writer (previews and writes the changes you approve)\n';
const F6_LINES = ["  - remove the roles' own settings and limits (each setting, the connection", "    limit, the date the password stops working): Chopmark's roles must", '    have none'];

/** REF-7's init --replace with ruling P3-F6's line (or `lines`) right after `place`; other items as they are. */
function withSettingsBullet(text: string, item: Item, lines: string[] = F6_LINES, place = F6_PLACE): string {
  if (item.item !== C3_REPLACE_ITEM) return text;
  return once(text, place, `${place}${lines.join('\n')}\n`, item.item);
}

/**
 * Ruling P3-H1 (Addendum 9 of the P3 rulings): the review app's one script changed, so its path and its
 * integrity value, both made from the SHA-256 of its bytes (src/style.rs), change wherever a captured
 * response names them, and the script's own response is captured under its new path.
 */
type Script = { sha256: string; path: string; integrity: string };
const scriptOf = (sha256: string): Script => ({ sha256, path: `/app-${sha256.slice(0, 12)}.js`, integrity: `sha256-${Buffer.from(sha256, 'hex').toString('base64')}` });
const SCRIPT_OLD = scriptOf('e5e94589861dd0ae41bfbafdbabf236f3c0907e4cf2644c05dc532abe53baadb');
const SCRIPT_NEW = scriptOf('305dfb6a30f53d300d1a27e99677fd755be45a7ea86fb4978a90d9ca7623017c');

/**
 * `items` with the script `from` named as `to` (by default the old script as the new one), in order:
 * its path in every text and in an item's name, and its integrity value; `which` picks the items (all
 * by default) and `parts` what is replaced.
 */
function withScript(items: Record<string, string>, to: Script = SCRIPT_NEW, which: (name: string) => boolean = () => true, parts: { path?: boolean; integrity?: boolean } = { path: true, integrity: true }, from: Script = SCRIPT_OLD): void {
  const all = Object.entries(items);
  for (const [name] of all) delete items[name];
  for (const [name, text] of all) {
    if (!which(name)) {
      items[name] = text;
      continue;
    }
    let now = text;
    if (parts.path) now = now.split(from.path).join(to.path);
    if (parts.integrity) now = now.split(`integrity="${from.integrity}"`).join(`integrity="${to.integrity}"`);
    items[parts.path ? name.split(from.path).join(to.path) : name] = now;
  }
}

/** REF-4's items (of the scenario's) and REF-5's as a build of ruling P3-H1 serves them. */
function withNewScript(scenario: Record<string, string>, ref5: Record<string, string>): void {
  withScript(scenario, SCRIPT_NEW, (name) => name.startsWith('REF-4 '));
  withScript(ref5);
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
  let events: string[] = [];
  for (const e of session.events) {
    // Round P3's statements too (p3Event), as a build of that round sends them.
    events.push(p3Event(sealedStatements(e, options.seal)));
    if (e === P2_STATEMENTS.create) events.push(P2_STATEMENTS.alter);
  }
  // Ruling P3-C3: init's ALTER ROLE of a role that exists, and the two resets after it.
  if (session.who.startsWith('init as ')) events = withRoleResetEvents(session.who, events);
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
    loops: Object.fromEntries(Object.entries(c.loops).map(([k, rounds]) => [k, rounds.map((r) => p3Round(k.startsWith('recovery as ') ? withStatusQuery(sealedStatements(r)) : sealedStatements(r)))])),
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
 * them; P2-2 and P2-3 in the suite's and the scenario's clusters; round P3's statements there, and
 * cold-review's second preview of public.gen_in, P3-B4; the health check as the writer and the reader's
 * check beside it, X1, decideAsNow), then `tamper` changes the suite
 * (or the scenario's cluster, as file "capture-scenarios.mjs") the way a case says.
 */
function runWithSuite(tamper: (files: Record<string, Record<string, Cluster>>) => void = () => {}, meta: (meta: SuiteMeta) => void = suiteMetaAsNow): string {
  const work = runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, withUnsealedSentence);
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  oldRecordAsNow(suite.files);
  coldReviewAsNow(suite.files);
  for (const [file, clusters] of Object.entries(suite.files) as [string, Record<string, Cluster>][]) {
    for (const name of Object.keys(clusters)) clusters[name] = editedCluster(clusters[name]!, true, file);
  }
  const scenarios = unpackScenarios(readFileSync(join(work, 'scenarios.json.gz')));
  scenarios.cluster = editedCluster(scenarios.cluster);
  const files = { ...suite.files, 'capture-scenarios.mjs': { 'cluster-1': scenarios.cluster } } as Record<string, Record<string, Cluster>>;
  // Addendum 1, A3: every configuration the build writes says the installation is sealed.
  for (const clusters of Object.values(files)) for (const c of Object.values(clusters)) sealedConfigs(c);
  // Ruling X1 of the page states: the health check runs as the writer, and the reader's check beside it.
  decideAsNow(files);
  tamper(files);
  scenarios.cluster = files['capture-scenarios.mjs']!['cluster-1'];
  delete files['capture-scenarios.mjs'];
  // Ruling R44: the suite has the case it added to setup-pages.test.ts, and it passed (suiteMetaAsNow).
  meta(suite.meta);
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
  // The entries of the P2 rulings (round P3 adds its own after them; PROOF-P3-01 checks those).
  const statements = (list.statements ?? []).filter((e: { ruling: string }) => e.ruling.startsWith('P2-'));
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
  assert.deepEqual(list.changedFiles?.filter((f: { ruling: string }) => f.ruling.startsWith('P2-')).map((f: { ruling: string; file: string }) => [f.ruling, f.file]), [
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

// ---- round P3: Postgres 14 and 15 (P3-rulings-postgres-13-15.md, Addendum 1 and 2) -------------------
//
// The statements a build of round P3 sends otherwise, on purpose, wherever they run: the privileges
// review asks for each schema where everyone may create objects (A3); the columns a generated column
// reads, and what its expression uses, are read where Postgres 14 records them too (A2); init reads
// two more attributes of the roles that exist, in name order (P3-2). cold-review.test.ts makes two
// guesses in each of two cases (B4): the second guess on public.gen_in runs B0's preview once more.

/** A part a ruling puts inside one statement: right after `old`, in the one statement that starts with `start`. */
type Inside = { ruling: string; start: string; old: string; part: string; source: string };

/** Ruling P3-A3: the privileges review's part on schemas where everyone may create, after the part on large objects. */
const A3_INSIDE: Inside = {
  ruling: 'P3-A3',
  start: '\nWITH RECURSIVE me AS',
  old: 'HAVING pg_catalog.count(*) > 0\n',
  part:
    "UNION ALL\nSELECT 'public create', NULL, n.nspname::pg_catalog.text, pg_catalog.quote_ident(n.nspname), NULL, NULL, NULL\n  FROM pg_catalog.pg_namespace n\n WHERE EXISTS (SELECT 1 FROM pg_catalog.aclexplode(n.nspacl) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE')\n",
  source: 'src/engine/postgres/privileges.rs',
};

/** Ruling P3-A2: the code query's part for what a generated column's expression uses, as Postgres 14 records it. */
const A2_INSIDE: Inside = {
  ruling: 'P3-A2',
  start: '\nWITH RECURSIVE node(kind, obj, origin, via, depth, events) AS (',
  old: "        AND NOT (n.kind = 'when' AND d.refobjid = (SELECT tg.tgfoid FROM pg_catalog.pg_trigger tg WHERE tg.oid = n.obj))\n     UNION ALL\n",
  part: [
    "     -- Postgres 14 records what a generated column's expression uses on the column itself",
    "     -- (pg_class, with the column's number), as automatic dependencies, not on its pg_attrdef",
    "     -- row (ruling P3-A2). A column's own type is a normal dependency, and is not taken here.",
    "     SELECT CASE d.refclassid WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN 'call'",
    "                              WHEN 'pg_catalog.pg_operator'::pg_catalog.regclass THEN 'call operator' ELSE 'type' END,",
    "            d.refobjid, ''::pg_catalog.text",
    '       FROM pg_catalog.pg_attrdef ad',
    "       JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = ad.adrelid AND d.objsubid = ad.adnum",
    "      WHERE n.kind = 'generated' AND ad.oid = n.obj AND d.deptype = 'a'",
    "        AND d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass, 'pg_catalog.pg_type'::pg_catalog.regclass)",
    '     UNION ALL',
    '',
  ].join('\n'),
  source: 'src/engine/postgres/catalog.rs',
};

/** Rulings P3-A2 and P3-2: two statements whose whole text changes. */
const P3_STATEMENTS = {
  generatedOld: [
    'SELECT ga.attname, sa.attname',
    '               FROM pg_catalog.pg_attrdef d',
    "               JOIN pg_catalog.pg_attribute ga ON ga.attrelid = d.adrelid AND ga.attnum = d.adnum AND ga.attgenerated <> '' AND NOT ga.attisdropped",
    "               JOIN pg_catalog.pg_depend dp ON dp.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass AND dp.objid = d.oid",
    "                AND dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.refobjid = d.adrelid AND dp.refobjsubid > 0 AND dp.refobjsubid <> d.adnum",
    '               JOIN pg_catalog.pg_attribute sa ON sa.attrelid = d.adrelid AND sa.attnum = dp.refobjsubid AND NOT sa.attisdropped',
    '              WHERE d.adrelid = $1::pg_catalog.oid',
    '              ORDER BY ga.attnum, sa.attnum',
  ].join('\n'),
  generatedNew: [
    'SELECT ga.attname, sa.attname',
    '               FROM pg_catalog.pg_attribute ga',
    '               JOIN pg_catalog.pg_attribute sa ON sa.attrelid = ga.attrelid AND sa.attnum > 0 AND sa.attnum <> ga.attnum AND NOT sa.attisdropped',
    "              WHERE ga.attrelid = $1::pg_catalog.oid AND ga.attnum > 0 AND ga.attgenerated <> '' AND NOT ga.attisdropped",
    '                AND EXISTS (SELECT 1 FROM pg_catalog.pg_depend dp',
    "                             WHERE dp.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.refobjid = sa.attrelid AND dp.refobjsubid = sa.attnum",
    "                               AND ((dp.classid = 'pg_catalog.pg_attrdef'::pg_catalog.regclass",
    '                                     AND dp.objid IN (SELECT d.oid FROM pg_catalog.pg_attrdef d WHERE d.adrelid = ga.attrelid AND d.adnum = ga.attnum))',
    "                                 OR (dp.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND dp.objid = ga.attrelid AND dp.objsubid = ga.attnum)))",
    '              ORDER BY ga.attnum, sa.attnum',
  ].join('\n'),
  rolesOld: 'SELECT rolname, (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls) FROM pg_catalog.pg_roles WHERE rolname = $1 OR rolname = $2',
  rolesNew: 'SELECT rolname, (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls), rolsuper, rolreplication FROM pg_catalog.pg_roles WHERE rolname = $1 OR rolname = $2 ORDER BY 1',
};

/** Ruling P3-B4: the two cases of cold-review.test.ts that now make two guesses each. */
const COLD_CASES = [
  'cold review: a column read by a generated column in a key to a table not given is locked too, before anything runs',
  'cold review: a column read by a generated column that another table references with ON UPDATE CASCADE is locked too',
];

const sha256Of = (text: string) => createHash('sha256').update(text).digest('hex');

/**
 * Addendum 3 of the P3 rulings: the privileges review's part on schemas where everyone may create, as
 * P3-A3 put it in, gives one row per role that granted it, with the schema's owner and the database's
 * owner (C7); the part on the settings Chopmark's roles carry follows it (C3). Each is one edit of the
 * text the edits before it leave.
 */
const C7_OLD = "NULL, NULL, NULL\n  FROM pg_catalog.pg_namespace n\n WHERE EXISTS (SELECT 1 FROM pg_catalog.aclexplode(n.nspacl) x WHERE x.grantee = 0 AND x.privilege_type = 'CREATE')\n";
const C7_NEW = [
  'pg_catalog.pg_get_userbyid(n.nspowner)::pg_catalog.text,',
  '       pg_catalog.pg_get_userbyid(x.grantor)::pg_catalog.text,',
  '       (SELECT pg_catalog.pg_get_userbyid(d.datdba)::pg_catalog.text FROM pg_catalog.pg_database d WHERE d.oid = (SELECT db FROM me))',
  '  FROM pg_catalog.pg_namespace n',
  ' CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) x',
  " WHERE x.grantee = 0 AND x.privilege_type = 'CREATE'",
  '',
].join('\n');
const C3_PLACE = " WHERE x.grantee = 0 AND x.privilege_type = 'CREATE'\n";
const C3_PART = [
  'UNION ALL',
  "SELECT 'role setting', r.name, CASE WHEN s.setdatabase = 0 THEN NULL ELSE pg_catalog.current_database()::pg_catalog.text END, x.setting, NULL, NULL, NULL",
  '  FROM pg_catalog.pg_db_role_setting s',
  '  JOIN roles r ON r.oid = s.setrole',
  ' CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) AS x(setting)',
  ' WHERE s.setdatabase = ANY (ARRAY[0::pg_catalog.oid, (SELECT db FROM me)])',
  '',
].join('\n');
/** Rulings C7 and C3 made on a text that holds P3-A3's part (each place once). */
const withC7C3 = (text: string, what: string) => once(once(text, C7_OLD, C7_NEW, `${what} (P3-C7)`), C3_PLACE, C3_PLACE + C3_PART, `${what} (P3-C3)`);
/** P3-A3's part as a build of round P3 sends it now, after C7 and C3. */
const A3_SENT = withC7C3(A3_INSIDE.part, 'P3-A3');
/** The part an "inside" entry of Addendum 1 and 2 puts in, as a build of round P3 sends it now. */
const sentPart = (x: Inside) => (x === A3_INSIDE ? A3_SENT : x.part);

/** Ruling P3-C6: init asks whether the schema chopmark exists, whether it may use it, and who owns it. */
const C6_OLD = "SELECT (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = 'chopmark'), pg_catalog.to_regclass('chopmark.applied'), pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE')";
const C6_NEW = [
  "SELECT n.oid, CASE WHEN pg_catalog.has_schema_privilege(n.oid, 'USAGE') THEN pg_catalog.to_regclass('chopmark.applied') END,",
  "                pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE'), pg_catalog.has_schema_privilege(n.oid, 'USAGE'),",
  '                pg_catalog.pg_get_userbyid(n.nspowner)',
  "           FROM (VALUES (1)) AS one (x) LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = 'chopmark'",
].join('\n');

/** One event as a build of round P3 sends it: the three statements replaced, the parts put in (A3's as C7 and C3 leave it). */
function p3Event(e: string): string {
  let out = e;
  for (const [old, now] of [
    [P3_STATEMENTS.generatedOld, P3_STATEMENTS.generatedNew],
    [P3_STATEMENTS.rolesOld, P3_STATEMENTS.rolesNew],
    [C6_OLD, C6_NEW],
  ] as const) {
    const head = `LOG: execute <unnamed>: ${old}`;
    if (out === head || out.startsWith(`${head}\nDETAIL: `)) out = `LOG: execute <unnamed>: ${now}${out.slice(head.length)}`;
  }
  for (const x of [A3_INSIDE, A2_INSIDE]) if (out.startsWith(`LOG: execute <unnamed>: ${x.start}`)) out = once(out, x.old, x.old + sentPart(x), x.ruling);
  return out;
}

/** A loop round with round P3's statements, event by event. */
const p3Round = (round: string) => round.split(/\n(?=(?:LOG|ERROR|WARNING|NOTICE|INFO|FATAL|PANIC|DEBUG\d?): )/).map(p3Event).join('\n');

/** The previews of public.gen_in in cold-review.test.ts, with their clusters. */
function genInPreviews(files: Record<string, Record<string, Cluster>>): { cluster: Cluster; session: { who: string; events: string[] } }[] {
  return Object.values(files['cold-review.test.ts']!).flatMap((cluster) =>
    cluster.sessions.filter((x) => x.who === 'preview as chopmark_writer on app' && x.events.some((e) => e.includes(`DETAIL: parameters: $1 = '"public"."gen_in"'`))).map((session) => ({ cluster, session })),
  );
}

/** Ruling P3-B4: the capture as a build of round P3 leaves it: the second guess on public.gen_in runs B0's one preview of it again. */
function coldReviewAsNow(files: Record<string, Record<string, Cluster>>): void {
  const found = genInPreviews(files);
  assert.equal(found.length, 1, "B0's run of cold-review.test.ts previews public.gen_in once");
  found[0]!.cluster.sessions.push({ who: found[0]!.session.who, events: [...found[0]!.session.events] });
}

/** Every statement text the baseline's suite and scenario sent, as Postgres logged it. */
function baselineStatementTexts(): Set<string> {
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const texts = new Set<string>();
  const add = (e: string) => {
    for (const prefix of ['LOG: execute <unnamed>: ', 'LOG: statement: ']) {
      if (!e.startsWith(prefix)) continue;
      const params = e.indexOf('\nDETAIL: parameters: ');
      texts.add(e.slice(prefix.length, params < 0 ? e.length : params));
    }
  };
  for (const c of [...Object.values(suite.files).flatMap((cl) => Object.values(cl as Record<string, Cluster>)), scenarios.cluster as Cluster]) {
    for (const s of c.sessions) s.events.forEach(add);
    for (const rounds of Object.values(c.loops)) for (const r of rounds) r.split(/\n(?=(?:LOG|ERROR|WARNING|NOTICE|INFO|FATAL|PANIC|DEBUG\d?): )/).forEach(add);
  }
  return texts;
}

/** Files whose expectations a ruling changed (changedFiles): a tamper of a statement looks elsewhere. */
const CHANGED = ['marker-first.test.ts', 'once.test.ts', 'old-record.test.ts', 'cold-review.test.ts'];

/** The first session of `who` (a prefix), in a file not in CHANGED, that holds an event with `part` and has no twin in its cluster. */
function lonelySession(files: Record<string, Record<string, Cluster>>, who: string, part: string): { who: string; events: string[] } {
  for (const file of Object.keys(files).sort()) {
    if (CHANGED.includes(file)) continue;
    for (const c of Object.values(files[file]!)) {
      for (const s of c.sessions) {
        if (!s.who.startsWith(who) || !s.events.some((e) => e.includes(part))) continue;
        const text = s.events.join('\n');
        if (c.sessions.filter((x) => x.who === s.who && x.events.join('\n') === text).length === 1) return s;
      }
    }
  }
  throw new Error(`no lone ${who} session with ${JSON.stringify(part.slice(0, 60))}`);
}

/** Every event of every session and loop round, as `edit` makes it. */
function everyEvent(files: Record<string, Record<string, Cluster>>, edit: (event: string) => string): void {
  for (const clusters of Object.values(files)) {
    for (const c of Object.values(clusters)) {
      for (const s of c.sessions) s.events = s.events.map(edit);
      for (const k of Object.keys(c.loops)) c.loops[k] = c.loops[k]!.map((r) => r.split(/\n(?=(?:LOG|ERROR|WARNING|NOTICE|INFO|FATAL|PANIC|DEBUG\d?): )/).map(edit).join('\n'));
    }
  }
}

test('PROOF-P3-01: the list holds the statements of round P3 exactly; each names one statement of the baseline and one place in it, and the build sends what the source holds', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The entries of Addendum 1 and 2; PROOF-P3-08 checks those of Addendum 3, which follow them.
  const p3 = list.statements.filter((e: { ruling: string }) => ['P3-A3', 'P3-A2', 'P3-2'].includes(e.ruling));
  assert.deepEqual(
    p3.map((e: { ruling: string; kind: string }) => [e.ruling, e.kind]),
    [
      ['P3-A3', 'inside'],
      ['P3-A2', 'statement'],
      ['P3-A2', 'inside'],
      ['P3-2', 'statement'],
    ],
  );
  for (const e of p3) assert.ok(typeof e.name === 'string' && e.name.length > 20, `${e.ruling}: the entry has a name`);
  const texts = [...baselineStatementTexts()];
  for (const [e, x] of [
    [p3[0], A3_INSIDE],
    [p3[2], A2_INSIDE],
  ] as const) {
    assert.deepEqual([e.old, e.new], [x.old, x.old + x.part], `${x.ruling}: the place and the part put right after it`);
    const named = texts.filter((t) => t.startsWith(x.start));
    assert.equal(named.length, 1, `${x.ruling}: the baseline sends one such statement`);
    assert.equal(e.sha256, sha256Of(named[0]!), `${x.ruling}: the entry names that statement by the sha256 of its text`);
    assert.equal(named[0]!.split(x.old).length - 1, 1, `${x.ruling}: the place is in that statement exactly once`);
    assert.ok(!named[0]!.includes(x.part), `${x.ruling}: B0 sent the part already`);
    // P3-A3's part as rulings C7 and C3 leave it (PROOF-P3-08): what a build of round P3 sends.
    assert.ok(readFileSync(join(ROOT, x.source), 'utf8').includes(`${x.old.trimStart()}${sentPart(x)}`), `${x.ruling}: ${x.source} does not hold the place and the part as they are sent`);
  }
  for (const [e, old, now, source] of [
    [p3[1], P3_STATEMENTS.generatedOld, P3_STATEMENTS.generatedNew, 'src/engine/postgres/catalog.rs'],
    [p3[3], P3_STATEMENTS.rolesOld, P3_STATEMENTS.rolesNew, 'src/engine/postgres/init.rs'],
  ] as const) {
    assert.deepEqual([e.old, e.new, e.addParameter], [old, now, undefined], `${e.ruling}: ${e.name}`);
    assert.ok(texts.includes(old), `${e.ruling}: the baseline does not send ${JSON.stringify(old.slice(0, 40))}`);
    assert.ok(!texts.includes(now), `${e.ruling}: the baseline sends the new text already`);
    assert.ok(readFileSync(join(ROOT, source), 'utf8').includes(now), `${e.ruling}: ${source} does not hold the new text as it is sent`);
  }
  // Ruling P3-B4: cold-review.test.ts, its two cases, and the one session they run again.
  const changed = list.changedFiles.filter((f: { ruling: string }) => f.ruling.startsWith('P3-'));
  assert.deepEqual(changed.map((f: { ruling: string; file: string }) => [f.ruling, f.file]), [['P3-B4', 'cold-review.test.ts']]);
  assert.deepEqual(changed[0].cases, COLD_CASES);
  assert.deepEqual(Object.keys(changed[0].parts), ['again'], 'cold-review: the only part is the session run again');
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  const [preview] = genInPreviews(suite.files);
  assert.equal(genInPreviews(suite.files).length, 1);
  assert.deepEqual(changed[0].parts.again, { sessions: [{ who: preview!.session.who, sha256: sha256Of(preview!.session.events.join('\n')) }] });
});

test('PROOF-P3-02: the statements of round P3 wherever they run, and cold-review\'s second preview, pass REF-1, which names P3-2, P3-A2 and P3-A3, and says what P3-B4 changed', () => {
  const { code, out } = prove(runWithSuite(), 'REF-1');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-1\s+expected\b.*P3-2, P3-A2, P3-A3/m, out);
  for (const ruling of ['P3-A3', 'P3-A2', 'P3-2']) assert.match(out, new RegExp(`expected \\(ruling ${ruling}\\): the statements of ruling ${ruling}, as it intends`), out);
  assert.match(out, /not comparable: cold-review\.test\.ts: ruling P3-B4 changed 2 of its cases .*1 baseline session runs once more/, out);
});

test('PROOF-P3-03: one session that still sends a statement of round P3 as B0 sent it fails REF-1, which names the ruling', () => {
  for (const [ruling, who, now, old] of [
    ['P3-A3', 'serve check as ', A3_INSIDE.old + A3_SENT, A3_INSIDE.old],
    ['P3-A2', 'preview as ', A2_INSIDE.old + A2_INSIDE.part, A2_INSIDE.old],
    ['P3-A2', 'apply as ', P3_STATEMENTS.generatedNew, P3_STATEMENTS.generatedOld],
    ['P3-2', 'init as ', P3_STATEMENTS.rolesNew, P3_STATEMENTS.rolesOld],
  ] as const) {
    const { code, out } = prove(
      runWithSuite((files) => {
        const s = lonelySession(files, who, now);
        s.events = s.events.map((e) => e.replace(now, old));
      }),
      'REF-1',
    );
    assert.equal(code, 1, `${ruling} in a ${who}session: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${ruling}: ${out}`);
    assert.match(out, new RegExp(`the new statements of ruling ${ruling} \\(`), `${ruling}: ${out}`);
  }
});

test('PROOF-P3-04: a part or statement of round P3 with one character more, wherever it is sent, fails REF-1', () => {
  for (const [what, now, wrong] of [
    ['P3-A3, a space in the part', A3_SENT, A3_SENT.replace("SELECT 'public create', NULL,", "SELECT 'public create', NULL ,")],
    ['P3-A2, a dot in the part', A2_INSIDE.part, A2_INSIDE.part.replace('not taken here.', 'not taken here..')],
    ['P3-A2, a space in the statement', P3_STATEMENTS.generatedNew, P3_STATEMENTS.generatedNew.replace('ORDER BY ga.attnum', 'ORDER BY  ga.attnum')],
    ['P3-2, a space at the end', P3_STATEMENTS.rolesNew, `${P3_STATEMENTS.rolesNew} `],
  ] as const) {
    assert.equal(wrong.length, now.length + 1, what);
    const { code, out } = prove(runWithSuite((files) => everyEvent(files, (e) => e.split(now).join(wrong))), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
  }
});

test('PROOF-P3-05: a part of round P3 in another place of its statement, wherever it is sent, fails REF-1', () => {
  for (const [what, x, elsewhere] of [
    ['P3-A3, before the part on large objects', A3_INSIDE, "SELECT 'public large objects'"],
    ['P3-A2, before the first step (the checks)', A2_INSIDE, "  SELECT 'check', c.oid, 'check constraint '"],
  ] as const) {
    const part = sentPart(x);
    const moved = (e: string) => (e.includes(x.old + part) ? once(e.replace(x.old + part, x.old), elsewhere, `${part}${elsewhere}`, what) : e);
    const { code, out } = prove(runWithSuite((files) => everyEvent(files, moved)), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
  }
});

test('PROOF-P3-06: an extra statement beside the edited one fails REF-1: the part sent again as a statement of its own', () => {
  const { code, out } = prove(
    runWithSuite((files) => {
      const s = lonelySession(files, 'serve check as ', A3_SENT);
      const at = s.events.findIndex((e) => e.includes(A3_SENT));
      s.events.splice(at + 1, 0, `LOG: execute <unnamed>: ${A3_SENT.replace(/^UNION ALL\n/, '')}`);
    }),
    'REF-1',
  );
  assert.equal(code, 1, out);
  assert.match(out, /^REF-1\s+different\b/m, out);
});

test('PROOF-P3-07: cold-review\'s second guess is B0\'s preview of public.gen_in once more; without it, with a third, with a statement changed, or also in another file, REF-1 fails', () => {
  for (const [what, tamper] of [
    ['without the second preview, as B0 ran it', (files: Record<string, Record<string, Cluster>>) => {
      const [first] = genInPreviews(files);
      first!.cluster.sessions.splice(first!.cluster.sessions.indexOf(first!.session), 1);
    }],
    ['with a third preview', (files: Record<string, Record<string, Cluster>>) => {
      const [first] = genInPreviews(files);
      first!.cluster.sessions.push({ who: first!.session.who, events: [...first!.session.events] });
    }],
    ['with one statement of the second preview changed', (files: Record<string, Record<string, Cluster>>) => {
      const [, second] = genInPreviews(files);
      second!.session.events = second!.session.events.map((e) => e.replace(`$1 = '"public"."gen_in"'`, `$1 = '"public"."gen_out"'`));
    }],
    ['with the preview in another file too', (files: Record<string, Record<string, Cluster>>) => {
      const [first] = genInPreviews(files);
      Object.values(files['lost-answer.test.ts']!)[0]!.sessions.push({ who: first!.session.who, events: [...first!.session.events] });
    }],
  ] as const) {
    const { code, out } = prove(runWithSuite(tamper), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
  }
});

// ---- round P3, Addendum 3: rulings C3, C6 and C7 ----------------------------------------------------

/** Ruling P3-C3's existing-role entry, as the list must hold it. */
const C3_ROLE_ENTRY = {
  sessions: 'init as ',
  old: `LOG: statement: ALTER ROLE {role}${C3_ALTER_OLD}`,
  new: `LOG: statement: ALTER ROLE {role}${C3_ALTER_NEW}`,
  insert: ['LOG: statement: ALTER ROLE {role} RESET ALL', 'LOG: statement: ALTER ROLE {role} IN DATABASE {database} RESET ALL'],
};
const C3_REPLACE_ITEMS = [{ case: 'REF-7', item: C3_REPLACE_ITEM }];
/** One of the two resets, as an event. */
const RESET_EVENT = /^LOG: statement: ALTER ROLE "(?:[^"]|"")+" (?:IN DATABASE "(?:[^"]|"")+" )?RESET ALL$/;

test('PROOF-P3-08: the list holds the statements of rulings C3, C6 and C7 exactly, last; each "inside" entry names the text the entries before it leave, and the build sends what the source holds', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const p3 = list.statements.filter((e: { ruling: string }) => e.ruling.startsWith('P3-'));
  assert.deepEqual(
    p3.map((e: { ruling: string; kind: string }) => [e.ruling, e.kind]),
    [
      ['P3-A3', 'inside'],
      ['P3-A2', 'statement'],
      ['P3-A2', 'inside'],
      ['P3-2', 'statement'],
      ['P3-C6', 'statement'],
      ['P3-C7', 'inside'],
      ['P3-C3', 'inside'],
      ['P3-C3', 'existing-role'],
    ],
  );
  // The last of the list but for the decide path's, which follow them and change no statement's text (PROOF-X-01).
  const before = list.statements.filter((e: { ruling: string }) => e.ruling !== 'X1');
  assert.deepEqual(list.statements.slice(before.length).map((e: { ruling: string }) => e.ruling), ['X1', 'X1'], "only the decide path's entries follow round P3's");
  assert.deepEqual(before.slice(-p3.length), p3, "round P3's entries are the list's last, in this order");
  const [c6, c7, c3, role] = p3.slice(4);
  for (const e of [c6, c7, c3, role]) assert.ok(typeof e.name === 'string' && e.name.length > 20, `${e.ruling}: the entry has a name`);
  const texts = [...baselineStatementTexts()];
  const sources = (path: string) => readFileSync(join(ROOT, path), 'utf8');
  // P3-C6: one statement's whole text.
  assert.deepEqual([c6.old, c6.new, c6.addParameter], [C6_OLD, C6_NEW, undefined], c6.name);
  assert.ok(texts.includes(C6_OLD), 'P3-C6: the baseline sends the old question');
  assert.ok(!texts.includes(C6_NEW), 'P3-C6: the baseline sends the new question already');
  assert.ok(sources('src/engine/postgres/init.rs').includes(C6_NEW), 'P3-C6: src/engine/postgres/init.rs does not hold the question as it is sent');
  // P3-C7, then P3-C3, each on the text the entries before it leave (P3-A3's, then C7's).
  const named = texts.filter((t) => t.startsWith(A3_INSIDE.start));
  assert.equal(named.length, 1, 'the baseline sends one privileges review');
  const afterA3 = once(named[0]!, A3_INSIDE.old, A3_INSIDE.old + A3_INSIDE.part, 'P3-A3');
  assert.deepEqual([c7.old, c7.new], [C7_OLD, C7_NEW], c7.name);
  assert.equal(c7.sha256, sha256Of(afterA3), 'P3-C7 names the privileges review as P3-A3 leaves it');
  assert.equal(afterA3.split(C7_OLD).length - 1, 1, 'P3-C7: the old text is in it exactly once');
  const afterC7 = once(afterA3, C7_OLD, C7_NEW, 'P3-C7');
  assert.deepEqual([c3.old, c3.new], [C3_PLACE, C3_PLACE + C3_PART], c3.name);
  assert.equal(c3.sha256, sha256Of(afterC7), 'P3-C3 names the privileges review as P3-C7 leaves it');
  assert.equal(afterC7.split(C3_PLACE).length - 1, 1, 'P3-C3: the place is in it exactly once');
  assert.ok(!afterA3.includes("'role setting'"), 'P3-C3: the part was there already');
  assert.ok(sources(A3_INSIDE.source).includes(`${A3_INSIDE.old}${A3_SENT}@parameters\n`), `${A3_INSIDE.source} does not hold the parts of P3-A3, C7 and C3 as they are sent`);
  // P3-C3: init's ALTER ROLE of a role that exists, and the two resets.
  assert.deepEqual({ sessions: role.sessions, old: role.old, new: role.new, insert: role.insert }, C3_ROLE_ENTRY, role.name);
  assert.ok(texts.some((t) => C3_EVENT.test(`LOG: statement: ${t}`)), "P3-C3: the baseline's init sends no ALTER ROLE of a role that exists");
  assert.ok(!texts.some((t) => t.includes('CONNECTION LIMIT') || (t.startsWith('ALTER ROLE ') && t.includes(' RESET '))), 'P3-C3: the baseline sends the new words already');
  const init = sources('src/engine/postgres/init.rs');
  for (const held of ["(\"ALTER\", \"LOGIN NOINHERIT CONNECTION LIMIT -1 VALID UNTIL 'infinity'\")", 'format!("ALTER ROLE {name} RESET ALL")', 'format!("ALTER ROLE {name} IN DATABASE {} RESET ALL", quote_visible(database))']) {
    assert.ok(init.includes(held), `P3-C3: src/engine/postgres/init.rs does not hold ${held}`);
  }
  // REF-7: init --replace prints that SQL, and four statements more, after P2-2's count.
  const sentences = list.sentences.filter((e: { ruling: string }) => e.ruling === 'P3-C3');
  assert.deepEqual(
    sentences.map((e: { old: string; new: string; items: Item[] }) => [e.old, e.new, e.items]),
    [
      [C3_COUNT[0], C3_COUNT[1], C3_REPLACE_ITEMS],
      [C3_PRINTED('chopmark_reader'), C3_PRINTED_NEW('chopmark_reader'), C3_REPLACE_ITEMS],
      [C3_PRINTED('chopmark_writer'), C3_PRINTED_NEW('chopmark_writer'), C3_REPLACE_ITEMS],
    ],
  );
  const p22 = list.sentences.findIndex((e: { ruling: string; new: string }) => e.ruling === 'P2-2' && e.new === C3_COUNT[0]);
  assert.ok(p22 >= 0 && p22 < list.sentences.indexOf(sentences[0]), "P3-C3's count follows P2-2's, whose text it edits");
  for (const e of sentences) assert.ok(typeof e.name === 'string' && e.name.length > 20, 'P3-C3: a sentence has a name');
});

test('PROOF-P3-09: the statements of rulings C3, C6 and C7 wherever they run pass REF-1, and init --replace with their SQL passes REF-7; the lines name the rulings', () => {
  const { code, out } = prove(runWithSuite(), 'REF-1,REF-7');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-1\s+expected\b.*P3-C3, P3-C6, P3-C7/m, out);
  assert.match(out, /^REF-7\s+expected\b.*P3-C3/m, out);
  for (const ruling of ['P3-C3', 'P3-C6', 'P3-C7']) assert.match(out, new RegExp(`expected \\(ruling ${ruling}\\): the statements of ruling ${ruling}, as it intends`), out);
  // Ruling P3-F6 (the last pass of round P3) edits the same item: PROOF-P3-15.
  assert.match(out, /expected \(ruling P1-3, P2-2, P3-C3, P3-F6, RELEASE-0\.4\.0\): REF-7 init --replace, as ruling P1-3, P2-2, P3-C3, P3-F6, RELEASE-0\.4\.0 intends/, out);
});

test('PROOF-P3-10: one session that still sends a statement of rulings C3, C6 or C7 as the build before them did fails REF-1, which names the ruling', () => {
  for (const [ruling, who, held, tamper] of [
    ['P3-C6', 'init as ', C6_NEW, (e: string) => e.replace(C6_NEW, C6_OLD)],
    // Neither C7 nor C3: P3-A3's part as it was; C7 is named, the first edit that is missing.
    ['P3-C7', 'serve check as ', A3_SENT, (e: string) => e.replace(A3_SENT, A3_INSIDE.part)],
    ['P3-C3', 'preview as ', C3_PART, (e: string) => e.replace(C3_PLACE + C3_PART, C3_PLACE)],
    ['P3-C3', 'init as ', C3_ALTER_NEW, (e: string) => (RESET_EVENT.test(e) ? '' : e.replace(C3_ALTER_NEW, C3_ALTER_OLD))],
  ] as const) {
    const { code, out } = prove(
      runWithSuite((files) => {
        const s = lonelySession(files, who, held);
        s.events = s.events.map(tamper).filter((e) => e !== '');
      }),
      'REF-1',
    );
    assert.equal(code, 1, `${ruling} in a ${who}session: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${ruling}: ${out}`);
    assert.match(out, new RegExp(`the new statements of ruling ${ruling} \\(`), `${ruling}: ${out}`);
  }
});

/** The first init session, in a file of the ordinary list, that holds an event `event` picks. */
const initWith = (files: Record<string, Record<string, Cluster>>, event: (e: string) => boolean, who = 'init as ') => {
  for (const file of Object.keys(files).sort()) {
    if (CHANGED.includes(file)) continue;
    for (const c of Object.values(files[file]!)) for (const s of c.sessions) if (s.who.startsWith(who) && s.events.some(event)) return s;
  }
  throw new Error(`no ${who}session with such an event`);
};

test('PROOF-P3-11: init\'s ALTER ROLE of a role that exists and its two resets, each changed a little, fail REF-1', () => {
  const resetAt = (s: { events: string[] }) => s.events.findIndex((e) => RESET_EVENT.test(e));
  for (const [what, tamper] of [
    ['the two resets in the other order', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => RESET_EVENT.test(e));
      const at = resetAt(s);
      [s.events[at], s.events[at + 1]] = [s.events[at + 1]!, s.events[at]!];
    }],
    ['the reset for this database naming another database', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => e.includes(' IN DATABASE "copy" RESET ALL'), 'init as app_owner on copy');
      s.events = s.events.map((e) => e.replace(' IN DATABASE "copy" RESET ALL', ' IN DATABASE "app" RESET ALL'));
    }],
    ['a reset naming the other role', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => e === 'LOG: statement: ALTER ROLE "chopmark_reader" RESET ALL');
      s.events = s.events.map((e) => (e === 'LOG: statement: ALTER ROLE "chopmark_reader" RESET ALL' ? 'LOG: statement: ALTER ROLE "chopmark_writer" RESET ALL' : e));
    }],
    ['the reset for this database missing', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => RESET_EVENT.test(e));
      s.events.splice(resetAt(s) + 1, 1);
    }],
    ['the reset for all databases missing', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => RESET_EVENT.test(e));
      s.events.splice(resetAt(s), 1);
    }],
    ['the two resets after a role init made', (files: Record<string, Record<string, Cluster>>) => {
      const s = initWith(files, (e) => e.startsWith('LOG: statement: CREATE ROLE "chopmark_reader" '));
      const at = s.events.findIndex((e) => e.startsWith('LOG: statement: CREATE ROLE "chopmark_reader" '));
      s.events.splice(at + 1, 0, ...C3_RESETS('"chopmark_reader"', '"app"').map((x) => `LOG: statement: ${x}`));
    }],
    ['a connection limit and no end of validity', (files: Record<string, Record<string, Cluster>>) => {
      everyEvent(files, (e) => e.replace(C3_ALTER_NEW, ' WITH LOGIN NOINHERIT CONNECTION LIMIT -1 PASSWORD '));
    }],
    ['the new attributes on a role init made too', (files: Record<string, Record<string, Cluster>>) => {
      everyEvent(files, (e) => (e.startsWith('LOG: statement: CREATE ROLE ') ? e.replace(' NOBYPASSRLS PASSWORD ', " NOBYPASSRLS CONNECTION LIMIT -1 VALID UNTIL 'infinity' PASSWORD ") : e));
    }],
  ] as const) {
    const { code, out } = prove(runWithSuite(tamper), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
  }
});

test('PROOF-P3-12: the parts of rulings C7 and C3 with one character more, in another place, twice, or C3\'s without C7\'s, fail REF-1', () => {
  const withoutC3 = once(A3_SENT, C3_PART, '', 'P3-C3');
  for (const [what, wrong] of [
    ['P3-C7, a space more in its part', A3_SENT.replace('d.oid = (SELECT db FROM me))', 'd.oid = (SELECT db FROM me) )')],
    ['P3-C3, a space more in its part', A3_SENT.replace('(SELECT db FROM me)])', '(SELECT db FROM me)] )')],
    ["P3-C3's part before the part on schemas", `${C3_PART}${withoutC3}`],
    ["P3-C3's part twice", `${A3_SENT}${C3_PART}`],
    ["P3-C3's part, and P3-A3's part as it was before C7", `${A3_INSIDE.part}${C3_PART}`],
  ] as const) {
    assert.notEqual(wrong, A3_SENT, what);
    const { code, out } = prove(runWithSuite((files) => everyEvent(files, (e) => e.split(A3_SENT).join(wrong))), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
  }
});

test('PROOF-P3-13: init --replace without the SQL of ruling C3, with its old count, with the resets in another order or for another database, fails REF-7, which names P3-C3', () => {
  const swapped = (role: string) => {
    const [all, here] = C3_RESETS(`"${role}"`, '"app"');
    return C3_PRINTED_NEW(role).replace(`  ${all};\n  ${here};\n`, `  ${here};\n  ${all};\n`);
  };
  for (const [what, edit] of [
    ['without the ALTER and the resets of ruling C3', (text: string, item: Item) => withRoleResets(text, item, ['count'])],
    ['with the count P2-2 gives', (text: string, item: Item) => withRoleResets(text, item, ['chopmark_reader', 'chopmark_writer'])],
    ["the writer's resets in the other order", (text: string, item: Item) => (item.item === C3_REPLACE_ITEM ? withRoleResets(text, item).replace(C3_PRINTED_NEW('chopmark_writer'), swapped('chopmark_writer')) : text)],
    ['the reset for this database naming another', (text: string, item: Item) => (item.item === C3_REPLACE_ITEM ? withRoleResets(text, item).replace('"chopmark_reader" IN DATABASE "app"', '"chopmark_reader" IN DATABASE "copy"') : text)],
  ] as const) {
    const { code, out } = prove(runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, (text) => text, refusedBy030, undefined, edit), 'REF-7');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-7\s+different\b/m, `${what}: ${out}`);
    assert.match(out, /REF-7 init --replace.*P3-C3/, `${what}: ${out}`);
  }
});

// ---- round P3, the last pass: rulings F6 (with K4) and H1 -------------------------------------------

/** Runs the proof with the edits of every ruling as runWith makes them, but `last` for the last pass. */
const runLast = (last: Parameters<typeof runWith>[8]) => runWith((text, item) => withParagraph(text, item), withNewWords, withNewPropose, withSealColumn, withUnsealedSentence, refusedBy030, undefined, withRoleResets, last);
/** The baseline's items of REF-4 (of the scenario's) and of REF-5 that name `script` (its path or its integrity value). */
function itemsNaming(script: Script): { ref4: string[]; ref5: string[] } {
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const naming = (items: Record<string, string>) => Object.entries(items).filter(([k, t]) => `${k}\n${t}`.includes(script.path) || t.includes(script.integrity)).map(([k]) => k);
  return { ref4: naming(scenarios.items).filter((k) => k.startsWith('REF-4 ')), ref5: naming(upgrade['REF-5'].items) };
}

test('PROOF-P3-14: the list holds the two entries of the last pass exactly: P3-F6\'s line in init --replace, last of the sentences, and P3-H1\'s page script, each side named by the SHA-256 its path and integrity are made from', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // P3-F6: one "sentences" entry, after P3-C3's three, the last of the list.
  const f6 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'P3-F6');
  assert.equal(f6.length, 1, 'one entry of ruling P3-F6');
  // The last of those that edit init --replace (the page states' entries, PROOF-U-01, follow it on other items),
  // but for the version commit's, which edits init's first line (PROOF-R-01).
  assert.equal(list.sentences.filter((e: { ruling: string; items: Item[] }) => e.ruling !== 'RELEASE-0.4.0' && e.items.some((i) => i.item === C3_REPLACE_ITEM)).at(-1), f6[0], "P3-F6's entry is the last of the sentences of init --replace");
  const lastC3 = list.sentences.findLastIndex((e: { ruling: string }) => e.ruling === 'P3-C3');
  assert.ok(lastC3 >= 0 && lastC3 < list.sentences.indexOf(f6[0]), "P3-F6's entry follows P3-C3's, which edit the same item");
  assert.deepEqual([f6[0].old, f6[0].new, f6[0].items], [F6_PLACE, `${F6_PLACE}${F6_LINES.join('\n')}\n`, C3_REPLACE_ITEMS]);
  assert.ok(typeof f6[0].name === 'string' && f6[0].name.length > 20, 'P3-F6: the entry has a name');
  // The line is the source's sentence, with K4's words, at init's indents, no wider than prose wraps through a pipe.
  assert.equal(F6_LINES.map((l) => l.trim()).join(' '), `- ${F6_SENTENCE}`);
  assert.ok(F6_SENTENCE.includes('the date the password stops working') && !F6_SENTENCE.includes('end of validity'), "K4's words for VALID UNTIL");
  F6_LINES.forEach((line, i) => {
    assert.ok([...line].length <= 78, `wider than 78 columns: ${line}`);
    assert.ok(i === 0 ? line.startsWith('  - ') : line.startsWith('    ') && !line.startsWith('     '), `not at init's indent: ${JSON.stringify(line)}`);
  });
  assert.ok(readFileSync(join(ROOT, 'src', 'engine', 'postgres', 'init.rs'), 'utf8').includes(`0 => items.push("${F6_SENTENCE}".into())`), 'P3-F6: src/engine/postgres/init.rs does not say the line, for roles that exist, as the entry has it');
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  assert.equal(scenarios.items[C3_REPLACE_ITEM].split(F6_PLACE).length - 1, 1, "P3-F6: the line on the new passwords is in the baseline's init --replace exactly once");
  assert.ok(!scenarios.items[C3_REPLACE_ITEM].includes('settings and limits'), 'P3-F6: the baseline says the line already');
  // P3-H1: the first "pageScript" entry, the exact old and new script, for REF-4 and REF-5 (ruling U1 of
  // the page states adds a second after it, from this new script: PROOF-U-01).
  assert.deepEqual(list.pageScript?.slice(0, 1).map((e: { ruling: string; cases: string[]; old: Script; new: Script }) => [e.ruling, e.cases, e.old, e.new]), [['P3-H1', ['REF-4', 'REF-5'], SCRIPT_OLD, SCRIPT_NEW]]);
  assert.ok(typeof list.pageScript[0].name === 'string' && list.pageScript[0].name.length > 20, 'P3-H1: the entry has a name');
  // Each side's path and integrity are the ones src/style.rs makes from the SHA-256 of the script's bytes.
  const style = readFileSync(join(ROOT, 'src', 'style.rs'), 'utf8');
  for (const made of ['include_str!("../assets/app.js")', 'format!("sha256-{}", crate::util::base64_std(&crate::util::sha256(SCRIPT.as_bytes())))', 'format!("/app-{}.js", &crate::util::hex(&crate::util::sha256(SCRIPT.as_bytes()))[..12])']) {
    assert.ok(style.includes(made), `src/style.rs no longer holds ${made}`);
  }
  // The new side was the script in the source until the page states changed it once more: the entry after
  // it starts from it (and PROOF-U-01 checks the source is that entry's new side). The baseline names the
  // old one in REF-4 and REF-5 only, never the new one.
  assert.deepEqual(list.pageScript[1]?.old, SCRIPT_NEW, 'the entry after P3-H1 does not start from the script P3-H1 names as new');
  const named = itemsNaming(SCRIPT_OLD);
  assert.ok(named.ref4.includes(`REF-4 asset ${SCRIPT_OLD.path}`), "the baseline holds the script's own response under its old path");
  assert.ok(named.ref4.length > 100 && named.ref5.length > 0, `the baseline's REF-4 (${named.ref4.length}) and REF-5 (${named.ref5.length}) name the old script`);
  assert.deepEqual(itemsNaming(SCRIPT_NEW), { ref4: [], ref5: [] }, 'the baseline names the new script already');
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const others = [...Object.entries(scenarios.items).filter(([k]) => !k.startsWith('REF-4 ')), ...Object.entries(upgrade['REF-9'].items)] as [string, string][];
  assert.deepEqual(others.filter(([k, t]) => `${k}\n${t}`.includes(SCRIPT_OLD.path) || t.includes(SCRIPT_OLD.integrity)).map(([k]) => k), [], 'another case names the script, so the entry must list it');
  // The script's bytes are captured only as a digest the normaliser numbers: they are compared through the path and the integrity.
  assert.equal(scenarios.items[`REF-4 asset ${SCRIPT_OLD.path}`].split('\n\n').at(-1), 'sha256 <hex64-1>');
});

test('PROOF-P3-15: with the line of P3-F6 and the new script in every response that names it, REF-4, REF-5 and REF-7 pass; the lines name P3-H1 and P3-F6, and the script\'s finding counts the items', () => {
  const named = itemsNaming(SCRIPT_OLD);
  const { code, out } = prove(runLast({}), 'REF-4,REF-5,REF-7');
  assert.equal(code, 0, out);
  // With the page states and the decide path made too (runWith's default), whose rulings follow P3-H1's
  // (PROOF-U-02, PROOF-X-04).
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  assert.match(out, /^REF-7\s+expected \(plan R9, ruling P1-3, P2-2, P3-C3, P3-F6, R8, RELEASE-0\.4\.0, S1-10\)/m, out);
  assert.match(out, /expected \(ruling P1-3, P2-2, P3-C3, P3-F6, RELEASE-0\.4\.0\): REF-7 init --replace, as ruling P1-3, P2-2, P3-C3, P3-F6, RELEASE-0\.4\.0 intends/, out);
  const said = (c: string, n: number) => `expected (ruling P3-H1): the page script of ruling P3-H1, as it intends: ${JSON.parse(readFileSync(LIST, 'utf8')).pageScript[0].name}: ${SCRIPT_OLD.path} (integrity ${SCRIPT_OLD.integrity}) is ${SCRIPT_NEW.path} (integrity ${SCRIPT_NEW.integrity}) in each of the ${n} items of ${c} that name it`;
  assert.ok(out.includes(`[REF-4] ${said('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_OLD.path} is REF-4 asset ${SCRIPT_NEW.path})`), out);
  assert.ok(out.includes(`[REF-5] ${said('REF-5', named.ref5.length)}\n`), out);
});

test('PROOF-P3-16: init --replace without the line of P3-F6, with one character more, with the words before K4, unwrapped, in another place, twice, or also where init made the roles, fails REF-7', () => {
  const take = '  - take back what the roles were granted before, then grant them what they\n    need on the tables above\n';
  const passwords = "  Chopmark makes the roles' passwords; a placeholder stands where each goes.\n";
  for (const [what, summary, names] of [
    ['without the line', (text: string) => text, true],
    ['with a full stop more', (text: string, item: Item) => withSettingsBullet(text, item, [...F6_LINES.slice(0, 2), '    have none.']), false],
    ['with the words of the build before K4 ("the end of validity")', (text: string, item: Item) => withSettingsBullet(text, item, ["  - remove the roles' own settings and limits (each setting, the connection", "    limit, the end of validity): Chopmark's roles must have none"]), false],
    ['on one line, not wrapped', (text: string, item: Item) => withSettingsBullet(text, item, [`  - ${F6_SENTENCE}`]), false],
    ['after the line on what is taken back', (text: string, item: Item) => withSettingsBullet(text, item, F6_LINES, take), false],
    ['before the line on the new passwords', (text: string, item: Item) => (item.item === C3_REPLACE_ITEM ? once(text, F6_PLACE, `${F6_LINES.join('\n')}\n${F6_PLACE}`, item.item) : text), false],
    ['twice', (text: string, item: Item) => withSettingsBullet(withSettingsBullet(text, item), item, F6_LINES, `${F6_PLACE}${F6_LINES.join('\n')}\n`), false],
    ['also in the first init, which made the roles', (text: string, item: Item) => (item.item === C3_REPLACE_ITEM ? withSettingsBullet(text, item) : item.item === INIT_ITEMS[0]!.item ? once(text, passwords, `${F6_LINES.join('\n')}\n${passwords}`, item.item) : text), false],
  ] as const) {
    const { code, out } = prove(runLast({ summary }), 'REF-7');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-7\s+different\b/m, `${what}: ${out}`);
    if (names) assert.match(out, /REF-7 init --replace is not the baseline with .*the new words of ruling P3-F6/, `${what}: ${out}`);
  }
});

test('PROOF-P3-17: the old script anywhere, another script, the new path with the old integrity or the other way round, the new script only in some responses, or the old script\'s response kept beside the new one, fails REF-4 or REF-5', () => {
  const other = scriptOf(createHash('sha256').update('another script').digest('hex'));
  const ownOld = `REF-4 asset ${SCRIPT_OLD.path}`;
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  // runLast makes the page states after `script` (ruling U1's script from P3-H1's new one) and the decide
  // path after them (ruling X1's from U1's), then the owner's decisions (ruling R1, R2's from X1's), so where
  // the old script is kept, all four entries are missing, and the two after them (R36; R50, R52).
  const bothMissing = 'the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing';
  for (const [what, script, fails, said] of [
    ['the old script everywhere (the build before H1)', () => {}, ['REF-4', 'REF-5'], bothMissing],
    ['another script, its path and integrity made from its own hash', (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, other, ref4), withScript(r5, other)), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1'],
    ['the new path with the old integrity', (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_NEW, ref4, { path: true }), withScript(r5, SCRIPT_NEW, () => true, { path: true })), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1'],
    ['the new integrity with the old path', (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_NEW, ref4, { integrity: true }), withScript(r5, SCRIPT_NEW, () => true, { integrity: true })), ['REF-4', 'REF-5'], 'is not the baseline with the new words of ruling RELEASE-0.4.0 and the page script of ruling P3-H1'],
    ['the new script in REF-4 only, the old one in REF-5', (s: Record<string, string>) => withScript(s, SCRIPT_NEW, ref4), ['REF-5'], bothMissing],
    ['the old script kept in one page (the Inbox)', (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_NEW, (k) => ref4(k) && k !== 'REF-4 page Inbox'), withScript(r5)), ['REF-4'], `REF-4 page Inbox: ${bothMissing}`],
    ['the new path only in the header that names the script, not in the page', (s: Record<string, string>, r5: Record<string, string>) => {
      withNewScript(s, r5);
      s['REF-4 page Inbox'] = s['REF-4 page Inbox']!.replace(`<script src="${SCRIPT_NEW.path}"`, `<script src="${SCRIPT_OLD.path}"`);
    }, ['REF-4'], 'REF-4 page Inbox is not the baseline with the new words of ruling RELEASE-0.4.0 and the page script of ruling P3-H1'],
    ["the script's own response still under its old path", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_NEW, (k) => ref4(k) && k !== ownOld), withScript(r5)), ['REF-4'], `REF-4 asset ${SCRIPT_R50.path}: ${bothMissing} (the candidate holds it as ${ownOld})`],
    ["the old script's response beside the new one", (s: Record<string, string>, r5: Record<string, string>) => {
      const kept = s[ownOld]!;
      withNewScript(s, r5);
      s[ownOld] = kept;
    }, ['REF-4'], `${ownOld}: only in the candidate`],
  ] as const) {
    const { code, out } = prove(runLast({ script }), 'REF-4,REF-5');
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of fails) assert.match(out, new RegExp(`^${c}\\s+different\\b`, 'm'), `${what}: ${out}`);
    if (said) assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

// ---- the page states: rulings U1 to U8 and V1 to V4 (U1-rulings-page-states.md) ----------------------

/** The review app's script as the build of the page states serves it: its second change in this release (ruling U1). */
const SCRIPT_U1 = scriptOf('55bd057ea899b7224f6e59f6538cef74026bfe1e87e943d76d361f19c76ecbb0');
/** The stylesheet, each side named by the SHA-256 of its text, with the hash the build makes from it (src/style.rs). */
type Style = { sha256: string; hash: string };
const styleOf = (sha256: string): Style => ({ sha256, hash: `sha256-${Buffer.from(sha256, 'hex').toString('base64')}` });
const STYLE_OLD = styleOf('d048a43a0eb81cf0340f46a25a1a2ed5a781bfa256a0629da94f828d0b90c1a4');
const STYLE_NEW = styleOf('2ed7bbb9dae059e26cafc84103632caad285aafe927d71ab4eeb84beb9eaf186');
/** The stylesheet's four edits, in the order the list makes them, each with its ruling. */
const STYLE_EDITS = [
  {
    ruling: 'U1',
    old: '.sysbar{flex:none;display:flex;align-items:center;gap:var(--s-8);height:var(--h-40);padding:0 var(--s-16);',
    new: '.sysbar{flex:none;display:flex;align-items:center;gap:var(--s-8);min-height:var(--h-40);padding:var(--s-4) var(--s-16);',
  },
  { ruling: 'U4', old: 'line-height:var(--lh-20);min-height:var(--h-24);min-width:0}\n.fact-v.chips', new: 'line-height:var(--lh-20);min-height:var(--h-24);min-width:0;overflow-wrap:anywhere}\n.fact-v.chips' },
  { ruling: 'U8', old: '.feed-row{display:grid;grid-template-columns:60px 72px minmax(0,1fr);', new: '.feed-row{display:grid;grid-template-columns:60px minmax(96px,max-content) minmax(0,1fr);' },
  {
    ruling: 'U7',
    old: '.colnote{display:none}\n',
    new: '.colnote{display:none}\n.colnote[data-auto]{display:grid;grid-template-columns:var(--icon) minmax(0,1fr);gap:var(--s-8);align-items:start;margin:0 0 var(--s-8);color:var(--text-2);font-size:var(--fs-12);line-height:var(--lh-16)}\n.colnote[data-auto]>svg{color:var(--text-3)}\n',
  },
];
/** Ruling U8: on the Agent page, the two refused calls of the scenario whose reason Chopmark knows say it. */
const AGENT_ITEM = 'REF-4 page Agent';
const refusedRow = (tool: string, why: string) => `<span class="tool">${tool}</span>⏎\n<span class="x">⏎\n<span class="ref">Refused</span> <span class="dim">· ${why}</span>⏎\n`;
const WHY_NOT_SAID = 'the agent’s answer said why';
const U8_ROWS: [string, string][] = [
  ['propose_undo', 'only an applied change can be undone'],
  ['status', 'no change has that id'],
];

/** The baseline's stylesheet: the text of every page's `<style>` element (they are all one). */
function baselineStyle(): string {
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const text = /<style>([\s\S]*?)<\/style>/.exec(scenarios.items['REF-4 page Inbox'])![1]!;
  assert.equal(sha256Of(text), STYLE_OLD.sha256, "the baseline's stylesheet is not the one the tests name as old");
  return text;
}
/** The stylesheet's text with `edits` made in order, each exactly once. */
const styleWith = (text: string, edits = STYLE_EDITS) => edits.reduce((t, e) => once(t, e.old, e.new, `the stylesheet (ruling ${e.ruling})`), text);

/**
 * `items` (those `which` keeps) with the stylesheet's text in each page made as `edits` make it and the
 * Content-Security-Policy's hash made from that text (or `hash`); `parts` says which of the two change.
 */
function withStyle(items: Record<string, string>, which: (name: string) => boolean = () => true, parts: { text?: boolean; hash?: boolean } = { text: true, hash: true }, edits = STYLE_EDITS, hash?: string): void {
  const before = baselineStyle();
  const after = styleWith(before, edits);
  const to = hash ?? styleOf(sha256Of(after)).hash;
  for (const [name, text] of Object.entries(items)) {
    if (!which(name)) continue;
    let now = text;
    if (parts.text) now = now.split(`<style>${before}</style>`).join(`<style>${after}</style>`);
    if (parts.hash) now = now.split(`style-src '${STYLE_OLD.hash}'`).join(`style-src '${to}'`);
    items[name] = now;
  }
}

/** The Agent page with ruling U8's reasons (or `rows`) said instead of "the agent's answer said why". */
function withReasons(items: Record<string, string>, rows: [string, string][] = U8_ROWS): void {
  for (const [tool, why] of rows) items[AGENT_ITEM] = once(items[AGENT_ITEM]!, refusedRow(tool, WHY_NOT_SAID), refusedRow(tool, why), AGENT_ITEM);
}

/**
 * REF-4's items and REF-5's as the build of the page states serves them, after P3-H1's script: the
 * script once more (U1, from P3-H1's new one), the new stylesheet in every page and header, and the
 * Agent page's two reasons (U8). `parts` leaves one out.
 */
function withPageStates(scenario: Record<string, string>, ref5: Record<string, string>, parts: { script?: boolean; style?: boolean; reasons?: boolean } = { script: true, style: true, reasons: true }): void {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  if (parts.script) {
    withScript(scenario, SCRIPT_U1, ref4, { path: true, integrity: true }, SCRIPT_NEW);
    withScript(ref5, SCRIPT_U1, () => true, { path: true, integrity: true }, SCRIPT_NEW);
  }
  if (parts.style) {
    withStyle(scenario, ref4);
    withStyle(ref5);
  }
  if (parts.reasons) withReasons(scenario);
}

/**
 * Runs the proof's REF-4 and REF-5 with every earlier ruling as a build makes it, `page` for the page states,
 * and `decide` for the decide path after them (by default as its build serves it, withDecideStates).
 */
const runPage = (page: (scenario: Record<string, string>, ref5: Record<string, string>) => void, decide?: (scenario: Record<string, string>, ref5: Record<string, string>) => void) =>
  prove(runLast({ page, ...(decide ? { decide } : {}) }), 'REF-4,REF-5');

test('PROOF-U-01: the list holds the page states exactly: U1\'s script after P3-H1\'s, the stylesheet\'s exact old and new text and hash, U8\'s two reasons, and page-states.test.ts left out', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The script: a second entry after P3-H1's, whose old side is the script P3-H1 names as new.
  assert.deepEqual(list.pageScript.slice(0, 2).map((e: { ruling: string; cases: string[]; old: Script; new: Script }) => [e.ruling, e.cases, e.old, e.new]), [
    ['P3-H1', ['REF-4', 'REF-5'], SCRIPT_OLD, SCRIPT_NEW],
    ['U1', ['REF-4', 'REF-5'], SCRIPT_NEW, SCRIPT_U1],
  ]);
  assert.ok(typeof list.pageScript[1].name === 'string' && list.pageScript[1].name.length > 20, 'U1: the entry has a name');
  // U1's new side was the script in the source until the decide path changed it once more: the entry after
  // it starts from it (and PROOF-X-01 checks the source is that entry's new side).
  assert.deepEqual(list.pageScript[2]?.old, SCRIPT_U1, 'the entry after U1 does not start from the script U1 names as new');
  assert.deepEqual(itemsNaming(SCRIPT_U1), { ref4: [], ref5: [] }, "the baseline names U1's script already");
  // The stylesheet: one entry of the page states, the first, each side by the SHA-256 of its text and the hash
  // made from it (the owner's decisions add a second after it, from this new text: PROOF-R-01).
  assert.equal(list.pageStyle?.filter((e: { ruling: string }) => e.ruling === 'U1, U4, U7, U8').length, 1, 'one "pageStyle" entry of the page states');
  const style = list.pageStyle[0];
  assert.deepEqual([style.ruling, style.cases, style.old, style.new], ['U1, U4, U7, U8', ['REF-4', 'REF-5'], STYLE_OLD, STYLE_NEW]);
  assert.ok(typeof style.name === 'string' && style.name.length > 20, 'the stylesheet: the entry has a name');
  assert.deepEqual(style.edits.map((e: { ruling: string; old: string; new: string }) => ({ ruling: e.ruling, old: e.old, new: e.new })), STYLE_EDITS);
  for (const e of style.edits) assert.ok(typeof e.name === 'string' && e.name.length > 20, `the stylesheet's edit of ruling ${e.ruling} has a name`);
  assert.deepEqual([...new Set(STYLE_EDITS.map((e) => e.ruling))].sort().join(', '), style.ruling, "the entry's rulings are its edits' rulings");
  // The old side is every page's stylesheet in the baseline, and the header names its hash in every REF-4 response.
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const ref4 = Object.entries(scenarios.items).filter(([k]) => k.startsWith('REF-4 ')) as [string, string][];
  const ref5 = Object.entries(upgrade['REF-5'].items) as [string, string][];
  const styles = [...ref4, ...ref5].flatMap(([, t]) => [...t.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => sha256Of(m[1]!)));
  assert.ok(styles.length > 50 && styles.every((h) => h === STYLE_OLD.sha256), `every page of REF-4 and REF-5 holds the old stylesheet (${styles.length})`);
  assert.ok(ref4.every(([, t]) => t.split(`style-src '${STYLE_OLD.hash}'`).length === 2), "every REF-4 response's header names the old stylesheet's hash once");
  assert.ok(ref5.every(([, t]) => !t.includes('style-src')), "REF-5 captures no header");
  const others = [...Object.entries(scenarios.items).filter(([k]) => !k.startsWith('REF-4 ')), ...Object.entries(upgrade['REF-9'].items)] as [string, string][];
  assert.deepEqual(others.filter(([, t]) => t.includes('<style>') || t.includes('style-src')).map(([k]) => k), [], 'another case holds the stylesheet, so the entry must list it');
  // The edits, each once where the edits before it leave, make exactly the text with the new SHA-256, which was
  // the source's stylesheet until the owner's decisions changed it: the entry after it starts from it (and
  // PROOF-R-01 checks that its edits make assets/app.css).
  const made = styleWith(baselineStyle());
  assert.equal(sha256Of(made), STYLE_NEW.sha256);
  assert.deepEqual(list.pageStyle[1]?.old, STYLE_NEW, 'the entry after the page states\' does not start from the stylesheet they name as new');
  const source = readFileSync(join(ROOT, 'src', 'style.rs'), 'utf8');
  for (const said of ['pub const CSS: &str = include_str!("../assets/app.css");', 'crate::util::base64_std(&crate::util::sha256(CSS.as_bytes()))']) assert.ok(source.includes(said), `src/style.rs no longer holds ${said}`);
  assert.ok(readFileSync(join(ROOT, 'src', 'web.rs'), 'utf8').includes("style-src 'sha256-{}'"), "src/web.rs no longer names the stylesheet's hash so");
  assert.ok(readFileSync(join(ROOT, 'src', 'app.rs'), 'utf8').includes('<style>{}</style>'), 'src/app.rs no longer puts the stylesheet inline');
  // U8: two "sentences" entries, together, for the Agent page; each reason is the source's (X6's and Y1's
  // entries follow them: PROOF-X-01).
  const u8 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'U8');
  const u8At = list.sentences.indexOf(u8[0]);
  assert.deepEqual(list.sentences.slice(u8At, u8At + 2), u8, "U8's entries stand together");
  assert.ok(list.sentences.slice(0, u8At).every((e: { ruling: string }) => !['X6', 'Y1'].includes(e.ruling)), "U8's entries come before those of the decide path");
  assert.deepEqual(u8.map((e: { old: string; new: string; items: Item[] }) => [e.old, e.new, e.items]), U8_ROWS.map(([tool, why]) => [refusedRow(tool, WHY_NOT_SAID), refusedRow(tool, why), [{ case: 'REF-4', item: AGENT_ITEM }]]));
  for (const e of u8) assert.ok(typeof e.name === 'string' && e.name.length > 20, 'U8: the entry has a name');
  for (const [tool] of U8_ROWS) assert.equal(scenarios.items[AGENT_ITEM].split(refusedRow(tool, WHY_NOT_SAID)).length - 1, 1, `the baseline's Agent page holds the refused ${tool} once`);
  const agent = readFileSync(join(ROOT, 'src', 'agent.rs'), 'utf8');
  for (const [, why] of U8_ROWS) assert.ok(agent.includes(`"${why}")`), `src/agent.rs does not say ${JSON.stringify(why)}`);
  // page-states.test.ts, written for these rulings, is left out of the proof's suite run, under U1; its MySQL twin is not of the Postgres suite.
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8'))![1]!;
  assert.ok(block.includes("{ file: 'page-states.test.ts', ruling: 'U1' }"), 'AFTER_BASELINE does not leave out page-states.test.ts under ruling U1');
  assert.ok(existsSync(join(ROOT, 'conformance', 'test', 'page-states.test.ts')));
});

test('PROOF-U-02: with the page states as the build serves them, REF-4 and REF-5 pass; the lines name U1, U4, U7 and U8, and each finding counts its items', () => {
  const { code, out } = runPage(withPageStates);
  assert.equal(code, 0, out);
  // With the decide path made after the page states (runWith's default; PROOF-X-04).
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const script = (c: string, n: number) => `expected (ruling U1): the page script of ruling U1, as it intends: ${list.pageScript[1].name}: ${SCRIPT_NEW.path} (integrity ${SCRIPT_NEW.integrity}) is ${SCRIPT_U1.path} (integrity ${SCRIPT_U1.integrity}) in each of the ${n} items of ${c} that name it`;
  const style = (c: string, n: number) => `expected (ruling U1, U4, U7, U8): the stylesheet of ruling U1, U4, U7, U8, as it intends: ${list.pageStyle[0].name}: the stylesheet ${STYLE_OLD.hash} is ${STYLE_NEW.hash}, its text changed by 4 edits (ruling U1, ruling U4, ruling U8, ruling U7), in each of the ${n} items of ${c} that hold it`;
  const named = itemsNaming(SCRIPT_OLD);
  assert.ok(out.includes(`[REF-4] ${script('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_NEW.path} is REF-4 asset ${SCRIPT_U1.path})`), out);
  assert.ok(out.includes(`[REF-5] ${script('REF-5', named.ref5.length)}\n`), out);
  assert.ok(out.includes(`[REF-4] ${style('REF-4', named.ref4.length)}\n`), out);
  assert.ok(out.includes(`[REF-5] ${style('REF-5', named.ref5.length)}\n`), out);
  // The Agent page carries ruling X6's reasons too, which follow U8's (PROOF-X-04).
  assert.ok(out.includes(`[REF-4] expected (ruling U8, X6, RELEASE-0.4.0): ${AGENT_ITEM}, as ruling U8, X6, RELEASE-0.4.0 intends`), out);
});

test('PROOF-U-03: P3-H1\'s script alone, another script, U1\'s path with P3-H1\'s integrity or the other way round, U1\'s script only in some responses, or its own response under P3-H1\'s path, fails REF-4 or REF-5', () => {
  const other = scriptOf(createHash('sha256').update('another script').digest('hex'));
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const all = () => true;
  const rest = (s: Record<string, string>, r5: Record<string, string>) => withPageStates(s, r5, { style: true, reasons: true });
  const ownP3 = `REF-4 asset ${SCRIPT_NEW.path}`;
  // The decide path is made after the page states (runWith's default): ruling X1's script from U1's, so where
  // U1's script is missing, X1's is too, and so are the owner's decisions' after it (R1, R2, then R36).
  const U1_X1_MISSING = 'the page script of ruling U1 and the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing';
  for (const [what, page, fails, said] of [
    ["P3-H1's script everywhere (the build before the page states)", rest, ['REF-4', 'REF-5'], U1_X1_MISSING],
    ['another script, its path and integrity made from its own hash', (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, other, ref4, { path: true, integrity: true }, SCRIPT_NEW), withScript(r5, other, all, { path: true, integrity: true }, SCRIPT_NEW), rest(s, r5)), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1'],
    ["U1's path with P3-H1's integrity", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_U1, ref4, { path: true }, SCRIPT_NEW), withScript(r5, SCRIPT_U1, all, { path: true }, SCRIPT_NEW), rest(s, r5)), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1'],
    ["U1's integrity with P3-H1's path", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_U1, ref4, { integrity: true }, SCRIPT_NEW), withScript(r5, SCRIPT_U1, all, { integrity: true }, SCRIPT_NEW), rest(s, r5)), ['REF-4', 'REF-5'], 'is not the baseline with the new words of ruling RELEASE-0.4.0 and the page script of ruling P3-H1 and the page script of ruling U1'],
    ["U1's script in REF-4 only, P3-H1's in REF-5", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_U1, ref4, { path: true, integrity: true }, SCRIPT_NEW), rest(s, r5)), ['REF-5'], `page: pending, then approved: ${U1_X1_MISSING}`],
    ["P3-H1's script kept in one page (History)", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_U1, (k) => ref4(k) && k !== 'REF-4 page History', { path: true, integrity: true }, SCRIPT_NEW), withScript(r5, SCRIPT_U1, all, { path: true, integrity: true }, SCRIPT_NEW), rest(s, r5)), ['REF-4'], `REF-4 page History: ${U1_X1_MISSING}`],
    ["the script's own response still under P3-H1's path", (s: Record<string, string>, r5: Record<string, string>) => (withScript(s, SCRIPT_U1, (k) => ref4(k) && k !== ownP3, { path: true, integrity: true }, SCRIPT_NEW), withScript(r5, SCRIPT_U1, all, { path: true, integrity: true }, SCRIPT_NEW), rest(s, r5)), ['REF-4'], `REF-4 asset ${SCRIPT_R50.path}: ${U1_X1_MISSING} (the candidate holds it as ${ownP3})`],
    ["P3-H1's script's own response beside U1's", (s: Record<string, string>, r5: Record<string, string>) => {
      const kept = s[ownP3]!;
      withPageStates(s, r5);
      s[ownP3] = kept;
    }, ['REF-4'], `${ownP3}: only in the candidate`],
  ] as const) {
    const { code, out } = runPage(page);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

test('PROOF-U-04: the old stylesheet, its new hash with the old text or the other way round, another hash, an edit left out or with one character more, or the new stylesheet missing from one page, fails REF-4 or REF-5', () => {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const both = (which: (name: string) => boolean, parts: { text?: boolean; hash?: boolean }, edits = STYLE_EDITS, hash?: string) => (s: Record<string, string>, r5: Record<string, string>) => {
    withPageStates(s, r5, { script: true, reasons: true });
    withStyle(s, (k) => ref4(k) && which(k), parts, edits, hash);
    withStyle(r5, which, parts, edits, hash);
  };
  const all = () => true;
  const wider = STYLE_EDITS.map((e) => (e.ruling === 'U4' ? { ...e, new: e.new.replace('overflow-wrap:anywhere}', 'overflow-wrap:anywhere;}') } : e));
  for (const [what, page, fails, said] of [
    ['the old stylesheet everywhere (the build before the page states)', both(all, {}), ['REF-4', 'REF-5'], 'the stylesheet of ruling U1, U4, U7, U8 and the stylesheet of ruling R1 and the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
    // REF-5 captures pages without their headers: there only the text counts.
    ['the new hash with the old text', both(all, { hash: true }, STYLE_EDITS, STYLE_NEW.hash), ['REF-4', 'REF-5'], 'REF-4 page locked / is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 and the stylesheet of ruling U1, U4, U7, U8'],
    // Printed first: the responses without a page, which hold only the header.
    ['the new text with the old hash', both(all, { text: true }), ['REF-4'], 'REF-4 mcp without a token: the stylesheet of ruling U1, U4, U7, U8 and the stylesheet of ruling R1 and the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
    ['the new text with another hash', both(all, { text: true, hash: true }, STYLE_EDITS, styleOf(sha256Of('another stylesheet')).hash), ['REF-4'], 'REF-4 mcp without a token is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 and the stylesheet of ruling U1, U4, U7, U8'],
    ["U8's edit left out, with the hash of what the others make", both(all, { text: true, hash: true }, STYLE_EDITS.filter((e) => e.ruling !== 'U8')), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["U4's edit with one character more, with the hash of what it makes", both(all, { text: true, hash: true }, wider), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ['the old stylesheet kept in one page (History)', both((k) => k !== 'REF-4 page History', { text: true, hash: true }), ['REF-4'], 'REF-4 page History: the stylesheet of ruling U1, U4, U7, U8 and the stylesheet of ruling R1 and the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
  ] as const) {
    const { code, out } = runPage(page);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

test('PROOF-U-05: the Agent page without U8\'s reasons, with one of them, with a word changed, with the two swapped, or with a reason given to another refused call too, fails REF-4', () => {
  const rest = (s: Record<string, string>, r5: Record<string, string>) => withPageStates(s, r5, { script: true, style: true });
  for (const [what, page, said, decide] of [
    // The build before U8 gave no reason at all: without X6's reasons too (the decide path made without them).
    ['without the reasons (the build before U8)', rest, `${AGENT_ITEM} is not the baseline with the new words of ruling U8 and the new words of ruling X6 and the new words of ruling RELEASE-0.4.0`, (s: Record<string, string>, r5: Record<string, string>) => withDecideStates(s, r5, { script: true, health: true })],
    ['with the reason of propose_undo only', (s: Record<string, string>, r5: Record<string, string>) => (rest(s, r5), withReasons(s, [U8_ROWS[0]!])), `${AGENT_ITEM} is not the baseline with the new words of ruling U8`],
    ['with a word of a reason changed', (s: Record<string, string>, r5: Record<string, string>) => (rest(s, r5), withReasons(s, [U8_ROWS[0]!, ['status', 'no change has this id']])), `${AGENT_ITEM} is not the baseline with the new words of ruling U8`],
    ['with the two reasons swapped', (s: Record<string, string>, r5: Record<string, string>) => (rest(s, r5), withReasons(s, [[U8_ROWS[0]![0], U8_ROWS[1]![1]], [U8_ROWS[1]![0], U8_ROWS[0]![1]]])), `${AGENT_ITEM} is not the baseline with the new words of ruling U8`],
    ['with a reason given to a refused read too', (s: Record<string, string>, r5: Record<string, string>) => {
      withPageStates(s, r5);
      const read = refusedRow('read', WHY_NOT_SAID);
      const at = s[AGENT_ITEM]!.indexOf(read);
      s[AGENT_ITEM] = s[AGENT_ITEM]!.slice(0, at) + refusedRow('read', 'a statement that writes') + s[AGENT_ITEM]!.slice(at + read.length);
    }, `${AGENT_ITEM} is not the baseline with the new words of ruling U8`],
  ] as const) {
    const { code, out } = runPage(page, decide);
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-4\s+different\b/m, `${what}: ${out}`);
    assert.match(out, /^REF-5\s+expected\b/m, `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

// ---- the decide path: rulings X1, X6 and Y1 (U1-rulings-page-states.md, Addenda 2 to 4) -----------------

/** The review app's script as the build of the decide path serves it: its third change in this release (ruling X1). */
const SCRIPT_X1 = scriptOf('fbc3b3b68bd2474445a2a064f8a230c01cae52972e8453f4f5179458aa79dc55');

/** Every cluster of the baseline whose statements REF-1 compares: the suite's files, the scenario's and the records run's. */
function baselineClusters(): Record<string, Record<string, Cluster>> {
  const suite = unpack(readFileSync(join(BASELINE, 'suite.json.gz')));
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const records = unpackRecords(readFileSync(join(BASELINE, 'records.json.gz')));
  return { ...suite.files, 'capture-scenarios.mjs': { 'cluster-1': scenarios.cluster }, 'capture-records.mjs': { 'cluster-1': records.cluster } };
}

/** A health loop's name in the baseline: run by the reader of an installation (`<name>_reader`), on a database. */
const HEALTH_AS_READER = /^health as (.+)_reader on (.+)$/;

/** The health check's one round in the baseline, and its first statement: the settings every session of Chopmark's sends on connecting. */
let HEALTH_ROUND: { round: string; settings: string } | undefined;
function healthRound(): { round: string; settings: string } {
  if (HEALTH_ROUND) return HEALTH_ROUND;
  const rounds = new Set<string>();
  for (const clusters of Object.values(baselineClusters())) {
    for (const c of Object.values(clusters)) for (const [who, rs] of Object.entries(c.loops)) if (who.startsWith('health as ')) rs.forEach((r) => rounds.add(r));
  }
  assert.equal(rounds.size, 1, 'the baseline holds one health round');
  const round = [...rounds][0]!;
  HEALTH_ROUND = { round, settings: round.split('\n')[0]! };
  return HEALTH_ROUND;
}

/**
 * Ruling X1, as a build of the decide path leaves the capture: each health loop runs as the writer of the
 * installation whose reader ran it (`<name>_writer`), with the same rounds, and beside it `copies` sessions
 * named "reader check" run as that reader on the same database, each sending only the settings (how many
 * depends on timing, as the health check's rounds do).
 */
function decideAsNow(files: Record<string, Record<string, Cluster>>, copies = 2): void {
  const { settings } = healthRound();
  for (const clusters of Object.values(files)) {
    for (const c of Object.values(clusters)) {
      for (const who of Object.keys(c.loops)) {
        const m = HEALTH_AS_READER.exec(who);
        if (!m) continue;
        c.loops[`health as ${m[1]}_writer on ${m[2]}`] = c.loops[who]!;
        delete c.loops[who];
        for (let i = 0; i < copies; i++) c.sessions.push({ who: `reader check as ${m[1]}_reader on ${m[2]}`, events: [settings] });
      }
    }
  }
}

/**
 * Ruling X6: the scenario's six refused proposes, newest first as the Agent page lists them, after U8's two
 * rows: the call, the words of the refusal it gets (the kind's words in src/agent.rs) and the page's reason.
 */
const X6_ROWS: [string, string, string][] = [
  ['REF-4 mcp tools/call propose: a row that is not there', 'has exactly the primary key text', 'no row has that key'],
  ['REF-4 mcp tools/call propose: a table with a trigger on update', 'is not supported:', 'the table does not take this change in this build'],
  ['REF-4 mcp tools/call propose: no operations', 'Give at least one operation.', 'no operation was given'],
  ['REF-4 mcp tools/call propose: a column that is not the key', 'is not a primary key column', "the key did not match the table's primary key"],
  ['REF-4 mcp tools/call propose: an unknown column', 'has no column', 'a column the table does not have'],
  ['REF-4 mcp tools/call propose: an unknown table', 'was not given to Chopmark', 'the table was not given to Chopmark'],
];
/** The two refused reads, whose refusal is the database's own text: they keep "the agent's answer said why". */
const X6_READS = ['REF-4 mcp tools/call read: a syntax error', 'REF-4 mcp tools/call read: a statement that writes'];
/** A reason as the page writes it: an apostrophe escaped. */
const pageText = (s: string) => s.replaceAll("'", '&#39;');
/** From a refused row's reason to the start of the next row's tool, as the Agent page has it. */
const TO_NEXT_TOOL = '</span>⏎\n</span>⏎\n</div>⏎\n<div class="feed-row" role="listitem" data-outcome="refused">⏎\n<span class="t">⏎\n<clock>⏎\n</span>⏎\n';
/** X6's edit of one refused propose: named by the reason of the row before it, which U8 or the X6 edit before made. */
function x6Edit(before: string, why: string): [string, string] {
  const head = `<span class="dim">· ${pageText(before)}${TO_NEXT_TOOL}`;
  return [`${head}${refusedRow('propose', WHY_NOT_SAID)}`, `${head}${refusedRow('propose', pageText(why))}`];
}
/** The Agent page with the six refused proposes, in order, giving `reasons` (escaped as the page does, unless `escape` is false). */
function withX6Reasons(items: Record<string, string>, reasons = X6_ROWS.map((r) => r[2]), escape = true): void {
  const parts = items[AGENT_ITEM]!.split(refusedRow('propose', WHY_NOT_SAID));
  assert.equal(parts.length, 7, 'the Agent page holds six refused proposes that say the agent’s answer said why');
  items[AGENT_ITEM] = parts.reduce((t, p, i) => (i === 0 ? p : `${t}${refusedRow('propose', escape ? pageText(reasons[i - 1]!) : reasons[i - 1]!)}${p}`), '');
}

/** Ruling Y1: the health answer has a field of its own for the reader (serde_json writes the keys in order). */
const HEALTH_ITEM = 'REF-4 page health';
const HEALTH_OLD = '{"reachable":true,"roundTripMs":<ms>,"since":null}';
const HEALTH_NEW = '{"reachable":true,"readerCanLogIn":true,"roundTripMs":<ms>,"since":null}';
const withReaderField = (items: Record<string, string>, body = HEALTH_NEW) => (items[HEALTH_ITEM] = once(items[HEALTH_ITEM]!, HEALTH_OLD, body, HEALTH_ITEM));

/**
 * REF-4's items and REF-5's as the build of the decide path serves them, after the page states: the script a
 * third time (X1, from U1's), the Agent page's six reasons (X6) and the health answer's field (Y1). `parts`
 * leaves one out.
 */
function withDecideStates(scenario: Record<string, string>, ref5: Record<string, string>, parts: { script?: boolean; reasons?: boolean; health?: boolean } = { script: true, reasons: true, health: true }): void {
  if (parts.script) {
    withScript(scenario, SCRIPT_X1, (name) => name.startsWith('REF-4 '), { path: true, integrity: true }, SCRIPT_U1);
    withScript(ref5, SCRIPT_X1, () => true, { path: true, integrity: true }, SCRIPT_U1);
  }
  if (parts.reasons) withX6Reasons(scenario);
  if (parts.health) withReaderField(scenario);
}

test('PROOF-X-01: the list holds the decide path exactly: X1\'s script after U1\'s, the health check as the writer and the reader\'s check beside it, X6\'s six reasons after U8\'s, Y1\'s field in the health answer, and page-decide.test.ts left out', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The script: a third entry after U1's, from the script U1 names as new. It was the source's script until the
  // owner's decisions changed it once more: the entry after it starts from it (and PROOF-R-01 checks the source
  // is that entry's new side).
  assert.deepEqual(list.pageScript.map((e: { ruling: string; cases: string[]; old: Script; new: Script }) => [e.ruling, e.cases, e.old, e.new]).slice(2, 3), [['X1', ['REF-4', 'REF-5'], SCRIPT_U1, SCRIPT_X1]]);
  assert.ok(typeof list.pageScript[2].name === 'string' && list.pageScript[2].name.length > 20, 'X1: the script entry has a name');
  assert.deepEqual(list.pageScript[3]?.old, SCRIPT_X1, 'the entry after X1 does not start from the script X1 names as new');
  assert.deepEqual(itemsNaming(SCRIPT_X1), { ref4: [], ref5: [] }, "the baseline names X1's script already");
  // REF-1: two entries of kinds of their own, the last of the statements.
  const { round, settings } = healthRound();
  assert.equal(round, `${settings}\nLOG: statement: SELECT 1`, "the baseline's health round is the settings, then SELECT 1");
  assert.ok(settings.startsWith('LOG: statement: SET search_path = pg_catalog, pg_temp; '), settings);
  const x1 = list.statements.filter((e: { ruling: string }) => e.ruling === 'X1');
  assert.deepEqual(list.statements.slice(-2), x1, "X1's entries are the last of the statements");
  assert.deepEqual(
    x1.map(({ ruling, name, ...rest }: { ruling: string; name: string }) => rest),
    [
      { kind: 'loop-role', loops: 'health as ', from: 'reader', to: 'writer' },
      { kind: 'beside-loop', loops: 'health as ', sessions: 'reader check as ', role: 'reader', events: [settings] },
    ],
  );
  for (const e of x1) assert.ok(typeof e.name === 'string' && e.name.length > 20, `X1 (${e.kind}): the entry has a name`);
  // The baseline: every health loop runs as the reader its cluster's configuration names for that database,
  // whose writer is <name>_writer; no session or loop is named "reader check".
  const whos = new Set<string>();
  for (const [file, clusters] of Object.entries(baselineClusters())) {
    for (const [name, c] of Object.entries(clusters)) {
      for (const who of Object.keys(c.loops)) {
        assert.ok(!who.startsWith('reader check'), `${file} ${name}: ${who}`);
        if (!who.startsWith('health as ')) continue;
        whos.add(who);
        const m = HEALTH_AS_READER.exec(who);
        assert.ok(m, `${file} ${name}: ${who} is not run by a reader`);
        const database = m![2]!.replace(/ over TLS$/, '');
        const configs = Object.entries(c.stored).filter(([p]) => /(^|\/)config\.json$/.test(p)).map(([, t]) => t);
        assert.equal(configs.filter((t) => t.includes(`"reader": "${m![1]}_reader",\n    "writer": "${m![1]}_writer"`) && t.includes(`"database": "${database}"`)).length >= 1, true, `${file} ${name}: no configuration names ${m![1]}_reader and ${m![1]}_writer on ${database}`);
      }
      assert.ok(!c.sessions.some((s) => s.who.startsWith('reader check')), `${file} ${name}: a reader check in the baseline`);
    }
  }
  assert.deepEqual([...whos].sort(), ['health as chopmark_reader on app', 'health as chopmark_reader on copy', 'health as good_reader on app over TLS', 'health as mask_reader on app']);
  // The source: the health check logs in as the writer under "health", the reader's check as the reader
  // under "reader check" and closes once it is open (a login sends the settings).
  const engine = readFileSync(join(ROOT, 'src', 'engine', 'postgres', 'engine.rs'), 'utf8');
  for (const said of ['Conn::connect(&self.writer, "health", timeout)', 'Conn::connect(&self.reader, "reader check", timeout)']) assert.ok(engine.includes(said), `src/engine/postgres/engine.rs does not hold ${said}`);
  assert.ok(!engine.includes('Conn::connect(&self.reader, "health"'), 'the health check still logs in as the reader');
  // X6: six "sentences" entries right after U8's two, on the Agent page, each the next refused propose,
  // named by the reason of the row before it; each reason is the source's for the words of the refusal.
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const agent = readFileSync(join(ROOT, 'src', 'agent.rs'), 'utf8');
  const u8At = list.sentences.findIndex((e: { ruling: string }) => e.ruling === 'U8');
  const x6 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'X6');
  assert.deepEqual(list.sentences.slice(u8At, u8At + 8).map((e: { ruling: string }) => e.ruling), ['U8', 'U8', 'X6', 'X6', 'X6', 'X6', 'X6', 'X6'], "X6's six entries follow U8's two");
  assert.deepEqual(
    x6.map((e: { old: string; new: string; items: Item[] }) => [e.old, e.new, e.items]),
    X6_ROWS.map(([, , why], i) => [...x6Edit(i === 0 ? U8_ROWS[1]![1] : X6_ROWS[i - 1]![2], why), [{ case: 'REF-4', item: AGENT_ITEM }]]),
  );
  for (const e of x6) assert.ok(typeof e.name === 'string' && e.name.length > 20, 'X6: the entry has a name');
  for (const [call, words, why] of X6_ROWS) {
    assert.ok(scenarios.items[call].includes(words), `${call}: the refusal does not hold ${JSON.stringify(words)}`);
    assert.ok(agent.includes(`"${words}"`) && agent.includes(`"${why}"`), `src/agent.rs does not give ${JSON.stringify(why)} for ${JSON.stringify(words)}`);
  }
  for (const call of X6_READS) assert.ok(scenarios.items[call].includes('"text":"The database refused the query: '), `${call}: not the database's own text`);
  assert.ok(agent.includes('"The database refused"'), "src/agent.rs no longer keeps the database's own text for the agent's answer");
  assert.equal(scenarios.items[AGENT_ITEM].split(refusedRow('propose', WHY_NOT_SAID)).length - 1, 6, "the baseline's Agent page holds six refused proposes");
  assert.equal(scenarios.items[AGENT_ITEM].split(refusedRow('read', WHY_NOT_SAID)).length - 1, 2, "the baseline's Agent page holds two refused reads");
  // Y1: one "sentences" entry, the last of the decide path's, on REF-4's health answer; the source writes the
  // field. Only the entries of the owner's decisions and of the version commit follow it (PROOF-R-01).
  const y1 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'Y1');
  const y1At = list.sentences.indexOf(y1[0]);
  assert.deepEqual(list.sentences.slice(y1At, y1At + 1), y1, "Y1 has one entry");
  assert.deepEqual([...new Set(list.sentences.slice(y1At + 1).map((e: { ruling: string }) => e.ruling))], ['R8', 'R52', 'RELEASE-0.4.0'], "Y1's entry is the last of the decide path's sentences");
  assert.deepEqual([y1[0].old, y1[0].new, y1[0].items], [HEALTH_OLD, HEALTH_NEW, [{ case: 'REF-4', item: HEALTH_ITEM }]]);
  assert.ok(typeof y1[0].name === 'string' && y1[0].name.length > 20, 'Y1: the entry has a name');
  assert.equal(scenarios.items[HEALTH_ITEM].split(HEALTH_OLD).length - 1, 1, "the baseline's health answer holds the old body once");
  assert.ok(readFileSync(join(ROOT, 'src', 'web.rs'), 'utf8').includes('"readerCanLogIn": h.reader_can_log_in'), 'src/web.rs does not write the field');
  // page-decide.test.ts, written for X1 to X4, is left out of the proof's suite run, under X1.
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8'))![1]!;
  assert.ok(block.includes("{ file: 'page-decide.test.ts', ruling: 'X1' }"), 'AFTER_BASELINE does not leave out page-decide.test.ts under ruling X1');
  assert.ok(existsSync(join(ROOT, 'conformance', 'test', 'page-decide.test.ts')));
});

test('PROOF-X-02: with every health check as the writer and reader checks beside each, REF-1 passes and names X1, counting the loops', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const [role, beside] = list.statements.filter((e: { ruling: string }) => e.ruling === 'X1');
  // The suite's and the scenario's health loops (runWithSuite writes no records run).
  const { 'capture-records.mjs': _, ...compared } = baselineClusters();
  const n = Object.values(compared).flatMap((clusters) => Object.values(clusters)).reduce((k, c) => k + Object.keys(c.loops).filter((w) => w.startsWith('health as ')).length, 0);
  assert.ok(n > 60, `${n} health loops`);
  const { code, out } = prove(runWithSuite(), 'REF-1');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-1\s+expected \(.*\bX1\)/m, out);
  assert.ok(out.includes(`expected (ruling X1): the statements of ruling X1, as it intends: ${role.name} (${n} loops)`), out);
  assert.ok(out.includes(`expected (ruling X1): the statements of ruling X1, as it intends: ${beside.name} (beside ${n} loops)`), out);
  // One reader check beside a health check is enough, as many as timing gives are too.
  const once = prove(runWithSuite((files) => {
    for (const c of Object.values(files['web.test.ts']!)) {
      const first = c.sessions.findIndex((s) => s.who.startsWith('reader check as '));
      c.sessions.splice(first, 1);
      for (let i = 0; i < 5; i++) c.sessions.push({ who: 'reader check as chopmark_reader on app', events: [healthRound().settings] });
    }
  }), 'REF-1');
  assert.equal(once.code, 0, once.out);
});

test('PROOF-X-03: the health check as the reader or another role, or with a statement more; the reader check missing, as the writer, with a statement more, where no health check runs or on another database; or a health check the baseline lacks, fails REF-1', () => {
  const { settings } = healthRound();
  type Files = Record<string, Record<string, Cluster>>;
  const each = (files: Files, f: (c: Cluster) => void) => Object.values(files).forEach((clusters) => Object.values(clusters).forEach(f));
  const asReader = (c: Cluster) => {
    for (const who of Object.keys(c.loops)) {
      const m = /^health as (.+)_writer on (.+)$/.exec(who);
      if (!m) continue;
      c.loops[`health as ${m[1]}_reader on ${m[2]}`] = c.loops[who]!;
      delete c.loops[who];
    }
  };
  const noReaderCheck = (c: Cluster) => (c.sessions = c.sessions.filter((s) => !s.who.startsWith('reader check as ')));
  const web = (files: Files) => files['web.test.ts']!['cluster-1']!;
  const roleNamed = 'is missing: it runs as chopmark_reader, not chopmark_writer';
  for (const [what, tamper, said] of [
    ['the health check as the reader and no reader check (the build before X1)', (files: Files) => each(files, (c) => (asReader(c), noReaderCheck(c))), [`web.test.ts / cluster-1: the "health as chopmark_reader on app" loop: the role of ruling X1 (`, roleNamed, 'web.test.ts / cluster-1: the "reader check as chopmark_reader on app" sessions of ruling X1 (']],
    ['the health check as the reader, the reader check beside it', (files: Files) => each(files, asReader), [roleNamed]],
    ['the health check as another role (app_owner)', (files: Files) => {
      const c = web(files);
      c.loops['health as app_owner on app'] = c.loops['health as chopmark_writer on app']!;
      delete c.loops['health as chopmark_writer on app'];
    }, ['web.test.ts / cluster-1: the "health as chopmark_writer on app" sessions ran a different set of distinct rounds']],
    ['the health check with a statement more', (files: Files) => {
      const c = web(files);
      c.loops['health as chopmark_writer on app'] = c.loops['health as chopmark_writer on app']!.map((r) => `${r}\nLOG: statement: SELECT 2`);
    }, ['web.test.ts / cluster-1: the "health as chopmark_writer on app" sessions ran a different set of distinct rounds']],
    ['the reader check missing beside one health check', (files: Files) => noReaderCheck(web(files)), ['web.test.ts / cluster-1: the "reader check as chopmark_reader on app" sessions of ruling X1 (', 'are missing beside the "health as chopmark_writer on app" loop']],
    ['the reader check as the writer', (files: Files) => {
      const c = web(files);
      c.sessions = c.sessions.map((s) => (s.who.startsWith('reader check as ') ? { who: 'reader check as chopmark_writer on app', events: s.events } : s));
    }, ['web.test.ts / cluster-1: the "reader check as chopmark_writer on app" sessions ran a different set of distinct rounds']],
    ['one reader check with a statement more', (files: Files) => {
      const s = web(files).sessions.find((x) => x.who.startsWith('reader check as '))!;
      s.events = [...s.events, 'LOG: statement: SELECT 1'];
    }, ['web.test.ts / cluster-1: the "reader check as chopmark_reader on app" sessions ran a different set of distinct rounds']],
    ['a reader check where no health check runs', (files: Files) => {
      files['init.test.ts']!['cluster-1']!.sessions.push({ who: 'reader check as chopmark_reader on app', events: [settings] });
    }, ['init.test.ts / cluster-1: the "reader check as chopmark_reader on app" sessions ran a different set of distinct rounds']],
    ['a reader check on another database than its health check', (files: Files) => {
      const c = files['identity.test.ts']!['cluster-1']!;
      c.sessions = c.sessions.map((s) => (s.who === 'reader check as chopmark_reader on copy' ? { who: 'reader check as chopmark_reader on app', events: s.events } : s));
    }, ['identity.test.ts / cluster-1: the "reader check as chopmark_reader on app" sessions ran a different set of distinct rounds', 'identity.test.ts / cluster-1: the "reader check as chopmark_reader on copy" sessions of ruling X1 (']],
    ['a health check and its reader check where the baseline has none', (files: Files) => {
      const c = files['init.test.ts']!['cluster-1']!;
      c.loops['health as chopmark_writer on app'] = [healthRound().round];
      c.sessions.push({ who: 'reader check as chopmark_reader on app', events: [settings] });
    }, ['init.test.ts / cluster-1: the "health as chopmark_writer on app" sessions ran a different set of distinct rounds']],
  ] as const) {
    const { code, out } = prove(runWithSuite(tamper), 'REF-1', 100_000);
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
    for (const s of said) assert.ok(out.includes(s), `${what}: the output does not say ${JSON.stringify(s)}: ${out.slice(0, 4000)}`);
  }
});

test('PROOF-X-04: with the decide path as the build serves it, REF-4 and REF-5 pass; the lines name X1, X6 and Y1, and the findings count and name them', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const named = itemsNaming(SCRIPT_OLD);
  const { code, out } = prove(runLast({}), 'REF-4,REF-5');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  const script = (c: string, n: number) => `expected (ruling X1): the page script of ruling X1, as it intends: ${list.pageScript[2].name}: ${SCRIPT_U1.path} (integrity ${SCRIPT_U1.integrity}) is ${SCRIPT_X1.path} (integrity ${SCRIPT_X1.integrity}) in each of the ${n} items of ${c} that name it`;
  assert.ok(out.includes(`[REF-4] ${script('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_U1.path} is REF-4 asset ${SCRIPT_X1.path})`), out);
  assert.ok(out.includes(`[REF-5] ${script('REF-5', named.ref5.length)}\n`), out);
  assert.ok(out.includes(`[REF-4] expected (ruling U8, X6, RELEASE-0.4.0): ${AGENT_ITEM}, as ruling U8, X6, RELEASE-0.4.0 intends`), out);
  assert.ok(out.includes(`[REF-4] expected (ruling Y1): ${HEALTH_ITEM}, as ruling Y1 intends`), out);
});

test('PROOF-X-05: U1\'s script kept, another script, a path and an integrity of two scripts, X1\'s script in REF-4 only; the Agent page without X6\'s reasons, with one changed, swapped, unescaped, left out, or given to a refused read; the health answer without the field, with it false or elsewhere, fails REF-4 or REF-5', () => {
  const other = scriptOf(createHash('sha256').update('another script').digest('hex'));
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const all = () => true;
  type Items = Record<string, string>;
  const reasons = X6_ROWS.map((r) => r[2]);
  const scriptThen = (to: Script, parts: { path?: boolean; integrity?: boolean }, which5 = true) => (s: Items, r5: Items) => {
    withScript(s, to, ref4, parts, SCRIPT_U1);
    if (which5) withScript(r5, to, all, parts, SCRIPT_U1);
    withDecideStates(s, r5, { reasons: true, health: true });
  };
  const agentThen = (edit: (s: Items) => void) => (s: Items, r5: Items) => (withDecideStates(s, r5, { script: true, health: true }), edit(s));
  const healthThen = (body?: string) => (s: Items, r5: Items) => (withDecideStates(s, r5, { script: true, reasons: true }), body === undefined ? undefined : withReaderField(s, body));
  const agentSaid = `${AGENT_ITEM} is not the baseline with the new words of ruling U8 and the new words of ruling X6`;
  for (const [what, decide, fails, said] of [
    ["U1's script kept (the build before X1)", (s: Items, r5: Items) => withDecideStates(s, r5, { reasons: true, health: true }), ['REF-4', 'REF-5'], 'the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ['another script after U1\'s, its path and integrity made from its own hash', scriptThen(other, { path: true, integrity: true }), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1'],
    ["X1's path with U1's integrity", scriptThen(SCRIPT_X1, { path: true }), ['REF-4', 'REF-5'], 'is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1'],
    ["X1's script in REF-4 only, U1's in REF-5", scriptThen(SCRIPT_X1, { path: true, integrity: true }, false), ['REF-5'], 'page: pending, then approved: the page script of ruling X1 and the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ["the Agent page with U8's reasons only (the build before X6)", agentThen(() => {}), ['REF-4'], agentSaid],
    ["one of X6's reasons with a word changed", agentThen((s) => withX6Reasons(s, reasons.map((r) => r.replace('no row has that key', 'no row has this key')))), ['REF-4'], agentSaid],
    ["two of X6's reasons swapped", agentThen((s) => withX6Reasons(s, [reasons[1]!, reasons[0]!, ...reasons.slice(2)])), ['REF-4'], agentSaid],
    ["X6's reason with the apostrophe the page escapes not escaped", agentThen((s) => withX6Reasons(s, reasons, false)), ['REF-4'], agentSaid],
    ['five of the six reasons (the unknown table without its own)', agentThen((s) => withX6Reasons(s, [...reasons.slice(0, 5), WHY_NOT_SAID])), ['REF-4'], agentSaid],
    ["a refused read given a reason too (its refusal is the database's own text)", (s: Items, r5: Items) => {
      withDecideStates(s, r5);
      const read = refusedRow('read', WHY_NOT_SAID);
      const at = s[AGENT_ITEM]!.indexOf(read);
      s[AGENT_ITEM] = s[AGENT_ITEM]!.slice(0, at) + refusedRow('read', 'the read was not of a form Chopmark takes') + s[AGENT_ITEM]!.slice(at + read.length);
    }, ['REF-4'], agentSaid],
    ["the health answer without the reader's field (the build before Y1)", healthThen(), ['REF-4'], `${HEALTH_ITEM}: the new words of ruling Y1 are missing`],
    ["the reader's field false", healthThen(HEALTH_NEW.replace('"readerCanLogIn":true', '"readerCanLogIn":false')), ['REF-4'], `${HEALTH_ITEM} is not the baseline with the new words of ruling Y1`],
    ["the reader's field after the others", healthThen('{"reachable":true,"roundTripMs":<ms>,"since":null,"readerCanLogIn":true}'), ['REF-4'], `${HEALTH_ITEM} is not the baseline with the new words of ruling Y1`],
  ] as const) {
    const { code, out } = runPage(withPageStates, decide);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

// ---- the owner's decisions (R1 to R31) and the version commit (R1-rulings-owner-decisions.md) ------------

/** The review app's script as the build that ships serves it: its fourth change in this release (rulings R1 and R2). */
const SCRIPT_R1 = scriptOf('96beeca6d36355d09db2eb321e8dc06934b151c50a41c2ea42d0f84e791fe2f2');
/** The stylesheet's second change in this release (ruling R1), from the text the page states' entry names as new. */
const STYLE_R1 = styleOf('6ff25459c22b252095e73296f5ac91ecbb149a9119936e91df6f09dcb171a8c2');
/** Its three edits, in the order the list makes them. */
const STYLE_R1_EDITS = [
  {
    ruling: 'R1',
    old: '.decide[data-mode=approve].enter .pass{animation:passin var(--t-enter) var(--ease)}\n',
    new: '.decide[data-mode=approve].enter .pass,.decide[data-mode=close].enter .pass{animation:passin var(--t-enter) var(--ease)}\n',
  },
  {
    ruling: 'R1',
    old: ' .decide[data-mode=approve] .pass{flex:1 1 0;min-width:0}\n .decide[data-mode=approve] .decide-actions{width:auto;flex:none}\n .decide[data-mode=approve] .dk-cancel{display:none}\n',
    new: ' .decide[data-mode=approve] .pass,.decide[data-mode=close] .pass{flex:1 1 0;min-width:0}\n .decide[data-mode=approve] .decide-actions,.decide[data-mode=close] .decide-actions{width:auto;flex:none}\n .decide[data-mode=approve] .dk-cancel,.decide[data-mode=close] .dk-cancel{display:none}\n',
  },
  {
    ruling: 'R1',
    old: ' .decide[data-mode=approve] .dk-cancel,.decide[data-mode=close] .dk-cancel{display:none}\n',
    new: ' .decide[data-mode=approve] .dk-cancel,.decide[data-mode=close] .dk-cancel{display:none}\n .decide[data-mode=cannot] .decide-actions{flex-wrap:wrap}\n',
  },
];
/** Ruling R8: the help's last line on the build that ships, which has MySQL support, after plan R9's line. */
const R8_OLD = '  Databases this build supports: PostgreSQL.\n';
const R8_NEW = '  Databases this build supports: PostgreSQL, MySQL (preview).\n';
/** The version commit: the five forms in which B0's items name the build's version, and the new words. */
const RELEASE = 'RELEASE-0.4.0';
const VERSION_FORMS: [string, string][] = [
  ['<span class="ver">0.3.0</span>', '<span class="ver">0.4.0</span>'],
  ['{"name":"chopmark","version":"0.3.0"}', '{"name":"chopmark","version":"0.4.0"}'],
  ['Chopmark 0.3.0\n', 'Chopmark 0.4.0\n'],
  ['Chopmark 0.3.0 setup\n', 'Chopmark 0.4.0 setup\n'],
  ['--- stdout\n0.3.0\n', '--- stdout\n0.4.0\n'],
];
/** REF-6: cargo tree's line for the package, and Cargo.lock's entry for it, before and after. */
const DEPS_LINE = { old: 'chopmark v0.3.0 (<source>)', new: 'chopmark v0.4.0 (<source>)' };
const LOCK_OLD = '[[package]]\nname = "chopmark"\nversion = "0.3.0"\n';
const LOCK_NEW = '[[package]]\nname = "chopmark"\nversion = "0.4.0"\n';
/** The three Postgres test files written for the owner's decisions, left out of the proof's suite run. */
const AFTER_R = [
  { file: 'close-unknown.test.ts', ruling: 'R1' },
  { file: 'close-outage.test.ts', ruling: 'R27' },
  { file: 'preview-notice.test.ts', ruling: 'R8' },
];

/** The stylesheet before and after ruling R1's edits (or `edits`): its text, and the hash made from it. */
function ownerStyle(edits = STYLE_R1_EDITS): { from: { text: string; hash: string }; to: { text: string; hash: string } } {
  const from = styleWith(baselineStyle());
  const to = styleWith(from, edits);
  return { from: { text: from, hash: STYLE_NEW.hash }, to: { text: to, hash: styleOf(sha256Of(to)).hash } };
}

/** `items` (those `which` keeps) with the stylesheet `from` made `to`, in each page's text and in the header's hash; `parts` says which. */
function withStyleMoved(items: Record<string, string>, from: { text: string; hash: string }, to: { text: string; hash: string }, which: (name: string) => boolean = () => true, parts: { text?: boolean; hash?: boolean } = { text: true, hash: true }): void {
  for (const [name, text] of Object.entries(items)) {
    if (!which(name)) continue;
    let now = text;
    if (parts.text) now = now.split(`<style>${from.text}</style>`).join(`<style>${to.text}</style>`);
    if (parts.hash) now = now.split(`style-src '${from.hash}'`).join(`style-src '${to.hash}'`);
    items[name] = now;
  }
}

/**
 * REF-4's items and REF-5's as the build that ships serves them, after the decide path: the script a fourth
 * time (R1 and R2, from X1's), the stylesheet a second time (R1, from the page states'), and the help's last
 * line naming MySQL as a preview (R8), where plan R9's line is. `parts` leaves one out.
 */
function withOwnerDecisions(scenario: Record<string, string>, ref5: Record<string, string>, parts: { script?: boolean; style?: boolean; help?: boolean } = { script: true, style: true, help: true }): void {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  if (parts.script) {
    withScript(scenario, SCRIPT_R1, ref4, { path: true, integrity: true }, SCRIPT_X1);
    withScript(ref5, SCRIPT_R1, () => true, { path: true, integrity: true }, SCRIPT_X1);
  }
  if (parts.style) {
    const { from, to } = ownerStyle();
    withStyleMoved(scenario, from, to, ref4);
    withStyleMoved(ref5, from, to);
  }
  if (parts.help && scenario[HELP_ITEM.item]?.includes(R8_OLD)) scenario[HELP_ITEM.item] = once(scenario[HELP_ITEM.item]!, R8_OLD, R8_NEW, HELP_ITEM.item);
}

/** Every item (those `which` keeps) of the scenario, REF-5 and REF-9 with each form of the version that it holds once made new (or `forms`). */
function withVersion(scenario: Record<string, string>, ref5: Record<string, string>, ref9: Record<string, string>, forms: [string, string][] = VERSION_FORMS, which: (name: string) => boolean = () => true): void {
  for (const items of [scenario, ref5, ref9]) {
    for (const [name, text] of Object.entries(items)) {
      if (!which(name)) continue;
      items[name] = forms.reduce((t, [old, now]) => (t.split(old).length === 2 ? t.replace(old, () => now) : t), text);
    }
  }
}

/** The baseline's items, by case, that the version commit can reach: REF-4's and REF-7's (the scenario's), REF-5's, REF-9's and REF-2's. */
function versionedItems(): { case: string; item: string; text: string }[] {
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  const upgrade = unpackUpgrade(readFileSync(join(BASELINE, 'upgrade.json.gz')));
  const records = unpackRecords(readFileSync(join(BASELINE, 'records.json.gz')));
  return [
    ...Object.entries(scenarios.items as Record<string, string>).map(([item, text]) => ({ case: item.slice(0, 5), item, text })),
    ...Object.entries(upgrade['REF-5'].items as Record<string, string>).map(([item, text]) => ({ case: 'REF-5', item, text })),
    ...Object.entries(upgrade['REF-9'].items as Record<string, string>).map(([item, text]) => ({ case: 'REF-9', item, text })),
    ...Object.entries(records.items as Record<string, string>).filter(([item]) => !item.startsWith('ref8')).map(([item, text]) => ({ case: 'REF-2', item, text })),
  ];
}

type Deps = { tree: string; treeAllTargets: string; features: string; cargoLockSha256: string };
/** A run of REF-6 alone: B0's deps.json, with `edit` made to a copy as this run's. */
function runDeps(edit: (deps: Deps) => void): string {
  const deps = JSON.parse(readFileSync(join(BASELINE, 'deps.json'), 'utf8'));
  edit(deps);
  const work = mkdtempSync(join(tmpdir(), 'chopmark-test-proof-'));
  writeFileSync(join(work, 'deps.json'), JSON.stringify(deps, null, 2));
  return work;
}
/** The deps of the source as the version commit leaves it: the package's line new in both trees and in the set, and the repository's Cargo.lock. */
function depsAsNow(deps: Deps): void {
  for (const k of ['tree', 'treeAllTargets', 'features'] as const) deps[k] = once(deps[k], DEPS_LINE.old, DEPS_LINE.new, `deps ${k}`);
  deps.cargoLockSha256 = sha256Of(readFileSync(join(ROOT, 'Cargo.lock'), 'utf8'));
}

test("PROOF-R-01: the list holds the owner's decisions and the version commit exactly: R1 and R2's script after X1's, R1's stylesheet after the page states', R8's help line, the version in five forms and in what the release is built from, the three files left out, and Z2's approval", () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The script: a fourth entry, from the script X1 names as new.
  assert.deepEqual([list.pageScript[3].ruling, list.pageScript[3].cases, list.pageScript[3].old, list.pageScript[3].new], ['R1, R2', ['REF-4', 'REF-5'], SCRIPT_X1, SCRIPT_R1]);
  assert.ok(typeof list.pageScript[3].name === 'string' && list.pageScript[3].name.length > 20, 'R1, R2: the script entry has a name');
  // It was the source's script until Addenda 9 and 10 changed it once more: the entry after it starts from it
  // (and PROOF-A10-01 checks the source is that entry's new side).
  assert.deepEqual(list.pageScript[4]?.old, SCRIPT_R1, 'the entry after R1 and R2\'s does not start from the script they name as new');
  assert.deepEqual(itemsNaming(SCRIPT_R1), { ref4: [], ref5: [] }, "the baseline names R1 and R2's script already");
  // The stylesheet: a second entry, from the page states' text.
  const style = list.pageStyle[1];
  assert.deepEqual([style.ruling, style.cases, style.old, style.new], ['R1', ['REF-4', 'REF-5'], STYLE_NEW, STYLE_R1]);
  assert.ok(typeof style.name === 'string' && style.name.length > 20, 'R1: the stylesheet entry has a name');
  assert.deepEqual(style.edits.map((e: { ruling: string; old: string; new: string }) => ({ ruling: e.ruling, old: e.old, new: e.new })), STYLE_R1_EDITS);
  for (const e of style.edits) assert.ok(typeof e.name === 'string' && e.name.length > 20, `R1: the stylesheet's edit ${JSON.stringify(e.old.slice(0, 40))} has a name`);
  const made = ownerStyle().to.text;
  // The text R1's edits make was the source's stylesheet until Addenda 9 and 10 changed it: the entry after it
  // starts from it (and PROOF-A10-01 checks that its edits make assets/app.css).
  assert.equal(sha256Of(made), STYLE_R1.sha256);
  assert.deepEqual(list.pageStyle[2]?.old, STYLE_R1, 'the entry after R1\'s does not start from the stylesheet R1 names as new');
  // R8: one "sentences" entry on REF-7's help, on the line plan R9 adds.
  const r8 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'R8');
  assert.deepEqual(r8.map((e: { old: string; new: string; items: Item[] }) => [e.old, e.new, e.items]), [[R8_OLD, R8_NEW, [HELP_ITEM]]]);
  assert.ok(typeof r8[0].name === 'string' && r8[0].name.length > 20, 'R8: the entry has a name');
  const r9 = JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', 'refactor-expected.json'), 'utf8')).expected.find((e: { step: string }) => e.step === 'R9');
  assert.ok(r9.new.includes(R8_OLD) && !baselineHelp().includes(R8_OLD), "R8's place is plan R9's line, which B0's help does not hold");
  assert.ok(readFileSync(join(ROOT, 'src', 'cli.rs'), 'utf8').includes('"Databases this build supports: {}.", crate::engine::built_in().join(", ")'), 'src/cli.rs no longer makes the line from the engines built in');
  // The version: five "sentences" entries, the last of the list, each in exactly the items of B0 that hold its
  // form once; no item holds one twice, and B0 names its own version nowhere else (what is left is the test's
  // own words: "under 0.3.0", "applied by 0.3.0", "by release 0.3.0", the fixtures "0.3.0-...").
  const release = list.sentences.filter((e: { ruling: string }) => e.ruling === RELEASE);
  assert.deepEqual(list.sentences.slice(-release.length), release, "the version commit's entries are the last of the sentences");
  assert.deepEqual(release.map((e: { old: string; new: string }) => [e.old, e.new]), VERSION_FORMS);
  for (const e of release) assert.ok(typeof e.name === 'string' && e.name.length > 20, `the version commit (${JSON.stringify(e.old)}): the entry has a name`);
  const items = versionedItems();
  const key = (i: Item) => `${i.case} ${i.item}`;
  for (const [i, [old]] of VERSION_FORMS.entries()) {
    assert.deepEqual(items.filter((x) => x.text.split(old).length > 2).map(key), [], `an item of B0 holds ${JSON.stringify(old)} twice`);
    const holding = items.filter((x) => x.text.split(old).length === 2).map(key).sort();
    assert.ok(holding.length > 0, `no item of B0 holds ${JSON.stringify(old)}`);
    assert.deepEqual(release[i].items.map(key).sort(), holding, `the entry of ${JSON.stringify(old)} does not list exactly the items of B0 that hold it`);
  }
  for (const x of items) {
    const left = VERSION_FORMS.reduce((t, [old]) => t.split(old).join(''), x.text).replace(/(?:under|by|release|fixture) 0\.3\.0/g, '');
    assert.ok(!left.includes('0.3.0'), `${key(x)} names the version in a form the list does not hold: ${left.slice(Math.max(0, left.indexOf('0.3.0') - 60), left.indexOf('0.3.0') + 20)}`);
  }
  assert.match(readFileSync(join(ROOT, 'Cargo.toml'), 'utf8'), /^\[package\]\nname = "chopmark"\nversion = "0\.4\.0"\n/, 'Cargo.toml does not name 0.4.0');
  // REF-6: one "deps" entry; B0's Cargo.lock is the repository's with the package's entry made old again, once.
  assert.equal(list.deps?.length, 1, 'one "deps" entry');
  const deps = list.deps[0];
  assert.ok(deps.ruling === RELEASE && typeof deps.name === 'string' && deps.name.length > 20, "the deps entry is the version commit's, with a name");
  assert.deepEqual(deps.line, DEPS_LINE);
  assert.deepEqual([deps.cargoLock.old, deps.cargoLock.new], [LOCK_OLD, LOCK_NEW]);
  const lock = readFileSync(join(ROOT, 'Cargo.lock'), 'utf8');
  const b0 = JSON.parse(readFileSync(join(BASELINE, 'deps.json'), 'utf8'));
  assert.equal(deps.cargoLock.sha256.old, b0.cargoLockSha256, "the entry's old Cargo.lock is not B0's");
  assert.equal(deps.cargoLock.sha256.new, sha256Of(lock), "the entry's new Cargo.lock is not the repository's");
  assert.equal(sha256Of(once(lock, LOCK_NEW, LOCK_OLD, 'Cargo.lock')), b0.cargoLockSha256, "the repository's Cargo.lock is not B0's with only the package's version changed");
  for (const k of ['tree', 'treeAllTargets', 'features']) assert.equal(b0[k].split('\n').filter((l: string) => l === DEPS_LINE.old).length, 1, `B0's ${k} does not hold the package's line once`);
  // The three files written for these rulings are left out of the proof's suite run, each under its ruling.
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8'))![1]!;
  for (const a of AFTER_R) {
    assert.ok(block.includes(`{ file: '${a.file}', ruling: '${a.ruling}' }`), `AFTER_BASELINE does not leave out ${a.file} under ruling ${a.ruling}`);
    assert.ok(existsSync(join(ROOT, 'conformance', 'test', a.file)), `${a.file} is not a file of conformance/test/`);
  }
  // Z2, after R2: a rejection runs no health check and no reader check of its own; an approval does.
  const beside = list.statements.find((e: { kind: string }) => e.kind === 'beside-loop');
  assert.ok(beside.name.includes('an approval for a pending change runs a health check and a reader check of its own') && !beside.name.includes('a decision for a pending change'), beside.name);
});

test("PROOF-R-02: with the owner's decisions and the version as the build that ships serves them, REF-4, REF-5, REF-7 and REF-9 pass; the lines name R1, R2, R8 and RELEASE-0.4.0, and the findings count and name them", () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const named = itemsNaming(SCRIPT_OLD);
  const { code, out } = prove(runLast({}), 'REF-4,REF-5,REF-7,REF-9');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  assert.match(out, /^REF-7\s+expected \(plan R9, ruling P1-3, P2-2, P3-C3, P3-F6, R8, RELEASE-0\.4\.0, S1-10\)/m, out);
  assert.match(out, /^REF-9\s+expected \(ruling P1-3, P2-2, P2-A1, RELEASE-0\.4\.0\)/m, out);
  const script = (c: string, n: number) => `expected (ruling R1, R2): the page script of ruling R1, R2, as it intends: ${list.pageScript[3].name}: ${SCRIPT_X1.path} (integrity ${SCRIPT_X1.integrity}) is ${SCRIPT_R1.path} (integrity ${SCRIPT_R1.integrity}) in each of the ${n} items of ${c} that name it`;
  assert.ok(out.includes(`[REF-4] ${script('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_X1.path} is REF-4 asset ${SCRIPT_R1.path})`), out);
  assert.ok(out.includes(`[REF-5] ${script('REF-5', named.ref5.length)}\n`), out);
  const style = (c: string, n: number) => `expected (ruling R1): the stylesheet of ruling R1, as it intends: ${list.pageStyle[1].name}: the stylesheet ${STYLE_NEW.hash} is ${STYLE_R1.hash}, its text changed by 3 edits (ruling R1, ruling R1, ruling R1), in each of the ${n} items of ${c} that hold it`;
  assert.ok(out.includes(`[REF-4] ${style('REF-4', named.ref4.length)}\n`), out);
  assert.ok(out.includes(`[REF-5] ${style('REF-5', named.ref5.length)}\n`), out);
  assert.ok(out.includes('[REF-7] expected (ruling S1-10, R8, RELEASE-0.4.0): REF-7 chopmark help, as plan R9 and ruling S1-10, R8, RELEASE-0.4.0 intend'), out);
  assert.ok(out.includes('[REF-7] expected (ruling RELEASE-0.4.0): REF-7 chopmark version, as ruling RELEASE-0.4.0 intends'), out);
  assert.ok(out.includes('[REF-4] expected (ruling RELEASE-0.4.0): REF-4 page Inbox, as ruling RELEASE-0.4.0 intends'), out);
  assert.ok(out.includes('[REF-9] expected (ruling P1-3, P2-2, RELEASE-0.4.0): init by the build under test, as ruling P1-3, P2-2, RELEASE-0.4.0 intends'), out);
});

test("PROOF-R-03: X1's script kept, another script, R1 and R2's path with X1's integrity, their script in REF-4 only; the page states' stylesheet kept, R1's edits with one left out or one character more, or R1's stylesheet missing from one page, fails REF-4 or REF-5", () => {
  const other = scriptOf(createHash('sha256').update('another script').digest('hex'));
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const all = () => true;
  type Items = Record<string, string>;
  const scriptThen = (to: Script, parts: { path?: boolean; integrity?: boolean }, which5 = true) => (s: Items, r5: Items) => {
    withScript(s, to, ref4, parts, SCRIPT_X1);
    if (which5) withScript(r5, to, all, parts, SCRIPT_X1);
    withOwnerDecisions(s, r5, { style: true, help: true });
  };
  const styleThen = (edits: typeof STYLE_R1_EDITS, which: (name: string) => boolean = all) => (s: Items, r5: Items) => {
    withOwnerDecisions(s, r5, { script: true, help: true });
    const { from, to } = ownerStyle(edits);
    withStyleMoved(s, from, to, (k) => ref4(k) && which(k));
    withStyleMoved(r5, from, to, which);
  };
  const wider = STYLE_R1_EDITS.map((e, i) => (i === 2 ? { ...e, new: e.new.replace('{flex-wrap:wrap}', '{flex-wrap:wrap;}') } : e));
  const scriptSaid = 'is not the baseline with the page script of ruling P3-H1 and the page script of ruling U1 and the page script of ruling X1 and the page script of ruling R1, R2';
  for (const [what, owner, fails, said] of [
    ["X1's script kept (the build before the owner's decisions)", (s: Items, r5: Items) => withOwnerDecisions(s, r5, { style: true, help: true }), ['REF-4', 'REF-5'], 'the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ["another script after X1's, its path and integrity made from its own hash", scriptThen(other, { path: true, integrity: true }), ['REF-4', 'REF-5'], scriptSaid],
    ["R1 and R2's path with X1's integrity", scriptThen(SCRIPT_R1, { path: true }), ['REF-4', 'REF-5'], scriptSaid],
    ["R1 and R2's script in REF-4 only, X1's in REF-5", scriptThen(SCRIPT_R1, { path: true, integrity: true }, false), ['REF-5'], 'page: pending, then approved: the page script of ruling R1, R2 and the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ["the page states' stylesheet kept (the build before the owner's decisions)", (s: Items, r5: Items) => withOwnerDecisions(s, r5, { script: true, help: true }), ['REF-4', 'REF-5'], 'the stylesheet of ruling R1 and the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
    ["R1's last edit left out, with the hash of what the others make", styleThen(STYLE_R1_EDITS.slice(0, 2)), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["R1's last edit with one character more, with the hash of what it makes", styleThen(wider), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["the page states' stylesheet kept in one page (History)", styleThen(STYLE_R1_EDITS, (k) => k !== 'REF-4 page History'), ['REF-4'], 'REF-4 page History: the stylesheet of ruling R1 and the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
  ] as const) {
    const { code, out } = prove(runLast({ owner }), 'REF-4,REF-5');
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

test('PROOF-R-04: the version 0.3.0 kept everywhere or in one item, another version, the version said another way, or the help without its line on MySQL or without "(preview)", fails the case and names the ruling', () => {
  type Items = Record<string, string>;
  const version = (forms: [string, string][], which: (name: string) => boolean = () => true) => (s: Items, r5: Items, r9: Items) => withVersion(s, r5, r9, forms, which);
  const helpWith = (line: string | null) => (s: Items, r5: Items) => {
    withOwnerDecisions(s, r5, { script: true, style: true });
    if (line !== null) s[HELP_ITEM.item] = once(s[HELP_ITEM.item]!, R8_OLD, line, HELP_ITEM.item);
  };
  const cases: [string, Parameters<typeof runWith>[8], string[], string[]][] = [
    [
      '0.3.0 everywhere (the build before the version commit)',
      { version: () => {} },
      ['REF-4', 'REF-5', 'REF-7', 'REF-9'],
      ['REF-7 chopmark version: the new words of ruling RELEASE-0.4.0 are missing', 'REF-4 page Inbox: the new words of ruling RELEASE-0.4.0 are missing', 'init by the build under test is not the baseline with the paragraph of ruling P1-3 and the new words of ruling P2-2 and the new words of ruling RELEASE-0.4.0'],
    ],
    ['0.3.0 kept in one page (History)', { version: version(VERSION_FORMS, (k) => k !== 'REF-4 page History') }, ['REF-4'], ['REF-4 page History: the new words of ruling RELEASE-0.4.0 are missing']],
    ["0.4.1 in the server's answers at connect", { version: version(VERSION_FORMS.map(([o, n]) => [o, n.replace('"0.4.0"', '"0.4.1"')])) }, ['REF-4'], ['REF-4 mcp legacy initialize 2025-06-18 is not the baseline with the new words of ruling B6 and the new words of ruling RELEASE-0.4.0']],
    ['the version beside the name said as v0.4.0', { version: version(VERSION_FORMS.map(([o, n]) => [o, n.replace('>0.4.0<', '>v0.4.0<')])) }, ['REF-4', 'REF-5'], ['REF-4 page Inbox is not the baseline with the new words of ruling RELEASE-0.4.0']],
    ['the help without its line on MySQL (a build from source without the feature)', { owner: helpWith(null) }, ['REF-7'], ['REF-7 chopmark help is not the baseline with the new words of ruling S1-10 and the new words of ruling R8 and the new words of ruling RELEASE-0.4.0']],
    ['the help naming MySQL without "(preview)"', { owner: helpWith('  Databases this build supports: PostgreSQL, MySQL.\n') }, ['REF-7'], ['REF-7 chopmark help is not the baseline with']],
  ];
  for (const [what, last, fails, said] of cases) {
    const { code, out } = prove(runLast(last), 'REF-4,REF-5,REF-7,REF-9', 1000);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5', 'REF-7', 'REF-9']) assert.match(out, new RegExp(`^${c}\\s+${fails.includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    for (const s of said) assert.ok(out.includes(s), `${what}: the output does not say ${JSON.stringify(s)}: ${out}`);
  }
});

test("PROOF-R-05: REF-6 with the package's new version line and the repository's Cargo.lock passes, naming RELEASE-0.4.0; B0's own, another Cargo.lock, another version, a crate or a feature more fails", () => {
  const exact = prove(runDeps(depsAsNow), 'REF-6');
  assert.equal(exact.code, 0, exact.out);
  assert.match(exact.out, /^REF-6\s+expected \(ruling RELEASE-0\.4\.0\)/m, exact.out);
  for (const said of ['cargo tree (this platform): the version line of ruling RELEASE-0.4.0', 'cargo tree (every platform): the version line', 'the features in the tree (other than serde_json "raw_value"): the version line', 'Cargo.lock (sha256 ']) {
    assert.ok(exact.out.includes(`expected (ruling RELEASE-0.4.0): ${said}`), `${said}: ${exact.out}`);
  }
  const cases: [string, (d: Deps) => void, string[]][] = [
    ["B0's own (the source before the version commit)", () => {}, ['cargo tree (this platform): the version line of ruling RELEASE-0.4.0 (chopmark v0.3.0 (<source>) to chopmark v0.4.0 (<source>)) is missing', 'the Cargo.lock of ruling RELEASE-0.4.0']],
    ['the new line with another Cargo.lock', (d) => (depsAsNow(d), (d.cargoLockSha256 = sha256Of('another lock'))), ['is not the file ruling RELEASE-0.4.0 names']],
    ['0.4.1 in the tree', (d) => (depsAsNow(d), (d.tree = d.tree.replace('chopmark v0.4.0', 'chopmark v0.4.1'))), ['cargo tree (this platform) differs from the baseline with the version line of ruling RELEASE-0.4.0']],
    ['a crate more in the tree of every platform', (d) => (depsAsNow(d), (d.treeAllTargets = `${d.treeAllTargets}├── another v1.0.0\n`)), ['cargo tree (every platform) differs from the baseline with the version line']],
    ['a feature more', (d) => (depsAsNow(d), (d.features = [...d.features.split('\n'), 'serde feature "rc"'].sort().join('\n'))), ['the features in the tree (other than serde_json "raw_value") differ from the baseline with the version line']],
  ];
  for (const [what, edit, said] of cases) {
    const { code, out } = prove(runDeps(edit), 'REF-6', 10);
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-6\s+different\b/m, `${what}: ${out}`);
    for (const s of said) assert.ok(out.includes(s), `${what}: the output does not say ${JSON.stringify(s)}: ${out}`);
  }
});

// ---- Addenda 9 and 10 of the owner's decisions (R32 to R45; R1-rulings-owner-decisions.md) ----------------

/** The review app's script as the build of 22 December serves it: its fifth change in this release (ruling R36). */
const SCRIPT_R36 = scriptOf('c6795fe68fd29f748f28eea27bf9743c1b4232b9ee18e9de5642419c63bcb2e6');
/** The stylesheet's third change in this release (rulings R36, R38 and R43), from the text R1's entry names as new. */
const STYLE_R36 = styleOf('e71adfae8ecbfdf68c28cfa3c4c698c92293c8cf4d0b304a8bab55f317bc861c');
/** Its four edits, in the order the list makes them: each adds rules at the stylesheet's end. */
const STYLE_R36_EDITS = [
  {
    ruling: 'R36',
    old: '.list-foot{height:auto;min-height:var(--h-40);flex-wrap:wrap;row-gap:var(--s-4)}\n',
    new: '.list-foot{height:auto;min-height:var(--h-40);flex-wrap:wrap;row-gap:var(--s-4)}\n@media (min-width:761px){\n .decide:not(.reject) .decide-in{flex-wrap:wrap;row-gap:var(--s-12);padding:var(--s-10) 0}\n .decide:not(.reject) .decide-info{min-width:min(34ch,100%)}\n}\n',
  },
  {
    ruling: 'R38',
    old: ' .decide:not(.reject) .decide-info{min-width:min(34ch,100%)}\n}\n',
    new: ' .decide:not(.reject) .decide-info{min-width:min(34ch,100%)}\n .decide[data-mode=approve] .decide-info{min-width:min(180px,100%)}\n .decide[data-mode=approve] .pass,.decide[data-mode=close] .pass{margin-left:auto;flex:1 1 120px;min-width:0;max-width:240px}\n .decide[data-mode=close] .decide-in{padding:var(--s-16) 0}\n .decide[data-mode=close] .decide-info{flex-basis:100%}\n}\n@media (min-width:761px) and (max-width:1039px),(min-width:1220px) and (max-width:1407px){\n .decide[data-mode=approve] .decide-in{padding:var(--s-16) 0}\n .decide[data-mode=approve] .decide-info{flex-basis:100%}\n}\n',
  },
  {
    ruling: 'R36',
    old: ' .decide[data-mode=approve] .decide-info{flex-basis:100%}\n}\n',
    new: ' .decide[data-mode=approve] .decide-info{flex-basis:100%}\n}\n@media (min-width:761px) and (max-width:1219px){\n .split{grid-template-columns:minmax(0,1fr)}\n .split .detail-pane{display:none}\n .split.show-detail .list-pane{display:none}\n .split.show-detail .detail-pane{display:flex}\n .list-pane{border-right:0}\n .dh .back{display:inline-grid}\n .item[aria-selected=true],.item[aria-current=true]{background:none;box-shadow:none}\n .item[aria-selected=true]::before,.item[aria-current=true]::before{display:none}\n .list div.empty-m{display:grid}\n .split.first-run{display:flex;flex-direction:column;overflow-y:auto}\n .split.first-run .list-pane{flex:none}\n .split.first-run .list{flex:none;overflow:visible}\n .split.first-run .detail-pane{display:flex;flex:none}\n .split.first-run .detail-pane .dh{display:none}\n .split.first-run .dscroll{overflow:visible;flex:none}\n .d-meta{flex-wrap:wrap;height:auto;row-gap:var(--s-6)}\n .sec-h{flex-wrap:wrap}\n}\n',
  },
  {
    ruling: 'R43',
    old: ' .sec-h{flex-wrap:wrap}\n}\n',
    new: ' .sec-h{flex-wrap:wrap}\n}\n.diff th:not(.g) .th-n{width:max-content}\n.fact-v.chips .chip.col{flex-wrap:wrap}\n.cfg{overflow-wrap:anywhere}\n@media (max-width:760px){\n .banner .code{flex-direction:column;align-items:stretch;padding:0 0 var(--s-8)}\n .banner .code pre{padding:var(--s-12)}\n .banner .code .btn{margin:0 0 0 var(--s-12);align-self:flex-start}\n}\n',
  },
];
/** Ruling R44: the case it added to setup-pages.test.ts, a file of the baseline, by its exact name. */
const ADDED_FILE = 'setup-pages.test.ts';
const ADDED_CASE = 'PG-R44-01 (R44): the Postgres Database page never says "preview"';
/** The two Postgres test files written for Addenda 9 and 10, left out of the proof's suite run. */
const AFTER_A10 = [
  { file: 'close-lock-held.test.ts', ruling: 'R33' },
  { file: 'inbox-order.test.ts', ruling: 'R39' },
];

type SuiteMeta = { tests: number; pass: number; skipped: number; failed: string[]; passed?: string[] };
/** The suite's results as the last build gives them: the baseline's, and the cases R44 and R52 added, passed. */
function suiteMetaAsNow(meta: SuiteMeta): void {
  meta.tests += ADDED_ALL.length;
  meta.pass += ADDED_ALL.length;
  meta.passed = [...ADDED_ALL];
}

/** The stylesheet before and after Addenda 9 and 10's edits (or `edits`): its text, and the hash made from it. */
function laterStyle(edits = STYLE_R36_EDITS): { from: { text: string; hash: string }; to: { text: string; hash: string } } {
  const from = ownerStyle().to.text;
  const to = styleWith(from, edits);
  return { from: { text: from, hash: STYLE_R1.hash }, to: { text: to, hash: styleOf(sha256Of(to)).hash } };
}

/**
 * REF-4's items and REF-5's as the build of 22 December serves them, after the owner's decisions: the script a
 * fifth time (R36, from R1 and R2's) and the stylesheet a third time (R36, R38, R43, from R1's). `parts` leaves
 * one out.
 */
function withLaterDecisions(scenario: Record<string, string>, ref5: Record<string, string>, parts: { script?: boolean; style?: boolean } = { script: true, style: true }): void {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  if (parts.script) {
    withScript(scenario, SCRIPT_R36, ref4, { path: true, integrity: true }, SCRIPT_R1);
    withScript(ref5, SCRIPT_R36, () => true, { path: true, integrity: true }, SCRIPT_R1);
  }
  if (parts.style) {
    const { from, to } = laterStyle();
    withStyleMoved(scenario, from, to, ref4);
    withStyleMoved(ref5, from, to);
  }
}

test('PROOF-A10-01: the list holds Addenda 9 and 10 exactly: R36\'s script after R1 and R2\'s, the stylesheet\'s third change after R1\'s, R44\'s case added to setup-pages.test.ts, and the two files left out', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The script: a fifth entry, from the script R1 and R2 name as new.
  assert.deepEqual([list.pageScript[4].ruling, list.pageScript[4].cases, list.pageScript[4].old, list.pageScript[4].new], ['R36', ['REF-4', 'REF-5'], SCRIPT_R1, SCRIPT_R36]);
  assert.ok(typeof list.pageScript[4].name === 'string' && list.pageScript[4].name.length > 20, 'R36: the script entry has a name');
  // It was the source's script until Addenda 11 and 12 changed it once more (PROOF-A11-01 checks the source).
  assert.deepEqual(list.pageScript[5]?.old, SCRIPT_R36, 'the entry after R36\'s does not start from the script R36 names as new');
  assert.deepEqual(itemsNaming(SCRIPT_R36), { ref4: [], ref5: [] }, "the baseline names R36's script already");
  // The stylesheet: a third entry, from R1's text.
  const style = list.pageStyle[2];
  assert.deepEqual([style.ruling, style.cases, style.old, style.new], ['R36, R38, R43', ['REF-4', 'REF-5'], STYLE_R1, STYLE_R36]);
  assert.ok(typeof style.name === 'string' && style.name.length > 20, 'the stylesheet entry has a name');
  assert.deepEqual(style.edits.map((e: { ruling: string; old: string; new: string }) => ({ ruling: e.ruling, old: e.old, new: e.new })), STYLE_R36_EDITS);
  for (const e of style.edits) assert.ok(typeof e.name === 'string' && e.name.length > 20, `the stylesheet's edit of ruling ${e.ruling} has a name`);
  assert.deepEqual([...new Set(STYLE_R36_EDITS.map((e) => e.ruling))].sort().join(', '), style.ruling, "the entry's rulings are its edits' rulings");
  for (const e of STYLE_R36_EDITS) assert.ok(e.new.startsWith(e.old) || e.new.startsWith(e.old.replace(/\}\n$/, '')), `an edit adds rules after its place: ${JSON.stringify(e.old)}`);
  const made = laterStyle().to.text;
  // The text its edits make was the source's stylesheet until Addenda 11 and 12 (PROOF-A11-01 checks the source).
  assert.equal(sha256Of(made), STYLE_R36.sha256);
  assert.deepEqual(list.pageStyle[3]?.old, STYLE_R36, 'the entry after the third does not start from the stylesheet it names as new');
  // R44: one case added to a file of the baseline, by its exact name; the file holds it once.
  assert.deepEqual(list.addedCases?.slice(0, 1).map((a: { ruling: string; file: string; cases: string[] }) => [a.ruling, a.file, a.cases]), [['R44', ADDED_FILE, [ADDED_CASE]]]);
  assert.ok(typeof list.addedCases[0].why === 'string' && list.addedCases[0].why.length > 40, 'the added case says why');
  const source = readFileSync(join(ROOT, 'conformance', 'test', ADDED_FILE), 'utf8');
  assert.equal(source.split(`test('${ADDED_CASE}'`).length - 1, 1, `${ADDED_FILE} does not hold the case once`);
  assert.ok(Object.keys(unpack(readFileSync(join(BASELINE, 'suite.json.gz'))).files).includes(ADDED_FILE), `${ADDED_FILE} is not a file of the baseline`);
  // The two files written for these rulings are left out of the proof's suite run, each under its ruling.
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8'))![1]!;
  for (const a of AFTER_A10) {
    assert.ok(block.includes(`{ file: '${a.file}', ruling: '${a.ruling}' }`), `AFTER_BASELINE does not leave out ${a.file} under ruling ${a.ruling}`);
    assert.ok(existsSync(join(ROOT, 'conformance', 'test', a.file)), `${a.file} is not a file of conformance/test/`);
  }
});

test('PROOF-A10-02: with Addenda 9 and 10 as the build serves them, REF-4 and REF-5 pass, naming R36, R38 and R43, and REF-1 passes with R44\'s case, naming R44; the findings count and name them', () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const named = itemsNaming(SCRIPT_OLD);
  const { code, out } = prove(runLast({}), 'REF-4,REF-5');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  const script = (c: string, n: number) => `expected (ruling R36): the page script of ruling R36, as it intends: ${list.pageScript[4].name}: ${SCRIPT_R1.path} (integrity ${SCRIPT_R1.integrity}) is ${SCRIPT_R36.path} (integrity ${SCRIPT_R36.integrity}) in each of the ${n} items of ${c} that name it`;
  assert.ok(out.includes(`[REF-4] ${script('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_R1.path} is REF-4 asset ${SCRIPT_R36.path})`), out);
  assert.ok(out.includes(`[REF-5] ${script('REF-5', named.ref5.length)}\n`), out);
  const style = (c: string, n: number) => `expected (ruling R36, R38, R43): the stylesheet of ruling R36, R38, R43, as it intends: ${list.pageStyle[2].name}: the stylesheet ${STYLE_R1.hash} is ${STYLE_R36.hash}, its text changed by 4 edits (ruling R36, ruling R38, ruling R36, ruling R43), in each of the ${n} items of ${c} that hold it`;
  assert.ok(out.includes(`[REF-4] ${style('REF-4', named.ref4.length)}\n`), out);
  assert.ok(out.includes(`[REF-5] ${style('REF-5', named.ref5.length)}\n`), out);
  const suite = prove(runWithSuite(), 'REF-1');
  assert.equal(suite.code, 0, suite.out);
  assert.match(suite.out, /^REF-1\s+expected \(.*\bR44\b.*\)/m, suite.out);
  assert.ok(suite.out.includes(`expected (ruling R44, R52): the suite's results: the baseline's 517 tests and the 3 cases that ruling R44, R52 added to files of the baseline, each passed (${ADDED_FILE}: ${ADDED_CASE}; ${ADDED_R52.map(([file, name]) => `${file}: ${name}`).join('; ')}), as ruling R44, R52 intend`), suite.out);
});

test("PROOF-A10-03: R1 and R2's script kept, R36's script in REF-4 only; R1's stylesheet kept, an edit of R36, R38, R43 left out or with one character more, or one page without it, fails REF-4 or REF-5", () => {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const all = () => true;
  type Items = Record<string, string>;
  const styleThen = (edits: typeof STYLE_R36_EDITS, which: (name: string) => boolean = all) => (s: Items, r5: Items) => {
    withLaterDecisions(s, r5, { script: true });
    const { from, to } = laterStyle(edits);
    withStyleMoved(s, from, to, (k) => ref4(k) && which(k));
    withStyleMoved(r5, from, to, which);
  };
  const wider = STYLE_R36_EDITS.map((e, i) => (i === 3 ? { ...e, new: e.new.replace('.cfg{overflow-wrap:anywhere}', '.cfg{overflow-wrap:anywhere;}') } : e));
  for (const [what, later, fails, said] of [
    ["R1 and R2's script kept (the build before Addenda 9 and 10)", (s: Items, r5: Items) => withLaterDecisions(s, r5, { style: true }), ['REF-4', 'REF-5'], 'the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ["R36's script in REF-4 only, R1 and R2's in REF-5", (s: Items, r5: Items) => (withScript(s, SCRIPT_R36, ref4, { path: true, integrity: true }, SCRIPT_R1), withLaterDecisions(s, r5, { style: true })), ['REF-5'], 'page: pending, then approved: the page script of ruling R36 and the page script of ruling R50, R52 are missing'],
    ["R36's path with R1 and R2's integrity", (s: Items, r5: Items) => (withScript(s, SCRIPT_R36, ref4, { path: true }, SCRIPT_R1), withScript(r5, SCRIPT_R36, all, { path: true }, SCRIPT_R1), withLaterDecisions(s, r5, { style: true })), ['REF-4', 'REF-5'], 'and the page script of ruling R36'],
    ["R1's stylesheet kept (the build before Addenda 9 and 10)", (s: Items, r5: Items) => withLaterDecisions(s, r5, { script: true }), ['REF-4', 'REF-5'], 'the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
    ["R43's edit left out, with the hash of what the others make", styleThen(STYLE_R36_EDITS.slice(0, 3)), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["R43's edit with one character more, with the hash of what it makes", styleThen(wider), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["R1's stylesheet kept in one page (History)", styleThen(STYLE_R36_EDITS, (k) => k !== 'REF-4 page History'), ['REF-4'], 'REF-4 page History: the stylesheet of ruling R36, R38, R43 and the stylesheet of ruling R53, R56, R57 are missing'],
  ] as const) {
    const { code, out } = prove(runLast({ later }), 'REF-4,REF-5', 1000);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
  }
});

test("PROOF-A10-04: REF-1 without R44's case, with it failed, with another test in its place, with a test more besides it, or from a capture that keeps no names, fails, naming R44", () => {
  const cases: [string, (m: SuiteMeta) => void, string][] = [
    ["the cases not run (the build's suite before R44)", () => {}, 'the 3 cases that ruling R44, R52 added to files of the baseline did not run (setup-pages.test.ts: PG-R44-01'],
    ["R44's case failed", (m) => ((m.tests += 3), (m.pass += 2), (m.failed = [...m.failed, ADDED_CASE].sort()), (m.passed = ADDED_ALL.slice(1))), "the suite's results differ (the list names 3 added cases, of ruling R44, R52)"],
    ["another test passed in the place of R44's", (m) => ((m.tests += 3), (m.pass += 3), (m.passed = ['PG-R44-02 (R44): another case', ...ADDED_ALL.slice(1)])), 'but not the case the list names, each passed once: setup-pages.test.ts: PG-R44-01'],
    ['a test more besides them', (m) => ((m.tests += 4), (m.pass += 4), (m.passed = [...ADDED_ALL, 'another case'])), "the suite's results differ (the list names 3 added cases, of ruling R44, R52)"],
    ['a capture that keeps no names of passing tests', (m) => ((m.tests += 3), (m.pass += 3), delete m.passed), "this run's capture keeps no names of the tests that passed, so the 3 cases that ruling R44, R52 added cannot be checked"],
  ];
  for (const [what, meta, said] of cases) {
    const { code, out } = prove(runWithSuite(() => {}, meta), 'REF-1');
    assert.equal(code, 1, `${what}: ${out}`);
    assert.match(out, /^REF-1\s+different\b/m, `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out.slice(0, 3000)}`);
  }
});

// ---- Addenda 11 and 12 of the owner's decisions (R46 to R57; R1-rulings-owner-decisions.md) ---------------

/** The review app's script as the last build serves it: its sixth change in this release (rulings R50 and R52). */
const SCRIPT_R50 = scriptOf('6d3ac27ae2555a52666542c723d65e755b11b9130e1b7e18255dbcc63f976394');
/** The stylesheet's fourth change in this release (rulings R53, R56 and R57), from the text the third entry names as new. */
const STYLE_R53 = styleOf('e3bcb29e79c8c69164a868c339ebfa7677b27f4d4c5c61cb20f520316386d601');
/** Its six edits, in the order the list makes them. */
const STYLE_R53_EDITS = [
  { ruling: 'R57', old: '.rc-undo code.ask{font-family:var(--mono);font-size:var(--fs-12);color:var(--text);overflow-wrap:anywhere}\n', new: '.rc-undo code.ask{font-family:var(--mono);font-size:var(--fs-12);color:var(--text);overflow-wrap:anywhere}\n.rc-undo:not(:has(.ask)){max-width:calc(80ch * 12 / 13)}\n' },
  { ruling: 'R57', old: ' .decide:not(.reject) .decide-info{min-width:min(34ch,100%)}\n', new: ' .decide:not(.reject) .decide-info{min-width:min(40ch,100%)}\n .decide:not([data-mode=approve]) .decide-info .one{text-wrap:balance}\n' },
  { ruling: 'R53', old: ' .decide[data-mode=close] .decide-info{flex-basis:100%}\n}\n', new: ' .decide[data-mode=close] .decide-info{flex-basis:100%}\n .decide[data-mode=close] .pass{margin-left:calc(var(--icon) + var(--s-8));flex-basis:0}\n}\n' },
  { ruling: 'R53', old: ' .decide[data-mode=approve] .decide-info{flex-basis:100%}\n}\n', new: ' .decide[data-mode=approve] .decide-info{flex-basis:100%}\n .decide[data-mode=approve] .pass{margin-left:calc(var(--icon) + var(--s-8))}\n}\n' },
  {
    ruling: 'R56',
    old: ' .sec-h{flex-wrap:wrap}\n}\n',
    new: ' .sec-h{flex-wrap:wrap}\n .seg a{flex:0 1 calc((var(--list) - 2 * var(--s-8) - 3 * var(--s-2)) / 4)}\n .list .item{max-width:70ch}\n .dh .back{width:auto;grid-auto-flow:column;gap:var(--s-6);padding:0 var(--s-8) 0 var(--s-6)}\n .dh .back::after{content:attr(aria-label);font-size:var(--fs-12);line-height:var(--lh-16)}\n}\n',
  },
  { ruling: 'R53', old: ' .banner .code .btn{margin:0 0 0 var(--s-12);align-self:flex-start}\n}\n', new: ' .banner .code .btn{margin:0 0 0 var(--s-12);align-self:flex-start}\n}\n@media (max-width:360px){\n .decide[data-mode=close] .pass{flex-basis:100%}\n .decide[data-mode=close] .decide-actions{width:100%}\n}\n' },
];
/** Ruling R52: the Database page's box of the table of tables, a named region a keyboard can reach and scroll. */
const DB_ITEM = 'REF-4 page Database';
const DB_REGION_OLD = '<div class="tbl rows">⏎\n<table class="grid" aria-label="Tables the agent may change">⏎\n';
const DB_REGION_NEW = '<div class="tbl rows" role="region" tabindex="0" aria-label="Tables the agent may change, scrolls sideways">⏎\n<table class="grid" aria-label="Tables the agent may change">⏎\n';
/** Ruling R52: the cases it added to files of the baseline (page-decide.test.ts's are in a file left out). */
const ADDED_R52: [string, string][] = [
  ['app-script.test.ts', 'PG-R52-06 (R52): the script holds the sentence "Try now" says when the database is still not reachable: "Still not reachable."'],
  ['setup-pages.test.ts', 'PG-R52-03 (R52): the Database page\'s tables box is a named region a keyboard can reach and scroll (role="region", tabindex="0", aria-label "Tables the agent may change, scrolls sideways")'],
];
/** Every case the rulings added to files of the baseline, in the list's order. */
const ADDED_ALL = [ADDED_CASE, ...ADDED_R52.map(([, name]) => name)];

/** The stylesheet before and after Addenda 11 and 12's edits (or `edits`): its text, and the hash made from it. */
function lastStyle(edits = STYLE_R53_EDITS): { from: { text: string; hash: string }; to: { text: string; hash: string } } {
  const from = laterStyle().to.text;
  const to = styleWith(from, edits);
  return { from: { text: from, hash: STYLE_R36.hash }, to: { text: to, hash: styleOf(sha256Of(to)).hash } };
}

/**
 * REF-4's items and REF-5's as the last build serves them, after Addenda 9 and 10: the script a sixth time (R50 and
 * R52, from R36's), the stylesheet a fourth time (R53, R56, R57, from the third entry's) and the Database page's
 * region (R52). `parts` leaves one out.
 */
function withLastDecisions(scenario: Record<string, string>, ref5: Record<string, string>, parts: { script?: boolean; style?: boolean; region?: boolean } = { script: true, style: true, region: true }): void {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  if (parts.script) {
    withScript(scenario, SCRIPT_R50, ref4, { path: true, integrity: true }, SCRIPT_R36);
    withScript(ref5, SCRIPT_R50, () => true, { path: true, integrity: true }, SCRIPT_R36);
  }
  if (parts.style) {
    const { from, to } = lastStyle();
    withStyleMoved(scenario, from, to, ref4);
    withStyleMoved(ref5, from, to);
  }
  if (parts.region) scenario[DB_ITEM] = once(scenario[DB_ITEM]!, DB_REGION_OLD, DB_REGION_NEW, DB_ITEM);
}

test("PROOF-A11-01: the list holds Addenda 11 and 12 exactly: R50 and R52's script after R36's, the stylesheet's fourth change after the third, R52's region on the Database page, and R52's two cases added to files of the baseline", () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  // The script: a sixth entry, the last, from the script R36 names as new to the one the source holds.
  assert.equal(list.pageScript.length, 6, 'six "pageScript" entries');
  assert.deepEqual([list.pageScript[5].ruling, list.pageScript[5].cases, list.pageScript[5].old, list.pageScript[5].new], ['R50, R52', ['REF-4', 'REF-5'], SCRIPT_R36, SCRIPT_R50]);
  assert.ok(typeof list.pageScript[5].name === 'string' && list.pageScript[5].name.length > 20, 'R50, R52: the script entry has a name');
  assert.equal(createHash('sha256').update(readFileSync(join(ROOT, 'assets', 'app.js'))).digest('hex'), SCRIPT_R50.sha256, 'assets/app.js is not the script R50 and R52 name as new');
  assert.ok(readFileSync(join(ROOT, 'assets', 'app.js'), 'utf8').includes("say('Still not reachable.')"), 'the script does not say "Still not reachable."');
  assert.deepEqual(itemsNaming(SCRIPT_R50), { ref4: [], ref5: [] }, "the baseline names R50 and R52's script already");
  // The stylesheet: a fourth entry, the last, from the third's text; its edits make the source's stylesheet.
  assert.equal(list.pageStyle.length, 4, 'four "pageStyle" entries');
  const style = list.pageStyle[3];
  assert.deepEqual([style.ruling, style.cases, style.old, style.new], ['R53, R56, R57', ['REF-4', 'REF-5'], STYLE_R36, STYLE_R53]);
  assert.ok(typeof style.name === 'string' && style.name.length > 20, 'the stylesheet entry has a name');
  assert.deepEqual(style.edits.map((e: { ruling: string; old: string; new: string }) => ({ ruling: e.ruling, old: e.old, new: e.new })), STYLE_R53_EDITS);
  for (const e of style.edits) assert.ok(typeof e.name === 'string' && e.name.length > 20, `the stylesheet's edit of ruling ${e.ruling} has a name`);
  assert.deepEqual([...new Set(STYLE_R53_EDITS.map((e) => e.ruling))].sort().join(', '), style.ruling, "the entry's rulings are its edits' rulings");
  const made = lastStyle().to.text;
  assert.equal(made, readFileSync(join(ROOT, 'assets', 'app.css'), 'utf8'), "the four entries' edits do not make assets/app.css");
  assert.equal(sha256Of(made), STYLE_R53.sha256);
  // R52: one "sentences" entry on REF-4's Database page, before the version commit's; the source makes the region.
  const r52 = list.sentences.filter((e: { ruling: string }) => e.ruling === 'R52');
  assert.deepEqual(r52.map((e: { old: string; new: string; items: Item[] }) => [e.old, e.new, e.items]), [[DB_REGION_OLD, DB_REGION_NEW, [{ case: 'REF-4', item: DB_ITEM }]]]);
  assert.ok(typeof r52[0].name === 'string' && r52[0].name.length > 20, 'R52: the entry has a name');
  const scenarios = unpackScenarios(readFileSync(join(BASELINE, 'scenarios.json.gz')));
  assert.equal(scenarios.items[DB_ITEM].split(DB_REGION_OLD).length - 1, 1, "the baseline's Database page holds the box once");
  assert.deepEqual(Object.entries(scenarios.items as Record<string, string>).filter(([, t]) => t.includes(DB_REGION_OLD)).map(([k]) => k), [DB_ITEM], 'another item holds the box, so the entry must list it');
  assert.ok(readFileSync(join(ROOT, 'src', 'setup.rs'), 'utf8').includes('<div class=\\"tbl rows\\" role=\\"region\\" tabindex=\\"0\\" aria-label=\\"Tables the agent may change, scrolls sideways\\">'), 'src/setup.rs does not make the region');
  // R52: two cases added to files of the baseline, after R44's; each file holds its case once.
  assert.deepEqual(list.addedCases.slice(1).map((a: { ruling: string; file: string; cases: string[] }) => [a.ruling, a.file, a.cases]), ADDED_R52.map(([file, name]) => ['R52', file, [name]]));
  const files = Object.keys(unpack(readFileSync(join(BASELINE, 'suite.json.gz'))).files);
  for (const [file, name] of ADDED_R52) {
    const source = readFileSync(join(ROOT, 'conformance', 'test', file), 'utf8');
    const quoted = `test('${name.replaceAll("'", "\\'")}'`;
    assert.equal(source.split(quoted).length - 1, 1, `${file} does not hold the case once: ${quoted}`);
    assert.ok(files.includes(file), `${file} is not a file of the baseline`);
  }
  for (const a of list.addedCases) assert.ok(typeof a.why === 'string' && a.why.length > 40, `${a.file}: the added case says why`);
  // R52's cases in page-decide.test.ts are in a file the proof's suite run leaves out.
  const block = /const AFTER_BASELINE = \[([\s\S]*?)\];/.exec(readFileSync(join(ROOT, 'tools', 'prove-refactor.mjs'), 'utf8'))![1]!;
  assert.ok(block.includes("{ file: 'page-decide.test.ts', ruling: 'X1' }"), 'page-decide.test.ts is not left out');
});

test("PROOF-A11-02: with Addenda 11 and 12 as the last build serves them, REF-4 and REF-5 pass, naming R50, R52, R53, R56 and R57, and the findings count and name them", () => {
  const list = JSON.parse(readFileSync(LIST, 'utf8'));
  const named = itemsNaming(SCRIPT_OLD);
  const { code, out } = prove(runLast({}), 'REF-4,REF-5');
  assert.equal(code, 0, out);
  assert.match(out, /^REF-4\s+expected \(ruling B6, C1, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1, X6, Y1\)/m, out);
  assert.match(out, /^REF-5\s+expected \(ruling P2-2, P3-H1, R1, R2, R36, R38, R43, R50, R52, R53, R56, R57, RELEASE-0\.4\.0, U1, U4, U7, U8, X1\)/m, out);
  const script = (c: string, n: number) => `expected (ruling R50, R52): the page script of ruling R50, R52, as it intends: ${list.pageScript[5].name}: ${SCRIPT_R36.path} (integrity ${SCRIPT_R36.integrity}) is ${SCRIPT_R50.path} (integrity ${SCRIPT_R50.integrity}) in each of the ${n} items of ${c} that name it`;
  assert.ok(out.includes(`[REF-4] ${script('REF-4', named.ref4.length)}, the script's own response among them (REF-4 asset ${SCRIPT_R36.path} is REF-4 asset ${SCRIPT_R50.path})`), out);
  assert.ok(out.includes(`[REF-5] ${script('REF-5', named.ref5.length)}\n`), out);
  const style = (c: string, n: number) => `expected (ruling R53, R56, R57): the stylesheet of ruling R53, R56, R57, as it intends: ${list.pageStyle[3].name}: the stylesheet ${STYLE_R36.hash} is ${STYLE_R53.hash}, its text changed by 6 edits (ruling R57, ruling R57, ruling R53, ruling R53, ruling R56, ruling R53), in each of the ${n} items of ${c} that hold it`;
  assert.ok(out.includes(`[REF-4] ${style('REF-4', named.ref4.length)}\n`), out);
  assert.ok(out.includes(`[REF-5] ${style('REF-5', named.ref5.length)}\n`), out);
  assert.ok(out.includes(`[REF-4] expected (ruling R52, RELEASE-0.4.0): ${DB_ITEM}, as ruling R52, RELEASE-0.4.0 intends`), out);
});

test("PROOF-A11-03: R36's script kept, R50 and R52's in REF-4 only; the third stylesheet kept, an edit of the fourth left out or with one character more, or one page without it; the Database page without R52's region, or with it but no tabindex, fails REF-4 or REF-5", () => {
  const ref4 = (name: string) => name.startsWith('REF-4 ');
  const all = () => true;
  type Items = Record<string, string>;
  const styleThen = (edits: typeof STYLE_R53_EDITS, which: (name: string) => boolean = all) => (s: Items, r5: Items) => {
    withLastDecisions(s, r5, { script: true, region: true });
    const { from, to } = lastStyle(edits);
    withStyleMoved(s, from, to, (k) => ref4(k) && which(k));
    withStyleMoved(r5, from, to, which);
  };
  const wider = STYLE_R53_EDITS.map((e, i) => (i === 1 ? { ...e, new: e.new.replace('min(40ch,100%)', 'min(40ch, 100%)') } : e));
  const dbSaid = `${DB_ITEM} is not the baseline with the new words of ruling R52 and the new words of ruling RELEASE-0.4.0`;
  for (const [what, last3, fails, said] of [
    ["R36's script kept (the build before Addenda 11 and 12)", (s: Items, r5: Items) => withLastDecisions(s, r5, { style: true, region: true }), ['REF-4', 'REF-5'], 'the page script of ruling R50, R52 is missing'],
    ["R50 and R52's script in REF-4 only, R36's in REF-5", (s: Items, r5: Items) => (withScript(s, SCRIPT_R50, ref4, { path: true, integrity: true }, SCRIPT_R36), withLastDecisions(s, r5, { style: true, region: true })), ['REF-5'], 'page: pending, then approved: the page script of ruling R50, R52 is missing'],
    ['the third stylesheet kept (the build before Addenda 11 and 12)', (s: Items, r5: Items) => withLastDecisions(s, r5, { script: true, region: true }), ['REF-4', 'REF-5'], 'the stylesheet of ruling R53, R56, R57 is missing'],
    ["R53's last edit left out, with the hash of what the others make", styleThen(STYLE_R53_EDITS.slice(0, 5)), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ["R57's second edit with one character more, with the hash of what it makes", styleThen(wider), ['REF-4', 'REF-5'], 'is not the baseline with'],
    ['the third stylesheet kept in one page (History)', styleThen(STYLE_R53_EDITS, (k) => k !== 'REF-4 page History'), ['REF-4'], 'REF-4 page History: the stylesheet of ruling R53, R56, R57 is missing'],
    ["the Database page without R52's region (the build before R52)", (s: Items, r5: Items) => withLastDecisions(s, r5, { script: true, style: true }), ['REF-4'], dbSaid],
    ["R52's region without its tabindex", (s: Items, r5: Items) => (withLastDecisions(s, r5, { script: true, style: true }), (s[DB_ITEM] = once(s[DB_ITEM]!, DB_REGION_OLD, DB_REGION_NEW.replace(' tabindex="0"', ''), DB_ITEM))), ['REF-4'], dbSaid],
  ] as const) {
    const { code, out } = prove(runLast({ last3 }), 'REF-4,REF-5', 1000);
    assert.equal(code, 1, `${what}: ${out}`);
    for (const c of ['REF-4', 'REF-5']) assert.match(out, new RegExp(`^${c}\\s+${(fails as readonly string[]).includes(c) ? 'different' : 'expected'}\\b`, 'm'), `${what}: ${out}`);
    assert.ok(out.includes(said), `${what}: the output does not say ${JSON.stringify(said)}: ${out}`);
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
  assert.match(out, /REF-7 chopmark help, as plan R9 and ruling S1-10, R8, RELEASE-0\.4\.0 intend/, out);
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
