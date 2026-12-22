// Design sections 26.9 and 26.14: the review app's one script. It is served from this origin
// under a hash of its content, without a session; every page names it once, pinned to its bytes
// by the integrity attribute, and has no inline script;
// the policy allows only that path (and fetches of this origin); every page and both
// decisions work without it; and the script never reads, keeps or sends the passphrase.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Browser, rawRequest } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `CREATE TABLE things (id integer PRIMARY KEY, v text); INSERT INTO things VALUES (1, 'a'), (2, 'b'), (3, 'c');`;

let s: Scenario;
const ids: string[] = [];

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things'] });
  for (const [key, v] of [['1', 'one'], ['2', 'two'], ['3', 'three']]) {
    ids.push((await s.agent.call('propose', { table: 'public.things', reason: `Set ${key}.`, operations: [{ key: { id: key }, set: { v } }] })).change_id);
  }
});

after(async () => {
  await s?.stop();
});

/** The script's path as a page names it, and that the page names nothing else to run. */
function scriptOf(html: string, where: string): string {
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  assert.equal(tags.length, 1, `${where}: one script element`);
  const m = /^<script src="(\/app-[0-9a-f]{12}\.js)" integrity="(sha256-[A-Za-z0-9+/]{43}=)" defer>$/.exec(tags[0]!);
  assert.ok(m, `${where}: the script is the app's own file, by its path: ${tags[0]}`);
  assert.ok(html.includes(`${tags[0]}</script>`), `${where}: the element is empty, nothing inline`);
  assert.doesNotMatch(html, /\son[a-z]+=/i, `${where}: no inline handler`);
  assert.doesNotMatch(html, /\sstyle="/i, `${where}: no style attribute`);
  assert.doesNotMatch(html, /javascript:/i, `${where}: no javascript: address`);
  integrities.add(m[2]!);
  return m[1]!;
}

/** Every integrity value a page named. */
const integrities = new Set<string>();

test('the script is served without a session, kept a year, under a hash of its content, and only by GET', async () => {
  const page = await new Browser(s.port).get('/');
  const path = scriptOf(page.text, 'the passphrase page');
  const r = await rawRequest(s.port, 'GET', path, { Host: `localhost:${s.port}` });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'strict-origin');
  assert.ok(r.text.length > 1000 && r.text.includes("'use strict';"));
  const { createHash } = await import('node:crypto');
  assert.equal(path, `/app-${createHash('sha256').update(r.text).digest('hex').slice(0, 12)}.js`, 'the path holds the first 12 hex digits of its SHA-256');
  // The integrity attribute is the SHA-256 of exactly the bytes served (design section 26.14,
  // A1): the browser runs no other file under that path, a copy it kept from another program
  // on this port included.
  const bytes = await new Promise<Buffer>((resolveBytes, reject) => {
    import('node:http').then(({ request }) => {
      const req = request({ host: '127.0.0.1', port: s.port, path, headers: { Host: `localhost:${s.port}` } }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => resolveBytes(Buffer.concat(parts)));
      });
      req.on('error', reject);
      req.end();
    });
  });
  assert.deepEqual([...integrities], [`sha256-${createHash('sha256').update(bytes).digest('base64')}`], 'the integrity value is the served bytes\' hash');
  assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin', 'no other origin may load it');
  const post = await rawRequest(s.port, 'POST', path, { Host: `localhost:${s.port}`, Origin: `http://localhost:${s.port}`, 'Content-Length': '0' }, '');
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET');
  const other = await rawRequest(s.port, 'GET', '/app-000000000000.js', { Host: `localhost:${s.port}` });
  assert.equal(other.status, 404, 'only its own path');
  const foreign = await rawRequest(s.port, 'GET', path, { Host: 'evil.example' });
  assert.equal(foreign.status, 403, 'the Host rule holds for the script too');
});

