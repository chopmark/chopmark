// What record-digest.test.ts and mysql/record-digest.test.ts share: the ways a pending change's
// record can be edited in the data directory, and the cases that try each one (rulings R6-DIGEST-1
// to -3). The code that loads, shows and decides a record is the same for both engines:
// src/store.rs, src/service.rs, src/model.rs, src/view.rs, src/detail.rs and src/web.rs.
//
// The digest has no key, so whoever can edit a record can also compute a new digest for it. What
// these cases catch is an edit that does not: a repair by hand, a script, a file half restored.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, Browser } from './chopmark.ts';
import { decodeHtml, waitFor } from './chopmark.ts';

export const PASSPHRASE = 'tests approve with this passphrase';

/** What a case needs of a scenario, of either engine. The tables `plain` and `twin` are (id, v, w). */
export interface Ground {
  agent: Agent;
  browser: Browser;
  dataDir: string;
  /** A table's name as propose takes it. */
  named(table: string): string;
  /** The rows of `plain` and `twin`, as text. */
  rows(): Promise<string>;
}

/** The fields the digest covers (docs/INTERFACE.md section 10). */
export const DIGESTED = ['format', 'engine', 'id', 'kind', 'undoOf', 'createdAt', 'database', 'table', 'reason', 'shape', 'columns', 'primaryKey', 'action', 'undoNote', 'undoSummary', 'utcTimes', 'operations', 'rows', 'documents'];

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sorted(v)]));
}

export function digestOf(record: any): string {
  const content = Object.fromEntries(DIGESTED.filter((k) => k in record).map((k) => [k, record[k]]));
  return createHash('sha256').update(JSON.stringify(sorted(content))).digest('hex');
}

export const recordFile = (dataDir: string, id: string): string => join(dataDir, 'changes', `${id}.json`);
export const readRecord = (dataDir: string, id: string): any => JSON.parse(readFileSync(recordFile(dataDir, id), 'utf8'));

