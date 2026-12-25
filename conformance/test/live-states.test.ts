// Design section 26.12: the states and live behaviour of the review app. Dismiss, the database's
// health, the session's life, the list alone for the live Inbox, the row estimate, a change
// decided elsewhere, and a long Inbox grouped by time. All of it read over HTTP, as a browser
// without the script would.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, decodeHtml, rawRequest, startServer } from './helpers/chopmark.ts';
import { digestOf } from './helpers/edited-record.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `CREATE TABLE things (id integer PRIMARY KEY, v text);
INSERT INTO things SELECT g, 'v' || g FROM generate_series(1, 40) g;
ANALYZE things;`;

let s: Scenario;
let browser: Browser;

async function propose(key: string, v: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.things', reason: `Set ${key}.`, operations: [{ key: { id: key }, set: { v } }] })).change_id;
}

/** A change that went stale: approved after its row changed behind its back. */
async function staleChange(key: string): Promise<string> {
  const id = await propose(key, `new ${key}`);
  const db = await s.cluster.connect('app');
  try {
    await db.query('UPDATE things SET v = $1 WHERE id = $2', [`behind ${key}`, Number(key)]);
  } finally {
    await db.end();
  }
  const r = await browser.decide(id, 'approve', PASSPHRASE);
  assert.equal(r.status, 303);
  assert.equal((await browser.changeJson(id)).status, 'stale');
  return id;
}

function formFields(html: string): { csrf: string } {
  return { csrf: decodeHtml(/name="csrf" value="([^"]*)"/.exec(html)![1]!) };
}

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things'] });
  browser = await Browser.unlocked(s.port, PASSPHRASE);
});

after(async () => {
  await s?.stop();
});

test('dismiss: a change that was not applied leaves the Inbox and stays in History; the post needs the form rules and no passphrase', async () => {
  const id = await staleChange('1');
  const page = await browser.open(id);
  assert.match(page.html, new RegExp(`<form class="dismiss" method="post" action="${browser.prefix}/changes/${id}/dismiss" data-id="${id}"><input type="hidden" name="csrf" value="[^"]+"><button class="btn lg" type="submit" data-act="dismiss">Dismiss</button></form>`));
  const path = browser.path(`/changes/${id}/dismiss`);
  const { csrf } = formFields(page.html);
  // The rules every form keeps.
  assert.equal((await browser.get(path)).status, 405);
  assert.equal((await browser.post(path, { csrf }, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await browser.post(path, { csrf }, { Origin: 'null' })).status, 403);
  assert.equal((await browser.post(path, { csrf: 'wrong' })).status, 403);
  assert.equal((await browser.post(path, { csrf }, { Authorization: `Bearer ${s.token}` })).status, 403);
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  assert.equal((await other.post(path, { csrf: formFields((await other.open(id)).html).csrf })).status, 403, 'another session cannot post under this path');
  assert.equal((await rawRequest(s.port, 'POST', path, { Host: `localhost:${s.port}`, Origin: `http://localhost:${s.port}`, 'Content-Type': 'application/x-www-form-urlencoded' }, `csrf=${csrf}`)).status, 403, 'no session cookie');
  // Nothing was dismissed by the refused posts.
  assert.ok(!changeFiles(s.dataDir).find((c) => c.id === id).dismissedAt);
  // The real one: to the Inbox, with a toast.
  const r = await browser.post(path, { csrf });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, '../../');
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.match(record.dismissedAt, /^\d{4}-\d\d-\d\dT/);
  assert.equal(record.status, 'stale', 'its status is unchanged');
  const inbox = await browser.get(browser.path('/'));
  assert.ok(!inbox.text.includes(`data-id="${id}"`), 'it left the Inbox');
  assert.match(inbox.text, /<div class="toast info" role="group" aria-label="Notification"><svg[^>]*>[\s\S]*?<\/svg><div class="tx">Dismissed from the Inbox\.<span>It stays in History\.<\/span><\/div><a class="btn sm" href="\/s\/[A-Za-z0-9_-]{43}\/changes\/[^"]+\?in=history">View<\/a>/);
  // In the list pane, right after the list and before its hints bar, so the toast's action is
  // one Tab after the selected item (design section 26.14; SPEC-NOTES section 5).
  const pane = inbox.text.slice(inbox.text.indexOf('<section class="list-pane"'), inbox.text.indexOf('</section>', inbox.text.indexOf('<section class="list-pane"')));
  const list = pane.indexOf('<div class="list" id="list"');
  const toasts = pane.indexOf('<div id="toasts" class="toasts"><div class="toast info"');
  const foot = pane.indexOf('<footer class="list-foot"');
  assert.ok(list >= 0 && toasts > list && foot > toasts, 'the toasts sit between the list and its footer');
  assert.equal((inbox.text.match(/id="toasts"/g) ?? []).length, 1);
  const history = await browser.get(browser.path('/history?status=not-applied'));
  assert.ok(history.text.includes(`data-id="${id}"`), 'History keeps it');
  // A second dismiss is harmless; a pending change cannot be dismissed.
  assert.equal((await browser.post(path, { csrf })).status, 303);
  const pending = await propose('2', 'two');
  const refused = await browser.post(browser.path(`/changes/${pending}/dismiss`), { csrf });
  assert.equal(refused.status, 409);
  assert.match(refused.text, /Only a change that was not applied can be dismissed\./);
  assert.ok(!changeFiles(s.dataDir).find((c) => c.id === pending).dismissedAt);
});

