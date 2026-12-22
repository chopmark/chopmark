// Ruling R1 of the owner's decisions (21 December 2026, R1-rulings-owner-decisions.md): a person
// closes a change Chopmark cannot decide, with "It was written", "It was not written" or
// "Dismiss". And the Inbox's groups, for R1 ("it leaves Needs a look") and R6 ("Checking" is not
// under "Needs a look"). Shared by close-unknown.test.ts (Postgres) and
// mysql/close-unknown.test.ts, and read by the page-states files.
//
// The builder has not written the controls yet, so these helpers fix only what the ruling fixes:
// the three actions by their words; each taken like a decision (the passphrase and the
// anti-forgery token). How a control leads to its passphrase step is left open, as long as it
// works without the page script, as Approve and Reject do (their links open the bar in a mode,
// whose form is posted):
//   - a link: it opens a page whose form holds the passphrase field;
//   - a submit button inside a form that holds the passphrase field (its name and value sent);
//   - a button inside a GET form: it opens a page as a link does;
//   - a radio button, by its label, inside a form that holds the passphrase field.
// A control that needs the script to do anything is reported as such.

import assert from 'node:assert/strict';
import { decodeHtml, type Agent, type Browser, type HttpResponse } from './chopmark.ts';
import * as P from './page-states.ts';

export type Act = 'written' | 'not written' | 'dismiss';
export const ACTS: Act[] = ['written', 'not written', 'dismiss'];
/** The words of each action, as the ruling gives them. */
export const ACT_WORDS: Record<Act, string> = { written: 'It was written', 'not written': 'It was not written', dismiss: 'Dismiss' };
const LABEL: Record<Act, RegExp> = { written: /^It was written\b/i, 'not written': /^It was not written\b/i, dismiss: /^Dismiss\b/i };

/** Says that Chopmark cannot (or could not) decide the change from the database. */
export const saysCannotDecide = (text: string) => /\b(?:cannot|could not|couldn't|can't) decide\b/i.test(text);

/** The detail pane of a page (the change it shows), whole; the page itself when it has none. */
export function paneOf(html: string): string {
  return P.byId(html, 'detail') ?? html;
}

/** One of the three actions on a page. */
export interface Control {
  act: Act;
  tag: string;
  attrs: Record<string, string>;
  html: string;
  /** Where its start tag is in the pane. */
  at: number;
}

/** The controls in a change's pane whose words are one of the three actions. */
export function closeControls(html: string): Control[] {
  const pane = paneOf(html);
  const out: Control[] = [];
  for (const m of pane.matchAll(/<(a|button|label)\b[^>]*>/g)) {
    const el = P.outer(pane, m.index!);
    const words = P.text(el);
    for (const act of ACTS) if (LABEL[act].test(words)) out.push({ act, tag: m[1]!, attrs: P.attrsOfElement(el), html: el, at: m.index! });
  }
  return out;
}

/** The actions a page offers, by their words. */
export function offered(html: string): Act[] {
  return [...new Set(closeControls(html).map((c) => c.act))];
}

/** A form of a page, ready to be posted again. */
export interface CloseForm {
  act: Act;
  /** Where it posts to: a path with its query. */
  action: string;
  /** Its fields as a browser sends them, the passphrase left out. */
  fields: Record<string, string>;
  /** The name of its passphrase field. */
  passphraseName: string;
  /** The page that holds it. */
  page: string;
  /** What the pane says before the passphrase field. */
  before: string;
  /** The words of the form's submit buttons, their keycaps left out (ruling R30: "Record: it was written"). */
  submitWords: string[];
}

/** The fields a browser sends for a form (inputs, a checked radio or box, text areas), the password and the buttons left out. */
function fieldsOf(form: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of form.matchAll(/<input\b[^>]*>/g)) {
    const a = P.attrsOfElement(m[0]);
    if (!a.name) continue;
    const type = (a.type ?? 'text').toLowerCase();
    if (['password', 'submit', 'button', 'image', 'reset'].includes(type)) continue;
    if ((type === 'radio' || type === 'checkbox') && !('checked' in a)) continue;
    out[a.name] = a.value ?? (type === 'checkbox' || type === 'radio' ? 'on' : '');
  }
  for (const m of form.matchAll(/<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/g)) {
    const a = P.attrsOfElement(`<textarea${m[1]}>`);
    if (a.name) out[a.name] = decodeHtml(m[2]!).replace(/^\n/, '');
  }
  return out;
}

/** The forms of a page that hold a passphrase field. */
function passwordForms(html: string): string[] {
  return [...html.matchAll(/<form\b[^>]*>/g)].map((m) => P.outer(html, m.index!)).filter((f) => /<input\b[^>]*\btype="password"/.test(f));
}

/** The address a page's link or form leads to, as a path with its query, read from the change's own page. */
function resolve(browser: Browser, id: string, href: string): string {
  const to = new URL(decodeHtml(href), `http://localhost:${browser.port}${browser.path(`/changes/${id}`)}`);
  return to.pathname + to.search;
}

/**
 * Opens the passphrase step of an action on a change's page, as a person would without the
 * script. A string: why it could not be opened.
 */
export async function openClose(browser: Browser, id: string, act: Act, query = ''): Promise<CloseForm | string> {
  const first = (await browser.open(id, query)).html;
  const pane = paneOf(first);
  const control = closeControls(first).find((c) => c.act === act);
  if (!control) return `the page of ${id} offers no "${ACT_WORDS[act]}" (offered: ${JSON.stringify(offered(first))})`;
  let page = first;
  let chosen: Record<string, string> = {};
  let wanted: ((form: string) => boolean) | undefined;
  if (control.tag === 'a') {
    if (!control.attrs.href) return `"${ACT_WORDS[act]}" is a link with no address`;
    const path = resolve(browser, id, control.attrs.href);
    const r = await browser.get(path);
    if (r.status !== 200) return `"${ACT_WORDS[act]}" leads to ${path}, which answers ${r.status}`;
    page = r.text;
  } else {
    const form = [...P.ancestorsAt(pane, control.at)].reverse().find((el) => el.name === 'form');
    let input: Record<string, string> | undefined;
    if (control.tag === 'label') {
      const inner = /<input\b[^>]*>/.exec(control.html)?.[0];
      const forId = control.attrs.for;
      const tag = inner ?? (forId ? new RegExp(`<input\\b[^>]*\\sid="${forId}"[^>]*>`).exec(pane)?.[0] : undefined);
      input = tag ? P.attrsOfElement(tag) : undefined;
      if (!input?.name) return `"${ACT_WORDS[act]}" is a label of no field the form sends`;
    }
    if (!form) return `"${ACT_WORDS[act]}" is a ${control.tag} outside any form: it does nothing without the page script`;
    const whole = P.outer(pane, form.start);
    const method = (form.attrs.method ?? 'get').toLowerCase();
    if (control.tag === 'button' && control.attrs.name) chosen[control.attrs.name] = control.attrs.value ?? '';
    if (input?.name) chosen[input.name] = input.value ?? 'on';
    if (/<input\b[^>]*\btype="password"/.test(whole)) {
      wanted = (f) => f === whole;
    } else if (method === 'get') {
      const action = resolve(browser, id, form.attrs.action ?? '');
      const query = new URLSearchParams({ ...fieldsOf(whole), ...chosen }).toString();
      const r = await browser.get(query ? `${action.split('?')[0]}?${query}` : action);
      if (r.status !== 200) return `"${ACT_WORDS[act]}" opens ${action}, which answers ${r.status}`;
      page = r.text;
    } else {
      return `"${ACT_WORDS[act]}" posts a form that holds no passphrase field`;
    }
  }
  const forms = passwordForms(page);
  const form = (wanted ? forms.find(wanted) : undefined) ?? (forms.length === 1 ? forms[0] : forms.find((f) => LABEL[act].test(P.text(f)) || P.text(f).includes(ACT_WORDS[act])));
  if (!form) return `after "${ACT_WORDS[act]}" no form holds a passphrase field (${forms.length} forms with one)`;
  const head = P.attrsOfElement(form);
  if ((head.method ?? 'get').toLowerCase() !== 'post') return `the passphrase form of "${ACT_WORDS[act]}" is not posted (method ${head.method ?? 'get'})`;
  const password = P.attrsOfElement(/<input\b[^>]*\btype="password"[^>]*>/.exec(form)![0]);
  const fields = { ...fieldsOf(form), ...chosen };
  // A submit button with a name and value of its own: the one for this action, or the only one.
  const submits = [...form.matchAll(/<button\b[^>]*>/g)].map((m) => P.outer(form, m.index!)).filter((b) => (P.attrsOfElement(b).type ?? 'submit') === 'submit');
  const named = submits.filter((b) => P.attrsOfElement(b).name);
  const own = named.find((b) => LABEL[act].test(P.text(b))) ?? (named.length === 1 ? named[0] : undefined);
  if (own) fields[P.attrsOfElement(own).name!] = P.attrsOfElement(own).value ?? '';
  const pagePane = paneOf(page);
  const at = pagePane.search(/<input\b[^>]*\btype="password"/);
  const before = P.text(at >= 0 ? pagePane.slice(0, at) : pagePane);
  const submitWords = submits.map((b) => P.text(b.replace(/<kbd\b[\s\S]*?<\/kbd>/g, '')));
  return { act, action: resolve(browser, id, head.action ?? ''), fields, passphraseName: password.name ?? 'passphrase', page, before, submitWords };
}

