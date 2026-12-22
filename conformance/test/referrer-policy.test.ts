// Design section 24.12, item 9: the referrer policy is `strict-origin`. With `no-referrer`,
// a browser sends `Origin: null` on a form post from the page, and the Origin rule refuses
// it, so a person could not unlock, approve, reject or lock. With `strict-origin` the form
// post carries the page's real origin, and a referrer never holds more than the origin, so
// the private path is never sent in any header. The Origin rule itself is unchanged: a
// missing, foreign or `null` Origin is still refused.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, rawRequest } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `CREATE TABLE things (id integer PRIMARY KEY, v text); INSERT INTO things SELECT g, 'a' FROM generate_series(1, 4) g;`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things'] });
});

after(async () => {
  await s?.stop();
});

async function propose(id: string): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.things', reason: `Change ${id}.`, operations: [{ key: { id }, set: { v: 'b' } }] })).change_id;
}

function csrfOf(html: string): string {
  return decodeHtml(/name="csrf" value="([^"]*)"/.exec(html)?.[1] ?? '');
}

test('every kind of response carries Referrer-Policy: strict-origin, and every page says it in its meta element', async () => {
  const id = await propose('1');
  const host = { Host: `localhost:${s.port}` };
  const fresh = new Browser(s.port);
  const locked = await fresh.get('/');
  const page = await s.browser.open(id);
  const fonts = [...locked.text.matchAll(/url\("(\/fonts\/[a-z0-9-]+\.woff2)"\)/g)].map((m) => m[1]!);
  const responses: [string, { status: number; headers: Record<string, unknown>; text: string }, boolean][] = [
    ['the passphrase page', locked, true],
    ['the passphrase page at a change', await fresh.get(`/changes/${id}`), true],
    ['a wrong passphrase', await fresh.post('/unlock', { csrf: csrfOf(locked.text), next: '/', passphrase: 'not it' }), true],
    ['the Inbox', await s.browser.get(s.browser.path('/')), true],
    ['History', await s.browser.get(s.browser.path('/history')), true],
    ['a change page', { status: page.status, headers: (await s.browser.get(s.browser.path(`/changes/${id}`))).headers, text: page.html }, true],
    ['a change in JSON', await s.browser.get(s.browser.path(`/changes/${id}.json`)), false],
    ['a missing change', await s.browser.get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000')), false],
    ['an unknown path', await s.browser.get(s.browser.path('/nothing-here')), false],
    ['a refused post', await s.browser.post(s.browser.path('/lock'), { csrf: csrfOf(page.html) }, { Origin: 'null' }), false],
    ['a typeface', await rawRequest(s.port, 'GET', fonts[0]!, host), false],
    ['the script', await rawRequest(s.port, 'GET', /<script src="(\/app-[0-9a-f]{12}\.js)"/.exec(locked.text)![1]!, host), false],
    ['a wrong Host', await rawRequest(s.port, 'GET', '/', { Host: 'evil.example' }), false],
    ['the agent endpoint without a token', await rawRequest(s.port, 'POST', '/mcp', { ...host, 'Content-Type': 'application/json' }, '{}'), false],
  ];
  for (const [name, r, isPage] of responses) {
    assert.equal(r.headers['referrer-policy'], 'strict-origin', `${name} (${r.status})`);
    if (isPage) {
      assert.match(r.text, /<meta name="referrer" content="strict-origin">/, `${name}: the meta element`);
      assert.doesNotMatch(r.text, /no-referrer/, `${name}: the old policy`);
    }
  }
  // A redirect, the answer to a decision, carries it too.
  const decided = await s.browser.decide(await propose('2'), 'reject', PASSPHRASE);
  assert.equal(decided.status, 303);
  assert.equal(decided.headers['referrer-policy'], 'strict-origin');
});

test('a post with Origin: null is still refused on unlock, approve, reject and Lock, and nothing happens', async () => {
  const nul = { Origin: 'null' };
  // Unlock.
  const fresh = new Browser(s.port);
  const locked = await fresh.get('/');
  const unlock = await fresh.post('/unlock', { csrf: csrfOf(locked.text), next: '/', passphrase: PASSPHRASE }, nul);
  assert.equal(unlock.status, 403);
  assert.ok(!String(unlock.headers.location ?? '').startsWith('/s/'), 'no private path was given');
  assert.match((await fresh.get('/')).text, /action="\/unlock"/, 'the browser is still locked');
  // Approve and reject.
  const id = await propose('3');
  for (const action of ['approve', 'reject'] as const) {
    const page = await s.browser.open(id, `?decide=${action}`);
    const r = await s.browser.post(s.browser.path(`/changes/${id}/${action}`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }, nul);
    assert.equal(r.status, 403, action);
    assert.equal((await s.browser.changeJson(id)).status, 'pending', `${action} with Origin: null changed nothing`);
  }
  // Lock.
  const inbox = await s.browser.get(s.browser.path('/'));
  const lock = await s.browser.post(s.browser.path('/lock'), { csrf: csrfOf(inbox.text) }, nul);
  assert.equal(lock.status, 403);
  assert.equal((await s.browser.get(s.browser.path('/'))).status, 200);
  // Still unlocked: the Inbox, in the shell that names the database (design section 26.1).
  assert.match((await s.browser.get(s.browser.path('/'))).text, /<a class="ws" href="\/s\/[A-Za-z0-9_-]{43}\/database"/, 'the browser is still unlocked');
  // The same posts with the page's own origin go through: that is what strict-origin gives a browser.
  const page = await s.browser.open(id, '?decide=reject');
  assert.equal((await s.browser.post(s.browser.path(`/changes/${id}/reject`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE })).status, 303);
  assert.equal((await s.browser.post(s.browser.path('/lock'), { csrf: csrfOf(inbox.text) })).status, 303);
});
