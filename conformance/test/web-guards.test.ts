// Design section 26.14, fix round 1: the guards the security audit asked for, read over HTTP as
// a browser would, and the faithfulness fixes the rendering audit asked for.
//
//   - No other origin may load any answer (Cross-Origin-Resource-Policy), the script and the
//     typefaces included; a request with two Host headers is refused.
//   - The real Unlock page and the answers to a passphrase given on it ask the browser to drop
//     what it keeps of this origin (Clear-Site-Data "cache"); no other answer does.
//   - "Tries left" is said only in the answer to the person's own wrong try; a typed passphrase
//     is never written back into a page.
//   - The decision bar and each of its forms name the change the pane shows; the live list's
//     answer carries the session's anti-forgery token and root-relative links (the script relies
//     on both: audit B1, A2 and accessibility F2).
//   - A changed key shows before and after (C1); a hidden character in an update's key is
//     flagged (C6); a delete Chopmark cannot undo is named in the flagged values and at decision
//     time (C7, E10); dismissing an id with no record is refused (A4).

import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, rawRequest } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE things (id integer PRIMARY KEY, v text, w text);
INSERT INTO things SELECT g, 'v' || g, 'w' || g FROM generate_series(1, 10) g;
CREATE TABLE tk (k text PRIMARY KEY, v text);
INSERT INTO tk VALUES (U&'a\\202Eb', 'x'), ('plain', 'y');
CREATE TABLE cu (id serial PRIMARY KEY, v text);
ALTER SEQUENCE cu_id_seq CACHE 10;
INSERT INTO cu (v) VALUES ('one'), ('two');
`;

let s: Scenario;
let pending: string;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things', 'public.tk', 'public.cu'] });
  pending = (await s.agent.call('propose', { table: 'public.things', reason: 'Set v on 2.', operations: [{ key: { id: '2' }, set: { v: 'two' } }] })).change_id;
});

after(async () => {
  await s?.stop();
});

/** One raw exchange on a new connection: what the server writes back, as text. */
function exchange(port: number, request: string): Promise<string> {
  return new Promise((resolveExchange, reject) => {
    let out = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    socket.on('data', (d: Buffer) => {
      out += d.toString('latin1');
    });
    socket.on('close', () => resolveExchange(out));
    socket.on('error', reject);
    socket.setTimeout(5000, () => socket.destroy());
  });
}

test('no other origin may load any answer, and only the real Unlock answers clear the browser\'s cache', async () => {
  const host = `localhost:${s.port}`;
  const fresh = new Browser(s.port);
  const unlock = await fresh.get('/');
  const scriptPath = /<script src="([^"]+)"/.exec(unlock.text)![1]!;
  const fontPath = /url\("(\/fonts\/[^"]+)"\)/.exec(unlock.text)![1]!;
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(unlock.text)![1]!);
  const wrong = await fresh.post('/unlock', { csrf, next: '/', passphrase: 'not the passphrase at all' });
  const right = await fresh.post('/unlock', { csrf, next: '/', passphrase: PASSPHRASE });
  const app = await fresh.get(fresh.path('/'));
  const answers: [string, Awaited<ReturnType<typeof rawRequest>>, boolean][] = [
    ['the Unlock page', unlock, true],
    ['the Unlock page for an agent\'s link', await new Browser(s.port).get(`/changes/${pending}`), true],
    ['a wrong passphrase', wrong, true],
    ['the unlock redirect', right, true],
    ['an unlocked page', app, false],
    ['the health', await fresh.get(fresh.path('/health')), false],
    ['the script', await rawRequest(s.port, 'GET', scriptPath, { Host: host }), false],
    ['a typeface', await rawRequest(s.port, 'GET', fontPath, { Host: host }), false],
    ['an address that is not there', await rawRequest(s.port, 'GET', '/nothing-here', { Host: host }), false],
    ['a method not allowed', await rawRequest(s.port, 'GET', '/unlock', { Host: host }), false],
    ['a Host not allowed', await rawRequest(s.port, 'GET', '/', { Host: 'evil.example' }), false],
  ];
  assert.equal(wrong.status, 401);
  assert.equal(right.status, 303);
  assert.equal(app.status, 200);
  for (const [what, r, clears] of answers) {
    assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin', `${what}: no other origin may load it`);
    assert.equal(r.headers['clear-site-data'], clears ? '"cache"' : undefined, `${what}: Clear-Site-Data`);
  }
});

test('a request with two Host headers is refused, whichever comes first', async () => {
  const good = `localhost:${s.port}`;
  for (const [first, second] of [[good, 'evil.example:1'], ['evil.example:1', good], [good, good]]) {
    const answer = await exchange(s.port, `GET / HTTP/1.1\r\nHost: ${first}\r\nHost: ${second}\r\nConnection: close\r\n\r\n`);
    assert.match(answer, /^HTTP\/1\.1 400 /, `${first} then ${second}`);
    assert.match(answer, /Send one Host header\./);
    assert.doesNotMatch(answer, /Unlock to review changes/, 'no page is served');
  }
  const one = await exchange(s.port, `GET / HTTP/1.1\r\nHost: ${good}\r\nConnection: close\r\n\r\n`);
  assert.match(one, /^HTTP\/1\.1 200 /, 'one Host is served as before');
});

test('tries left are said only in the answer to the person\'s own wrong try, and a typed passphrase is never written back', async () => {
  const typed = 'typed but wrong 7f3a';
  const fresh = new Browser(s.port);
  const page = await fresh.get('/');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(page.text)![1]!);
  const wrong = await fresh.post('/unlock', { csrf, next: `/changes/${pending}`, passphrase: typed });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /Wrong passphrase\. \d+ (?:tries|try) left\./, 'said in the answer to the wrong try');
  assert.ok(!wrong.text.includes(typed), 'the field is cleared: the server does not write the typed text back');
  assert.match(wrong.text, /<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus aria-invalid="true" aria-describedby="unlock-err">/, 'an empty field, marked');
  for (const path of ['/', `/changes/${pending}`]) {
    const again = await fresh.get(path);
    assert.doesNotMatch(again.text, /tries left|try left/, `${path}: a plain GET of Unlock says nothing of the tries`);
    assert.doesNotMatch(await new Browser(s.port).get(path).then((r) => r.text), /tries left|try left/, `${path}: nor to another browser`);
  }
  // The same in the decision bar.
  const open = await s.browser.open(pending, '?decide=approve');
  const refused = await s.browser.post(s.browser.path(`/changes/${pending}/approve`), { csrf: open.csrf, digest: open.digest, passphrase: typed });
  assert.equal(refused.status, 401);
  assert.match(refused.text, /Wrong passphrase\. \d+ (?:tries|try) left\./);
  assert.ok(!refused.text.includes(typed));
  assert.match(refused.text, /<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus aria-invalid="true" aria-describedby="decide-err">/);
  // The page answered at the form's address names the change's own address, for the script to
  // put back in the address bar (B8).
  assert.ok(refused.text.includes(`data-here="${s.browser.prefix}/changes/${pending}?decide=approve"`));
  assert.doesNotMatch((await s.browser.open(pending, '?decide=approve')).html, /tries left|try left/);
});

test('the bar and each of its forms name the change the pane shows; the live list carries the session\'s token and root-relative links', async () => {
  const ids = (html: string) => ({
    pane: /<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="([^"]+)"/.exec(html)?.[1],
    bar: /<div id="decide" class="decide-wrap" role="region" aria-label="Decision" data-id="([^"]+)">/.exec(html)?.[1],
    forms: [...html.matchAll(/<form class="(?:decide[^"]*|dismiss)"[^>]*>/g)].map((m) => /data-id="([^"]+)"/.exec(m[0])?.[1]),
  });
  for (const query of ['', '?decide=approve', '?decide=reject', '?cols=changed']) {
    const page = await s.browser.open(pending, query);
    const found = ids(page.html);
    assert.equal(found.pane, pending, query);
    assert.equal(found.bar, pending, `${query}: the bar names the change`);
    for (const f of found.forms) assert.equal(f, pending, `${query}: a form names the change`);
    if (query.startsWith('?decide')) assert.equal(found.forms.length, 1, query);
  }
  // The live Inbox's answer: the list alone, with this session's token (the script takes in
  // only an answer that carries it) and links from the session's root, right at any depth.
  const page = await s.browser.open(pending);
  const list = await s.browser.get(s.browser.path('/?pane=list'));
  assert.equal(list.status, 200);
  const token = (html: string) => /name="csrf" value="([^"]*)"/.exec(html)?.[1];
  assert.equal(token(list.text), token(page.html));
  assert.ok(list.text.includes(`<a class="item" id="opt-${pending}" href="${s.browser.prefix}/changes/${pending}"`), 'root-relative');
  assert.doesNotMatch(list.text, /href="\.\.?\//, 'no relative link');
  assert.doesNotMatch(page.html, /(?:href|action)="\.\.?\//, 'no relative link or form in a change\'s page');
  // Another browser's answer for the same address is Unlock, with a token of its own.
  const stranger = await new Browser(s.port).get(s.browser.path('/?pane=list'));
  assert.notEqual(token(stranger.text), token(page.html));
  assert.doesNotMatch(stranger.text, /class="app"/);
});

test('a changed key shows before and after, counted as a changed cell; a hidden character in an update\'s key is flagged', async () => {
  const renumber = await s.agent.call('propose', { table: 'public.things', reason: 'Renumber 1.', operations: [{ key: { id: '1' }, set: { id: '100' } }] });
  const page = await s.browser.open(renumber.change_id);
  const row = /<tr class="" id="row-0">([\s\S]*?)<\/tr>/.exec(page.html)![1]!;
  assert.match(row, /^<td class="g">1<\/td><th scope="row" class="k c-chg r" data-col="id" data-kind="asked" id="c-0-0" tabindex="-1">/, row);
  assert.match(row, /<span class="vh">id: was <\/span><span class="del"><code data-text="" class="b">1<\/code><\/span>/);
  assert.match(row, /<span class="ins"><code data-text="" class="a">100<\/code><\/span>/, 'the new key is on the page');
  assert.match(page.html, /No hidden characters or look-alike letters in 1 changed cell/);
  await s.browser.decide(renumber.change_id, 'reject', PASSPHRASE);

  const odd = await s.agent.call('propose', { table: 'public.tk', reason: 'Update the odd key.', operations: [{ key: { k: 'a\u202eb' }, set: { v: 'changed' } }] });
  const oddPage = await s.browser.open(odd.change_id);
  assert.doesNotMatch(oddPage.html, /No hidden characters/, 'the all-clear is not said');
  assert.match(oddPage.html, /<th scope="row" class="k flag" data-col="k" id="c-0-0" tabindex="-1">/);
  assert.match(oddPage.html, /<b>Hidden characters\.<\/b>/);
  assert.match(oddPage.html, /href="#c-0-0" data-act="show">Show in table<\/a>/);
  assert.match(oddPage.html, /<b>1 flagged value\.<\/b>/, 'the bar counts it');
  const inbox = await s.browser.get(s.browser.path('/'));
  assert.match(new RegExp(`<a class="item" id="opt-${odd.change_id}"[\\s\\S]*?</a>`).exec(inbox.text)![0], /1 flagged value/, 'the Inbox counts it too');
  await s.browser.decide(odd.change_id, 'reject', PASSPHRASE);
});

test('a delete Chopmark cannot undo is named first in the flagged values and again at decision time', async () => {
  const del = await s.agent.call('propose', { table: 'public.cu', reason: 'Remove one.', operations: [{ delete: { id: '1' } }] });
  const page = await s.browser.open(del.change_id);
  assert.match(page.html, /<h3 id="flH" tabindex="-1">Cannot be undone<\/h3>/);
  assert.match(page.html, /<div class="flag-row" data-flag="undo"><span class="f-where">This delete<\/span><span class="f-what"><b>Cannot be undone\.<\/b> <span data-undo="none">/);
  assert.match(page.html, /<div class="decide-info warn"><svg [^>]*>[\s\S]*?<\/svg><span class="one"><b>Cannot be undone\.<\/b> One transaction, exactly as shown\.<\/span><\/div>/);
  assert.match(page.html, /<div class="fact-l warn"><svg [^>]*>[\s\S]*?<\/svg>If you need them back<\/div><div class="fact-v plain warn">/);
  const approve = await s.browser.open(del.change_id, '?decide=approve');
  assert.match(approve.html, />Cannot be undone\. Passphrase to delete 1 row<\/label>/);
  await s.browser.decide(del.change_id, 'reject', PASSPHRASE);
});

test('dismissing an id with no record is refused', async () => {
  const page = await s.browser.open(pending);
  for (let i = 0; i < 20; i++) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const r = await s.browser.post(s.browser.path(`/changes/${id}/dismiss`), { csrf: page.csrf });
    assert.equal(r.status, 404);
    assert.equal(r.text, 'No such change.\n');
  }
});