/** Posts a close's form with the passphrase (or without the field, when null), and with fields left out or replaced. */
export function postClose(browser: Browser, form: CloseForm, passphrase: string | null, change: { without?: string[]; set?: Record<string, string> } = {}): Promise<HttpResponse> {
  const fields: Record<string, string> = { ...form.fields, ...(change.set ?? {}) };
  if (passphrase !== null) fields[form.passphraseName] = passphrase;
  for (const name of change.without ?? []) delete fields[name];
  return browser.post(form.action, fields);
}

/** How many passphrase tries an answer says are left ("2 tries left", "1 try left"), or undefined. */
export function triesLeft(html: string): number | undefined {
  const m = /\b(\d+) tr(?:y|ies) left\b/i.exec(P.text(html));
  return m ? Number(m[1]) : undefined;
}

// ---- what changed in a record or an answer -------------------------------------------------------

/** Every string and number of a value, with its path; every key's name too, as an entry of its own. */
function leaves(value: unknown, path = ''): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (v: unknown, p: string) => {
    if (v === null || v === undefined) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out.set(p, String(v));
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
      return;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      out.set(`${p}.${k}#key`, k);
      walk(x, `${p}.${k}`);
    }
  };
  walk(value, path);
  return out;
}

/** The texts of `after` that `before` does not have at the same place: new keys' names, and new or changed values. */
export function added(before: unknown, after: unknown): string[] {
  const b = leaves(before);
  const out: string[] = [];
  for (const [path, v] of leaves(after)) if (b.get(path) !== v) out.push(v);
  return out;
}

/** An ISO date and time, as records keep them. */
export const ISO_TIME = /\b\d{4}-\d\d-\d\dT\d\d:\d\d/;
/** A date as the pages write one ("21 Dec 2026"), or an ISO date. */
export const PAGE_DATE = /\b\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}\b|\b\d{4}-\d\d-\d\d\b/;

/** Whether texts (of a record or an answer) name the act: written, not written, or closed without an outcome. */
export function namesAct(texts: string[], act: Act): boolean {
  const all = texts.join(' | ');
  const notWritten = /not[\s_-]?written|notwritten|unwritten|was not written/i;
  if (act === 'not written') return notWritten.test(all);
  if (act === 'written') return texts.some((t) => /written/i.test(t) && !notWritten.test(t));
  return /dismiss|closed?\b|close[ds]?|without (?:recording )?an? outcome|no outcome/i.test(all) && !texts.some((t) => /^(?:it )?(?:was )?(?:not[\s_-]?)?written$/i.test(t.trim()));
}

// ---- the person's record on a page ------------------------------------------------------------------

/** The innermost block elements (p, li, div, dd, h2 to h4, span with a class) of a pane whose words match. */
export function blocksSaying(html: string, re: RegExp): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/<(p|li|div|dd|dt|h[2-4]|section)\b[^>]*>/g)) {
    const el = P.outer(html, m.index!);
    if (!re.test(P.text(el))) continue;
    const inner = [...el.slice(m[0].length).matchAll(/<(p|li|div|dd|dt|h[2-4]|section)\b[^>]*>/g)].some((n) => re.test(P.text(P.outer(el, m[0].length + n.index!))));
    if (!inner) out.push(el);
  }
  return out;
}

/**
 * Whether a block says what the person recorded, for each act. The ruling's words: "on that date
 * a person recorded that it was written (or was not written, or closed it without recording an
 * outcome)". The key words: "record" and the outcome; for Dismiss, that it was closed without one.
 */
const RECORD: Record<Act, RegExp> = {
  written: /^(?=[\s\S]*\brecord)(?=[\s\S]*\bwritten\b)(?![\s\S]*\bnot\b[^.]{0,20}\bwritten\b)/i,
  'not written': /^(?=[\s\S]*\brecord)(?=[\s\S]*\bnot\b[^.]{0,20}\bwritten\b)/i,
  dismiss: /\bwithout recording\b|\bno outcome\b|\bclosed (?:it|this)\b|\bdismissed\b/i,
};

/** Problems with a pane that must say both that Chopmark could not decide and what the person recorded, with a date beside it. */
export function bothSaid(html: string, act: Act, where: string): string[] {
  const pane = paneOf(html);
  const problems: string[] = [];
  const words = P.text(pane);
  if (!saysCannotDecide(words)) problems.push(`${where}: it no longer says that Chopmark could not decide this from the database`);
  const record = blocksSaying(pane, RECORD[act]);
  if (record.length === 0) problems.push(`${where}: it does not say what the person recorded (${ACT_WORDS[act]}): no block holds "record" and the outcome`);
  else if (!record.some((b) => PAGE_DATE.test(b) || PAGE_DATE.test(decodeHtml(b)))) problems.push(`${where}: what the person recorded has no date beside it: ${JSON.stringify(record.map((b) => P.text(b)))}`);
  return problems;
}

// ---- the Inbox's groups -------------------------------------------------------------------------------

/** The list of a page (#list), whole. */
export function listOf(html: string): string {
  return P.byId(html, 'list') ?? '';
}

/** The Inbox's groups: their names (the words before the count in aria-label), the count they say, and the changes in them. */
export function groupsOf(html: string): { name: string; said: number; ids: string[] }[] {
  const list = listOf(html);
  return [...list.matchAll(/<div role="group" aria-label="([^"]*)">/g)].map((m) => {
    const el = P.outer(list, m.index!);
    const label = decodeHtml(m[1]!);
    const named = /^(.*?),\s*(\d+)\b/.exec(label);
    return { name: (named?.[1] ?? label).trim(), said: Number(named?.[2] ?? NaN), ids: [...el.matchAll(/<a class="item" id="opt-([0-9a-f-]+)"/g)].map((x) => x[1]!) };
  });
}

/** The Inbox's "Needs a look" group (its changes and the count it says) and the header's "N need a look". */
export function needsALook(html: string): { ids: string[]; said: number; header: number } {
  const group = groupsOf(html).find((g) => /^needs? a look$/i.test(g.name));
  const header = /<span class="sub look">[^<]*?(\d+)\s+needs? a look<\/span>/.exec(html);
  return { ids: group?.ids ?? [], said: group ? group.said : 0, header: header ? Number(header[1]) : 0 };
}

/** History's filters and their counts, by their words ("All", "Applied", "Rejected", "Not applied"). */
export function filterCounts(html: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of html.matchAll(/<a class="sg"[^>]*>([^<]*)<span class="n">(\d+)<\/span><\/a>/g)) out[decodeHtml(m[1]!).trim()] = Number(m[2]);
  return out;
}

/** The item of a list for a change, whole, or undefined. */
export function itemOf(html: string, id: string): string | undefined {
  const m = new RegExp(`<a class="item" id="opt-${id}"`).exec(html);
  return m ? P.outer(html, m.index) : undefined;
}

// ---- the cases of R1, for either engine --------------------------------------------------------------

