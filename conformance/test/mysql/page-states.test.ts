// Rulings U4 to U8 of the page states (20 December 2026), on a MySQL install. Written by the test
// author before the build. The Postgres side (U1 to U4) is in ../page-states.test.ts.
//
//   MY-U4-01  a long socket path: the Database page lets the value break inside its box at every
//             width; the sidebar card names the engine and the word "socket", not the path
//   MY-U5-01  "cannot decide" has one name: the status chip (the warning chip), the Inbox and
//             History items, the page title, the Timeline and the decision bar as a phone shows it
//             carry the chip's words, which are the banner's lead words, and never "Checking"
//   MY-U5-02  its banner is short (at most 400 characters outside the message box), says not to
//             ask the agent to propose it again, and gives what Chopmark found in the message box
//             with Copy
//   MY-U5-03  a change Chopmark is still settling keeps "Checking", shown neutral
//   MY-U6-01  the receipt of an applied insert offers no undo, and says an insert on MySQL cannot
//             be undone through Chopmark; the receipt of an applied update still offers its undo
//   MY-U7-01  the note on the columns MySQL sets itself is shown at every width (markup and
//             stylesheet)
//   MY-U7-02  the note on generated columns has a heading, and its sentences start with a capital
//   MY-U7-03  a column name is shown without MySQL's quote marks (the subtitle, the column chips,
//             the table's header)
//   MY-U8-01  the Agent page: a refused call shows its reason, and its tool name is an element of
//             its own that breaks or has a column sized to it, so it cannot run into "Refused"
//   MY-U8-02  History: an applied change without a transaction id shows no bare "tx"
//   MY-U8-03  a "Not applied" page has its cause in the heading and the message for the agent in
//             the box with Copy; no message box without Copy holds Chopmark's own reason
//   MY-U8-04  the Database page: a table's limits are one short line (at most 80 characters), and
//             the long sentence about deletes stands once
//
// The rulings of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md), on the
// same pages:
//
//   MY-R3-01  an update of a table with an ON UPDATE time: the column MySQL sets is not a flagged
//             value, not in "Columns that change", not in the subtitle, not in the flag count; one
//             plain line names it, says the database sets it and that the agent did not ask for it
//   MY-R3-02  the same for a stored generated column
//   MY-R3-03  an insert: the "Filled in by the database" chips are still there, and the time the
//             database fills is not a flagged value
//   MY-R4-01  the Database page says once that this build takes no deletes on MySQL, and once that
//             an insert cannot be undone through Chopmark
//   MY-R4-02  a waiting insert says, before it is approved (and before the passphrase), that once
//             written it cannot be undone through Chopmark
//   MY-R4-03  the receipt of an applied insert says so with no undo control and no undo arrow
//   MY-R6-01  a change Chopmark is still settling is not under "Needs a look" and not in its count,
//             and its decision bar's icon is neutral; (R1) it offers none of the three actions that
//             close a change Chopmark cannot decide (the rest of R1: close-unknown.test.ts); (R41,
//             Addendum 10) it sits in a group of its own, "Being checked" with its count, between
//             "Needs a look" and "Waiting for you", and "Waiting for you" counts only the changes a
//             person can decide, as the header and the sidebar's badge do
//   MY-R6-02  the "cannot decide" page names the row to look at outside the long box and marks it
//             in the table; it says no "Checking", nothing of looking again, no "not known yet";
//             the box of what Chopmark found says it is for the person, not the agent
//   MY-R6-03  a "Not applied" heading gives its cause: two causes, two headings, each more than the result
//   MY-R6-04  the note on computed columns opens with short sentences (at most 25 words each)
//   MY-R6-05  the Database page's note on deletes says "this build" and points at nothing ("this
//             one"), and does not say "release"
//
// Addendum 10 of the owner's decisions (the capture of the final build, 22 December 2026):
//
//   MY-R44-01  the Database page says once "MySQL support in this release is a preview.", in the
//              paragraph that states this build's limits (no deletes on MySQL)
//   MY-R45-01  an update of two cells of app.orders, where MySQL computes total: the Checked fact says
//              "in 2 changed cells", not 3 (the column MySQL computes is not a cell the agent changes)
//   MY-R34-05  (R34 on the Timeline) the Timeline of a change after an unsure COMMIT, still being
//              checked or one Chopmark cannot decide, says "Chopmark did not learn whether it was
//              written" and never that Chopmark reads the database "to find out"
//
// Addendum 11 of the owner's decisions (four reviews of the new screens, 22 December 2026), written by
// the test author before the build:
//
//   MY-R51-01  the Database page's Server fact holds the version, then a chip of the neutral class
//              ("chip", as "Checking" has) that reads "Preview"; the sentence of R44 stays
//   MY-R52-03  the Database page's tables box is a named region a keyboard can reach and scroll
//              (role="region", tabindex="0", aria-label "Tables the agent may change, scrolls sideways")
//   MY-R52-04  each row the "cannot decide" banner names to look at holds a visually hidden "to look
//              at" in its header cell and has tabindex="-1"
//
// R50 (Addendum 11) changed MY-R6-01 through the shared beingCheckedProblems: the Inbox header must
// also end with "· 1 being checked" (it read only "N waiting" and the badge).
//
// The states are reached as the capture of 20 December did (ui-states/scripts/groupA.ts): init
// through the fault proxy; a lost reply to COMMIT, then the row changed by another session, read
// by recovery until it says "cannot decide"; a COMMIT that never reached the server; a marker row
// Chopmark did not seal; then serve started again with recovery every 10 minutes, and one more lost
// reply that stays "Checking".
//
// What a test without a browser cannot see: how the page looks. MY-U4-01, MY-U7-01 and MY-U8-01
// read the stylesheet's rules (helpers/page-states.ts says how far), not a drawn page.