test('health: only an unlocked session may ask; it answers whether the database is reachable', async () => {
  const locked = await new Browser(s.port).get('/s/whatever/health');
  assert.equal(locked.status, 403);
  assert.match(locked.text, /Unlock the review page with the passphrase first\./);
  // Another unlocked session's cookie under this session's path (fix round 1, audit E24).
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const borrowed = await rawRequest(s.port, 'GET', browser.path('/health'), { Host: `localhost:${s.port}`, Cookie: other.cookie() });
  assert.equal(borrowed.status, 403);
  assert.match(borrowed.text, /Unlock the review page with the passphrase first\./);
  assert.doesNotMatch(borrowed.text, /reachable/);
  const r = await browser.get(browser.path('/health'));
  assert.equal(r.status, 200);
  const h = JSON.parse(r.text);
  assert.equal(h.reachable, true);
  assert.equal(typeof h.roundTripMs, 'number');
  assert.equal(h.since, null);
  assert.equal((await rawRequest(s.port, 'POST', browser.path('/health'), { Host: `localhost:${s.port}`, Origin: `http://localhost:${s.port}`, Cookie: browser.cookie(), 'Content-Length': '0' }, '')).status, 405);
  // The page shows the database as reachable.
  const page = await browser.get(browser.path('/'));
  assert.match(page.text, /<span class="dot sm ok" aria-hidden="true"><\/span><span class="vh">, reachable<\/span>/);
  assert.match(page.text, /<div class="sysbar" id="sysbar" role="status" hidden><\/div>/);
});

test('the session ends 12 hours after unlocking; reading pages, the list and the health never moves that', async () => {
  const ends = async () => Number(/data-ends="(\d+)"/.exec((await browser.get(browser.path('/'))).text)![1]);
  const first = await ends();
  assert.ok(first > Date.now() + 11 * 3600_000 && first <= Date.now() + 12 * 3600_000);
  for (let i = 0; i < 5; i++) {
    await browser.get(browser.path('/?pane=list'));
    await browser.get(browser.path('/health'));
    await browser.get(browser.path('/history'));
  }
  assert.equal(await ends(), first);
  assert.match((await browser.get(browser.path('/'))).text, /data-ends-notice="true"[\s\S]*?This session locks at \d\d:\d\d\.<span>Unlock again with the passphrase then\./);
  assert.doesNotMatch((await browser.get(browser.path('/'))).text, /Keep unlocked/);
});

test('the list alone: the live Inbox asks for it, and no change is shown with it', async () => {
  const id = await propose('3', 'three');
  const r = await browser.get(browser.path('/?pane=list'));
  assert.equal(r.status, 200);
  assert.ok(r.text.includes(`data-id="${id}"`));
  assert.doesNotMatch(r.text, /<section class="detail-pane" id="detail" aria-labelledby="dTitle"/, 'no change is read');
});