/** What the cases reach of one engine's test world. serve may be started again, so its browser and agent are asked for each time. */
export interface World {
  browser(): Browser;
  agent(): Agent;
  /** The change's record as serve keeps it on disk. */
  record(id: string): any;
  /** Words of the reason that says Chopmark cannot decide (the record's statusReason holds them). */
  cannot: string;
}

async function pageOf(w: World, path: string): Promise<string> {
  const r = await w.browser().get(w.browser().path(path));
  assert.equal(r.status, 200, `${path}: ${r.status}`);
  return r.text;
}

/** A record without what recovery changes on every round (its count of rounds, the record's time of change). */
export function settled(record: any): any {
  const copy = structuredClone(record);
  delete copy.recovery;
  delete copy.updatedAt;
  return copy;
}

/** An answer of status without what changes on every round. */
function settledStatus(status: any): any {
  const copy = structuredClone(status);
  delete copy.recovery;
  return copy;
}

/** The status chip of a change's page, as text. */
function statusChip(html: string): string {
  const meta = P.byClass(html, 'd-meta', 'div')[0] ?? '';
  return P.text(P.byClass(meta, 'chip', 'span')[0] ?? '');
}

/** The texts of an element, between its tags. */
const pieces = (html: string) => [...html.matchAll(/>([^<]+)</g)].map((m) => P.text(m[1]!)).filter(Boolean);

/** R1-01: the three actions on a change Chopmark cannot decide, and none on the others. */
export async function offeredProblems(w: World, cannotId: string, others: (readonly [string, string, readonly string[]])[]): Promise<string[]> {
  const problems: string[] = [];
  const got = offered((await w.browser().open(cannotId)).html);
  for (const act of ACTS) if (!got.includes(act)) problems.push(`the page of a change Chopmark cannot decide does not offer "${ACT_WORDS[act]}" (it offers ${JSON.stringify(got)})`);
  for (const [what, id, queries] of others) {
    for (const q of queries) {
      const o = offered((await w.browser().open(id, q)).html);
      if (o.length > 0) problems.push(`${what}${q ? ` (${q})` : ''} offers ${JSON.stringify(o)}`);
    }
  }
  return problems;
}

/** R1-02: each action needs the anti-forgery token and the passphrase, as a decision does, and a wrong passphrase counts against the same limit. `pendingId`: a change that waits, for a decision's answers. */
export async function takenLikeADecision(w: World, id: string, pendingId: string, passphrase: string): Promise<string[]> {
  const problems: string[] = [];
  const recorded = JSON.stringify(settled(w.record(id)));
  const b = w.browser();
  const approving = await b.open(pendingId, '?decide=approve');
  const approvePath = b.path(`/changes/${pendingId}/approve`);
  const noToken = await b.post(approvePath, { digest: approving.digest, passphrase });
  const noPassphrase = await b.post(approvePath, { csrf: approving.csrf, digest: approving.digest });
  assert.ok(noToken.status >= 400 && noPassphrase.status >= 400, `a decision without the token (${noToken.status}) or the passphrase (${noPassphrase.status}) is refused`);
  for (const act of ACTS) {
    const form = await openClose(b, id, act);
    if (typeof form === 'string') {
      problems.push(form);
      continue;
    }
    if (!('csrf' in form.fields)) problems.push(`"${ACT_WORDS[act]}": its form carries no anti-forgery token (the field csrf)`);
    const x = await postClose(b, form, passphrase, { without: ['csrf'] });
    if (x.status !== noToken.status) problems.push(`"${ACT_WORDS[act]}" without the anti-forgery token is answered ${x.status}; a decision, ${noToken.status}`);
    const y = await postClose(b, form, null);
    if (y.status !== noPassphrase.status) problems.push(`"${ACT_WORDS[act]}" without the passphrase is answered ${y.status}; a decision, ${noPassphrase.status}`);
  }
  // One wrong approval, then one wrong close: the close's answer counts on from the approval's.
  const wrongApproval = await b.post(approvePath, { csrf: approving.csrf, digest: approving.digest, passphrase: 'not the passphrase' });
  const left = triesLeft(wrongApproval.text);
  assert.ok(left !== undefined, `a wrong approval says how many tries are left: ${P.text(wrongApproval.text).slice(0, 300)}`);
  const form = await openClose(b, id, 'written');
  if (typeof form === 'string') problems.push(form);
  else {
    const wrong = await postClose(b, form, 'not the passphrase either');
    if (wrong.status !== wrongApproval.status) problems.push(`"It was written" with a wrong passphrase is answered ${wrong.status}; a decision, ${wrongApproval.status}`);
    const now = triesLeft(wrong.text);
    if (now !== left - 1) problems.push(`a wrong passphrase on "It was written" does not count against the decisions' limit: after a wrong approval ${left} tries were left, after the wrong close ${now ?? 'it does not say'}`);
  }
  if (JSON.stringify(settled(w.record(id))) !== recorded) problems.push(`a refused close changed the record: ${JSON.stringify(added(JSON.parse(recorded), settled(w.record(id))))}`);
  if (w.record(pendingId).status !== 'pending') problems.push('the waiting change is no longer pending');
  return problems;
}

/** What is there before a close, to compare with after. */
export interface Before {
  record: any;
  status: any;
  inbox: string;
  history: string;
}

export async function beforeClose(w: World, id: string): Promise<Before> {
  return { record: w.record(id), status: await w.agent().call('status', { change_id: id }), inbox: await pageOf(w, '/'), history: await pageOf(w, '/history') };
}