import assert from 'node:assert/strict';
import { dirname } from 'node:path';
import { after, before, test } from 'node:test';
import { decodeHtml, waitFor } from '../helpers/chopmark.ts';
import * as C from '../helpers/closing.ts';
import * as P from '../helpers/page-states.ts';
import { hexText } from './helpers/inspect.ts';
import { PASSPHRASE, restartServe, startMysqlScenario, type MysqlScenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(60) NOT NULL,
  plan VARCHAR(20) NOT NULL,
  \`Region\` VARCHAR(20) NULL,
  note TEXT NULL,
  updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
) ENGINE=InnoDB;
INSERT INTO customers (id, name, plan, \`Region\`, note, updated_at) VALUES
 (41, 'Harbour Bakery', 'free', 'North', NULL, '2026-11-30 09:15:00.000000'),
 (42, 'Hill Road Garage', 'free', 'North', 'Asked for an invoice.', '2026-12-01 10:00:00.000000'),
 (43, 'Lakeside Clinic', 'team', 'South', NULL, '2026-12-02 11:30:00.000000'),
 (44, 'Mill Lane Books', 'free', 'East', NULL, '2026-12-03 08:00:00.000000'),
 (47, 'Orchard Vets', 'pro', 'East', NULL, '2026-12-06 16:20:00.000000');
CREATE TABLE orders (
  id INT PRIMARY KEY,
  customer_id INT NOT NULL,
  qty INT NOT NULL,
  unit_price DECIMAL(10,2) NOT NULL,
  status VARCHAR(20) NOT NULL,
  total DECIMAL(12,2) AS (qty * unit_price) STORED,
  label VARCHAR(40) AS (CONCAT('Order ', id)) VIRTUAL,
  CONSTRAINT qty_positive CHECK (qty > 0),
  KEY orders_customer ((customer_id * 1))
) ENGINE=InnoDB;
INSERT INTO orders (id, customer_id, qty, unit_price, status) VALUES (1001, 41, 3, 12.50, 'open'), (1002, 42, 1, 240.00, 'open');
CREATE TABLE payouts (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL) ENGINE=InnoDB;
INSERT INTO payouts VALUES (1, 'queued'), (2, 'queued'), (3, 'queued'), (4, 'queued');
`;
const TABLES = ['app.customers', 'app.orders', 'app.payouts'];
/** Recovery waits 10 minutes: an unknown change stays unknown. */
const SLOW = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '600000', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
/** Recovery every 0.3 s: it reads the unknown changes many rounds. */
const FAST = { CHOPMARK_LIMIT_LOCK_TIMEOUT_MS: '1500', CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS: '300', CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS: '200' };
const CANNOT = 'cannot decide this from the database';
/** What recovery found for the "cannot decide" change, in its reason. */
const FOUND = 'holds neither its value from before the change';
/** Words of the long sentence about deletes on the Database page. */
const DELETES = 'cannot see which other tables refer';

/** The most text the "cannot decide" banner may hold outside its message box. */
const BANNER_MAX = 400;
/** The most text one table's limits may hold on the Database page. */
const LIMITS_MAX = 80;

let s: MysqlScenario;
const ids: Record<'applied' | 'inserted' | 'forged' | 'cannot' | 'seen' | 'pending' | 'computed' | 'checking' | 'waitingInsert', string> = {} as never;

async function status(id: string): Promise<any> {
  return s.agent.call('status', { change_id: id });
}

async function approve(id: string): Promise<void> {
  const r = await s.browser.decide(id, 'approve', PASSPHRASE);
  assert.equal(r.status, 303, `approving ${id} gave ${r.status}`);
}

/** Proposes payouts set to sent, and approves it while the proxy loses the reply to COMMIT (after the server got it) or the COMMIT itself (before). */
async function lost(rows: number[], fault: 'drop-after' | 'drop-before'): Promise<string> {
  const p = await s.agent.call('propose', { table: 'app.payouts', reason: `Mark payouts ${rows.join(' and ')} as sent.`, operations: rows.map((id) => ({ key: { id: String(id) }, set: { status: 'sent' } })) });
  const fired = s.proxy!.arm('COMMIT', fault);
  await approve(p.change_id);
  await fired;
  return p.change_id;
}

before(async () => {
  s = await startMysqlScenario({ schema: SCHEMA, tables: TABLES, viaProxy: true, serveEnv: SLOW });
  const propose = async (table: string, reason: string, operations: unknown[]) => (await s.agent.call('propose', { table, reason, operations })).change_id as string;
  ids.applied = await propose('app.customers', 'Lakeside Clinic moved to the pro plan.', [{ key: { id: '43' }, set: { plan: 'pro' } }]);
  await approve(ids.applied);
  ids.inserted = await propose('app.customers', 'Add the customer who signed up by phone.', [{ insert: { name: 'Canal Wharf Studio', plan: 'free', Region: 'North' } }]);
  await approve(ids.inserted);
  assert.deepEqual([(await status(ids.applied)).status, (await status(ids.inserted)).status], ['applied', 'applied']);
  // Not applied: a row for the change in chopmark.applied that Chopmark did not seal (audit-write-forged-marker.test.ts).
  const forged = await s.agent.call('propose', { table: 'app.customers', reason: 'Orchard Vets moved to the South region.', operations: [{ key: { id: '47' }, set: { Region: 'South' } }] });
  ids.forged = forged.change_id;
  const sealed = (await s.db.value("SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'chopmark' AND TABLE_NAME = 'applied' AND COLUMN_NAME = 'mac'")) === '1';
  await s.db.exec(
    sealed
      ? `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at, mac) VALUES (${hexText(forged.change_id)}, ${hexText(forged.digest)}, 'nobody', UTC_TIMESTAMP(6), SHA2(CONCAT(${hexText(forged.change_id)}, ${hexText(forged.digest)}), 256))`
      : `INSERT INTO chopmark.applied (change_id, digest, approver, applied_at) VALUES (${hexText(forged.change_id)}, ${hexText(forged.digest)}, 'nobody', UTC_TIMESTAMP(6))`,
  );
  await approve(ids.forged);
  assert.equal((await status(ids.forged)).status, 'not applied', 'the state: a marker row Chopmark did not seal');
  // Unknown, then "cannot decide": committed, the reply lost, then the application changes row 1.
  ids.cannot = await lost([1, 2], 'drop-after');
  await s.db.exec("UPDATE app.payouts SET status = 'held' WHERE id = 1");
  // Unknown, then not applied: the COMMIT never reached the server.
  ids.seen = await lost([3], 'drop-before');
  ids.pending = await propose('app.customers', 'Hill Road Garage and Mill Lane Books paid for the pro plan.', [
    { key: { id: '42' }, set: { plan: 'pro', note: null } },
    { key: { id: '44' }, set: { plan: 'pro', Region: 'South' } },
  ]);
  ids.waitingInsert = await propose('app.customers', 'Add the florist who signed up at the market.', [{ insert: { name: 'Quay Street Florist', plan: 'free', Region: 'East' } }]);
  ids.computed = await propose('app.orders', 'Order 1001 is for four boxes; order 1002 was cancelled.', [
    { key: { id: '1001' }, set: { qty: '4' } },
    { key: { id: '1002' }, set: { status: 'cancelled' } },
  ]);
  // Recovery, many rounds.
  await restartServe(s, FAST);
  await waitFor(
    `the change to say "${CANNOT}" and the other to leave unknown`,
    async () => String((await status(ids.cannot)).status_reason).includes(CANNOT) && (await status(ids.seen)).status !== 'unknown',
    120_000,
    300,
  );
  assert.equal((await status(ids.seen)).status, 'not applied', 'the state: the COMMIT never reached the server');
  // Recovery waits 10 minutes again; one more lost reply stays "Checking".
  await restartServe(s, SLOW);
  ids.checking = await lost([4], 'drop-after');
  assert.equal((await status(ids.checking)).status, 'unknown', 'the state: an outcome Chopmark is still settling');
  assert.equal((await status(ids.cannot)).status, 'unknown', 'the state: cannot decide');
});

after(async () => {
  await s?.stop();
});

async function page(path: string): Promise<string> {
  const r = await s.browser.get(s.browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status}`);
  return r.text;
}

function item(html: string, id: string): string {
  const m = new RegExp(`<a class="item" id="opt-${id}"`).exec(html);
  assert.ok(m, `the list holds ${id}`);
  return P.outer(html, m.index);
}

const classOf = (element: string) => P.attrsOfElement(element).class ?? '';
const lower = (text: string) => text.toLowerCase();

/** The status chip of a change's page: its classes and its words. */
function statusChip(html: string): { cls: string; words: string } {
  const meta = P.byClass(html, 'd-meta', 'div')[0] ?? '';
  const chip = P.byClass(meta, 'chip', 'span')[0] ?? '';
  return { cls: classOf(chip), words: P.text(chip) };
}

/** The banner whose heading is #bnH. */
function bannerOf(html: string): string {
  const banner = P.byClass(html, 'banner', 'section').find((b) => b.includes('id="bnH"'));
  assert.ok(banner, 'the page has a banner');
  return banner;
}

test('MY-U4-01 (U4): a long socket path: the Database page lets the value break inside its box at every width; the sidebar card names the engine and "socket", not the path', async () => {
  const path = s.proxy!.path;
  assert.ok(path.length >= 40, `the state: a long socket path (${path.length} characters)`);
  const problems: string[] = [];
  const db = await page('/database');
  const at = db.indexOf(path, db.indexOf('class="facts'));
  assert.ok(at >= 0, `the Database page shows the socket path ${path} among its facts`);
  const chain = P.chainAt(db, at);
  const rules = P.parseCss(P.styleOf(db));
  for (const width of [390, 1440]) {
    if (!P.breaksLongWords(rules, chain, width)) problems.push(`${width} px: the value (${chain.slice(0, 3).map((n) => `<${n.name} class="${n.attrs.class ?? ''}">`).join(' in ')}) does not break a long value inside its box (no overflow-wrap:anywhere or word-break), so it is drawn over its neighbour`);
  }
  const card = P.byClass(await page('/'), 'ws', 'a')[0] ?? '';
  const words = P.text(card);
  if (!/MySQL/.test(words) || !/\bsocket\b/i.test(words)) problems.push(`the sidebar card does not name the engine and the word "socket": ${JSON.stringify(words)}`);
  if (card.includes(path) || card.includes(dirname(path))) problems.push('the sidebar card shows the socket path');
  assert.deepEqual(problems, []);
});

test('MY-U5-01 (U5): "cannot decide" has one name: the warning chip and the banner\'s lead words on the chip, the Inbox and History items, the title, the Timeline and the phone\'s decision bar; never "Checking"', async () => {
  const id = ids.cannot;
  const problems: string[] = [];
  const html = await page(`/changes/${id}`);
  const chip = statusChip(html);
  const w = chip.words;
  if (!/\bwarn\b/.test(chip.cls)) problems.push(`the status chip is not the warning chip: class "${chip.cls}"`);
  if (!w || /checking/i.test(w)) problems.push(`the status chip says ${JSON.stringify(w)}`);
  const lead = P.text(P.byId(html, 'bnH') ?? '');
  if (!lower(lead).includes(lower(w))) problems.push(`the banner's lead ${JSON.stringify(lead)} does not hold the chip's words ${JSON.stringify(w)}`);
  const title = decodeHtml(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '');
  if (/checking/i.test(title) || !lower(title).includes(lower(w))) problems.push(`the page title: ${JSON.stringify(title)}`);
  const timeline = P.text(P.byClass(html, 'timeline', 'ol')[0] ?? '');
  if (/checking/i.test(timeline) || !lower(timeline).includes(lower(w))) problems.push(`the Timeline: ${JSON.stringify(timeline)}`);
  const phone = P.text(P.without(P.byClass(html, 'decide', 'div')[0] ?? '', 'dk-only'));
  if (/checking/i.test(phone) || !lower(phone).includes(lower(w))) problems.push(`the decision bar as a phone shows it: ${JSON.stringify(phone)}`);
  for (const [where, list] of [['the Inbox', '/?pane=list'], ['History', '/history']] as const) {
    const it = item(await page(list), id);
    const itChip = P.byClass(it, 'chip', 'span')[0] ?? '';
    if (!/\bwarn\b/.test(classOf(itChip)) || lower(P.text(itChip)) !== lower(w)) problems.push(`${where}: the item's chip is ${JSON.stringify(P.text(itChip))} (class "${classOf(itChip)}"), not the warning chip with ${JSON.stringify(w)}`);
    if (/checking/i.test(P.text(it))) problems.push(`${where}: the item says ${JSON.stringify(P.text(it))}`);
  }
  const record = decodeHtml(/<title>([\s\S]*?)<\/title>/.exec(await page(`/changes/${id}?in=history`))?.[1] ?? '');
  if (/checking/i.test(record) || !lower(record).includes(lower(w))) problems.push(`the title in History: ${JSON.stringify(record)}`);
  assert.deepEqual(problems, []);
});

