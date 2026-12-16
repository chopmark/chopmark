// Design section 24 (the review app), items 2 to 5, 10 and 11 of slice 1: the shell
// (top bar, skip link, one main, one h1, a unique title), Lock, the typefaces served from
// this origin, the Inbox, History, and the accessibility rules every page keeps, checked
// over every page kind and every status a change can show. Layout checks that need a
// browser are not here.

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, decodeHtml, rawRequest, startServer } from './helpers/chopmark.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, note text);
INSERT INTO customers SELECT g, 'free', 'note ' || g FROM generate_series(1, 80) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], serveEnv: { CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '20' } });
});

after(async () => {
  await s?.stop();
});

const WORDS = ['Pending', 'Approved', 'Applied', 'Rejected', 'Stale', 'Not applied', 'Unknown'];

function count(html: string, pattern: RegExp): number {
  return (html.match(new RegExp(pattern.source, 'g')) ?? []).length;
}

function textOf(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, ''));
}

/** The accessibility rules of design section 24.8 that the markup shows. */
function checkPage(html: string, what: string): void {
  assert.equal(count(html, /<h1\b/), 1, `${what}: one h1`);
  assert.equal(count(html, /<main\b/), 1, `${what}: one main`);
  assert.match(html, /<a class="skip" href="#main">Skip to the content<\/a>/, `${what}: a skip link`);
  assert.match(html, /<main id="main" tabindex="-1">/, `${what}: the skip link's target takes focus`);
  assert.ok(!/<script/i.test(html), `${what}: no script`);
  assert.ok(!/ on[a-z]+="/i.test(html.replace(/<code[\s\S]*?<\/code>/g, '')), `${what}: no event handler attributes`);
  assert.ok(count(html, /type="password"/) <= 1, `${what}: at most one passphrase field`);
  assert.ok(!/formaction=/.test(html), `${what}: no second action in a form`);
  for (const m of html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)) {
    assert.ok(count(m[1]!, /<button\b/) <= 1, `${what}: a form with more than one button`);
    assert.ok(count(m[1]!, /type="submit"/) <= 1, `${what}: a form with more than one submit button`);
  }
  // Tables: a name, scoped headers, no empty header, a row header on every body row of a rows table.
  for (const m of html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/g)) {
    const [, attributes, body] = m as unknown as [string, string, string];
    const label = /aria-labelledby="([^"]+)"/.exec(attributes)?.[1];
    assert.ok(label || /aria-label="[^"]+"/.test(attributes), `${what}: a table without a name: <table${attributes}>`);
    if (label) assert.ok(new RegExp(`\\bid="${label}"`).test(html), `${what}: the table's name ${label} is not on the page`);
    for (const th of body.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th>/g)) {
      assert.match(th[1]!, /\bscope="(col|row|rowgroup|colgroup)"/, `${what}: a header without scope: <th${th[1]}>`);
      assert.ok(textOf(th[2]!).trim().length > 0, `${what}: an empty header: <th${th[1]}>${th[2]}</th>`);
    }
    for (const td of body.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
      assert.ok(td[1]!.trim().length > 0, `${what}: an empty cell`);
    }
    if (/class="dt\b/.test(attributes)) {
      const tbody = /<tbody>([\s\S]*)<\/tbody>/.exec(body)?.[1] ?? '';
      for (const tr of tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
        assert.match(tr[1]!, /^<th scope="row"/, `${what}: a body row without a row header`);
      }
    }
  }
  // Every form control has a label.
  for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
    if (/type="hidden"/.test(m[2]!)) continue;
    const id = /\bid="([^"]+)"/.exec(m[2]!)?.[1];
    const labelled = (id && new RegExp(`<label[^>]*\\bfor="${id}"`).test(html)) || /aria-label="[^"]+"/.test(m[2]!);
    assert.ok(labelled, `${what}: a control without a label: <${m[1]}${m[2]}>`);
  }
  // Ids are unique.
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(new Set(ids).size, ids.length, `${what}: an id twice: ${ids.filter((x, i) => ids.indexOf(x) !== i).join(', ')}`);
  // Badges: the word as text; the glyph hidden from screen readers.
  const badges = count(html, /class="badge /);
  const wellFormed = [...html.matchAll(/<span class="badge badge-[a-z-]+"><span class="g" aria-hidden="true">[^<]*<\/span>([^<]+)<\/span>/g)];
  assert.equal(wellFormed.length, badges, `${what}: a badge whose glyph is not hidden or whose word is not text`);
  for (const b of wellFormed) assert.ok(WORDS.includes(b[1]!), `${what}: a badge says ${b[1]}`);
  // Every status the page states holds its word as text.
  for (const m of html.matchAll(/data-status="([a-z ]+)">([\s\S]*?)<\/p>/g)) {
    const word = WORDS.find((w) => w.toLowerCase() === m[1]);
    assert.ok(word && textOf(m[2]!).includes(word), `${what}: the status ${m[1]} does not hold its word`);
  }
  // Disclosures: the + and − are hidden from screen readers.
  for (const m of html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/g)) {
    assert.match(m[1]!, /^<span class="dbox" aria-hidden="true"><\/span>/, `${what}: a disclosure's box is not hidden`);
  }
  // The links of "Look at these first" lead to targets that take focus.
  const look = /<ol class="look">([\s\S]*?)<\/ol>/.exec(html)?.[1] ?? '';
  for (const m of look.matchAll(/href="([^"]*)"/g)) {
    const href = decodeHtml(m[1]!);
    if (!href.startsWith('#')) continue;
    const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\bid="${href.slice(1)}"[^>]*>`).exec(html)?.[0];
    assert.ok(tag && /tabindex="-1"/.test(tag), `${what}: the target ${href} does not take focus`);
  }
  // The decision's tabs: Approve, then Reject, always.
  const tabs = /<nav class="tabs" aria-label="Approve or reject">([\s\S]*?)<\/nav>/.exec(html)?.[1];
  if (tabs !== undefined) assert.deepEqual([...tabs.matchAll(/>([A-Za-z]+)<\/a>/g)].map((m) => m[1]), ['Approve', 'Reject'], `${what}: the tabs`);
}

const titles = new Map<string, string>();

/** Checks a page and that its title is its own. */
function checkTitled(html: string, what: string, key = what): void {
  checkPage(html, what);
  const title = /<title>([\s\S]*?)<\/title>/.exec(html)![1]!;
  assert.match(title, / · Chopmark$/, `${what}: the title ends with the product's name`);
  const earlier = titles.get(title);
  assert.ok(earlier === undefined || earlier === key, `${what}: the title "${title}" is also the title of ${earlier}`);
  titles.set(title, key);
}