test('the row estimate: a fact about the table when the change was proposed, from the estimate Postgres keeps', async () => {
  const id = await propose('4', 'four');
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.equal(record.tableRowsEstimate, 40, 'ANALYZE counted 40 rows');
  const page = await browser.open(id);
  assert.match(page.html, /<span class="big">1<\/span> <span class="dim">of about 40 rows in the table \(Postgres's estimate when proposed\)<\/span>/);
  const view = await browser.changeJson(id);
  assert.ok(!JSON.stringify(view).includes('tableRowsEstimate'), 'the change view, which the agent sees too, is unchanged');
});

test('a decision that arrives after another: the page says the change was decided elsewhere', async () => {
  const id = await propose('5', 'five');
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const mine = await browser.open(id, '?decide=approve');
  assert.equal((await other.decide(id, 'approve', PASSPHRASE)).status, 303);
  const late = await browser.post(browser.path(`/changes/${id}/approve`), { csrf: mine.csrf, digest: mine.digest, passphrase: PASSPHRASE });
  assert.equal(late.status, 409);
  assert.match(late.text, /<h3 id="elH">Approved elsewhere at \d\d:\d\d\.<\/h3><p>Nothing more to do here\. The receipt below is the same one History keeps\.<\/p>/);
  assert.match(late.text, /<b>Approved elsewhere\.<\/b> Nothing more to do here\./);
  assert.match(late.text, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
});

test('over 20 changes waiting, the Inbox groups them by time', async () => {
  for (let i = 10; i < 32; i++) await propose(String(i), `x${i}`);
  const inbox = await browser.get(browser.path('/'));
  assert.match(inbox.text, /<div role="group" aria-label="Last hour, \d+ changes"><div class="grp" aria-hidden="true"><span>Last hour<\/span>/);
  assert.doesNotMatch(inbox.text, /aria-label="Waiting for you, /);
});

test('the list alone takes nothing the session keeps for its next page: the words after unlocking and the toast after a dismissal (fix round 1, audit M15)', async () => {
  const fresh = await Browser.unlocked(s.port, PASSPHRASE);
  assert.equal((await fresh.get(fresh.path('/?pane=list'))).status, 200);
  const first = await fresh.get(fresh.path('/'));
  assert.match(first.text, /data-say="Unlocked\. Inbox, \d+ waiting\."/, 'the words after unlocking are still there');
  assert.doesNotMatch((await fresh.get(fresh.path('/'))).text, /data-say="Unlocked/, 'and said once');
  const id = await staleChange('8');
  const page = await fresh.open(id);
  assert.equal((await fresh.post(fresh.path(`/changes/${id}/dismiss`), formFields(page.html))).status, 303);
  assert.equal((await fresh.get(fresh.path('/?pane=list'))).status, 200);
  const toast = /<div class="toast info" role="group" aria-label="Notification"><svg[^>]*>[\s\S]*?<\/svg><div class="tx">Dismissed from the Inbox\./;
  assert.match((await fresh.get(fresh.path('/'))).text, toast, 'the toast is still there');
  assert.doesNotMatch((await fresh.get(fresh.path('/'))).text, toast, 'and shown once');
});

test('a decision that arrives after another the other way round: reject after an approval, approve after a rejection; no second decision is offered (fix round 1, audit M14)', async () => {
  const markers = async (id: string) => Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n);
  const other = await Browser.unlocked(s.port, PASSPHRASE);
  const a = await propose('6', 'six');
  const rejecting = await browser.open(a, '?decide=reject');
  assert.equal((await other.decide(a, 'approve', PASSPHRASE)).status, 303);
  const late = await browser.post(browser.path(`/changes/${a}/reject`), { csrf: rejecting.csrf, digest: rejecting.digest, passphrase: PASSPHRASE, message: 'Too late.' });
  assert.equal(late.status, 409);
  assert.match(late.text, /<h3 id="elH">Approved elsewhere at \d\d:\d\d\.<\/h3>/);
  assert.match(late.text, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  assert.doesNotMatch(late.text, /name="digest"|name="message"/, 'no second decision is offered');
  const decidedA = await browser.changeJson(a);
  assert.equal(decidedA.status, 'applied');
  assert.equal(decidedA.person_message, undefined, 'the late message was not kept');
  assert.equal(await markers(a), 1);
  const b = await propose('7', 'seven');
  const approving = await browser.open(b, '?decide=approve');
  assert.equal((await other.decide(b, 'reject', PASSPHRASE)).status, 303);
  const late2 = await browser.post(browser.path(`/changes/${b}/approve`), { csrf: approving.csrf, digest: approving.digest, passphrase: PASSPHRASE });
  assert.equal(late2.status, 409);
  assert.match(late2.text, /<h3 id="elH">Rejected elsewhere at \d\d:\d\d\.<\/h3><p>Nothing more to do here\. Nothing was written\.<\/p>/);
  assert.doesNotMatch(late2.text, /name="digest"/, 'no second decision is offered');
  assert.equal((await browser.changeJson(b)).status, 'rejected');
  assert.equal(await markers(b), 0);
  assert.equal((await s.db.query('SELECT v FROM things WHERE id = 7')).rows[0].v, 'v7', 'nothing was written');
});

test('dismiss on every status: only a change that was not applied leaves the Inbox; an applied, rejected or unknown one is refused and keeps its place (fix round 1, audit M9)', async () => {
  const dismissedAt = (id: string) => changeFiles(s.dataDir).find((c) => c.id === id).dismissedAt;
  const post = async (id: string) => {
    const page = await browser.open(id);
    return browser.post(browser.path(`/changes/${id}/dismiss`), formFields(page.html));
  };
  const applied = await propose('33', 'x33');
  assert.equal((await browser.decide(applied, 'approve', PASSPHRASE)).status, 303);
  const rejected = await propose('34', 'x34');
  assert.equal((await browser.decide(rejected, 'reject', PASSPHRASE)).status, 303);
  const unknown = await propose('35', 'x35');
  const notApplied = await propose('36', 'x36');
  // Unknown and not applied, written into records as a lost reply or a refusal would leave them.
  await s.agent.close();
  await s.server.stop();
  const now = new Date().toISOString();
  const rewrite = (id: string, edit: (r: any) => void) => {
    const path = join(s.dataDir, 'changes', `${id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    edit(record);
    writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  };
  const approved = (r: any) => {
    r.authorisation = { changeId: r.id, digest: r.digest, database: r.database.label, approver: 'test reviewer', method: 'passphrase', approvedAt: now, note: 'Unsigned.' };
    r.history.push({ at: now, status: 'approved', note: 'Approved; applying now.' });
    r.updatedAt = now;
  };
  rewrite(unknown, (r) => {
    approved(r);
    r.status = 'unknown';
    // Another installation id: recovery cannot decide, so the change stays unknown.
    r.database.installationId = '00000000-0000-4000-8000-000000000000';
    r.digest = r.authorisation.digest = digestOf(r);
    r.statusReason = 'Unknown. The reply to COMMIT was lost.';
    r.history.push({ at: now, status: 'unknown', note: 'The reply to COMMIT was lost.' });
  });
  rewrite(notApplied, (r) => {
    approved(r);
    r.status = 'not applied';
    r.statusReason = 'The database refused the change. Nothing was written.';
    r.history.push({ at: now, status: 'not applied', note: r.statusReason });
  });
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  browser = await Browser.unlocked(s.port, PASSPHRASE);
  for (const [id, status] of [[applied, 'applied'], [rejected, 'rejected'], [unknown, 'unknown']] as const) {
    const r = await post(id);
    assert.equal(r.status, 409, status);
    assert.match(r.text, new RegExp(`This change is ${status}\\. Only a change that was not applied can be dismissed\\.`), status);
    assert.equal(dismissedAt(id), undefined, `${status}: nothing was written`);
    assert.equal((await browser.changeJson(id)).status, status, `${status}: the status is unchanged`);
  }
  // The unknown change keeps its place in Needs a look.
  assert.ok((await browser.get(browser.path('/'))).text.includes(`<a class="item" id="opt-${unknown}"`), 'the unknown change is still in the Inbox');
  // A change that was not applied (not stale): refused without Origin, then dismissed.
  const page = await browser.open(notApplied);
  const noOrigin = await rawRequest(
    s.port,
    'POST',
    browser.path(`/changes/${notApplied}/dismiss`),
    { Host: `localhost:${s.port}`, Cookie: browser.cookie(), 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams(formFields(page.html)).toString(),
  );
  assert.equal(noOrigin.status, 403);
  assert.equal(dismissedAt(notApplied), undefined);
  assert.equal((await post(notApplied)).status, 303);
  assert.match(dismissedAt(notApplied), /^\d{4}-\d\d-\d\dT/);
  assert.ok(!(await browser.get(browser.path('/'))).text.includes(`<a class="item" id="opt-${notApplied}"`), 'it left the Inbox');
});