test(`MY-U5-02 (U5): the "cannot decide" banner is short (at most ${BANNER_MAX} characters outside its message box), says not to ask the agent to propose it again, and gives what Chopmark found in the message box with Copy`, async () => {
  const reason = String((await status(ids.cannot)).status_reason);
  assert.ok(reason.includes(FOUND), `the state: recovery's reason says what it found: ${reason}`);
  const banner = bannerOf(await page(`/changes/${ids.cannot}`));
  const problems: string[] = [];
  const own = P.text(P.without(banner, 'msgbox'));
  if (own.length > BANNER_MAX) problems.push(`the banner holds ${own.length} characters outside its message box, more than ${BANNER_MAX}: ${JSON.stringify(own)}`);
  if (!/\bpropose\b[^.]*\bagain\b/i.test(own)) problems.push(`the banner does not say not to ask the agent to propose it again: ${JSON.stringify(own)}`);
  const box = P.byClass(banner, 'msgbox').find((b) => P.text(b).includes(FOUND));
  if (!box) problems.push(`what Chopmark found is not in a message box: ${JSON.stringify(banner.slice(0, 800))}`);
  else if (![...box.matchAll(/\sdata-copy="([^"]*)"/g)].some((m) => decodeHtml(m[1]!).includes(FOUND))) problems.push('the message box has no Copy for what Chopmark found');
  assert.deepEqual(problems, []);
});

test('MY-U5-03 (U5): a change Chopmark is still settling keeps "Checking", shown neutral', async () => {
  const id = ids.checking;
  const problems: string[] = [];
  const html = await page(`/changes/${id}`);
  const chip = statusChip(html);
  if (chip.words !== 'Checking') problems.push(`the status chip says ${JSON.stringify(chip.words)}`);
  if (/\b(?:warn|bad)\b/.test(chip.cls)) problems.push(`the status chip is not neutral: class "${chip.cls}"`);
  const title = decodeHtml(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '');
  if (!/, checking · /.test(title)) problems.push(`the page title: ${JSON.stringify(title)}`);
  const it = item(await page('/?pane=list'), id);
  const itChip = P.byClass(it, 'chip', 'span')[0] ?? '';
  if (P.text(itChip) !== 'Checking' || /\b(?:warn|bad)\b/.test(classOf(itChip))) problems.push(`the Inbox item's chip: ${JSON.stringify(P.text(itChip))}, class "${classOf(itChip)}"`);
  assert.deepEqual(problems, []);
});

test('MY-U6-01 (U6): the receipt of an applied insert offers no undo, and says an insert on MySQL cannot be undone through Chopmark; the receipt of an applied update still offers its undo', async () => {
  const id = ids.inserted;
  const problems: string[] = [];
  // The update's receipt offers what it offered.
  const update = await page(`/changes/${ids.applied}?in=history`);
  if (!update.includes(`<code class="ask">Undo Chopmark change ${ids.applied}.</code>`)) problems.push('the update\'s receipt no longer offers its undo request');
  if (!update.includes(`data-copy="Undo Chopmark change ${ids.applied}." data-copy-label="Undo request"`)) problems.push('the update\'s undo request has no Copy');
  for (const q of ['?in=history', '']) {
    const html = await page(`/changes/${id}${q}`);
    if (html.includes(`Undo Chopmark change ${id}`)) problems.push(`${q || 'Inbox'}: the page offers "Undo Chopmark change ${id}."`);
    if (/data-copy-label="Undo request"/.test(html)) problems.push(`${q || 'Inbox'}: the page has a Copy for an undo request`);
    const receipt = P.text(P.byClass(html, 'receipt', 'section')[0] ?? '');
    const said = receipt.split(/(?<=[.!?])\s+/).find((sentence) => /\bundone\b|\bundo\b/i.test(sentence) && /\bcannot\b|\bcan't\b|\bcan’t\b|\bnot\b/i.test(sentence));
    if (!said || !/MySQL/.test(said) || !/\binsert/i.test(said)) problems.push(`${q || 'Inbox'}: the receipt does not say that an insert on MySQL cannot be undone through Chopmark: ${JSON.stringify(receipt)}`);
  }
  assert.deepEqual(problems, []);
});

/** Class words of elements whose content is not a note of the change's own (the rows, the flags, the subtitle, the facts, the details, the list). */
const NOT_A_NOTE = ['flags', 'diff', 'd-sub', 'd-title', 'tech', 'fact', 'facts', 'chip', 'item', 'list', 'kbd-panel', 'reason', 'receipt', 'side', 'timeline'];

function insideOther(chain: P.El[]): boolean {
  return chain.some((el) => ['table', 'details', 'pre', 'script', 'style', 'title', 'aside', 'nav'].includes(el.name) || (el.attrs.class ?? '').split(/\s+/).some((c) => NOT_A_NOTE.includes(c)));
}

test('MY-U7-01 (U7): the note on the columns MySQL sets itself is shown at every width: nothing in the stylesheet hides it above 760 px or below', async () => {
  const html = await page(`/changes/${ids.pending}`);
  const rules = P.parseCss(P.styleOf(html));
  const notes = new Map<number, P.El[]>();
  for (const m of html.matchAll(/updated_at/g)) {
    const chain = P.ancestorsAt(html, m.index);
    if (insideOther(chain)) continue;
    const at = [...chain].reverse().findIndex((el) => ['p', 'div', 'li', 'section'].includes(el.name));
    if (at < 0) continue;
    const upTo = chain.length - at;
    const note = chain[upTo - 1]!;
    if (/MySQL/.test(P.text(P.outer(html, note.start)))) notes.set(note.start, chain.slice(0, upTo));
  }
  assert.ok(notes.size >= 1, 'the page holds a note that says MySQL sets updated_at');
  const problems: string[] = [];
  for (const chain of notes.values()) {
    const nodes = [...chain].reverse();
    const pane = nodes.findIndex((n) => n.attrs.id === 'detail');
    const own = nodes.slice(0, pane < 0 ? nodes.length : pane);
    for (let k = 0; k < own.length; k++) {
      const node = own[k]!;
      const label = `<${node.name} class="${node.attrs.class ?? ''}">`;
      if ('hidden' in node.attrs) problems.push(`${label} around the note is hidden`);
      for (const width of [390, 1440]) {
        if (P.computed(rules, nodes.slice(k), ['display'], width, false) === 'none') problems.push(`${width} px: ${label}${k === 0 ? ' (the note)' : ' around the note'} is not shown (display:none)`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('MY-U7-02 (U7): the note on generated columns and the table owner\'s expressions has a heading, and its sentences start with a capital letter', async () => {
  const html = await page(`/changes/${ids.computed}`);
  const problems: string[] = [];
  let checked = 0;
  for (const m of html.matchAll(/>([^<]*)/g)) {
    const word = /\blabel\b/.exec(m[1]!);
    if (!word) continue;
    const pos = m.index + 1 + word.index;
    const chain = P.ancestorsAt(html, pos);
    if (insideOther(chain)) continue;
    const blocks = [...chain].reverse().filter((el) => ['p', 'div', 'li', 'section', 'ul', 'ol'].includes(el.name));
    if (blocks.length === 0) continue;
    checked++;
    let heading: string | undefined;
    let container = P.outer(html, blocks[0]!.start);
    for (const el of blocks.slice(0, 3)) {
      const o = P.outer(html, el.start);
      if (/class="(?:[^"]*\s)?(?:d-title|flags|diff|dbody|dscroll)\b/.test(o.slice(1))) break;
      const h = /<(h[2-6])\b[^>]*>([\s\S]*?)<\/\1>|<([a-z]+)\b[^>]*\brole="heading"[^>]*>([\s\S]*?)<\/\3>/.exec(o);
      if (h && el.start + h.index < pos && P.text(h[2] ?? h[4] ?? '')) {
        heading = P.text(h[2] ?? h[4] ?? '');
        container = o;
        break;
      }
    }
    if (!heading) problems.push(`the note that names label has no heading: ${JSON.stringify(P.text(container).slice(0, 300))}`);
    const body = P.text(container).replace(heading ?? '', '').trim();
    for (const sentence of body.split(/(?<=[.!?])\s+(?=\S)/)) {
      if (!/^["'“(]*[A-Z0-9]/.test(sentence)) problems.push(`a sentence of the note does not start with a capital letter: ${JSON.stringify(sentence)}`);
    }
    break;
  }
  assert.ok(checked > 0, 'the page holds the note on the generated columns (it names label)');
  assert.deepEqual(problems, []);
});

test('MY-U7-03 (U7): a column name is shown without MySQL\'s quote marks: the subtitle, the column chips and the table\'s header say Region, not `Region`', async () => {
  const html = await page(`/changes/${ids.pending}`);
  const problems: string[] = [];
  const places = { subtitle: 0, chip: 0, header: 0 };
  for (const m of html.matchAll(/<span class="name">([^<]*Region[^<]*)<\/span>/g)) {
    const chain = P.ancestorsAt(html, m.index);
    if (chain.some((el) => el.name === 'pre')) continue;
    const classes = chain.map((el) => el.attrs.class ?? '').join(' ');
    if (/\bd-sub\b/.test(classes)) places.subtitle++;
    if (/\bchip\b/.test(classes)) places.chip++;
    if (/\bth-n\b/.test(classes)) places.header++;
    if (m[1]!.includes('`')) problems.push(`${JSON.stringify(m[1])} in <${chain.at(-2)?.name} class="${chain.at(-2)?.attrs.class ?? ''}">`);
  }
  for (const m of html.matchAll(/<(?:a|th)\b[^>]*\stitle="([^"]*Region[^"]*)"/g)) {
    if (m[1]!.includes('`')) problems.push(`the title ${JSON.stringify(decodeHtml(m[1]!))}`);
  }
  assert.deepEqual(places.subtitle > 0 && places.chip > 0 && places.header > 0, true, `Region is named in the subtitle, a chip and the header: ${JSON.stringify(places)}`);
  assert.deepEqual(problems, []);
});

/** The tracks of a grid-template-columns value. */
function tracks(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const c of value) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (/\s/.test(c) && depth === 0) {
      if (cur) out.push(cur);
      cur = '';
    } else cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

test('MY-U8-01 (U8): the Agent page: a refused call shows its reason, and its tool name is an element of its own that breaks or has a column sized to it, so it cannot run into "Refused"', async () => {
  const refused = await s.agent.raw('propose_undo', { change_id: ids.inserted, reason: 'The customer cancelled.' });
  assert.equal(refused.isError, true, `the state: undoing an insert is refused on MySQL: ${refused.text.slice(0, 300)}`);
  const html = await page('/agent');
  const rows = P.byClass(html, 'feed-row').filter((r) => /propose_undo/.test(P.text(r)) && /Refused/.test(P.text(r)));
  assert.ok(rows.length > 0, 'Recent calls show the refused propose_undo');
  const row = rows[0]!;
  const problems: string[] = [];
  const kids = P.children(row);
  const tool = kids.findIndex((k) => P.text(k) === 'propose_undo');
  const ref = kids.findIndex((k) => /Refused/.test(P.text(k)));
  if (tool < 0) problems.push(`the tool name is not an element of its own: ${JSON.stringify(row.slice(0, 400))}`);
  if (ref < 0 || ref === tool) problems.push('"Refused" is not in an element apart from the tool name');
  if (!/delet/i.test(P.text(row))) problems.push(`the refused call does not show its reason (undoing the insert would delete rows): ${JSON.stringify(P.text(row))}`);
  if (tool >= 0) {
    const rules = P.parseCss(P.styleOf(html));
    const rowAt = html.indexOf(row);
    const chain = P.chainAt(html, html.indexOf('propose_undo', rowAt));
    const rowChain = chain.slice(chain.findIndex((n) => (n.attrs.class ?? '').split(/\s+/).includes('feed-row')));
    for (const width of [390, 1440]) {
      const display = P.computed(rules, rowChain, ['display'], width, false);
      const columns = P.computed(rules, rowChain, ['grid-template-columns'], width, false);
      const track = columns === undefined ? undefined : tracks(columns)[tool];
      const sized = track !== undefined && /\b(?:auto|max-content|min-content|fit-content)\b/.test(track);
      const grid = display === 'grid' || display === 'inline-grid';
      if (!P.breaksLongWords(rules, chain, width) && grid && !sized) problems.push(`${width} px: the tool name's column is ${track ?? 'not set'} and the name does not break, so a long name runs into the next column`);
    }
  }
  assert.deepEqual(problems, []);
});

test('MY-U8-02 (U8): History: an applied change without a transaction id shows no bare "tx"', async () => {
  const html = await page('/history');
  const problems: string[] = [];
  for (const id of [ids.applied, ids.inserted]) {
    const it = item(html, id);
    for (const note of P.byClass(it, 'i-note')) {
      const words = P.text(note);
      if (/\btx\b/.test(words) && !/\btx\s+[0-9A-Za-z]/.test(words)) problems.push(`${id}: the item's note is ${JSON.stringify(words)}`);
    }
    if (/<span class="mono"><\/span>/.test(it)) problems.push(`${id}: an empty value in the item`);
  }
  assert.deepEqual(problems, []);
});

test('MY-U8-03 (U8): a "Not applied" page has its cause in the heading and the message for the agent in the box with Copy; no message box without Copy holds Chopmark\'s own reason', async () => {
  const problems: string[] = [];
  for (const [what, id] of [['a marker row Chopmark did not seal', ids.forged], ['the COMMIT never reached the server', ids.seen]] as const) {
    const banner = bannerOf(await page(`/changes/${id}`));
    const heading = P.text(P.byId(banner, 'bnH') ?? '');
    if (!/^Not applied\./.test(heading)) problems.push(`${what}: the heading ${JSON.stringify(heading)} does not say Not applied`);
    else if (heading.replace(/^Not applied\.\s*/, '').replace(/Nothing was written\.?/, '').trim().length < 10) problems.push(`${what}: the heading ${JSON.stringify(heading)} does not name the cause`);
    const tell = P.byId(banner, 'tell');
    const copy = /\sdata-copy="([^"]*)" data-copy-label="Message for the agent"/.exec(banner);
    if (!tell || !P.text(tell).includes(id)) problems.push(`${what}: no message for the agent that names the change`);
    else if (!copy || P.text(decodeHtml(copy[1]!)) !== P.text(tell)) problems.push(`${what}: the message for the agent has no Copy of its own text`);
    for (const box of banner.matchAll(/<[a-z]+\b[^>]*\bclass="[^"]*\bmsgbox\b[^"]*"[^>]*>/g)) {
      if (!/\sdata-copy="/.test(P.outer(banner, box.index))) problems.push(`${what}: a message box without Copy: ${JSON.stringify(P.text(P.outer(banner, box.index)).slice(0, 200))}`);
    }
  }
  assert.deepEqual(problems, []);
});

test(`MY-U8-04 (U8): the Database page: a table's limits are one short line (at most ${LIMITS_MAX} characters), and the long sentence about deletes stands once`, async () => {
  const html = await page('/database');
  const problems: string[] = [];
  const n = P.text(html).split(DELETES).length - 1;
  if (n !== 1) problems.push(`the long sentence about deletes stands ${n} times on the page, not once`);
  for (const table of ['app.customers', 'app.payouts', 'app.orders']) {
    const m = new RegExp(`<tr\\b[^>]*\\sdata-table="${table.replace('.', '\\.')}"`).exec(html);
    if (!m) {
      problems.push(`no row for ${table}`);
      continue;
    }
    const cells = P.children(P.outer(html, m.index));
    const limits = P.text(cells.at(-1) ?? '');
    if (limits.includes(DELETES)) problems.push(`${table}: its limits repeat the long sentence about deletes`);
    if (table !== 'app.orders' && limits.length > LIMITS_MAX) problems.push(`${table}: its limits are ${limits.length} characters, more than ${LIMITS_MAX}: ${JSON.stringify(limits)}`);
  }
  assert.deepEqual(problems, []);
});

// ---- the rulings of 21 December 2026 ----------------------------------------------------------------

/** Class words of the parts of a change's page that are not a plain line: the flags, the rows, the details, the subtitle, the facts, the bars. A note's banner may hold the line. */
const NOT_PLAIN = ['flags', 'flag-row', 'diff', 'tw', 'twrap', 'd-sub', 'd-title', 'tech', 'fact', 'facts', 'chip', 'msgbox', 'decide', 'receipt', 'timeline'];

/** Problems with a pending change's page where `column` is set by MySQL itself (ruling R3). `asked`: a column the agent asked for, which stays. */
function setByDatabaseProblems(html: string, column: string, asked: string): string[] {
  const pane = C.paneOf(html);
  const problems: string[] = [];
  const name = new RegExp(`<span class="name">${column}</span>`);
  const flags = P.byClass(pane, 'flag-row');
  if (flags.some((f) => name.test(f))) problems.push(`${column} is listed with the flagged values: ${JSON.stringify(flags.filter((f) => name.test(f)).map((f) => P.text(f)))}`);
  for (const m of pane.matchAll(new RegExp(`<td\\b[^>]*\\sdata-col="${column}"[^>]*>`, 'g'))) {
    if (/\bflag\b/.test(P.attrsOfElement(m[0]).class ?? '')) problems.push(`a cell of ${column} is marked flagged: ${m[0]}`);
  }
  // Every count of flagged values on the page counts only what is listed.
  for (const m of P.text(pane).matchAll(/\b(\d+) flagged values?\b/g)) {
    if (Number(m[1]) !== flags.length) problems.push(`the page says "${m[0]}", but ${flags.length} values are listed with the flagged values`);
  }
  const columns = P.byClass(pane, 'fact', 'div').find((f) => /^Columns that change\b/.test(P.text(P.byClass(f, 'fact-l')[0] ?? '')));
  if (!columns) problems.push('the page has no "Columns that change"');
  else {
    if (name.test(columns)) problems.push(`"Columns that change" names ${column}: ${JSON.stringify(P.text(columns))}`);
    if (!new RegExp(`<span class="name">${asked}</span>`).test(columns)) problems.push(`"Columns that change" lost ${asked}, which the agent asked for`);
  }
  const sub = P.byClass(pane, 'd-sub')[0] ?? '';
  if (name.test(sub) || new RegExp(`\\b${column}\\b`).test(P.text(sub))) problems.push(`the subtitle names ${column}: ${JSON.stringify(P.text(sub))}`);
  const lines = C.blocksSaying(pane, new RegExp(`\\b${column}\\b`)).filter((b) => {
    const at = pane.indexOf(b);
    return !P.ancestorsAt(pane, at + 1).some((el) => ['table', 'details', 'pre', 'summary'].includes(el.name) || (el.attrs.class ?? '').split(/\s+/).some((c) => NOT_PLAIN.includes(c)));
  });
  const plain = lines.filter((b) => {
    const t = P.text(b);
    return /\b(?:MySQL|the database)\b[^.]*\b(?:sets?|computes?|fills?|changes?)\b/i.test(t) && /\bagent\b/i.test(t) && /\bnot\b[^.]{0,30}\bask|\bask\w*\b[^.]{0,30}\bnot\b|\bunasked\b|\bwithout being asked\b/i.test(t);
  });
  if (plain.length === 0) problems.push(`no plain line names ${column}, says the database sets it and that the agent did not ask for it: ${JSON.stringify(lines.map((b) => P.text(b)))}`);
  return problems;
}

test('MY-R3-01 (R3): an update of a table with an ON UPDATE time: updated_at is not a flagged value, not in "Columns that change", not in the subtitle, not in the flag count; one plain line names it, says the database sets it and that the agent did not ask for it', async () => {
  assert.deepEqual(setByDatabaseProblems(await page(`/changes/${ids.pending}`), 'updated_at', 'plan'), []);
});

test('MY-R3-02 (R3): an update of a table with a stored generated column: total is not a flagged value, not in "Columns that change", not in the subtitle, not in the flag count; one plain line names it, says the database sets it and that the agent did not ask for it', async () => {
  assert.deepEqual(setByDatabaseProblems(await page(`/changes/${ids.computed}`), 'total', 'qty'), []);
});

test('MY-R3-03 (R3): an insert: the "Filled in by the database" chips are still there, and the time the database fills (updated_at) is not a flagged value', async () => {
  const pane = C.paneOf(await page(`/changes/${ids.waitingInsert}`));
  const problems: string[] = [];
  const filled = P.byClass(pane, 'fact', 'div').find((f) => /^Filled in by the database\b/.test(P.text(P.byClass(f, 'fact-l')[0] ?? '')));
  if (!filled) problems.push('the insert has no "Filled in by the database"');
  else {
    const chips = P.byClass(filled, 'chip').map((c) => P.text(c));
    if (!P.byClass(filled, 'chip').some((c) => /<span class="name">id<\/span>/.test(c) && /AUTO_INCREMENT/.test(P.text(c)))) problems.push(`"Filled in by the database" has no chip for id from AUTO_INCREMENT: ${JSON.stringify(chips)}`);
  }
  const flagged = P.byClass(pane, 'flag-row').filter((f) => /<span class="name">updated_at<\/span>/.test(f));
  if (flagged.length > 0) problems.push(`updated_at, which MySQL fills, is listed with the flagged values: ${JSON.stringify(flagged.map((f) => P.text(f)))}`);
  assert.deepEqual(problems, []);
});

/** The sentences of a text. */
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter(Boolean);
/** Says that an insert cannot be undone through Chopmark. */
const saysInsertNoUndo = (x: string) => /\binsert/i.test(x) && /\b(?:cannot|can't|can not)\b[^.]*\bundone\b/i.test(x) && /\bChopmark\b/.test(x);

test('MY-R4-01 (R4): the Database page says once that this build takes no deletes on MySQL, and once that an insert cannot be undone through Chopmark', async () => {
  const text = P.text(await page('/database'));
  const problems: string[] = [];
  const deletes = sentences(text).filter((x) => /\bdelet/i.test(x) && /\bthis build\b/i.test(x) && /\bMySQL\b/.test(x));
  if (deletes.length !== 1) problems.push(`the page says ${deletes.length} times that this build takes no deletes on MySQL, not once: ${JSON.stringify(deletes)}`);
  const inserts = sentences(text).filter(saysInsertNoUndo);
  if (inserts.length !== 1) problems.push(`the page says ${inserts.length} times that an insert cannot be undone through Chopmark, not once: ${JSON.stringify(inserts)}`);
  assert.deepEqual(problems, []);
});

test('MY-R4-02 (R4): a waiting insert says, before it is approved and before the passphrase, that once written it cannot be undone through Chopmark', async () => {
  const problems: string[] = [];
  const said = sentences(P.text(C.paneOf(await page(`/changes/${ids.waitingInsert}`)))).filter((x) => /\b(?:cannot|can't|can not)\b[^.]*\bundone\b/i.test(x) && /\bChopmark\b/.test(x));
  if (said.length === 0) problems.push('the waiting insert does not say that it cannot be undone through Chopmark once written');
  const approving = C.paneOf((await s.browser.open(ids.waitingInsert, '?decide=approve')).html);
  const at = approving.search(/<input\b[^>]*\btype="password"/);
  assert.ok(at >= 0, 'the approval asks for the passphrase');
  if (!sentences(P.text(approving.slice(0, at))).some((x) => /\b(?:cannot|can't|can not)\b[^.]*\bundone\b/i.test(x) && /\bChopmark\b/.test(x))) problems.push('before the passphrase, the approval does not say that the insert cannot be undone through Chopmark');
  assert.deepEqual(problems, []);
});

/** The undo arrow: the icon beside the undo request on an update's receipt (and its path, as the icon is drawn). */
const UNDO_PATH = 'M9 14.5 4.5 10 9 5.5';

test('MY-R4-03 (R4): the receipt of an applied insert says that it cannot be undone through Chopmark, with no undo control and no undo arrow', async () => {
  const update = P.byClass(await page(`/changes/${ids.applied}?in=history`), 'receipt', 'section')[0] ?? '';
  const arrow = /<p class="rc-undo">\s*(<svg\b[\s\S]*?<\/svg>)/.exec(update)?.[1];
  const problems: string[] = [];
  for (const q of ['?in=history', '']) {
    const receipt = P.byClass(await page(`/changes/${ids.inserted}${q}`), 'receipt', 'section')[0] ?? '';
    if (!sentences(P.text(receipt)).some(saysInsertNoUndo)) problems.push(`${q || 'Inbox'}: the receipt does not say that the insert cannot be undone through Chopmark`);
    if ((arrow && receipt.includes(arrow)) || receipt.includes(UNDO_PATH)) problems.push(`${q || 'Inbox'}: the receipt draws the undo arrow`);
    if (/data-copy-label="Undo request"|<code class="ask">Undo/.test(receipt)) problems.push(`${q || 'Inbox'}: the receipt has an undo control`);
  }
  assert.deepEqual(problems, []);
});

test('MY-R6-01 (R6, R1, R41): a change Chopmark is still settling ("Checking") is not under "Needs a look" and not in its count; (R41) it sits in a group of its own, "Being checked", between "Needs a look" and "Waiting for you", which counts only the changes a person can decide, as the header and the badge do; its decision bar\'s icon is neutral, and it offers none of the three actions that close a change Chopmark cannot decide', async () => {
  const problems: string[] = [];
  for (const q of ['', '?in=history', '?decide=approve']) {
    const o = C.offered((await s.browser.open(ids.checking, q)).html);
    if (o.length > 0) problems.push(`${q || 'the Inbox'}: it offers ${JSON.stringify(o)} (R1: never on a change Chopmark is still settling)`);
  }
  const inbox = await page('/');
  const look = C.needsALook(inbox);
  if (look.ids.includes(ids.checking)) problems.push('the change Chopmark is still settling is under Needs a look');
  if (look.said !== look.ids.length || look.header !== look.ids.length) problems.push(`Needs a look counts ${look.said} (the header ${look.header}) for ${look.ids.length} changes`);
  // Ruling R41 (Addendum 10) changed what stood here (the change was only asserted to be in the
  // Inbox, in any group; B19 lists it under "Waiting for you", which then counts it, while the
  // header and the badge do not): it has a group of its own, and "Waiting for you" holds the three
  // changes a person can decide.
  problems.push(...C.beingCheckedProblems(inbox, [ids.checking], [ids.pending, ids.waitingInsert, ids.computed]));
  if (!look.ids.includes(ids.cannot)) problems.push('the change Chopmark cannot decide is not under Needs a look');
  const info = P.attrsOfElement(P.byClass(await page(`/changes/${ids.checking}`), 'decide-info')[0] ?? '<div>').class ?? '';
  if (/\b(?:warn|bad)\b/.test(info)) problems.push(`the decision bar's icon is not neutral: class "${info}"`);
  assert.deepEqual(problems, []);
});

test('MY-R6-02 (R6): the "cannot decide" page names the row to look at outside the long box and marks it in the table; no "Checking", nothing of looking again, no "not known yet"; the box of what Chopmark found says it is for the person, not the agent', async () => {
  const html = await page(`/changes/${ids.cannot}`);
  const pane = C.paneOf(html);
  const banner = bannerOf(html);
  const problems: string[] = [];
  // Row id 1 holds neither its value from before nor the one the change writes (it was set to held).
  const outside = P.text(P.without(banner, 'msgbox'));
  if (!/\b(?:id|row)\b\W{0,4}1\b/i.test(outside)) problems.push(`outside the box of what Chopmark found, the banner does not name the row to look at (id 1): ${JSON.stringify(outside)}`);
  const table = P.byClass(pane, 'diff', 'table')[0] ?? '';
  const rows = [...table.matchAll(/<tr\b[^>]*\bid="row-\d+"[^>]*>/g)].map((m) => P.outer(table, m.index!));
  // The key cell's text without its visually hidden part (ruling R52 adds <span class="vh">, to look
  // at</span> there; the director, 22 December 2026).
  const keyOf = (row: string) => P.text(P.without(/<th\b[^>]*\bclass="k"[^>]*>[\s\S]*?<\/th>/.exec(row)?.[0] ?? '', 'vh'));
  const marks = (row: string) => new Set([...row.matchAll(/<[a-zA-Z][^>]*>/g)].flatMap((m) => {
    const a = P.attrsOfElement(m[0]);
    return [...(a.class ?? '').split(/\s+/).filter(Boolean), ...Object.keys(a).filter((k) => !['id', 'class', 'href', 'title', 'tabindex', 'data-col', 'data-text', 'aria-hidden', 'scope'].includes(k)).map((k) => `@${k}`)];
  }));
  const one = rows.find((r) => keyOf(r) === '1');
  const two = rows.find((r) => keyOf(r) === '2');
  if (!one || !two) problems.push(`the table does not show rows 1 and 2: ${JSON.stringify(rows.map(keyOf))}`);
  else {
    const two_ = marks(two);
    const own = [...marks(one)].filter((x) => !two_.has(x));
    if (own.length === 0) problems.push('the table does not mark row 1 apart from row 2 (row 1 holds neither value; row 2 holds the one written)');
  }
  const words = P.text(pane);
  for (const [what, re] of [['"Checking"', /\bchecking\b/i], ['that Chopmark looks again', /\blooks? again\b|\bkeeps? looking\b|\bless and less often\b|\bstill (?:looks|checks)\b/i], ['"not known yet"', /\bnot known yet\b/i]] as const) {
    const m = re.exec(words);
    if (m) problems.push(`the page says ${what}: ${JSON.stringify(words.slice(Math.max(0, m.index - 80), m.index + 80))}`);
  }
  const box = P.byClass(banner, 'msgbox').find((b) => P.text(b).includes(FOUND));
  if (!box) problems.push('what Chopmark found is not in a box');
  else {
    const at = banner.indexOf(box);
    const before = [...banner.slice(0, at).matchAll(/<(p|h[3-5]|div)\b[^>]*>/g)].map((m) => P.outer(banner, m.index!)).filter((el) => !el.includes(box)).at(-1) ?? '';
    const label = `${P.text(before)} ${P.attrsOfElement(/<[a-z]+\b[^>]*\sdata-copy-label="[^"]*"[^>]*>/.exec(box)?.[0] ?? '<b>')['data-copy-label'] ?? ''}`;
    if (!/\b(?:you|your|yourself|person|whoever)\b/i.test(label) && !/\bnot\b[^.]*\bagent\b/i.test(label)) problems.push(`the box of what Chopmark found does not say who it is for (the person, not the agent): ${JSON.stringify(label)}`);
    if (/Message for the agent/i.test(label)) problems.push('the box of what Chopmark found is labelled for the agent');
  }
  assert.deepEqual(problems, []);
});

test('MY-R6-03 (R6): a "Not applied" heading gives its cause: the two causes (a marker row Chopmark did not seal; a COMMIT that never reached the server) give two headings, each more than the result', async () => {
  const problems: string[] = [];
  const causes: string[] = [];
  for (const [what, id] of [['a marker row Chopmark did not seal', ids.forged], ['the COMMIT never reached the server', ids.seen]] as const) {
    const heading = P.text(P.byId(bannerOf(await page(`/changes/${id}`)), 'bnH') ?? '');
    const cause = heading.replace(/^Not applied\.\s*/, '').replace(/\b(?:Chopmark read the database:?|most likely not written\.?|nothing was written\.?)/gi, '').trim();
    if (cause.length < 10) problems.push(`${what}: the heading ${JSON.stringify(heading)} gives the result, not the cause`);
    causes.push(cause);
  }
  if (causes[0] === causes[1]) problems.push(`two causes, one heading: ${JSON.stringify(causes[0])}`);
  assert.deepEqual(problems, []);
});

test('MY-R6-04 (R6): the note on computed columns opens with short sentences: its first two, after its heading, have at most 25 words each', async () => {
  const pane = C.paneOf(await page(`/changes/${ids.computed}`));
  const m = /<section\b[^>]*\bdata-computed="true"[^>]*>/.exec(pane);
  assert.ok(m, 'the page holds the note on computed columns');
  const note = P.outer(pane, m.index);
  const heading = P.text(/<h[2-5]\b[^>]*>[\s\S]*?<\/h[2-5]>/.exec(note)?.[0] ?? '');
  const body = P.text(note).replace(heading, '').trim();
  const problems = sentences(body).slice(0, 2).map((x) => [x, x.split(/\s+/).length] as const).filter(([, n]) => n > 25).map(([x, n]) => `a sentence of ${n} words opens the note: ${JSON.stringify(x)}`);
  assert.deepEqual(problems, []);
});

test('MY-R6-05 (R6): the Database page\'s note on deletes says "this build", points at nothing ("this one"), and does not say "release"', async () => {
  const text = P.text(await page('/database'));
  const notes = sentences(text).filter((x) => x.includes(DELETES) || /\bdeletes?\b[^.]*\b(?:not possible|off|takes no|accepts no|cannot)\b/i.test(x));
  const problems: string[] = [];
  if (notes.length === 0) problems.push('the Database page has no note on deletes');
  for (const x of notes) {
    if (!/\bthis build\b/i.test(x)) problems.push(`the note on deletes does not say "this build": ${JSON.stringify(x)}`);
    if (/\bthis one\b/i.test(x)) problems.push(`the note on deletes says "this one", which points at nothing: ${JSON.stringify(x)}`);
    if (/\brelease\b/i.test(x)) problems.push(`the note on deletes says "release": ${JSON.stringify(x)}`);
  }
  assert.deepEqual(problems, []);
});

// ---- Addendum 10 of the owner's decisions (the capture of the final build, 22 December 2026) ----------

/** Ruling R44: the sentence the MySQL Database page holds once, beside this build's limits. */
const PREVIEW = 'MySQL support in this release is a preview.';

test('MY-R44-01 (R44): the Database page says once "MySQL support in this release is a preview.", in the paragraph that states this build\'s limits', async () => {
  const html = await page('/database');
  const problems: string[] = [];
  const times = P.text(html).split(PREVIEW).length - 1;
  if (times !== 1) problems.push(`the page says ${JSON.stringify(PREVIEW)} ${times} times, not once`);
  const paragraphs = [...html.matchAll(/<p\b[^>]*>/g)].map((m) => P.outer(html, m.index!)).filter((x) => P.text(x).includes(PREVIEW));
  const limits = (x: string) => /\bthis build\b/i.test(P.text(x)) && /\bdeletes?\b/i.test(P.text(x));
  if (paragraphs.length > 0 && !paragraphs.some(limits)) problems.push(`the sentence is not in the paragraph that states this build's limits (no deletes on MySQL): it stands in ${JSON.stringify(paragraphs.map((x) => P.text(x)))}`);
  assert.deepEqual(problems, []);
});

test('MY-R45-01 (R45): an update of two cells of app.orders, where MySQL computes total: the Checked fact says "in 2 changed cells", not 3', async () => {
  const html = await page(`/changes/${ids.computed}`);
  const checked = /<div class="fact"><div class="fact-l[^"]*">(?:<svg[\s\S]*?<\/svg>)?Checked<\/div><div class="fact-v[^"]*">([\s\S]*?)<\/div><\/div>/.exec(C.paneOf(html))?.[1];
  assert.ok(checked !== undefined, 'the page has a Checked fact');
  assert.equal(P.text(checked), 'No hidden characters or look-alike letters in 2 changed cells');
});

/** R34 on the Timeline: what an unsure COMMIT's entry says on MySQL, word for word. */
const TIMELINE_UNSURE = 'Chopmark did not learn whether it was written';

test('MY-R34-05 (R34, Timeline): after an unsure COMMIT, the Timeline of a change still being checked, and of one Chopmark cannot decide, says "Chopmark did not learn whether it was written", and never that Chopmark reads the database "to find out"', async () => {
  const problems: string[] = [];
  for (const [what, id] of [['still being checked', ids.checking], ['cannot decide', ids.cannot]] as const) {
    const timeline = P.byClass(await page(`/changes/${id}`), 'timeline', 'ol')[0] ?? '';
    const entries = P.byClass(timeline, 'tl-x', 'span').map((x) => P.text(x));
    if (entries.length === 0) problems.push(`${what}: the page has no Timeline`);
    const found = entries.filter((x) => /\bto find out\b/i.test(x));
    if (found.length > 0) problems.push(`${what}: the Timeline says Chopmark reads the database to find out: ${JSON.stringify(found)}`);
    if (!entries.includes(TIMELINE_UNSURE)) problems.push(`${what}: no Timeline entry reads ${JSON.stringify(TIMELINE_UNSURE)}: ${JSON.stringify(entries)}`);
  }
  assert.deepEqual(problems, []);
});

// ---- Addendum 11 of the owner's decisions (four reviews of the new screens, 22 December 2026) ---------

test('MY-R51-01 (R51): the Database page\'s Server fact holds the version, then a neutral chip (class "chip") that reads "Preview"; the sentence of R44 stays', async () => {
  const html = await page('/database');
  const problems: string[] = [];
  const fact = P.byClass(html, 'fact', 'div').find((f) => P.text(P.byClass(f, 'fact-l')[0] ?? '') === 'Server');
  const value = P.byClass(fact ?? '', 'fact-v')[0] ?? '';
  if (!value) problems.push('the Database page has no Server fact');
  else {
    const chips = P.byClass(value, 'chip', 'span');
    const chip = chips.find((c) => P.text(c) === 'Preview');
    if (!chip) problems.push(`the Server fact holds no chip that reads "Preview": ${JSON.stringify(value)}`);
    else {
      if (classOf(chip) !== 'chip') problems.push(`the "Preview" chip has class "${classOf(chip)}", not the neutral "chip"`);
      if (!/^MySQL \S+ Preview$/.test(P.text(value))) problems.push(`the Server fact does not read the version, then "Preview": ${JSON.stringify(P.text(value))}`);
    }
  }
  if (!P.text(html).includes(PREVIEW)) problems.push(`the page no longer says ${JSON.stringify(PREVIEW)}`);
  assert.deepEqual(problems, []);
});

test('MY-R52-03 (R52): the Database page\'s tables box is a named region a keyboard can reach and scroll', async () => {
  assert.deepEqual(P.tablesRegionProblems(await page('/database')), []);
});

test('MY-R52-04 (R52): each row the "cannot decide" banner names to look at says so in its header cell (visually hidden "to look at") and can take focus from the banner\'s links (tabindex="-1")', async () => {
  assert.deepEqual(P.lookRowProblems(C.paneOf(await page(`/changes/${ids.cannot}`))), []);
});
