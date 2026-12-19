// Design section 14, rough edge 4: the review page must not be readable by any
// local process. It asks for the passphrase before it shows any pending data;
// a correct passphrase gives the browser a session for that. The anti-forgery
// and rate-limit rules apply to unlocking as they do to approving.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, rawRequest, type HttpResponse } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE secrets (id integer PRIMARY KEY, holder text, value text);
INSERT INTO secrets VALUES (1, 'Ada', 'secret-cell-before');
`;

let s: Scenario;
let proposal: any;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.secrets'], serveEnv: { CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '4' } });
  proposal = await s.agent.call('propose', {
    table: 'public.secrets',
    reason: 'Rotate the gate-test-reason value.',
    operations: [{ key: { id: '1' }, set: { value: 'secret-cell-after' } }],
  });
});

after(async () => {
  await s?.stop();
});

const PRIVATE = ['gate-test-reason', 'secret-cell-before', 'secret-cell-after', 'Ada'];

/** The page reveals nothing about the change. Its id may appear only when it came from the page's own address. */
function assertShowsNothing(text: string, where: string, addressHasId = false): void {
  for (const word of [...PRIVATE, proposal.digest, ...(addressHasId ? [] : [proposal.change_id])]) {
    assert.ok(!text.includes(word), `${where} shows ${word}`);
  }
}

test('before the passphrase is given, the index, the change page and the change data show nothing about any change', async () => {
  const locked = new Browser(s.port);
  const index = await locked.get('/');
  assert.equal(index.status, 200);
  assert.match(index.text, /<form [^>]*action="\/unlock"/);
  assert.match(index.text, /<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus>/);
  assertShowsNothing(index.text, 'the index');
  const pageView = await locked.get(`/changes/${proposal.change_id}`);
  assert.match(pageView.text, /action="\/unlock"/);
  assert.doesNotMatch(pageView.text, /name="digest"/);
  assertShowsNothing(pageView.text, 'the change page', true);
  const json = await locked.get(`/changes/${proposal.change_id}.json`);
  assert.equal(json.status, 403);
  assertShowsNothing(json.text, 'the change data');
  // Without any cookie at all, the same.
  const bare = await rawRequest(s.port, 'GET', `/changes/${proposal.change_id}.json`, { Host: `localhost:${s.port}` });
  assert.equal(bare.status, 403);
  assert.match(bare.text, /Unlock the review page with the passphrase first/);
});

test('unlocking needs the session\'s anti-forgery token, an allowed Origin and no agent token; a wrong passphrase unlocks nothing and counts toward the limit', async () => {
  const browser = new Browser(s.port);
  const page = await browser.get('/');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)![1]!);
  const form = { csrf, next: '/', passphrase: PASSPHRASE };
  assert.equal((await browser.post('/unlock', { ...form, csrf: 'wrong' })).status, 403);
  assert.equal((await browser.post('/unlock', form, { Origin: 'http://evil.example' })).status, 403);
  assert.equal((await browser.post('/unlock', form, { Authorization: `Bearer ${s.token}` })).status, 403);
  const noOrigin = await rawRequest(
    s.port,
    'POST',
    '/unlock',
    { Host: `localhost:${s.port}`, Cookie: page.headers['set-cookie']!.toString().split(';')[0]!, 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams(form).toString(),
  );
  assert.equal(noOrigin.status, 403);
  const wrong = await browser.post('/unlock', { ...form, passphrase: 'not the passphrase at all' });
  assert.equal(wrong.status, 401);
  // Design section 24.13, S11: the page already shows nothing, so the words do not say it.
  // They say the real count: four tries in the window, this the first wrong one (design section 26.3).
  assert.match(wrong.text, /<p class="u-err" id="unlock-err" tabindex="-1" data-say="Wrong passphrase\. 3 tries left\.">Wrong passphrase\. 3 tries left\.<\/p>/);
  assertShowsNothing(wrong.text, 'the wrong-passphrase page');
  assertShowsNothing((await browser.get(`/changes/${proposal.change_id}`)).text, 'the change page after a wrong passphrase', true);
  assert.equal((await browser.get(`/changes/${proposal.change_id}.json`)).status, 403);
});

test('a locked session cannot approve, even with the anti-forgery token, the digest and the passphrase', async () => {
  const browser = new Browser(s.port);
  const page = await browser.get(`/changes/${proposal.change_id}`);
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)![1]!);
  const response = await browser.post(`/changes/${proposal.change_id}/approve`, { csrf, digest: proposal.digest, passphrase: PASSPHRASE });
  assert.equal(response.status, 403);
  assert.match(response.text, /Unlock the review page with the passphrase first/);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'pending');
});

test('the correct passphrase unlocks this browser only: it returns to the page asked for, with a new session; then the change can be reviewed and approved', async () => {
  const browser = new Browser(s.port);
  const locked = await browser.get(`/changes/${proposal.change_id}`);
  const oldCookie = locked.headers['set-cookie']!.toString().split(';')[0]!;
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(locked.text)![1]!);
  const next = decodeHtml(/name="next" value="([^"]*)"/.exec(locked.text)![1]!);
  assert.equal(next, `/changes/${proposal.change_id}`);
  const unlocked = await browser.post('/unlock', { csrf, next, passphrase: PASSPHRASE });
  assert.equal(unlocked.status, 303);
  // Design section 15.1, finding 6: the page asked for, under this session's private path.
  assert.match(String(unlocked.headers.location), new RegExp(`^/s/[A-Za-z0-9_-]{43}/changes/${proposal.change_id}$`));
  const newCookie = String(unlocked.headers['set-cookie']).split(';')[0]!;
  assert.notEqual(newCookie, oldCookie, 'unlocking starts a new session');
  assert.match(String(unlocked.headers['set-cookie']), new RegExp(`^chopmark_session_${s.port}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/$`));
  // The old session's cookie shows nothing.
  const old = await rawRequest(s.port, 'GET', `/changes/${proposal.change_id}.json`, { Host: `localhost:${s.port}`, Cookie: oldCookie });
  assert.equal(old.status, 403);
  // Another browser is still locked.
  assertShowsNothing((await new Browser(s.port).get('/')).text, 'another browser');
  // This one sees the change, and approving still asks for the passphrase. The approve form
  // is in the decision bar's approve mode (design section 26.7).
  const opened = await browser.open(proposal.change_id, '?decide=approve');
  assert.ok(opened.html.includes('Rotate the gate-test-reason value.'));
  assert.equal(opened.digest, proposal.digest);
  assert.equal((await browser.post(browser.path(`/changes/${proposal.change_id}/approve`), { csrf: opened.csrf, digest: opened.digest, passphrase: 'wrong' })).status, 401);
  assert.equal((await browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: proposal.change_id })).status, 'applied');
});

test('finding 6: an unlocked session\'s cookie, replayed by another program without the private path, shows nothing on any read route', async () => {
  const fresh = await s.agent.call('propose', {
    table: 'public.secrets',
    reason: 'Rotate the gate-test-reason value once more.',
    operations: [{ key: { id: '1' }, set: { value: 'secret-cell-after-again' } }],
  });
  // The Database and Agent pages name the tables and the agent (design section 26.13).
  const words = ['gate-test-reason', 'secret-cell-before', 'secret-cell-after', fresh.digest, 'public.secrets', 'chopmark-tests'];
  const segment = s.browser.prefix.replace(/^\/s\//, '');
  const cookie = s.browser.cookie();
  const guess = 'A'.repeat(43);
  // The read routes of slices 2 and 3 too (fix round 1, audit M10): History, the Setup pages,
  // the health and the live Inbox's list.
  const later = ['/history', '/database', '/agent', '/health', '/?pane=list'];
  for (const path of ['/', `/changes/${fresh.change_id}`, `/changes/${fresh.change_id}.json`, `/s/${guess}/`, `/s/${guess}/changes/${fresh.change_id}`, `/s/${guess}/changes/${fresh.change_id}.json`, ...later.map((p) => `/s/${guess}${p}`)]) {
    const r = await rawRequest(s.port, 'GET', path, { Host: `localhost:${s.port}`, Cookie: cookie });
    if (path.endsWith('/health') || path.endsWith('.json')) assert.equal(r.status, 403, `GET ${path} with only the cookie`);
    else assert.match(r.text, /action="\/unlock"/, `GET ${path} with only the cookie is answered with Unlock`);
    for (const word of words) assert.ok(!r.text.includes(word), `GET ${path} with only the cookie shows ${word}`);
    if (segment) {
      assert.ok(!r.text.includes(segment), `GET ${path} with only the cookie reveals the private path`);
      assert.ok(!String(r.headers.location ?? '').includes(segment), `GET ${path} with only the cookie redirects to the private path`);
    }
  }
  // The private path with another session's cookie shows nothing either.
  const other = new Browser(s.port);
  await other.get('/');
  const borrowed = await other.get(`${s.browser.prefix}/changes/${fresh.change_id}`);
  for (const word of words) assert.ok(!borrowed.text.includes(word), `the private path with another session's cookie shows ${word}`);
  // Another unlocked session's cookie under this session's path, on the later routes (audit M10).
  const unlockedOther = await Browser.unlocked(s.port, PASSPHRASE);
  for (const p of later) {
    const r = await rawRequest(s.port, 'GET', `${s.browser.prefix}${p}`, { Host: `localhost:${s.port}`, Cookie: unlockedOther.cookie() });
    if (p === '/health') assert.equal(r.status, 403, p);
    else assert.match(r.text, /action="\/unlock"/, `${p} under another session's path is answered with Unlock`);
    for (const word of [...words, segment]) assert.ok(!r.text.includes(word), `${p} under another session's path shows ${word}`);
  }
  // The same routes for the session whose path it is: the check above is not passing because
  // the routes show nothing to anyone.
  for (const p of later) assert.equal((await s.browser.get(s.browser.path(p))).status, 200, p);
  assert.ok((await s.browser.get(s.browser.path('/database'))).text.includes('public.secrets'));
  // The browser that unlocked, with its private path, sees the change.
  assert.ok(segment.length > 0, 'unlocking gave no private path: the cookie alone is the only key');
  const page = await s.browser.open(fresh.change_id);
  assert.ok(page.html.includes('gate-test-reason'));
});