/** Edits a record's file and leaves its digest as it is, unless the edit is of the digest. */
export function edit(dataDir: string, id: string, change: (record: any) => void): void {
  const record = readRecord(dataDir, id);
  assert.equal(digestOf(record), record.digest, 'the test computes the digest as Chopmark does');
  change(record);
  writeFileSync(recordFile(dataDir, id), JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
}

/** Each edit of an update of `v` from "a" to "reviewed". */
export const EDITS: { what: string; change: (record: any) => void }[] = [
  { what: 'a before value is changed', change: (r) => void (r.rows[0].before[2] = 'another') },
  { what: 'an after value is changed', change: (r) => void (r.rows[0].after[1] = 'edited') },
  {
    what: 'the new value is changed everywhere it stands',
    change: (r) => {
      r.operations[0].set.v = 'edited';
      r.rows[0].asked.v = 'edited';
      r.rows[0].after[1] = 'edited';
    },
  },
  {
    what: 'an operation on another row is added',
    change: (r) => {
      r.operations.push({ key: { id: '90' }, set: { v: 'edited' } });
      r.rows.push({ key: { id: '90' }, afterKey: { id: '90' }, asked: { v: 'edited' }, before: ['90', 'a', 'x'], after: ['90', 'edited', 'x'] });
    },
  },
  { what: 'the table is changed to one of the same shape', change: (r) => void (r.table.name = 'twin') },
  { what: 'the shape of the table is changed', change: (r) => void ((r.shape.table ?? r.shape).primaryKey = ['v']) },
  { what: 'the reason is changed', change: (r) => void (r.reason = 'Another reason.') },
  { what: 'the time it was proposed is changed', change: (r) => void (r.createdAt = '2026-01-01T00:00:00.000Z') },
  { what: 'the digest itself is changed', change: (r) => void (r.digest = 'ab'.repeat(32)) },
];

/** A text as a person reads it: no markup, one space at a time. */
export const plain = (html: string): string =>
  decodeHtml(html.replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, ' ').replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');

/** One sentence says that the record was changed after it was made. */
const CHANGED = /\brecord\b[^.]*\bchanged after it was made\b[^.]*/i;

/** What a text about an edited pending change lacks. */
export function sentenceLacks(where: string, text: string): string[] {
  const said = CHANGED.exec(plain(text))?.[0];
  if (!said) return [`${where} does not say that the record was changed after it was made`];
  return /nothing was written/i.test(said) ? [] : [`${where} does not say in the same sentence that nothing was written: ${said}`];
}

export const saysChanged = (text: string): boolean => CHANGED.test(plain(text));

export async function propose(g: Ground, id: number, table = 'plain'): Promise<string> {
  return (await g.agent.call('propose', { table: g.named(table), reason: 'Set v.', operations: [{ key: { id: String(id) }, set: { v: 'reviewed' } }] })).change_id;
}

/** The answer of the agent's status, a refusal included. */
export const statusText = async (g: Ground, id: string): Promise<string> => (await g.agent.raw('status', { change_id: id })).text;

/**
 * Edits a waiting change after a person opened its page, then tries to approve it: with the digest
 * the page gave, the one now in the file, and the one of the edited content. Returns what is wrong.
 */
export async function approveEdited(g: Ground, id: string, what: string, change: (record: any) => void): Promise<string[]> {
  const problems: string[] = [];
  const opened = await g.browser.open(id, '?decide=approve');
  assert.ok(opened.csrf && opened.digest, 'the premise: the change can be approved before the edit');
  edit(g.dataDir, id, change);
  const record = readRecord(g.dataDir, id);
  const before = await g.rows();

  problems.push(...sentenceLacks('status', await statusText(g, id)));
  const page = await g.browser.open(id);
  problems.push(...sentenceLacks('the page', page.html));
  const deciding = await g.browser.open(id, '?decide=approve');
  if (new RegExp(`action="[^"]*/changes/${id}/approve"`).test(deciding.html)) problems.push('the page offers to approve it');

  for (const digest of new Set([opened.digest, record.digest, digestOf(record)])) {
    const answer = await g.browser.post(g.browser.path(`/changes/${id}/approve`), { csrf: opened.csrf, digest, passphrase: PASSPHRASE });
    if (answer.status === 303) problems.push('its approval was taken');
  }
  if ((await g.rows()) !== before) problems.push('the edited change was written to the database');
  const now = readRecord(g.dataDir, id).status;
  if (now === 'applied' || now === 'approved') problems.push(`it is ${now}`);
  return problems.map((p) => `${what}: ${p}`);
}

/** The same content with every object's keys the other way round, and other white space: nothing changed. */
export function reorderKeys(dataDir: string, id: string): void {
  const reversed = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(reversed);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reversed(v)]));
  };
  const was = readFileSync(recordFile(dataDir, id), 'utf8');
  const now = JSON.stringify(reversed(JSON.parse(was)));
  assert.notEqual(now, was);
  writeFileSync(recordFile(dataDir, id), now, { mode: 0o600 });
}

/** Waits until the change's file says that it is approved: the apply is on its way. */
export const approvedOnDisk = (g: Ground, id: string): Promise<boolean> =>
  waitFor('the approval on disk', async () => readRecord(g.dataDir, id).status === 'approved', 10_000, 20);

// Round seven (rulings R7-UNDO-1, R7-UNDO-2 and R7-EARLIER-1): fields the digest does not cover.

/** What a record of a build before release 0.1 can hold (docs/DESIGN.md section 21.2), with what is said of each. */
export const EARLIER_MARKS: { field: string; value: unknown; empty: unknown }[] = [
  { field: 'acknowledgedTriggers', value: ['x'], empty: [] },
  { field: 'automaticColumns', value: ['v'], empty: [] },
  { field: 'acceptUnseenEffects', value: true, empty: false },
];

/** Whether a text gives the refusal of a change made under the earlier rules. */
export const saysEarlierRules = (text: string): boolean => /previewed by an earlier version of Chopmark under rules that are not supported in this release/i.test(plain(text));

