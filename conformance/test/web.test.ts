// Sections 3 and 6: there is no tool that writes; the agent token cannot approve;
// the page and the MCP endpoint check Host and Origin against an exact
// allow-list; the page uses a per-session anti-forgery token, escapes every
// database value, and rate-limits the passphrase. Identifiers sent by the agent
// never reach SQL.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Browser, rawRequest } from './helpers/chopmark.ts';
import { PASSPHRASE, changeFiles, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE items (id integer PRIMARY KEY, name text, "<b>bold</b>" text);
INSERT INTO items VALUES
 (1, '<script>alert(1)</script>', '"><img src=x onerror=alert(2)>'),
 (2, 'plain', '&amp; already escaped?'),
 (3, 'three', 'x');
CREATE TABLE tq (k text PRIMARY KEY, v text);
INSERT INTO tq VALUES ('a"b', 'x' || chr(8203)), ('r1', 'x'), ('r2', 'x'), ('r3', 'x'), ('r4', 'x');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.items', 'public.tq'],
    logStatements: true,
    serveEnv: { CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '3' },
  });
});

after(async () => {
  await s?.stop();
});

async function pending(row: string): Promise<string> {
  const p = await s.agent.call('propose', { table: 'public.items', reason: 'A change to try to approve.', operations: [{ key: { id: row }, set: { name: `changed ${Date.now()}` } }] });
  return p.change_id;
}

async function statusOf(id: string): Promise<string> {
  return (await s.agent.call('status', { change_id: id })).status;
}

test('no tool writes: the agent has exactly describe, read, propose, status and propose_undo', async () => {
  const tools = await s.agent.client.listTools();
  assert.deepEqual(tools.tools.map((t) => t.name).sort(), ['describe', 'propose', 'propose_undo', 'read', 'status']);
});

test('read cannot write: updates, a second statement, and data-modifying WITH are refused, and nothing changes', async () => {
  const before = await rowsAsText(s.db, 'items');
  assert.match(await s.agent.refusal('read', { sql: "UPDATE items SET name = 'x'" }), /The database refused the query: syntax error/);
  assert.match(await s.agent.refusal('read', { sql: "SELECT 1; UPDATE items SET name = 'x'" }), /cannot insert multiple commands into a prepared statement/);
  assert.match(await s.agent.refusal('read', { sql: "WITH x AS (UPDATE public.items SET name = 'x' RETURNING 1) SELECT * FROM x" }), /data-modifying statements in WITH/);
  assert.match(await s.agent.refusal('read', { sql: 'SELECT * FROM chopmark.applied' }), /permission denied/);
  assert.deepEqual(await rowsAsText(s.db, 'items'), before);
});