test('finding 6: the private path never leaves the review page: a referrer holds only the origin, no external links, not in error pages, not in the server output', async () => {
  const segment = s.browser.prefix.replace(/^\/s\//, '');
  assert.ok(segment.length >= 43, `no private path was given (prefix ${JSON.stringify(s.browser.prefix)})`);
  const index = await s.browser.get(s.browser.path('/'));
  assert.equal(index.status, 200);
  // A referrer holds at most the origin, never the path (design section 24.12).
  assert.equal(index.headers['referrer-policy'], 'strict-origin');
  assert.match(index.text, /<meta name="referrer" content="strict-origin">/);
  assert.doesNotMatch(index.text, /(href|action|src)="https?:/, 'the page links to another origin');
  const missing = await s.browser.get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000'));
  assert.equal(missing.status, 404);
  // An unknown change under the private path is answered in the app's shell, and only to the
  // session whose path it is: its links are root-relative and name the segment, as the address
  // bar does (design section 26.14). Asked by any other browser, the answer never names it.
  assert.ok(missing.text.includes(`href="${s.browser.prefix}/"`), 'the shell\'s links are root-relative');
  const stranger = await new Browser(s.port).get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000'));
  assert.ok(!stranger.text.includes(segment), 'another browser is told the private path');
  const garbage = await s.browser.get(s.browser.path('/nothing-here'));
  assert.ok(!garbage.text.includes(segment), 'the error page repeats the private path');
  assert.ok(!s.server.output().includes(segment), 'the server printed the private path');
});

// Under `no-referrer`, a browser that follows the Fetch standard sends `Origin: null`
// on the page's own form posts, and the server refuses that: no one could unlock,
// approve or reject from a browser. Under `strict-origin` a same-origin post carries
// the page's real Origin, and a referrer never holds more than the origin, so the
// private path is never in one.
const REFERRER_META = /<meta name="referrer"[^>]*>/g;

function assertStrictOrigin(r: HttpResponse, what: string): void {
  assert.equal(r.headers['referrer-policy'], 'strict-origin', `${what} (${r.status}): Referrer-Policy`);
  if (String(r.headers['content-type'] ?? '').startsWith('text/html')) {
    assert.deepEqual(r.text.match(REFERRER_META), ['<meta name="referrer" content="strict-origin">'], `${what} (${r.status}): the page's meta referrer`);
  }
}

test('every kind of response carries Referrer-Policy: strict-origin, and every page says the same in its meta referrer', async () => {
  const host = { Host: `localhost:${s.port}` };
  const seen: [string, HttpResponse, number, string][] = [];
  const kind = (what: string, r: HttpResponse, status: number, type: string) => seen.push([what, r, status, type]);
  const locked = new Browser(s.port);
  kind('the passphrase page', await locked.get('/'), 200, 'text/html');
  kind('the passphrase page of a change', await locked.get(`/changes/${proposal.change_id}`), 200, 'text/html');
  kind('the index of an unlocked session', await s.browser.get(s.browser.path('/')), 200, 'text/html');
  kind('a change page of an unlocked session', await s.browser.get(s.browser.path(`/changes/${proposal.change_id}`)), 200, 'text/html');
  kind('the change view', await s.browser.get(s.browser.path(`/changes/${proposal.change_id}.json`)), 200, 'application/json');
  kind('the private path without its slash', await s.browser.get(s.browser.prefix), 303, '');
  kind('an unknown change under the private path', await s.browser.get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000')), 404, 'text/html');
  kind('a plain-text refusal', await locked.get(`/changes/${proposal.change_id}.json`), 403, 'text/plain');
  // Design section 24.13, S10: an address that is not there is a page for a browser's GET.
  kind('the not-found page', await rawRequest(s.port, 'GET', '/nothing-here', host), 404, 'text/html');
  kind('a plain-text 404', await rawRequest(s.port, 'POST', '/nothing-here', host), 404, 'text/plain');
  kind('a 405', await rawRequest(s.port, 'GET', '/unlock', host), 405, 'text/plain');
  kind('a wrong Host', await rawRequest(s.port, 'GET', '/', { Host: 'evil.example' }), 403, 'text/plain');
  kind('a wrong Origin', await rawRequest(s.port, 'GET', '/', { ...host, Origin: 'http://evil.example' }), 403, 'text/plain');
  const mcpHeaders = { ...host, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const initialize = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'chopmark-tests', version: '1.0.0' } } });
  kind('the MCP endpoint without a token', await rawRequest(s.port, 'POST', '/mcp', mcpHeaders, initialize), 401, 'text/plain');
  kind('the MCP endpoint\'s answer', await rawRequest(s.port, 'POST', '/mcp', { ...mcpHeaders, Authorization: `Bearer ${s.token}` }, initialize), 200, 'application/json');
  for (const [what, r, status, type] of seen) {
    assert.equal(r.status, status, `${what}: status`);
    assert.ok(String(r.headers['content-type'] ?? '').startsWith(type), `${what}: content type ${r.headers['content-type']}`);
    assertStrictOrigin(r, what);
  }
});

