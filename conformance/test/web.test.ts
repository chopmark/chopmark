// Sections 3 and 6: there is no tool that writes; the agent token cannot approve;
// the page and the MCP endpoint check Host and Origin against an exact
// allow-list; the page uses a per-session anti-forgery token, escapes every
// database value, and rate-limits the passphrase. Identifiers sent by the agent
// never reach SQL.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Browser, rawRequest } from './helpers/chopmark.ts';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE items (id integer PRIMARY KEY, name text, "<b>bold</b>" text);
INSERT INTO items VALUES
 (1, '<script>alert(1)</script>', '"><img src=x onerror=alert(2)>'),
 (2, 'plain', '&amp; already escaped?'),
 (3, 'three', 'x');
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.items'],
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
  const page = await s.browser.open(id);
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
  const page = await s.browser.open(id);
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
  const page = await s.browser.open(id);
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
  // The page has no script at all, and its policy forbids any.
  assert.ok(!/<script/i.test(page.html));
  const response = await s.browser.get(`/changes/${proposal.change_id}`);
  assert.match(String(response.headers['content-security-policy']), /default-src 'none'; style-src 'sha256-[A-Za-z0-9+/=]+'/);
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

test('a wrong passphrase approves nothing, and passphrase attempts are rate-limited', async () => {
  const id = await pending('2');
  for (let i = 0; i < 3; i++) {
    const wrong = await s.browser.decide(id, 'approve', `not the passphrase ${i}`);
    assert.equal(wrong.status, 401);
    assert.match(wrong.text, /That passphrase is not right\. Nothing was approved\./);
  }
  const limited = await s.browser.decide(id, 'approve', PASSPHRASE);
  assert.equal(limited.status, 429);
  assert.match(limited.text, /Too many wrong passphrases/);
  assert.ok(Number(limited.headers['retry-after']) > 0);
  assert.equal(await statusOf(id), 'pending');
});