test('the agent token cannot call the approval endpoints', async () => {
  const id = await pending('3');
  // Even with a real page session and anti-forgery token, a request carrying the agent token is refused.
  // The approve mode of the decision bar holds the form, with the digest (design section 26.7).
  const page = await s.browser.open(id, '?decide=approve');
  const withToken = await s.browser.post(`/changes/${id}/approve`, { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }, { Authorization: `Bearer ${s.token}` });
  assert.equal(withToken.status, 403);
  assert.match(withToken.text, /The agent token cannot approve or reject changes/);
  const tokenOnly = await rawRequest(s.port, 'POST', `/changes/${id}/approve`, {
    Host: `localhost:${s.port}`,
    Origin: `http://localhost:${s.port}`,
    Authorization: `Bearer ${s.token}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  }, `digest=${page.digest}&passphrase=${encodeURIComponent(PASSPHRASE)}`);
  assert.equal(tokenOnly.status, 403);
  const reject = await s.browser.post(`/changes/${id}/reject`, { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }, { Authorization: `Bearer ${s.token}` });
  assert.equal(reject.status, 403);
  assert.equal(await statusOf(id), 'pending');
});

test('the MCP endpoint refuses a missing or wrong bearer token', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { Host: `localhost:${s.port}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  assert.equal((await rawRequest(s.port, 'POST', '/mcp', headers, body)).status, 401);
  assert.equal((await rawRequest(s.port, 'POST', '/mcp', { ...headers, Authorization: 'Bearer wrong-token' }, body)).status, 401);
});

test('a request with a wrong Host is refused (page and MCP), which also blocks DNS rebinding', async () => {
  for (const host of ['evil.example', `evil.example:${s.port}`, `localhost:${s.port + 1}`, `127.0.0.2:${s.port}`]) {
    assert.equal((await rawRequest(s.port, 'GET', '/', { Host: host })).status, 403, `GET / with Host ${host}`);
    const mcp = await rawRequest(s.port, 'POST', '/mcp', { Host: host, Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, '{}');
    assert.equal(mcp.status, 403, `MCP with Host ${host}`);
  }
  for (const host of [`localhost:${s.port}`, `127.0.0.1:${s.port}`]) {
    assert.equal((await rawRequest(s.port, 'GET', '/', { Host: host })).status, 200, `GET / with Host ${host}`);
  }
});

test('a request with a wrong Origin is refused (page view, approval, MCP); an approval without Origin is refused', async () => {
  const id = await pending('3');
  const evil = { Origin: 'http://evil.example' };
  assert.equal((await s.browser.get(`/changes/${id}`, evil)).status, 403);
  assert.equal((await s.browser.get(`/changes/${id}.json`, evil)).status, 403);
  const page = await s.browser.open(id, '?decide=approve');
  const form = { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE };
  assert.equal((await s.browser.post(`/changes/${id}/approve`, form, evil)).status, 403);
  assert.equal((await s.browser.post(`/changes/${id}/approve`, form, { Origin: 'null' })).status, 403);
  assert.equal((await s.browser.post(`/changes/${id}/approve`, form, { Origin: `http://localhost:${s.port + 1}` })).status, 403);
  // No Origin at all.
  const noOrigin = await rawRequest(
    s.port,
    'POST',
    `/changes/${id}/approve`,
    { Host: `localhost:${s.port}`, Cookie: (await cookieOf(s.browser, id)).cookie, 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams(form).toString(),
  );
  assert.equal(noOrigin.status, 403);
  const mcp = await rawRequest(s.port, 'POST', '/mcp', { Host: `localhost:${s.port}`, Origin: 'http://evil.example', Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/json' }, '{}');
  assert.equal(mcp.status, 403);
  assert.equal(await statusOf(id), 'pending');
});

async function cookieOf(browser: Browser, id: string): Promise<{ cookie: string; csrf: string; digest: string }> {
  const response = await rawRequest(browser.port, 'GET', `/changes/${id}`, { Host: browser.host });
  const set = response.headers['set-cookie'];
  const cookie = (Array.isArray(set) ? set[0]! : set!).split(';')[0]!;
  const csrf = /name="csrf" value="([^"]*)"/.exec(response.text)![1]!;
  // A fresh session sees the passphrase page, which has no digest (design section 14).
  const digest = /name="digest" value="([^"]*)"/.exec(response.text)?.[1] ?? '';
  return { cookie, csrf, digest };
}

test('a missing or wrong anti-forgery token is refused, and so is a token from another session', async () => {
  const id = await pending('3');
  const page = await s.browser.open(id, '?decide=approve');
  const missing = await s.browser.post(`/changes/${id}/approve`, { digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(missing.status, 403);
  assert.match(missing.text, /anti-forgery token is missing or wrong/);
  assert.equal((await s.browser.post(`/changes/${id}/approve`, { csrf: 'wrong', digest: page.digest, passphrase: PASSPHRASE })).status, 403);
  const other = await cookieOf(new Browser(s.port), id);
  assert.equal((await s.browser.post(`/changes/${id}/approve`, { csrf: other.csrf, digest: page.digest, passphrase: PASSPHRASE })).status, 403);
  // A valid token without its session cookie.
  const noCookie = await rawRequest(
    s.port,
    'POST',
    `/changes/${id}/approve`,
    { Host: `localhost:${s.port}`, Origin: `http://localhost:${s.port}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    new URLSearchParams({ csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }).toString(),
  );
  assert.equal(noCookie.status, 403);
  assert.equal(await statusOf(id), 'pending');
});

test('a database value containing HTML is escaped on the page, as are column names and the reason', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.items',
    reason: 'Close the tag </p><script>reason()</script>',
    operations: [{ key: { id: '1' }, set: { '<b>bold</b>': '<iframe src="https://example.com"></iframe>' } }],
  });
  const page = await s.browser.open(proposal.change_id);
  for (const raw of ['<script>alert(1)</script>', '<img src=x', '<iframe', '<script>reason()', '<b>bold</b>']) {
    assert.ok(!page.html.includes(raw), `the page contains raw ${raw}`);
  }
  assert.ok(page.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(page.html.includes('&quot;&gt;&lt;img src=x onerror=alert(2)&gt;'));
  assert.ok(page.html.includes('&lt;iframe src=&quot;https://example.com&quot;&gt;&lt;/iframe&gt;'));
  assert.ok(page.html.includes('&lt;/p&gt;&lt;script&gt;reason()&lt;/script&gt;'));
  assert.ok(page.html.includes('data-col="&lt;b&gt;bold&lt;/b&gt;"'));
  // The page has one script, the app's own file from this origin, and nothing inline; its
  // policy allows only that file, by its path on this address (design section 26.9).
  assert.equal((page.html.match(/<script\b/gi) ?? []).length, 1);
  const script = /<script src="(\/app-[0-9a-f]{12}\.js)" integrity="sha256-[A-Za-z0-9+/]{43}=" defer><\/script>/.exec(page.html)?.[1];
  assert.ok(script, 'the one script, from this origin');
  const response = await s.browser.get(`/changes/${proposal.change_id}`);
  const policy = String(response.headers['content-security-policy']);
  assert.match(policy, /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'; script-src (\S+); connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'$/);
  assert.equal(/script-src (\S+);/.exec(policy)![1], `http://localhost:${s.port}${script}`);
  assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval|\*/);
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  const fresh = await new Browser(s.port).get(`/changes/${proposal.change_id}`);
  assert.match(String(fresh.headers['set-cookie']), new RegExp(`^chopmark_session_${s.port}=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=/$`));
  // And an escaped-looking value is shown as its own text.
  const second = await s.agent.call('propose', { table: 'public.items', reason: 'Plain.', operations: [{ key: { id: '2' }, set: { name: 'p' } }] });
  const page2 = await s.browser.open(second.change_id);
  assert.ok(page2.html.includes('&amp;amp; already escaped?'));
});

test('an identifier-shaped attack in a table or column name sent by the agent is rejected and never reaches SQL', async () => {
  const marker = 'zz_attack_marker';
  const attempts: [Record<string, unknown>, RegExp][] = [
    [{ table: `public.items"; DROP TABLE items; -- ${marker}`, operations: [{ key: { id: '1' }, set: { name: 'x' } }] }, /was not given to Chopmark/],
    [{ table: `items; DROP TABLE items ${marker}`, operations: [{ key: { id: '1' }, set: { name: 'x' } }] }, /was not given to Chopmark/],
    [{ table: 'public.items', operations: [{ key: { id: '1' }, set: { [`name" = 'x'; DROP TABLE items; -- ${marker}`]: 'x' } }] }, /has no column/],
    [{ table: 'public.items', operations: [{ key: { [`id" OR 1=1 -- ${marker}`]: '1' }, set: { name: 'x' } }] }, /is not a primary key column/],
    [{ table: 'public.items', operations: [{ key: { id: '1' }, set: { [`"${marker}"`]: 'x' } }] }, /has no column/],
  ];
  for (const [args, reason] of attempts) {
    assert.match(await s.agent.refusal('propose', { reason: 'Attack.', ...args }), reason);
  }
  assert.equal((await rowsAsText(s.db, 'items')).length, 3, 'the table is still there');
  const log = readFileSync(s.cluster.logFile, 'utf8');
  assert.match(log, /statement: /, 'the server log records statements');
  assert.ok(!log.includes(marker), 'no attack text reached the database');
});

test('a value sent by the agent is a parameter, never SQL text', async () => {
  const proposal = await s.agent.call('propose', {
    table: 'public.items',
    reason: 'Quote marks are only data.',
    operations: [{ key: { id: '3' }, set: { name: "'); DROP TABLE items; --" } }],
  });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  assert.equal((await rowsAsText(s.db, 'items'))[2]!.name, "'); DROP TABLE items; --");
});

test('a decision whose digest is not the change\'s is refused, approve and reject: another change\'s, an empty one and a made-up one (fix round 1, audit E4)', async () => {
  // The digest ties a decision to the version of the change the page showed (design section 14).
  const a = await pending('3');
  const b = await pending('2');
  const pageB = await s.browser.open(b, '?decide=approve');
  assert.match(pageB.digest, /^[0-9a-f]{64}$/, 'the page carries a digest');
  const rows = await rowsAsText(s.db, 'items');
  for (const action of ['approve', 'reject'] as const) {
    for (const digest of [pageB.digest, '', 'x'.repeat(64), pageB.digest.toUpperCase()]) {
      const form: Record<string, string> = { csrf: pageB.csrf, digest, passphrase: PASSPHRASE };
      if (action === 'reject') form.message = 'Not this one.';
      const r = await s.browser.post(s.browser.path(`/changes/${a}/${action}`), form);
      assert.equal(r.status, 409, `${action} with ${JSON.stringify(digest)}`);
      assert.match(r.text, /This page showed a different version of the change\. Reload it and review again\./, `${action} with ${JSON.stringify(digest)}`);
      assert.doesNotMatch(r.text, /<h3 id="rcH">|data-fresh/, 'nothing was decided');
    }
  }
  assert.equal(await statusOf(a), 'pending');
  assert.equal(await statusOf(b), 'pending');
  assert.deepEqual(await rowsAsText(s.db, 'items'), rows, 'no row changed');
  assert.ok(!changeFiles(s.dataDir).find((c) => c.id === a).authorisation, 'no approval was recorded');
  // With its own digest the same form goes through: the refusals were the digest's.
  for (const id of [a, b]) {
    const page = await s.browser.open(id, '?decide=reject');
    assert.equal((await s.browser.post(s.browser.path(`/changes/${id}/reject`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE })).status, 303);
  }
});

test('a form with the session, its token, its private path and the passphrase but no Origin is refused: approve, reject, dismiss and lock (fix round 1, audit E5)', async () => {
  const id = await pending('3');
  const page = await s.browser.open(id, '?decide=approve');
  const post = (path: string, form: Record<string, string>) =>
    rawRequest(s.port, 'POST', s.browser.path(path), { Host: `localhost:${s.port}`, Cookie: s.browser.cookie(), 'Content-Type': 'application/x-www-form-urlencoded' }, new URLSearchParams(form).toString());
  for (const [path, form] of [
    [`/changes/${id}/approve`, { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }],
    [`/changes/${id}/reject`, { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE }],
    [`/changes/${id}/dismiss`, { csrf: page.csrf }],
    ['/lock', { csrf: page.csrf }],
  ] as const) {
    const r = await post(path, form);
    assert.equal(r.status, 403, path);
    assert.match(r.text, /This form must be sent from the review page \(Origin missing or not allowed\)\./, path);
  }
  assert.equal(await statusOf(id), 'pending');
  assert.match((await s.browser.get(s.browser.path('/'))).text, /class="app"/, 'the session is still unlocked: Lock did nothing');
  // With Origin, the same form goes through: the refusals were the missing Origin's.
  const sent = await s.browser.post(s.browser.path(`/changes/${id}/reject`), { csrf: page.csrf, digest: page.digest, passphrase: PASSPHRASE });
  assert.equal(sent.status, 303);
});

test('hostile values in the newer places are escaped and tokened: the flagged values, the same-change line, the stale line, the message for the agent and its Copy (fix round 1, audit M11)', async () => {
  const raw = ['<i>x</i>', '<u>same</u>', '<s>now</s>', 'a"b'];
  const page = async (id: string) => (await s.browser.open(id)).html;
  // A flagged value holding markup and a character that does not show: the panel and the cell.
  const flagged = (await s.agent.call('propose', { table: 'public.tq', reason: 'Flagged.', operations: [{ key: { k: 'r1' }, set: { v: '<i>x</i>\u200b' } }] })).change_id;
  const one = await page(flagged);
  const panel = /<section class="flags" aria-labelledby="flH">[\s\S]*?<\/section>/.exec(one)?.[0];
  assert.ok(panel, 'the flagged values');
  assert.match(panel, /<span class="note flag" data-unseen="U\+200B">/);
  assert.match(one, /<code data-text="" class="a">&lt;i&gt;x&lt;\/i&gt;<span class="tok" data-u="U\+200B"/);
  // Two rows making the same change to a value with markup: the one line that says so.
  const same = (await s.agent.call('propose', { table: 'public.tq', reason: 'Same.', operations: ['r2', 'r3'].map((k) => ({ key: { k }, set: { v: '<u>same</u>' } })) })).change_id;
  const two = await page(same);
  const line = /<div class="same">[\s\S]*?<\/div><\/div>/.exec(two)?.[0];
  assert.ok(line, 'the same-change line');
  assert.ok(line.includes('<span class="ins"><code>&lt;u&gt;same&lt;/u&gt;</code></span>'), line);
  // A row changed behind the change's back to markup and a direction-changing character: the
  // line under its cell.
  const stale = (await s.agent.call('propose', { table: 'public.tq', reason: 'Stale.', operations: [{ key: { k: 'r4' }, set: { v: 'new' } }] })).change_id;
  await s.db.query("UPDATE tq SET v = '<s>now</s>' || chr(8238) WHERE k = 'r4'");
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  const three = await page(stale);
  assert.match(three, /<span class="vh">v changed since: <\/span>Now <code>&lt;s&gt;now&lt;\/s&gt;<span class="tok" data-u="U\+202E"/);
  // A delete whose key holds a quote, gone before it was approved: the row's key and the
  // message for the agent, shown and copied.
  const del = (await s.agent.call('propose', { table: 'public.tq', reason: 'Remove the quoted one.', operations: [{ delete: { k: 'a"b' } }] })).change_id;
  const pending = await page(del);
  assert.match(pending, /<code data-text="">a&quot;b<\/code>/, 'the key in its row');
  // Its value holds a character that does not show: the flagged values name the row by its key.
  assert.match(pending, /<div class="flag-row" data-flag="unseen"><span class="f-where">[^]*?a&quot;b[^]*?<\/span><span class="f-what">/, 'the key where the flag is');
  await s.db.query(`DELETE FROM tq WHERE k = 'a"b'`);
  assert.equal((await s.browser.decide(del, 'approve', PASSPHRASE)).status, 303);
  const four = await page(del);
  const tell = `Change ${del} was not applied. After you proposed it, row k a&quot;b was deleted or its key changed. Nothing was written. Read the current rows of public.tq and propose again.`;
  assert.ok(four.includes(`<span id="tell">${tell}</span>`), 'the message for the agent');
  assert.ok(four.includes(`data-copy="${tell}"`), 'its Copy');
  for (const [what, html] of [['flagged', one], ['same', two], ['stale', three], ['delete', pending], ['gone', four]] as const) {
    for (const r of raw) assert.ok(!html.includes(r), `${what}: raw ${r}`);
  }
  for (const id of [flagged, same]) await s.browser.decide(id, 'reject', PASSPHRASE);
});

test('a wrong passphrase approves nothing, and passphrase attempts are rate-limited', async () => {
  const id = await pending('2');
  // Three tries in the window (CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES); each wrong one says how
  // many are left, the last the wait (design section 26.3), and approves nothing.
  for (const [i, said] of ['Wrong passphrase\\. 2 tries left\\.', 'Wrong passphrase\\. 1 try left\\.', 'Too many tries\\. Wait (?:\\d+ s|\\d+ min|\\d+ min \\d+ s)\\.'].entries()) {
    const wrong = await s.browser.decide(id, 'approve', `not the passphrase ${i}`);
    assert.equal(wrong.status, 401);
    assert.match(wrong.text, new RegExp(`<span class="one perr" id="decide-err" tabindex="-1"(?: data-wait="\\d+")?>${said}</span>`));
    assert.equal(await statusOf(id), 'pending', 'nothing was approved');
  }
  const limited = await s.browser.decide(id, 'approve', PASSPHRASE);
  assert.equal(limited.status, 429);
  assert.match(limited.text, /<span class="one perr" id="decide-err" tabindex="-1" data-wait="\d+">Too many tries\. Wait (?:\d+ s|\d+ min|\d+ min \d+ s)\.<\/span>/);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(await statusOf(id), 'pending');
});