/** Problems with a change closed with `act`, against what was there before (R1-03 to R1-05). */
export async function afterClose(w: World, id: string, act: Act, was: Before): Promise<string[]> {
  const what = `after "${ACT_WORDS[act]}"`;
  const problems: string[] = [];
  const b = w.browser();
  // It leaves Needs a look.
  const look = needsALook(await pageOf(w, '/'));
  const looked = needsALook(was.inbox);
  if (!looked.ids.includes(id)) problems.push(`before the close the change was not under Needs a look (${JSON.stringify(looked)})`);
  if (look.ids.includes(id)) problems.push(`${what}, the change is still under Needs a look`);
  if (look.header !== looked.header - 1) problems.push(`${what}, the Inbox says ${look.header} need a look; before, ${looked.header}`);
  // Its page, in the Inbox's view and in History's, says both, with a date.
  for (const q of ['', '?in=history']) problems.push(...bothSaid((await b.open(id, q)).html, act, `${what}, its page${q ? ` (${q})` : ''}`));
  const history = await pageOf(w, '/history');
  const item = itemOf(history, id);
  const itemBefore = itemOf(was.history, id) ?? '';
  if (!item) problems.push(`${what}, History does not list the change`);
  else {
    if (!saysCannotDecide(P.text(item))) problems.push(`${what}, History's item does not say that Chopmark could not decide: ${JSON.stringify(P.text(item))}`);
    const old = pieces(itemBefore);
    const fresh = pieces(item).filter((x) => !old.includes(x));
    if (!namesAct(fresh, act)) problems.push(`${what}, History's item does not say what the person recorded: ${JSON.stringify(P.text(item))} (before: ${JSON.stringify(P.text(itemBefore))})`);
  }
  // Still "cannot decide": never applied or not applied, and no receipt.
  const html = (await b.open(id)).html;
  const chip = statusChip(html);
  if (/^(?:applied|not applied)$/i.test(chip)) problems.push(`${what}, the status chip says ${JSON.stringify(chip)}`);
  if (/Chopmark receipt|This receipt is the record/.test(P.text(paneOf(html)))) problems.push(`${what}, the page shows a receipt`);
  const record = w.record(id);
  if (record.status !== 'unknown') problems.push(`${what}, the record's status is "${record.status}", not "unknown"`);
  if (!String(record.statusReason ?? '').includes(w.cannot)) problems.push(`${what}, the record's reason no longer says that Chopmark cannot decide: ${record.statusReason}`);
  if (record.execution !== null && record.execution !== undefined) problems.push(`${what}, the record holds an execution (a receipt): ${JSON.stringify(record.execution).slice(0, 200)}`);
  if ((await b.changeJson(id)).receipt?.execution) problems.push(`${what}, the change's JSON has a receipt`);
  const counts = filterCounts(history);
  const countsBefore = filterCounts(was.history);
  for (const [filter, query] of [['Applied', 'applied'], ['Not applied', 'not-applied']] as const) {
    if (counts[filter] !== countsBefore[filter]) problems.push(`${what}, History's ${filter} filter counts ${counts[filter]}; before, ${countsBefore[filter]}`);
    if (itemOf(await pageOf(w, `/history?status=${query}`), id)) problems.push(`${what}, History's ${filter} filter lists the change`);
  }
  // The record: the person's act, with its time, and nothing that says Chopmark applied it.
  const fresh = added(settled(was.record), settled(record));
  if (!namesAct(fresh, act)) problems.push(`${what}, the record does not hold what the person recorded: what changed is ${JSON.stringify(fresh).slice(0, 400)}`);
  if (!fresh.some((x) => ISO_TIME.test(x))) problems.push(`${what}, the record does not hold when the person recorded it: ${JSON.stringify(fresh).slice(0, 400)}`);
  const claims = fresh.filter((x) => /\bapplied\b/i.test(x.replace(/chopmark\.applied/g, '')));
  if (claims.length > 0) problems.push(`${what}, the record says applied: ${JSON.stringify(claims)}`);
  const entries = (record.history ?? []).slice((was.record.history ?? []).length).filter((h: { status: string }) => h.status !== 'unknown');
  if (entries.length > 0) problems.push(`${what}, the record's history gained ${JSON.stringify(entries)}`);
  // The agent's status.
  const status = await w.agent().call('status', { change_id: id });
  if (status.status !== 'unknown') problems.push(`${what}, the agent's status is "${status.status}"`);
  if (!saysCannotDecide(JSON.stringify(status))) problems.push(`${what}, the agent's status no longer says that Chopmark could not decide`);
  const told = added(settledStatus(was.status), settledStatus(status));
  if (!/\bperson\b/i.test(told.join(' ')) || !namesAct(told, act)) problems.push(`${what}, the agent's status does not say that a person recorded "${ACT_WORDS[act]}": what changed is ${JSON.stringify(told).slice(0, 400)}`);
  const next = String(status.next_step ?? '');
  if (act === 'not written') {
    const said = [next, ...told].join(' ');
    if (!/\bpropose\b[^.]*\bagain\b/i.test(said) || !/\bif\b[^.]*\b(?:person|they|user)\b[^.]*\bask/i.test(said)) problems.push(`${what}, the agent is not told that it may propose the change again only if the person asks: ${JSON.stringify(said).slice(0, 400)}`);
  } else if (!/\b(?:do not|don't|never|not)\b[^.]{0,40}\bpropose\b/i.test(next)) {
    problems.push(`${what}, the agent's next step does not say not to propose the change again: ${JSON.stringify(next)}`);
  }
  // No undo: Chopmark has no proof that it was written.
  const undo = await w.agent().raw('propose_undo', { change_id: id, reason: 'Put it back.' });
  if (!undo.isError) problems.push(`${what}, propose_undo was accepted: ${undo.text.slice(0, 200)}`);
  else if (!/\bproof\b/i.test(undo.text) || !/\bwritten\b/i.test(undo.text)) problems.push(`${what}, propose_undo is refused without saying that Chopmark has no proof that it was written: ${JSON.stringify(undo.text)}`);
  return problems;
}

/**
 * Closes a change with `act` and checks what follows. `closed`: whether serve took the close;
 * `response` and `action`: serve's answer to the close and where the form was posted (ruling R40
 * reads where the answer leads).
 */
export async function closeAndCheck(w: World, id: string, act: Act, passphrase: string): Promise<{ closed: boolean; problems: string[]; response?: HttpResponse; action?: string }> {
  const was = await beforeClose(w, id);
  const form = await openClose(w.browser(), id, act);
  if (typeof form === 'string') return { closed: false, problems: [form] };
  const r = await postClose(w.browser(), form, passphrase);
  if (r.status >= 400) return { closed: false, problems: [`"${ACT_WORDS[act]}" with the passphrase is answered ${r.status}: ${JSON.stringify(P.text(r.text).slice(0, 300))}`], response: r, action: form.action };
  return { closed: true, problems: await afterClose(w, id, act, was), response: r, action: form.action };
}

// ---- rulings R40 to R42 of the owner's decisions (Addendum 10, the capture of the final build) ----------

/** The kind of list a page shows beside the change ("inbox" or "history"), from #list's data-list. */
export function listKind(html: string): string | undefined {
  return /<div class="list" id="list" data-list="([a-z]+)"/.exec(html)?.[1];
}

/** Whether a page shows History's list with this change's item selected. Problems, or none. */
function inHistoryProblems(html: string, id: string, where: string): string[] {
  const kind = listKind(html);
  if (kind !== 'history') return [`${where}: the list beside the change is ${kind === undefined ? 'none' : `the ${kind === 'inbox' ? 'Inbox' : kind} list`}, not History's`];
  const it = itemOf(listOf(html), id);
  if (!it) return [`${where}: History's list does not hold the change`];
  if (!/^<a\b[^>]*\saria-current="true"/.test(it)) return [`${where}: History's list holds the change, but not selected (no aria-current="true")`];
  return [];
}

/** A path with its query, from a Location read against the path the request went to. */
export function located(location: string, from: string): string {
  const to = new URL(location, `http://localhost${from}`);
  return to.pathname + to.search;
}

/**
 * Ruling R40: a closed change is not shown in the Inbox list. The answer to the close (`response`,
 * to the form posted at `action`) is a 303 that leads to the change in History: the page it leads
 * to shows History's list with the change selected. The Inbox's list holds no closed change.
 * Opening the change through its Inbox address (/changes/<id>, following one redirect if serve
 * answers with one) shows it in History too.
 */
export async function closedInHistoryProblems(w: World, id: string, act: Act, response: HttpResponse | undefined, action: string | undefined): Promise<string[]> {
  const what = `after "${ACT_WORDS[act]}"`;
  const b = w.browser();
  const problems: string[] = [];
  if (!response || !action) return [`${what}: the close was not posted (see its case)`];
  const location = response.headers.location;
  if (response.status !== 303 || typeof location !== 'string') problems.push(`${what}: the close was answered ${response.status} with ${JSON.stringify(location ?? null)}, not a 303 that leads somewhere`);
  else {
    const to = located(location, action);
    const r = await b.get(to);
    if (r.status !== 200) problems.push(`${what}: the close leads to ${to}, which answers ${r.status}`);
    else problems.push(...inHistoryProblems(r.text, id, `${what}, the page the close leads to (${to})`));
  }
  for (const path of ['/', '/?pane=list']) {
    const inbox = await b.get(b.path(path));
    if (listKind(inbox.text) === 'inbox' && itemOf(listOf(inbox.text), id)) problems.push(`${what}: the Inbox list (${path}) holds the closed change`);
  }
  const inboxAddress = b.path(`/changes/${id}`);
  let opened = await b.get(inboxAddress);
  let at = inboxAddress;
  if (opened.status >= 300 && opened.status < 400 && typeof opened.headers.location === 'string') {
    at = located(opened.headers.location, inboxAddress);
    opened = await b.get(at);
  }
  if (opened.status !== 200) problems.push(`${what}: its Inbox address ${inboxAddress} leads to ${at}, which answers ${opened.status}`);
  else {
    problems.push(...inHistoryProblems(opened.text, id, `${what}, its Inbox address (${at})`));
    if (listKind(opened.text) === 'inbox' && itemOf(listOf(opened.text), id)) problems.push(`${what}: its Inbox address shows it in the Inbox list`);
  }
  return problems;
}

/** Ruling R42: History's note for a closed change, word for word. */
export const HISTORY_NOTE: Record<Act, string> = { written: 'Recorded: written', 'not written': 'Recorded: not written', dismiss: 'Dismissed' };
/**
 * Ruling R47 (Addendum 11): the closed banner's first sentence, before its date. The person's act,
 * by whom as far as Chopmark knows; "Dismiss" is one verb (R48).
 */
export const ACT_LEAD: Record<Act, string> = {
  written: 'A person recorded that it was written',
  'not written': 'A person recorded that it was not written',
  dismiss: 'A person dismissed it without recording whether it was written',
};
/**
 * What the change's own page keeps saying of the person's act. Ruling R47 changed it: it was the
 * sentence of B18's banner, "On <date> a person recorded that it was written." (and "... that it
 * was not written.", "... a person closed it without recording whether it was written."); now the
 * banner leads with ACT_LEAD.
 */
export const PAGE_SENTENCE: Record<Act, string> = ACT_LEAD;

/**
 * Ruling R42: History's list item for a closed change holds a note that reads exactly
 * HISTORY_NOTE[act], and none of the long sentences; the change's own page (History's view of it)
 * keeps the full sentence.
 */
export async function historyNoteProblems(w: World, id: string, act: Act): Promise<string[]> {
  const what = `after "${ACT_WORDS[act]}"`;
  const problems: string[] = [];
  const history = await pageOf(w, '/history');
  const it = itemOf(listOf(history), id);
  if (!it) return [`${what}: History's list does not hold the change`];
  const notes = P.byClass(it, 'i-note', 'span').map((n) => P.text(n));
  if (!notes.includes(HISTORY_NOTE[act])) problems.push(`${what}: History's note does not read ${JSON.stringify(HISTORY_NOTE[act])}: the item's notes are ${JSON.stringify(notes)} (the item says ${JSON.stringify(P.text(it))})`);
  for (const long of ['a person recorded', 'closed without an outcome', 'without recording']) {
    if (P.text(it).includes(long)) problems.push(`${what}: History's item still says ${JSON.stringify(long)}: ${JSON.stringify(P.text(it))}`);
  }
  const page = P.text(paneOf(await pageOf(w, `/changes/${id}?in=history`)));
  if (!page.includes(PAGE_SENTENCE[act])) problems.push(`${what}: the change's own page no longer says ${JSON.stringify(PAGE_SENTENCE[act])}`);
  return problems;
}

/**
 * Ruling R41: a change being checked has a group of its own, headed "Being checked" with its count,
 * between "Needs a look" (when there is one) and "Waiting for you"; "Waiting for you" holds and
 * counts only changes a person can decide, and its count equals the header's "N waiting" and the
 * sidebar's badge. `checking`: the changes being checked; `waiting`, when given: every change a
 * person can decide.
 */
export function beingCheckedProblems(html: string, checking: string[], waiting?: string[]): string[] {
  const problems: string[] = [];
  const groups = groupsOf(html);
  const names = groups.map((g) => g.name);
  const look = groups.findIndex((g) => /^needs? a look$/i.test(g.name));
  const at = groups.findIndex((g) => g.name === 'Being checked');
  const wait = groups.findIndex((g) => g.name === 'Waiting for you');
  if (at < 0) problems.push(`no group named "Being checked": the groups are ${JSON.stringify(names)}`);
  else {
    const g = groups[at]!;
    if (JSON.stringify([...g.ids].sort()) !== JSON.stringify([...checking].sort())) problems.push(`"Being checked" holds ${JSON.stringify(g.ids)}, not the changes being checked ${JSON.stringify(checking)}`);
    if (g.said !== g.ids.length) problems.push(`"Being checked" says ${g.said} for ${g.ids.length} changes`);
    const list = listOf(html);
    const start = list.search(/<div role="group" aria-label="Being checked, /);
    const el = start >= 0 ? P.outer(list, start) : '';
    if (!new RegExp(`<div class="grp[^"]*" aria-hidden="true"><span>Being checked</span><span class="n">${g.ids.length}</span></div>`).test(el)) {
      problems.push(`"Being checked" is not headed as the other groups are ("Being checked" and its count, ${g.ids.length}): ${JSON.stringify(el.slice(0, 300))}`);
    }
    if (look >= 0 && !(look < at)) problems.push(`"Being checked" is not after "Needs a look": ${JSON.stringify(names)}`);
    if (wait >= 0 && !(at < wait)) problems.push(`"Being checked" is not before "Waiting for you": ${JSON.stringify(names)}`);
  }
  for (const g of groups) {
    if (g.name !== 'Being checked') for (const id of checking) if (g.ids.includes(id)) problems.push(`a change being checked (${id}) is under "${g.name}"`);
  }
  if (wait < 0) {
    if (waiting && waiting.length > 0) problems.push(`no group named "Waiting for you": the groups are ${JSON.stringify(names)}`);
  } else {
    const g = groups[wait]!;
    if (waiting && JSON.stringify([...g.ids].sort()) !== JSON.stringify([...waiting].sort())) problems.push(`"Waiting for you" holds ${JSON.stringify(g.ids)}, not the changes a person can decide ${JSON.stringify(waiting)}`);
    if (g.said !== g.ids.length) problems.push(`"Waiting for you" says ${g.said} for ${g.ids.length} changes`);
    const header = /<span class="sub" id="waitSub">(\d+) waiting<\/span>/.exec(html)?.[1];
    const badge = /<span>Inbox<\/span><span class="count"><span aria-hidden="true">(\d+)<\/span><span class="vh">(\d+) waiting<\/span><\/span>/.exec(html);
    if (Number(header) !== g.said) problems.push(`"Waiting for you" says ${g.said}, the header says ${header ?? 'nothing'} waiting`);
    if (!badge || Number(badge[1]) !== g.said || Number(badge[2]) !== g.said) problems.push(`"Waiting for you" says ${g.said}, the sidebar's badge says ${badge ? `${badge[1]} (${badge[2]} waiting)` : 'nothing'}`);
  }
  // Ruling R50 (Addendum 11) added this: the header counts every group it shows, "N being checked"
  // last, as the page separates its parts ("· "), when any change is being checked.
  const parts = headerParts(html);
  const want = `· ${checking.length} being checked`;
  if (checking.length > 0 && parts.at(-1) !== want) problems.push(`R50: the Inbox header does not end with ${JSON.stringify(want)}: its parts are ${JSON.stringify(parts)}`);
  if (checking.length === 0 && parts.some((x) => /being checked/i.test(x))) problems.push(`R50: no change is being checked, but the Inbox header says ${JSON.stringify(parts)}`);
  return problems;
}

/** The parts of the Inbox's header after its heading ("3 waiting", "· 1 needs a look", ...): each span.sub of .ph-t, as text. */
export function headerParts(html: string): string[] {
  const at = html.search(/<div class="ph-t">/);
  return at < 0 ? [] : P.byClass(P.outer(html, at), 'sub', 'span').map((x) => P.text(x));
}

/**
 * Ruling R50 (Addendum 11): the Inbox's header reads "N waiting", then "· N need a look" ("· 1
 * needs a look") when any needs a look, then "· N being checked" when any is being checked, in that
 * order, each in a span.sub of its own as today; the sidebar's badge is the waiting count.
 */
export function headerProblems(html: string, n: { waiting: number; look: number; checking: number }): string[] {
  const want = [`${n.waiting} waiting`];
  if (n.look > 0) want.push(`· ${n.look} ${n.look === 1 ? 'needs' : 'need'} a look`);
  if (n.checking > 0) want.push(`· ${n.checking} being checked`);
  const problems: string[] = [];
  const got = headerParts(html);
  if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`the Inbox header reads ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  const badge = /<span>Inbox<\/span><span class="count"><span aria-hidden="true">(\d+)<\/span><span class="vh">(\d+) waiting<\/span><\/span>/.exec(html);
  if (!badge || Number(badge[1]) !== n.waiting || Number(badge[2]) !== n.waiting) problems.push(`the sidebar's badge says ${badge ? `${badge[1]} (${badge[2]} waiting)` : 'nothing'}, not the ${n.waiting} waiting`);
  return problems;
}

/** The sentences of a text. */
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/);

/** R1-06: before the passphrase, that closing cannot be reopened; before "It was not written", that a second proposal would write it twice if it was written after all. Nothing is posted. */
export async function warningProblems(w: World, id: string): Promise<string[]> {
  const problems: string[] = [];
  const first = P.text(paneOf((await w.browser().open(id)).html));
  for (const act of ACTS) {
    const form = await openClose(w.browser(), id, act);
    if (typeof form === 'string') {
      problems.push(form);
      continue;
    }
    if (!/\b(?:cannot|can't|can not|not)\b[^.]{0,40}\breopen/i.test(form.before)) problems.push(`before the passphrase of "${ACT_WORDS[act]}", the page does not say that it cannot be reopened: ${JSON.stringify(form.before.slice(-400))}`);
    if (act === 'not written') {
      const warns = [...sentences(form.before), ...sentences(first)].filter((x) => /\btwice\b/i.test(x) && /\bpropos/i.test(x) && /\bwritten\b|\bafter all\b/i.test(x));
      if (warns.length === 0) problems.push(`before "It was not written" the page does not say that, if it was written after all and the agent proposes it again, it is written twice: ${JSON.stringify(form.before.slice(-400))}`);
    }
  }
  return problems;
}

/** R1-07: a second close of a closed change, from another tab, is refused, and the first stands. `closed`: whether the first close was taken. */
export async function secondCloseProblems(w: World, id: string, passphrase: string): Promise<{ closed: boolean; problems: string[] }> {
  const first = await openClose(w.browser(), id, 'written');
  const second = await openClose(w.browser(), id, 'not written');
  if (typeof first === 'string' || typeof second === 'string') return { closed: false, problems: [typeof first === 'string' ? first : String(second)] };
  const r1 = await postClose(w.browser(), first, passphrase);
  if (r1.status >= 400) return { closed: false, problems: [`the first close is answered ${r1.status}`] };
  const recorded = JSON.stringify(settled(w.record(id)));
  const problems: string[] = [];
  const r2 = await postClose(w.browser(), second, passphrase);
  if (r2.status < 400) problems.push(`the second close is answered ${r2.status}, not refused`);
  if (JSON.stringify(settled(w.record(id))) !== recorded) problems.push(`the second close changed the record: ${JSON.stringify(added(JSON.parse(recorded), settled(w.record(id))))}`);
  const html = (await w.browser().open(id)).html;
  const left = offered(html);
  if (left.length > 0) problems.push(`the closed change still offers ${JSON.stringify(left)}`);
  problems.push(...bothSaid(html, 'written', 'after the second close, its page'));
  return { closed: true, problems };
}

/** What the submit button of each recording action reads (ruling R30 of the owner's decisions, audit A16-9). */
export const SUBMIT_WORDS: Partial<Record<Act, string>> = { written: 'Record: it was written', 'not written': 'Record: it was not written' };

/**
 * Problems with the submit buttons of the two recording actions on a change Chopmark cannot decide
 * (ruling R30): each reads exactly what it records. Opening the forms posts nothing.
 */
export async function submitProblems(w: World, id: string): Promise<string[]> {
  const problems: string[] = [];
  for (const act of ['written', 'not written'] as const) {
    const form = await openClose(w.browser(), id, act);
    if (typeof form === 'string') {
      problems.push(form);
      continue;
    }
    const want = SUBMIT_WORDS[act]!;
    if (form.submitWords.length !== 1 || form.submitWords[0] !== want) problems.push(`"${ACT_WORDS[act]}": the form's submit reads ${JSON.stringify(form.submitWords)}, not ${JSON.stringify(want)}`);
  }
  return problems;
}

/**
 * Ruling R39: "Needs a look" keeps one order, by the time each change was proposed, then by its
 * id. `reloads`: the group's ids on each reload of the Inbox; `created`: each change's proposal time
 * (its record's createdAt). The ruling does not say newest or oldest first: either is taken, the
 * same on every reload.
 */
export function needsALookOrderProblems(reloads: string[][], created: Record<string, string>): string[] {
  const problems: string[] = [];
  const shown = reloads.map((ids) => JSON.stringify(ids));
  if (new Set(shown).size !== 1) problems.push(`the order of "Needs a look" moved between reloads: ${shown.join(' / ')}`);
  const ids = Object.keys(created);
  const oldest = [...ids].sort((a, b) => (created[a]! < created[b]! ? -1 : created[a]! > created[b]! ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const newest = [...oldest].reverse();
  for (const [i, order] of reloads.entries()) {
    const mine = order.filter((id) => ids.includes(id));
    if (mine.length !== ids.length) problems.push(`reload ${i + 1}: "Needs a look" holds ${mine.length} of the ${ids.length} changes: ${JSON.stringify(order)}`);
    else if (JSON.stringify(mine) !== JSON.stringify(newest) && JSON.stringify(mine) !== JSON.stringify(oldest)) {
      problems.push(`reload ${i + 1}: "Needs a look" is not ordered by the time each change was proposed, then its id: ${JSON.stringify(mine)}; by proposal, newest first ${JSON.stringify(newest)} (or oldest first)`);
    }
  }
  return problems;
}

// ---- rulings R46 to R55 of the owner's decisions (Addendum 11, four reviews of the new screens) -------

const escRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A date and time as the pages write one ("22 Dec 2026, 03:55:31"). */
const FULL_TIME = '\\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \\d{4}, \\d\\d:\\d\\d:\\d\\d';

/** Ruling R47: the closed banner's second sentence. */
export const NEITHER = 'Chopmark could not decide this from the database, so it has no receipt and counts as neither applied nor not applied.';
/** Ruling R47: the closed banner's third sentence, what the agent's status now tells it, true to view.rs `closed_next_step`. */
export const AGENT_TOLD: Record<Act, string> = {
  written: 'The agent is told that it was written and not to propose it again.',
  'not written': 'The agent is told that it was not written, and to propose it again only if you ask.',
  dismiss: 'The agent is told not to propose it again and to ask you what you want.',
};
/** What the agent's next step holds, for AGENT_TOLD to be true of it (view.rs, `closed_next_step`). */
const NEXT_STEP_HOLDS: Record<Act, RegExp[]> = {
  written: [/^Do not propose this change again\b/, /\brecorded that it was written\b/],
  'not written': [/\brecorded that it was not written\b/, /\bPropose it again only if the person asks for it\b/],
  dismiss: [/^Do not propose this change again\b/, /\bAsk the person what they want\b/],
};
/** Ruling R47: how a closed change's page title and the words said on load name it ("<title>, closed: dismissed · History · Chopmark"). */
export const CLOSED_TITLE: Record<Act, string> = { written: 'closed: recorded as written', 'not written': 'closed: recorded as not written', dismiss: 'closed: dismissed' };

/** The `data-say` of a page's main element (what the page script speaks on load), decoded. */
export function sayOf(html: string): string | undefined {
  const m = /<main\b[^>]*\sdata-say="([^"]*)"/.exec(html);
  return m ? decodeHtml(m[1]!) : undefined;
}

/** The text of a banner before what Chopmark found (its label and box), split into sentences. */
function bannerSentences(banner: string): string[] {
  const cut = banner.search(/<p class="msg-l">|<div class="msgbox">/);
  return P.text(cut >= 0 ? banner.slice(0, cut) : banner)
    .split(/(?<=[.!?])\s+/)
    .filter(Boolean);
}

/**
 * Ruling R47: a closed change's page (History's view of it). The banner: first "<ACT_LEAD> on
 * <date>.", then NEITHER, then AGENT_TOLD (one sentence of what the agent is told, and no other);
 * the agent's next step holds what that sentence says; the Timeline's last entry has the banner's
 * subject ("A person ...", never "You ..."); the page title and the words said on load say closed
 * and how (CLOSED_TITLE), not "cannot decide".
 */
export async function closedPageProblems(w: World, id: string, act: Act): Promise<string[]> {
  const what = `after "${ACT_WORDS[act]}"`;
  const problems: string[] = [];
  const html = (await w.browser().open(id, '?in=history')).html;
  const pane = paneOf(html);
  const banner = P.byClass(pane, 'banner', 'section')[0];
  if (!banner) problems.push(`${what}: its page has no banner`);
  else {
    const said = bannerSentences(banner);
    const lead = new RegExp(`^${escRe(ACT_LEAD[act])} on ${FULL_TIME}\\.$`);
    if (!lead.test(said[0] ?? '')) problems.push(`${what}: the banner's first sentence is not "${ACT_LEAD[act]} on <date as the page writes it>.": ${JSON.stringify(said[0])} (the banner says ${JSON.stringify(said)})`);
    if (said[1] !== NEITHER) problems.push(`${what}: the banner's second sentence is not ${JSON.stringify(NEITHER)}: ${JSON.stringify(said[1])}`);
    if (said[2] !== AGENT_TOLD[act]) problems.push(`${what}: the banner's third sentence is not ${JSON.stringify(AGENT_TOLD[act])}: ${JSON.stringify(said[2])}`);
    const more = said.filter((x, i) => i !== 2 && /\bagent\b[^.]*\b(?:is told|is asked|will)\b/i.test(x));
    if (more.length > 0) problems.push(`${what}: the banner says more than one sentence of what the agent is told: ${JSON.stringify(more)}`);
  }
  const next = String((await w.agent().call('status', { change_id: id })).next_step ?? '');
  for (const re of NEXT_STEP_HOLDS[act]) if (!re.test(next)) problems.push(`${what}: the banner says ${JSON.stringify(AGENT_TOLD[act])}, but the agent's next step does not hold ${re}: ${JSON.stringify(next)}`);
  const entries = P.byClass(P.byClass(pane, 'timeline', 'ol')[0] ?? '', 'tl', 'li');
  const last = P.text(P.byClass(entries.at(-1) ?? '', 'tl-x')[0] ?? '').replace(/\.$/, '');
  if (last !== ACT_LEAD[act]) problems.push(`${what}: the Timeline's last entry reads ${JSON.stringify(last)}, not ${JSON.stringify(ACT_LEAD[act])}`);
  for (const e of entries) if (/^You (?:recorded|closed|dismissed)\b/.test(P.text(P.byClass(e, 'tl-x')[0] ?? ''))) problems.push(`${what}: a Timeline entry says ${JSON.stringify(P.text(e))}`);
  const title = decodeHtml(/<title>([\s\S]*?)<\/title>/.exec(html)?.[1] ?? '');
  if (!(title.split(' · ')[0] ?? '').endsWith(`, ${CLOSED_TITLE[act]}`) || /cannot decide/i.test(title)) problems.push(`${what}: the page title ${JSON.stringify(title)} does not end its first part with ", ${CLOSED_TITLE[act]}" (and say no "cannot decide")`);
  const say = sayOf(html) ?? '';
  if (!new RegExp(`, ${escRe(CLOSED_TITLE[act])}(?:[,.]|$)`).test(say) || /cannot decide/i.test(say)) problems.push(`${what}: the words said on load (data-say) are ${JSON.stringify(say)}, not "..., ${CLOSED_TITLE[act]}, ..." (and no "cannot decide")`);
  return problems;
}

/** Ruling R48: what the Dismiss step says before its passphrase field (what dismissing does, what the agent is told), and its label. */
export const DISMISS_STEP = ['Dismissing closes it without recording whether it was written.', 'The agent is told not to propose it again and to ask you what you want.'];
export const DISMISS_LABEL = 'Passphrase to dismiss it';
/** Ruling R48: what is announced after a dismissal, first. */
export const DISMISSED_SAY = 'Dismissed.';

/** The passphrase form of a CloseForm's page, whole. */
function formOf(form: CloseForm): string {
  const forms = passwordForms(form.page);
  return forms.find((f) => new RegExp(`\\saction="[^"]*${escRe(form.action.split('?')[0]!.split('/').slice(-2).join('/'))}"`).test(f)) ?? forms[0] ?? '';
}

/**
 * Ruling R48: one verb for the third action. On a change Chopmark cannot decide (`id`): the bar's
 * action reads "Dismiss"; its step's submit reads "Dismiss" (not "Close it"); the step says
 * DISMISS_STEP and DISMISS_LABEL before the field; no "Close it" on the change's page, the step or
 * History. Then the change is dismissed: the page the answer leads to is announced with
 * DISMISSED_SAY first (not "Closed without an outcome"), and no "Close it" on it. `closed`: whether
 * serve took the dismissal.
 */
export async function dismissProblems(w: World, id: string, passphrase: string): Promise<{ closed: boolean; problems: string[] }> {
  const problems: string[] = [];
  const b = w.browser();
  const noCloseIt = (html: string, where: string) => {
    if (html.includes('Close it') || P.text(html).includes('Close it')) problems.push(`${where} says "Close it"`);
  };
  const first = (await b.open(id)).html;
  const bar = closeControls(first).filter((c) => c.act === 'dismiss');
  if (bar.length !== 1 || P.text(bar[0]!.html) !== 'Dismiss') problems.push(`the bar's third action reads ${JSON.stringify(bar.map((c) => P.text(c.html)))}, not "Dismiss"`);
  noCloseIt(first, 'the page of the change');
  const form = await openClose(b, id, 'dismiss');
  if (typeof form === 'string') return { closed: false, problems: [...problems, form] };
  if (form.submitWords.length !== 1 || form.submitWords[0] !== 'Dismiss') problems.push(`the Dismiss step's submit reads ${JSON.stringify(form.submitWords)}, not "Dismiss"`);
  for (const sentence of [...DISMISS_STEP, DISMISS_LABEL]) if (!form.before.includes(sentence)) problems.push(`before its passphrase field the Dismiss step does not say ${JSON.stringify(sentence)}: ${JSON.stringify(form.before.slice(-400))}`);
  noCloseIt(form.page, 'the Dismiss step');
  noCloseIt((await b.get(b.path('/history'))).text, 'History');
  const r = await postClose(b, form, passphrase);
  if (r.status !== 303 || typeof r.headers.location !== 'string') return { closed: r.status < 400, problems: [...problems, `the dismissal is answered ${r.status}, not a 303 that leads somewhere`] };
  const after = await b.get(located(r.headers.location, form.action));
  const say = sayOf(after.text) ?? '';
  if (!say.startsWith(DISMISSED_SAY) || /closed without an outcome/i.test(say)) problems.push(`after the dismissal the page says on load ${JSON.stringify(say)}, not "${DISMISSED_SAY} ..."`);
  noCloseIt(after.text, 'the page after the dismissal');
  return { closed: true, problems };
}

/** Ruling R49: the decision bar's sentence of a change Chopmark cannot decide (a bold lead, then the instruction), and the banner's sentence that stays body text. */
export const CANNOT_BAR = 'Cannot decide. Look at the rows, then record what you found.';
export const NOT_AGAIN = 'Do not ask the agent to propose it again, or the change may be made twice.';

/**
 * Ruling R49: on a change Chopmark cannot decide, the bar's sentence (#decInfo) reads CANNOT_BAR
 * with "Cannot decide." in <b>, and the bar does not repeat the banner's title; the banner keeps its
 * title, holds NOT_AGAIN in a <p> with no class, as its first paragraph is (not in p.b-sm, the
 * small print it is in on B20), and holds no "Reload" link.
 */
export async function cannotBarProblems(w: World, id: string): Promise<string[]> {
  const problems: string[] = [];
  const html = (await w.browser().open(id)).html;
  const pane = paneOf(html);
  const bar = P.byClass(pane, 'decide', 'div')[0] ?? '';
  const info = P.byId(bar, 'decInfo') ?? P.byClass(bar, 'decide-info')[0] ?? '';
  if (P.text(info) !== CANNOT_BAR) problems.push(`the decision bar's sentence reads ${JSON.stringify(P.text(info))}, not ${JSON.stringify(CANNOT_BAR)}`);
  if (!/<b>Cannot decide\.<\/b>/.test(info)) problems.push(`"Cannot decide." is not the bar's bold lead: ${JSON.stringify(info.slice(0, 300))}`);
  if (P.text(bar).includes('Chopmark cannot decide this from the database.')) problems.push(`the decision bar repeats the banner's title: ${JSON.stringify(P.text(bar))}`);
  const banner = P.byClass(pane, 'banner', 'section')[0] ?? '';
  if (!P.text(P.byId(banner, 'bnH') ?? '').startsWith('Chopmark cannot decide this from the database.')) problems.push(`the banner's title is not "Chopmark cannot decide this from the database.": ${JSON.stringify(P.text(P.byId(banner, 'bnH') ?? ''))}`);
  const paragraphs = [...banner.matchAll(/<p\b[^>]*>/g)].map((m) => P.outer(banner, m.index!));
  const holding = paragraphs.filter((p) => P.text(p).includes(NOT_AGAIN));
  const main = paragraphs[0];
  if (holding.length !== 1) problems.push(`the banner holds ${JSON.stringify(NOT_AGAIN)} in ${holding.length} paragraphs`);
  else {
    const cls = P.attrsOfElement(holding[0]!).class;
    if (cls !== undefined) problems.push(`${JSON.stringify(NOT_AGAIN)} is in <p class="${cls}">, not body text (a <p> with no class, as the banner's first paragraph${main ? ` ${JSON.stringify(/^<p\b[^>]*>/.exec(main)![0])}` : ''})`);
  }
  for (const small of P.byClass(banner, 'b-sm')) if (P.text(small).includes(NOT_AGAIN)) problems.push(`${JSON.stringify(NOT_AGAIN)} is small print (class b-sm)`);
  const reload = [...banner.matchAll(/<a\b[^>]*>/g)].map((m) => P.outer(banner, m.index!)).filter((a) => /\breload\b/i.test(P.text(a)));
  if (reload.length > 0) problems.push(`the banner holds a "Reload" link: ${JSON.stringify(reload)}`);
  return problems;
}

/** Ruling R52: the "working" words of a closing form, as an approval's form has them (data-writing, data-say-writing). */
export const RECORDING = { writing: 'Recording…', say: 'Recording.' };

/** Ruling R52 (the closing forms give the same "working" feedback as the other decisions): each of the three forms carries data-writing and data-say-writing, as the approve form does. */
export async function closingFormWorkingProblems(w: World, id: string): Promise<string[]> {
  const problems: string[] = [];
  for (const act of ACTS) {
    const form = await openClose(w.browser(), id, act);
    if (typeof form === 'string') {
      problems.push(form);
      continue;
    }
    const a = P.attrsOfElement(formOf(form));
    if (a['data-writing'] !== RECORDING.writing || a['data-say-writing'] !== RECORDING.say) problems.push(`"${ACT_WORDS[act]}": its form has data-writing=${JSON.stringify(a['data-writing'] ?? null)} and data-say-writing=${JSON.stringify(a['data-say-writing'] ?? null)}, not ${JSON.stringify(RECORDING.writing)} and ${JSON.stringify(RECORDING.say)}`);
  }
  return problems;
}

/** The class words of a form's one submit button, sorted, or a problem. */
function submitClass(form: string): string[] | string {
  const submits = [...form.matchAll(/<button\b[^>]*>/g)].map((m) => P.attrsOfElement(P.outer(form, m.index!))).filter((x) => (x.type ?? 'submit') === 'submit');
  if (submits.length !== 1) return `${submits.length} submit buttons`;
  return (submits[0]!.class ?? '').split(/\s+/).filter(Boolean).sort();
}

/**
 * Rulings R54 and R55: "Record: it was not written" takes the class of Reject's submit (read from
 * `pendingId`'s reject step; "btn lg danger" on B20), "Record: it was written" keeps the primary
 * class ("btn lg primary"), and "Dismiss" the neutral one ("btn lg", as the bar's own buttons are).
 */
export async function submitClassProblems(w: World, id: string, pendingId: string): Promise<string[]> {
  const problems: string[] = [];
  const reject = (await w.browser().open(pendingId, '?decide=reject')).html;
  const rejectForm = [...reject.matchAll(/<form\b[^>]*\/reject"[^>]*>/g)].map((m) => P.outer(reject, m.index!))[0] ?? '';
  const danger = submitClass(rejectForm);
  if (typeof danger === 'string') return [`Reject's form: ${danger}`];
  const want: Record<Act, string[]> = { written: ['btn', 'lg', 'primary'], 'not written': danger, dismiss: ['btn', 'lg'] };
  for (const act of ACTS) {
    const form = await openClose(w.browser(), id, act);
    if (typeof form === 'string') {
      problems.push(form);
      continue;
    }
    const got = submitClass(formOf(form));
    if (typeof got === 'string') problems.push(`"${ACT_WORDS[act]}": ${got}`);
    else if (JSON.stringify(got) !== JSON.stringify([...want[act]].sort())) problems.push(`"${ACT_WORDS[act]}": its submit has class "${got.join(' ')}", not "${want[act].join(' ')}"${act === 'not written' ? " (Reject's)" : ''}`);
  }
  return problems;
}

/** Ruling R55: a closed change's chip, in History's list and on its page, has the neutral chip class ("chip", as "Checking" has) and reads "Cannot decide". */
export async function closedChipProblems(w: World, id: string): Promise<string[]> {
  const problems: string[] = [];
  const it = itemOf(listOf(await pageOf(w, '/history')), id);
  const page = (await w.browser().open(id, '?in=history')).html;
  const meta = P.byClass(paneOf(page), 'd-meta', 'div')[0] ?? '';
  for (const [where, html] of [["History's item", it ?? ''], ['its page', meta]] as const) {
    const chip = P.byClass(html, 'chip', 'span')[0];
    if (!chip) {
      problems.push(`${where}: no chip`);
      continue;
    }
    const cls = P.attrsOfElement(chip).class ?? '';
    if (cls !== 'chip' || P.text(chip) !== 'Cannot decide') problems.push(`${where}: the chip is class "${cls}" reading ${JSON.stringify(P.text(chip))}, not class "chip" reading "Cannot decide"`);
  }
  return problems;
}

const MONTH: Record<string, string> = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

/** History's list as shown: each item's id and the time its title shows, as "YYYY-MM-DD HH:MM:SS". */
export function historyItems(html: string): { id: string; time?: string }[] {
  const list = listOf(html);
  return [...list.matchAll(/<a class="item" id="opt-([0-9a-f-]+)"/g)].map((m) => {
    const it = P.outer(list, m.index!);
    const title = P.attrsOfElement(P.byClass(it, 'i-time', 'span')[0] ?? '<span>').title ?? '';
    const t = /(\d{1,2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* (\d{4}), (\d\d:\d\d(?::\d\d)?)/.exec(title);
    return { id: m[1]!, time: t ? `${t[3]}-${MONTH[t[2]!]}-${t[1]!.padStart(2, '0')} ${t[4]!.length === 5 ? `${t[4]}:00` : t[4]}` : undefined };
  });
}

/**
 * Ruling R46, made exact by the director (22 December 2026): History is ordered by the exact time
 * behind the time shown on each item (to the millisecond), newest first, then by id. The page shows
 * seconds, so this reads what it can see: the order is the same on every load, and it never
 * contradicts the times shown (an item with a later shown time is never below one with an earlier
 * shown time); within one shown second any order is taken, as long as it is the same on every load.
 * `recent`, a change closed a moment ago, is among the items of its own shown time on every load.
 */
export function historyOrderProblems(loads: { id: string; time?: string }[][], recent: string): string[] {
  const problems: string[] = [];
  const shown = loads.map((l) => JSON.stringify(l.map((x) => x.id)));
  if (new Set(shown).size !== 1) problems.push(`History's order moved between loads: ${shown.join(' / ')}`);
  for (const [i, load] of loads.entries()) {
    const untimed = load.filter((x) => !x.time);
    if (untimed.length > 0) problems.push(`load ${i + 1}: items whose time cannot be read: ${JSON.stringify(untimed.map((x) => x.id))}`);
    const timed = load.filter((x) => x.time);
    const against = timed.flatMap((x, n) => (n > 0 && timed[n - 1]!.time! < x.time! ? [`${timed[n - 1]!.id} (${timed[n - 1]!.time}) above ${x.id} (${x.time})`] : []));
    if (against.length > 0) problems.push(`load ${i + 1}: History contradicts the times shown, newest first: ${against.join('; ')} (the list: ${JSON.stringify(load)})`);
    const at = load.findIndex((x) => x.id === recent);
    if (at < 0) problems.push(`load ${i + 1}: the change closed a moment ago (${recent}) is not in History's list`);
    else {
      const its = load[at]!.time!;
      const above = load.slice(0, at).filter((x) => x.time && x.time < its);
      const below = load.slice(at + 1).filter((x) => x.time && x.time > its);
      if (above.length > 0 || below.length > 0) problems.push(`load ${i + 1}: the change closed a moment ago (shown ${its}) is item ${at + 1}, below later times or above earlier ones: ${JSON.stringify([...above, ...below])}`);
    }
  }
  return problems;
}
