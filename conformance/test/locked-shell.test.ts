// Design sections 24.12 and 26.3: before a browser is unlocked, after Lock, and after a
// wrong passphrase, the pages show nothing about the database either: no name, no host, no
// port. They say only "Chopmark" (and, in Unlock's footer, the address of the app itself).

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml } from './helpers/chopmark.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `CREATE TABLE things (id integer PRIMARY KEY, v text); INSERT INTO things VALUES (1, 'a');`;

let s: Scenario;
let id = '';

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things'] });
  id = (await s.agent.call('propose', { table: 'public.things', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'b' } }] })).change_id;
});

after(async () => {
  await s?.stop();
});

function assertNoDatabase(html: string, where: string): void {
  const port = String(s.cluster.port);
  assert.ok(!html.includes(`:${port}`), `${where} shows the database's port`);
  assert.ok(!html.includes('127.0.0.1'), `${where} shows the database's host`);
  // The database is named "app"; its label was "app on 127.0.0.1:<port>" (design section 24),
  // and is now the sidebar's name and address (design section 26.1). Unlock's footer, "Local
  // app on localhost:<port>", is the app's own address, not the database's.
  assert.ok(!/<code>app<\/code>|<span class="v">app<\/span>/.test(html) && !/app(?:<\/[a-z]+>)* on (?:<[^>]*>)*127\.0\.0\.1/.test(html), `${where} shows the database's name`);
  // The old check at full strength (fix round 1, audit E21): once Unlock's own footer sentence
  // is taken out, no "app on " is left anywhere on the page.
  const footer = /<span>Local app on localhost:\d+<\/span>/g;
  assert.ok(!html.replace(footer, '').includes('app on '), `${where} shows the database's name`);
  assert.doesNotMatch(html, /class="dbl"|class="ws"|class="ws-/, `${where} has the database line`);
  assert.match(html, /<span class="u-brand">Chopmark<\/span>/, `${where} says Chopmark`);
}

test('the passphrase page shows no database: at /, at a change\'s address, after a wrong passphrase, and after Lock', async () => {
  const fresh = new Browser(s.port);
  const root = await fresh.get('/');
  assertNoDatabase(root.text, 'GET /');
  assertNoDatabase((await fresh.get(`/changes/${id}`)).text, 'GET /changes/<id>');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(root.text)![1]!);
  const wrong = await fresh.post('/unlock', { csrf, next: '/', passphrase: 'not it' });
  assert.equal(wrong.status, 401);
  assertNoDatabase(wrong.text, 'a wrong passphrase');
  // Unlocked, the sidebar names the database; after Lock, nothing again.
  const person = await Browser.unlocked(s.port, PASSPHRASE);
  const inbox = await person.get(person.path('/'));
  assert.match(inbox.text, new RegExp(`<a class="ws" href="${person.prefix}/database" data-name="app">[\\s\\S]*?<span class="ws-n"><span class="v">app</span></span><span class="ws-s">127\\.0\\.0\\.1:${s.cluster.port}</span>`));
  const token = decodeHtml(/name="csrf" value="([^"]*)"/.exec(inbox.text)![1]!);
  assert.equal((await person.post(person.path('/lock'), { csrf: token })).status, 303);
  assertNoDatabase((await person.get('/')).text, 'after Lock');
});

test('an address that is not there is a page in the Unlock shell: a title, a language, one way back, no database and no private path', async () => {
  // Design section 24.13, S10.
  const person = await Browser.unlocked(s.port, PASSPHRASE);
  const answers: [string, { status: number; text: string; headers: Record<string, unknown> }][] = [
    ['locked', await new Browser(s.port).get('/nonexistent')],
    ['unlocked, outside the private path', await person.get('/nonexistent')],
    ['unlocked, inside the private path', await person.get(person.path('/nothing-here'))],
  ];
  const segment = person.prefix.replace(/^\/s\//, '');
  for (const [what, r] of answers) {
    assert.equal(r.status, 404, what);
    assert.match(String(r.headers['content-type']), /^text\/html/, what);
    assert.equal(r.headers['cache-control'], 'no-store', what);
    assert.equal(r.headers['referrer-policy'], 'strict-origin', what);
    assert.match(String(r.headers['content-security-policy']), /^default-src 'none'; style-src 'sha256-/, what);
    assert.match(r.text, /^<!doctype html>\n<html lang="en">/, what);
    assert.match(r.text, /<title>Not found · Chopmark<\/title>/, what);
    assert.match(r.text, /<main id="main" tabindex="-1" class="unlock"><div class="unlock-glow" aria-hidden="true"><\/div><div class="unlock-card"><div class="u-top"><svg [\s\S]*?<\/svg><span class="u-brand">Chopmark<\/span><\/div><h1>Not found<\/h1>/, what);
    assert.match(r.text, /<a class="btn xl" href="\/">Back to Chopmark<\/a>/, what);
    // One way back: the skip link and that link are the page's only links.
    assert.equal((r.text.match(/<a /g) ?? []).length, 2, `${what}: one way back`);
    assertNoDatabase(r.text, `not found, ${what}`);
    assert.ok(!r.text.includes(segment), `${what}: the private path`);
    assert.doesNotMatch(r.text, /class="nav"|\/s\//, what);
  }
  // Any other method still has a plain answer.
  assert.equal((await new Browser(s.port).post('/nonexistent', {})).status, 404);
});