async function page(path: string): Promise<string> {
  const r = await s.browser.get(s.browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status}`);
  return r.text;
}

async function propose(id: string, set: Record<string, string | null> = { plan: `p${id}` }): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.customers', reason: `Change row ${id}.`, operations: [{ key: { id }, set }] })).change_id;
}

test('shell: the Inbox, empty, has the bar, the skip link, one main and one h1, and says nothing is waiting', async () => {
  const html = await page('/');
  checkTitled(html, 'inbox (empty)');
  assert.match(html, /<title>Inbox, nothing waiting · Chopmark<\/title>/);
  assert.match(html, /<nav class="nav" aria-label="Places"><a href="\.\/" aria-current="page">Inbox<\/a><a href="\.\/history">History<\/a><\/nav>/, 'no count at zero');
  assert.match(html, /<form class="lock" method="post" action="\.\/lock"><input type="hidden" name="csrf" value="[^"]+"><button class="btn sm" type="submit">Lock<\/button><\/form>/);
  assert.match(html, /<h1 class="h1">Nothing is waiting for review\.<\/h1>/);
  assert.match(html, /Updated <time>\d\d:\d\d:\d\d<\/time> <span class="dot" aria-hidden="true">·<\/span> <a href="\.\/">Refresh<\/a>/);
  assert.doesNotMatch(html, /Access|Agent<\/a>/, 'places not built yet are not in the bar');
});

test('the typefaces are served from this origin without a session, kept a year, and the policy allows only them', async () => {
  const html = await page('/');
  const fonts = [...html.matchAll(/url\("(\/fonts\/[a-z0-9-]+\.woff2)"\)/g)].map((m) => m[1]!);
  assert.equal(fonts.length, 3);
  for (const path of fonts) {
    const r = await rawRequest(s.port, 'GET', path, { Host: `localhost:${s.port}` });
    assert.equal(r.status, 200, path);
    assert.equal(r.headers['content-type'], 'font/woff2');
    assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.ok(r.text.startsWith('wOF2'), path);
    assert.equal((await rawRequest(s.port, 'GET', path, { Host: 'evil.example' })).status, 403, 'the Host rule holds for the typefaces');
    assert.equal((await rawRequest(s.port, 'GET', path, { Host: `localhost:${s.port}`, Origin: 'http://evil.example' })).status, 403, 'and the Origin rule');
  }
  assert.equal((await rawRequest(s.port, 'GET', '/fonts/other.woff2', { Host: `localhost:${s.port}` })).status, 404);
  const response = await s.browser.get(s.browser.path('/'));
  assert.equal(response.headers['cache-control'], 'no-store', 'pages are still no-store');
  assert.equal(
    response.headers['content-security-policy'],
    `default-src 'none'; style-src 'sha256-${/sha256-([A-Za-z0-9+/=]+)/.exec(String(response.headers['content-security-policy']))![1]}'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  );
  assert.equal(count(html, /<style>/), 1, 'one style element');
});