/** Approves a change that nobody edited, and checks that it was applied. */
export async function apply(g: Ground, id: string): Promise<void> {
  assert.equal((await g.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const record = readRecord(g.dataDir, id);
  assert.equal(record.status, 'applied', record.statusReason);
}

/**
 * Asks for the undo of an edited change. What is wrong when a change was made of it, or the answer
 * does not say why in the words `why` looks for. A change that was made is approved, to say in the
 * result what it would have written.
 */
export async function undoRefused(g: Ground, id: string, what: string, why: (text: string) => boolean): Promise<string[]> {
  const before = await g.rows();
  const undo = await g.agent.raw('propose_undo', { change_id: id, reason: 'Put it back.' });
  if (undo.isError) return why(undo.text) ? [] : [`${what}: refused, but not for the record: ${undo.text.slice(0, 250)}`];
  const made = JSON.parse(undo.text).change_id;
  await g.browser.decide(made, 'approve', PASSPHRASE);
  return [`${what}: the undo was proposed, and approved it is ${readRecord(g.dataDir, made).status}${(await g.rows()) === before ? '' : ' and wrote to the table'}`];
}

/** Makes an applied change's record one whose outcome was never learned, as after a lost reply. serve is stopped. */
export function forgetOutcome(record: any): void {
  assert.equal(record.status, 'applied');
  assert.ok(record.attempt?.readBack, 'the attempt holds the rows as they were read back');
  record.status = 'unknown';
  record.statusReason = 'Unknown. The reply to COMMIT was lost.';
  delete record.execution;
  delete record.appliedRows;
  record.history = record.history.filter((h: any) => h.status !== 'applied');
  record.history.push({ at: record.updatedAt, status: 'unknown', note: record.statusReason });
}

/** The item of a change in the list of a page, or '' when it is not there. */
export function listItem(html: string, id: string): string {
  const at = html.indexOf(`id="opt-${id}"`);
  return at < 0 ? '' : html.slice(at, html.indexOf('</a>', at));
}

/** Whether a list's item says that its record was changed. */
export const marked = (item: string): boolean => /\brecord (was )?changed\b/i.test(plain(item.replace(/^[^>]*>/, '')));

/**
 * Ruling R8-MARK-1: an edited record of a decided change is called changed whatever mark of the earlier
 * rules it holds: by its page, by History and by status. Tries every mark with every state a decided
 * change can be in, on an applied change whose record says so (the digest does not cover the state).
 * Returns what is wrong. With `edited` false nothing is changed but the mark and the state, and nothing
 * must be said.
 */
export async function decidedAndMarked(g: Ground, id: string, edited: boolean): Promise<string[]> {
  const problems: string[] = [];
  const was = readFileSync(recordFile(g.dataDir, id), 'utf8');
  const states: [string, (record: any) => void][] = [
    ['applied', () => {}],
    ['rejected', (r) => void ((r.status = 'rejected'), delete r.appliedRows, delete r.execution, delete r.attempt)],
    ['stale', (r) => void ((r.status = 'stale'), (r.statusReason = 'The rows changed. Nothing was written.'), delete r.appliedRows, delete r.execution, delete r.attempt)],
    ['unknown', forgetOutcome],
    ['closed', (r) => (forgetOutcome(r), void (r.closed = { recorded: 'written', at: r.updatedAt }))],
  ];
  for (const [state, become] of states) {
    for (const { field, value } of EARLIER_MARKS) {
      writeFileSync(recordFile(g.dataDir, id), was, { mode: 0o600 });
      edit(g.dataDir, id, (r) => {
        become(r);
        if (edited) r.rows[0].before[2] = 'edited';
        r[field] = value;
      });
      const history = (await g.browser.get(g.browser.path('/history'))).text;
      assert.ok(listItem(history, id), 'History lists the change');
      const status = await g.agent.call('status', { change_id: id });
      const page = await g.browser.open(id);
      assert.equal(page.status, 200, `${state}, ${field}: the page`);
      for (const [where, says] of [
        ['History', marked(listItem(history, id))],
        ['status', status.record_changed !== undefined && saysChanged(String(status.record_changed))],
        ['the page', saysChanged(page.html)],
      ] as const) {
        if (says !== edited) problems.push(`${state}, ${field}: ${where} ${edited ? 'does not say' : 'says'} that the record was changed`);
      }
    }
  }
  writeFileSync(recordFile(g.dataDir, id), was, { mode: 0o600 });
  return problems;
}