test('the script holds no data and never reads, keeps or sends the passphrase', async () => {
  const page = await new Browser(s.port).get('/');
  const r = await rawRequest(s.port, 'GET', scriptOf(page.text, 'the passphrase page'), { Host: `localhost:${s.port}` });
  const code = r.text.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  // The same list the unit test scans with (src/style.rs), from one file, so the two cannot
  // drift apart (fix round 1, audit E25).
  const shared = JSON.parse(readFileSync(new URL('./helpers/script-guard.json', import.meta.url), 'utf8'));
  const banned: string[] = shared.banned;
  assert.ok(banned.length >= 75 && banned.includes('.value') && banned.includes('.submit(') && banned.includes('new Image') && banned.includes('method'), 'the shared list');
  for (const b of banned) {
    assert.ok(!code.includes(b), `the script holds ${b}`);
  }
  const count = (text: string) => code.split(text).length - 1;
  // The word passphrase is only said to the person; the field is found by its type, twice, to
  // turn it on or focus it after a wait; one attribute named value is read, the token's.
  assert.equal(count('passphrase'), 2);
  assert.equal(count("'You can try the passphrase again.'"), 2);
  assert.equal(count('input[type=password]'), 2);
  assert.equal(count("getAttribute('value')"), 1);
  assert.ok(code.includes("var input = d.querySelector('input[name=csrf]');\n    return input ? input.getAttribute('value') : null;"));
  // Markup only from the text of a checked answer to the one fetch, parsed once.
  assert.equal(count('DOMParser'), 1);
  assert.equal(count('parseFromString'), 1);
  assert.ok(code.includes("return r.text().then(function (text) {\n      return new DOMParser().parseFromString(text, 'text/html');"));
  // A form is sent by the browser; the script asks for it once, for Ctrl or Cmd+Enter in the
  // message box (the check of support and the call).
  assert.equal(count('requestSubmit'), 2);
  assert.equal(count('localStorage'), 2, 'one read and one write');
  for (const id of ids) assert.ok(!code.includes(id), 'no change id in it');
  assert.ok(!code.includes(PASSPHRASE));
  // fetch is used once, as a call; a link is never rewritten (only the page's own address is
  // set, for a load the person started).
  assert.equal((code.match(/fetch/g) ?? []).length, 1);
  assert.equal((code.match(/\.href = /g) ?? []).length, 2);
  assert.equal((code.match(/location\.href = url\.href;/g) ?? []).length, 2);
  const keys = new Set([...code.matchAll(/'(chopmark\.[A-Za-z]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...keys].sort(), ['chopmark.autoMove', 'chopmark.shortcuts'], 'it keeps two choices and nothing else');
});

test('the policy allows the one script by its path on the address used, fetches of this origin, and nothing inline', async () => {
  for (const host of [`localhost:${s.port}`, `127.0.0.1:${s.port}`]) {
    const r = await rawRequest(s.port, 'GET', '/', { Host: host });
    const path = scriptOf(r.text, host);
    const csp = String(r.headers['content-security-policy']);
    assert.match(csp, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]+=*'; /);
    assert.ok(csp.includes(`; script-src http://${host}${path}; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`), csp);
    for (const loose of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", 'data:', 'img-src', '*']) {
      assert.ok(!csp.includes(loose), `${loose} in ${csp}`);
    }
  }
});

test('every page kind names the one script and nothing inline, and both decisions work as plain form posts', async () => {
  const browser = await Browser.unlocked(s.port, PASSPHRASE);
  const pages: [string, string][] = [
    ['the Inbox', browser.path('/')],
    ['a change', browser.path(`/changes/${ids[0]}`)],
    ['the approve bar', browser.path(`/changes/${ids[0]}?decide=approve`)],
    ['the reject bar', browser.path(`/changes/${ids[0]}?decide=reject`)],
    ['changed columns only', browser.path(`/changes/${ids[0]}?cols=changed`)],
    ['History', browser.path('/history')],
    ['the Database page', browser.path('/database')],
    ['the Agent page', browser.path('/agent')],
    ['not found', '/nothing-here'],
    // Fix round 1 (audit E, section 1): the list alone and a change that is not there.
    ['the list alone', browser.path('/?pane=list')],
    ['not found under the private path', browser.path('/changes/00000000-0000-4000-8000-000000000000')],
  ];
  for (const [where, path] of pages) {
    scriptOf((await browser.get(path)).text, where);
  }
  // The answers to a form that did not go through: a wrong passphrase on Unlock (401) and in
  // the bar (401), and a decision whose digest is not the change's (409). Too many tries (429)
  // is checked page by page in review-pages.test.ts.
  const stranger = new Browser(s.port);
  const unlockPage = await stranger.get('/');
  const csrf = /name="csrf" value="([^"]*)"/.exec(unlockPage.text)![1]!;
  const wrongUnlock = await stranger.post('/unlock', { csrf, next: '/', passphrase: 'not the passphrase' });
  assert.equal(wrongUnlock.status, 401);
  scriptOf(wrongUnlock.text, 'a wrong passphrase on Unlock');
  const bar = await browser.open(ids[2]!, '?decide=approve');
  const wrongBar = await browser.post(browser.path(`/changes/${ids[2]}/approve`), { csrf: bar.csrf, digest: bar.digest, passphrase: 'not the passphrase' });
  assert.equal(wrongBar.status, 401);
  scriptOf(wrongBar.text, 'a wrong passphrase in the bar');
  const otherDigest = await browser.post(browser.path(`/changes/${ids[2]}/approve`), { csrf: bar.csrf, digest: 'f'.repeat(64), passphrase: PASSPHRASE });
  assert.equal(otherDigest.status, 409);
  scriptOf(otherDigest.text, 'a decision on another version');
  // The change shown is marked in the list by the server in every mode of the bar, as it is
  // reached without the script.
  const markedIn = (html: string): string[] => [...html.matchAll(/<a class="item" id="opt-[^"]+" href="[^"]+" data-id="([^"]+)"( aria-current="true")?>/g)].filter((m) => m[2]).map((m) => m[1]!);
  for (const query of ['', '?decide=approve', '?decide=reject', '?cols=changed']) {
    const page = await browser.get(browser.path(`/changes/${ids[2]}${query}`));
    assert.deepEqual(markedIn(page.text), [ids[2]], `the change is marked in the list at ${query || 'no mode'}`);
  }
  // No request a page needs comes from the script: an approval and a rejection are the
  // forms the server rendered, posted as they are.
  const approved = await browser.decide(ids[0]!, 'approve', PASSPHRASE);
  assert.equal(approved.status, 303);
  const page = await browser.get(browser.path(`/changes/${ids[0]}`));
  assert.match(page.text, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  scriptOf(page.text, 'the receipt');
  const rejected = await browser.decide(ids[1]!, 'reject', PASSPHRASE, { message: 'Not this one.' });
  assert.equal(rejected.status, 303);
  const record = await browser.get(browser.path(`/changes/${ids[1]}?in=history`));
  assert.match(record.text, /Rejected at \d\d:\d\d\. Nothing was written\./);
  assert.deepEqual(markedIn(record.text), [ids[1]], 'marked in History');
  assert.deepEqual(markedIn(page.text), [ids[0]], 'marked after its decision, in its place');
  // The links that move between changes are plain links to whole pages.
  const inbox = await browser.get(browser.path('/'));
  assert.match(inbox.text, new RegExp(`<a class="item" id="opt-${ids[2]}" href="${browser.prefix}/changes/${ids[2]}"`));
  const db = await s.cluster.connect('app');
  try {
    const rows = (await db.query('SELECT id::text AS id, v FROM things ORDER BY id')).rows;
    assert.deepEqual(rows, [{ id: '1', v: 'one' }, { id: '2', v: 'b' }, { id: '3', v: 'c' }]);
  } finally {
    await db.end();
  }
});

// Ruling R52 of the owner's decisions (Addendum 11, accessibility): "Try now" says when the database is
// still not reachable (and leaves focus on a control, which a test without a browser cannot see). The
// script speaks that sentence itself; until R52 a "Try now" that found the database still away said
// nothing.
test('PG-R52-06 (R52): the script holds the sentence "Try now" says when the database is still not reachable: "Still not reachable."', async () => {
  const page = await new Browser(s.port).get('/');
  const r = await rawRequest(s.port, 'GET', scriptOf(page.text, 'the passphrase page'), { Host: `localhost:${s.port}` });
  const code = r.text.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.ok(code.includes('Still not reachable.'), 'the script does not hold "Still not reachable."');
});