test('unlock: the page and its wrong-passphrase state', async () => {
  const fresh = new Browser(s.port);
  const first = await fresh.get('/');
  checkTitled(first.text, 'unlock');
  assert.match(first.text, /<h1 class="h1">Unlock this browser<\/h1>/);
  assert.match(first.text, /Chopmark shows the changes your agent proposes\. Type your passphrase to see them\./);
  assert.match(first.text, /<button class="btn primary" type="submit">Unlock<\/button>/);
  assert.match(first.text, /You stay unlocked for 12 hours\./);
  assert.match(first.text, /Anyone who has the passphrase can approve a change, a script included\. Keep it from the agent\./);
  assert.doesNotMatch(first.text, /class="nav"/, 'no places before unlocking');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(first.text)![1]!);
  const wrong = await fresh.post('/unlock', { csrf, next: '/', passphrase: 'not it' });
  assert.equal(wrong.status, 401);
  checkTitled(wrong.text, 'unlock, wrong');
  assert.match(wrong.text, /<p class="err" id="unlock-err" role="alert">That passphrase is not right\. Nothing is shown until it is\.<\/p>/);
  assert.match(wrong.text, /aria-invalid="true" aria-describedby="unlock-err" autofocus>/);
});

test('every change page, in every status and mode, keeps the rules; titles are unique per change', async () => {
  // Pending: a small update (cards), its reject mode; a large update (table, patterns, paging).
  const small = await propose('1', { plan: 'pro', note: null });
  for (const q of ['', '?decide=reject', '?view=table', '?decide=approve&view=table']) checkTitled((await s.browser.open(small, q)).html, `pending ${q}`, small);
  const ops = [];
  for (let id = 10; id < 70; id++) ops.push({ key: { id: String(id) }, set: { plan: id % 7 === 0 ? 'team' : 'pro' } });
  const large = (await s.agent.call('propose', { table: 'public.customers', reason: 'Many rows.', operations: ops })).change_id;
  for (const q of ['', '?page=2', '?view=cards', '?pattern=r0', '?decide=reject&page=2']) checkTitled((await s.browser.open(large, q)).html, `large ${q}`, large);
  // A delete, before a tab is picked and after.
  const del = (await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 80.', operations: [{ delete: { id: '80' } }] })).change_id;
  for (const q of ['', '?decide=approve', '?decide=reject', '?view=cards']) checkTitled((await s.browser.open(del, q)).html, `delete ${q}`, del);
  // An insert.
  const ins = (await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 81.', operations: [{ insert: { id: '81', plan: 'free', note: null } }] })).change_id;
  checkTitled((await s.browser.open(ins)).html, 'insert', ins);
  // Wrong passphrase, in each mode: the page comes back whole.
  const wrong = await s.browser.decide(small, 'approve', 'not the passphrase');
  checkPage(wrong.text, 'wrong passphrase, approve');
  checkPage((await s.browser.decide(small, 'reject', 'not the passphrase', { message: 'hm' })).text, 'wrong passphrase, reject');
  // Applied, and rejected (with a message).
  assert.equal((await s.browser.decide(small, 'approve', PASSPHRASE)).status, 303);
  const applied = (await s.browser.open(small)).html;
  checkTitled(applied, 'applied', small);
  assert.match(applied, /<p class="stamp" data-status="applied"><span class="st1"><span class="g" aria-hidden="true">✓<\/span> Applied<\/span><span class="st2">\d\d:\d\d:\d\d · tx \d+<\/span><\/p>/);
  assert.match(applied, /<h2 id="receipt-h">Receipt<\/h2>/);
  assert.doesNotMatch(applied, /class="sn"/, 'a decided change has no numbers');
  assert.match(applied, /This change updated 1 row of/);
  const rejected = await propose('2');
  assert.equal((await s.browser.decide(rejected, 'reject', PASSPHRASE, { message: 'Not now.' })).status, 303);
  checkTitled((await s.browser.open(rejected)).html, 'rejected', rejected);
  // Stale: the row changed after the review.
  const stale = await propose('3');
  await s.db.query("UPDATE customers SET note = 'changed meanwhile' WHERE id = 3");
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  const stalePage = (await s.browser.open(stale)).html;
  checkTitled(stalePage, 'stale', stale);
  assert.match(stalePage, /<p class="lead">Stale: not applied\.<\/p>/);
  assert.match(decodeHtml(stalePage), /value="Change [0-9a-f]{8} went stale\. Propose it again from the current data\."/);
  // Not applied and unknown, written into records as a crash or a refusal would leave them.
  const notApplied = await propose('4');
  const unknown = await propose('5');
  await propose('6', { note: null });
  await s.agent.close();
  await s.server.stop();
  const records = changeFiles(s.dataDir);
  const rewrite = (id: string, edit: (r: any) => void) => {
    const path = join(s.dataDir, 'changes', `${id}.json`);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    edit(record);
    writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  };
  const now = new Date().toISOString();
  const approved = (r: any) => {
    r.authorisation = { changeId: r.id, digest: r.digest, database: r.database.label, approver: 'test reviewer', method: 'passphrase', approvedAt: now, note: 'Unsigned.' };
    r.history.push({ at: now, status: 'approved', note: 'Approved; applying now.' });
  };
  assert.ok(records.length > 0);
  rewrite(notApplied, (r) => {
    approved(r);
    r.status = 'not applied';
    r.statusReason = 'The database refused the change: duplicate key value violates unique constraint "customers_pkey" (SQLSTATE 23505). Nothing was written.';
    r.updatedAt = now;
    r.history.push({ at: now, status: 'not applied', note: r.statusReason });
  });
  rewrite(unknown, (r) => {
    approved(r);
    r.status = 'unknown';
    // Another installation id: recovery cannot decide, so the change stays unknown.
    r.database.installationId = '00000000-0000-4000-8000-000000000000';
    r.statusReason = 'Unknown. The reply to COMMIT was lost.';
    r.updatedAt = now;
    r.history.push({ at: now, status: 'unknown', note: 'The reply to COMMIT was lost.' });
  });
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const naPage = (await s.browser.open(notApplied)).html;
  checkTitled(naPage, 'not applied', notApplied);
  assert.match(naPage, /<pre class="mono-block">The database refused the change: duplicate key value/);
  const unknownPage = (await s.browser.open(unknown)).html;
  checkTitled(unknownPage, 'unknown', unknown);
  assert.match(unknownPage, /Chopmark asks the database again every 2 seconds\./);
  assert.match(unknownPage, /<h2 id="timeline-h">Timeline<\/h2>/);
  assert.match(unknownPage, /What was to be written/);
  // A change that is not there.
  const missing = await s.browser.get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000'));
  assert.equal(missing.status, 404);
  checkTitled(missing.text, 'not found');
  // The Inbox now: waiting changes, and what needs attention, with the count in the bar.
  const inbox = await page('/');
  checkTitled(inbox, 'inbox');
  // Waiting: the large update, the delete, the insert and the one that clears a note.
  assert.match(inbox, /<h1 class="h1">4 waiting for review <span class="dot" aria-hidden="true">·<\/span> <a href="#needs">3 need attention<\/a><\/h1>/);
  assert.match(inbox, /Inbox <span class="count">4<span class="vh"> waiting<\/span><\/span>/);
  assert.match(inbox, /<section class="dsec" aria-labelledby="needs-h" id="needs" tabindex="-1">/);
  assert.match(textOf(inbox), /Chopmark does not know if this change was saved\. Open it before you approve anything that touches public\.customers\./);
  assert.match(textOf(inbox), /Stale: not applied\./);
  assert.match(inbox, /<span class="flags">1 flag<\/span>/, 'the change that clears a note has a flag');
});

test('history: every change, status links, pages of 50, day groups, an undo under its change, and the real retention', async () => {
  // An applied change and its undo, then enough changes for a second page.
  const id = await propose('20');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const undo = (await s.agent.call('propose_undo', { change_id: id, reason: 'Put it back.' })).change_id;
  for (let i = 30; i < 75; i++) await propose(String(i));
  const all = await page('/history');
  checkTitled(all, 'history');
  assert.match(all, /<table class="tbl ht" aria-labelledby="history-h">/);
  assert.match(all, /<tr class="day"><th scope="rowgroup" colspan="4">Today<\/th><\/tr>/);
  assert.match(all, /1 to 50 of \d+/);
  assert.match(all, /<a class="btn sm" href="\.\/history\?page=2">Next<\/a>/);
  assert.match(all, /<p class="keep meta">Decided changes are kept for 30 days\.<\/p>/);
  assert.match(all, /<a href="\.\/history\?status=not-applied">Not applied<\/a>/);
  const second = await page('/history?page=2');
  checkTitled(second, 'history, page 2');
  // The undo sits right under the change it undoes, wherever the page has both.
  const applied = await page('/history?status=applied');
  checkTitled(applied, 'history, applied');
  const both = await page('/history?status=pending');
  checkPage(both, 'history, pending');
  const row = (cid: string, html: string) => html.indexOf(`href="./changes/${cid}"`);
  const merged = all.includes(`href="./changes/${undo}"`) && all.includes(`href="./changes/${id}"`) ? all : '';
  if (merged) {
    assert.ok(row(undo, merged) > row(id, merged), 'the undo is listed after its change');
    assert.match(merged, new RegExp(`<tr class="r has-undo">[\\s\\S]*?href="\\./changes/${id}"[\\s\\S]*?</tr><tr class="r undo">[\\s\\S]*?href="\\./changes/${undo}"`));
  }
  const none = await page('/history?status=unknown&page=9');
  assert.match(none, /Nothing matches\./);
  assert.match(none, /<a href="\.\/history">Clear the filters<\/a>/);
});

test('lock: a POST behind the session and the anti-forgery token ends the session on the server', async () => {
  const person = await Browser.unlocked(s.port, PASSPHRASE);
  const inbox = await person.get(person.path('/'));
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(inbox.text)![1]!);
  assert.equal((await person.get(person.path('/lock'))).status, 405);
  assert.equal((await person.post(person.path('/lock'), { csrf: 'wrong' })).status, 403);
  assert.equal((await person.post(person.path('/lock'), { csrf }, { Authorization: `Bearer ${s.token}` })).status, 403);
  const cookie = person.cookie();
  const locked = await person.post(person.path('/lock'), { csrf });
  assert.equal(locked.status, 303);
  assert.equal(locked.headers.location, '/');
  // The old cookie and path no longer reach anything.
  const after = await rawRequest(s.port, 'GET', person.path('/'), { Host: `localhost:${s.port}`, Cookie: cookie });
  assert.match(after.text, /action="\/unlock"/);
  assert.doesNotMatch(after.text, /waiting for review/);
});

test('unlock: too many wrong passphrases say how long to wait (last: it uses up the attempts)', async () => {
  const fresh = new Browser(s.port);
  const first = await fresh.get('/');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(first.text)![1]!);
  let last;
  for (let i = 0; i < 25; i++) {
    last = await fresh.post('/unlock', { csrf, next: '/', passphrase: `wrong ${i}` });
    if (last.status === 429) break;
  }
  assert.equal(last!.status, 429);
  checkPage(last!.text, 'unlock, too many');
  assert.match(last!.text, /<p class="err" id="unlock-err" role="alert">Too many wrong passphrases\. Try again in \d+ seconds\.<\/p>/);
  assert.ok(Number(last!.headers['retry-after']) > 0);
});