test('a form post with Origin: null is still refused on unlock, approve and reject, even when everything else is right', async () => {
  // Unlock: the right anti-forgery token and passphrase, with Origin: null.
  const browser = new Browser(s.port);
  const page = await browser.get('/');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)![1]!);
  const form = { csrf, next: '/', passphrase: PASSPHRASE };
  const nullUnlock = await browser.post('/unlock', form, { Origin: 'null' });
  assert.equal(nullUnlock.status, 403);
  assert.equal(nullUnlock.text, 'Origin not allowed.\n');
  assert.equal(nullUnlock.headers.location, undefined);
  assert.match((await browser.get('/')).text, /action="\/unlock"/, 'the browser is still locked');
  // The same form with the page's own Origin unlocks.
  assert.equal((await browser.post('/unlock', form)).status, 303);
  // Approve and reject: the session's private path, token, digest and passphrase, with Origin: null.
  const fresh = await s.agent.call('propose', {
    table: 'public.secrets',
    reason: 'A change to approve from a page with Origin: null.',
    operations: [{ key: { id: '1' }, set: { holder: 'Origin null' } }],
  });
  const opened = await browser.open(fresh.change_id, '?decide=approve');
  assert.equal(opened.digest, fresh.digest);
  const decision = { csrf: opened.csrf, digest: opened.digest, passphrase: PASSPHRASE };
  for (const action of ['approve', 'reject']) {
    const r = await browser.post(browser.path(`/changes/${fresh.change_id}/${action}`), decision, { Origin: 'null' });
    assert.equal(r.status, 403, `${action} with Origin: null`);
    assert.equal(r.text, 'Origin not allowed.\n', `${action} with Origin: null`);
  }
  assert.equal((await s.agent.call('status', { change_id: fresh.change_id })).status, 'pending');
  // The same form with the page's own Origin decides it.
  assert.equal((await browser.decide(fresh.change_id, 'reject', PASSPHRASE)).status, 303);
  assert.equal((await s.agent.call('status', { change_id: fresh.change_id })).status, 'rejected');
});

test('unlocking is rate-limited with approving: once too many wrong passphrases were given, even the right one is refused for a while', async () => {
  const browser = new Browser(s.port);
  const page = await browser.get('/');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)![1]!);
  // Two wrong attempts were made above; the limit is four.
  for (let i = 0; i < 2; i++) {
    assert.equal((await browser.post('/unlock', { csrf, next: '/', passphrase: `wrong ${i}` })).status, 401);
  }
  const limited = await browser.post('/unlock', { csrf, next: '/', passphrase: PASSPHRASE });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.match(limited.text, /<p class="u-err" id="unlock-err" tabindex="-1" data-wait="\d+" data-say="Too many tries\. Wait [^"]+\.">Too many tries\. Wait (?:\d+ s|\d+ min|\d+ min \d+ s)\.<\/p>/);
  assert.equal(/data-wait="(\d+)"/.exec(limited.text)![1], String(limited.headers['retry-after']), 'the wait the page says is Retry-After');
  assertShowsNothing(limited.text, 'the rate-limited page');
});
