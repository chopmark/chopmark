// Design section 26.13: the review app's Setup pages (Database and Agent), the agent's name and
// presence, the ring of its recent calls, and the Inbox's first run. All of it read over HTTP,
// as a browser without the script would, and through MCP requests sent as a client sends them.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Browser, decodeHtml, rawRequest } from './helpers/chopmark.ts';
import { tablesRegionProblems } from './helpers/page-states.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `CREATE TABLE things (id integer PRIMARY KEY, v text);
INSERT INTO things SELECT g, 'v' || g FROM generate_series(1, 5) g;
CREATE TABLE events (at timestamptz, what text);
CREATE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TABLE ledger (id integer PRIMARY KEY, amount integer);
CREATE TRIGGER audit_all BEFORE INSERT OR UPDATE OR DELETE ON ledger FOR EACH ROW EXECUTE FUNCTION audit();
CREATE TABLE notes (id integer PRIMARY KEY, body text, body_len integer GENERATED ALWAYS AS (length(body)) STORED);
INSERT INTO notes VALUES (1, 'x');`;

const EVIL = '<script>alert(1)</script>\u0007agent';

let s: Scenario;
let browser: Browser;

/** The session id serve gave on the last `initialize`: a client sends it back on its later requests. */
let session: string | undefined;

/** One MCP request as a client sends it, with the agent token (or another). */
async function mcp(token: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const text = JSON.stringify(body);
  const r = await rawRequest(
    s.port,
    'POST',
    '/mcp',
    { Host: `localhost:${s.port}`, Authorization: `Bearer ${token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(text)), ...(session === undefined ? {} : { 'Mcp-Session-Id': session }), ...headers },
    text,
  );
  const given = r.headers['mcp-session-id'];
  if (typeof given === 'string') session = given;
  return { status: r.status, json: r.text ? JSON.parse(r.text) : null };
}

let callId = 100;
async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const r = await mcp(s.token, { jsonrpc: '2.0', id: callId++, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(r.status, 200);
  return { isError: Boolean(r.json.result.isError), text: r.json.result.content[0].text };
}

/** The pages a person reaches, each as the server sends it. */
async function everyPage(b: Browser, id: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const path of ['/', '/history', '/database', '/agent', `/changes/${id}`, `/changes/${id}?decide=reject`, `/changes/${id}?decide=approve`, `/changes/${id}?in=history`, '/?pane=list', `/changes/${id}.json`]) {
    const r = await b.get(b.path(path));
    out.push([path, r.text]);
  }
  return out;
}

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.things', 'public.events', 'public.ledger', 'public.notes'] });
  browser = await Browser.unlocked(s.port, PASSPHRASE);
});

after(async () => {
  await s?.stop();
});

test('the Database page without the script: each table, its three action slots, and every reason a table is read only, in serve\'s words', async () => {
  const r = await browser.get(browser.path('/database'));
  assert.equal(r.status, 200);
  const html = r.text;
  assert.match(html, /<title>Database · Chopmark<\/title>/);
  assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
  assert.match(html, /<h1 id="pageH" tabindex="-1">Database<\/h1>/);
  assert.ok(html.includes(`<a class="nav-item" href="${browser.prefix}/database" aria-current="page">`), 'its place in the sidebar, under the session\'s own path');
  assert.match(html, /<span class="chip ok"><svg [^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/svg>Connected<\/span><span>every health check since \d\d:\d\d today has answered<\/span>/);
  assert.match(html, /<div class="fact-l">Writes as<\/div><div class="fact-v"><span class="mono"><span class="name">chopmark_writer<\/span><\/span><\/div>/);
  assert.match(html, /<div class="fact-l">Agent reads as, read only<\/div><div class="fact-v"><span class="mono"><span class="name">chopmark_reader<\/span><\/span><\/div>/);
  assert.match(html, /<div class="fact-l">Round trip<\/div><div class="fact-v plain">(?:under 1 ms|\d+ ms), checked \d\d:\d\d<\/div>/);
  assert.match(html, /<span class="sub">2 of 4 · it can read all 4<\/span>/);
  assert.match(html, /<table class="grid" aria-label="Tables the agent may change"><thead><tr><th scope="col">Table<\/th><th scope="col">Agent may propose<\/th><th scope="col">Limits<\/th><\/tr><\/thead>/);
  assert.doesNotMatch(html, /Rows, about/, 'Chopmark does not read the tables\' sizes for this page');
  const row = (table: string) => new RegExp(`<tr(?: class="ro")? data-table="${table.replace('.', '\\.')}">[\\s\\S]*?<\\/tr>`).exec(html)?.[0] ?? '';
  assert.match(row('public.things'), /<span class="acts"><span class="act update"><b aria-hidden="true">~<\/b>update<\/span><span class="act insert"><b aria-hidden="true">\+<\/b>insert<\/span><span class="act delete"><b aria-hidden="true">−<\/b>delete<\/span><\/span><\/td><td>Up to 500 rows per change \(default\)<\/td>/);
  assert.match(row('public.notes'), /<span class="lim"><span class="mono"><span class="name">body_len<\/span><\/span> cannot change: generated by the database\.<\/span>/);
  // Read only: the chip, and every reason, with the actions it stops.
  assert.match(row('public.events'), /^<tr class="ro" data-table="public\.events"><th scope="row" class="t"><span class="name">public\.<wbr>events<\/span><\/th><td><span class="act ro"><svg [\s\S]*?<\/svg>Read only<\/span><\/td><td class="wrap"><span class="lim">Not supported: it has no primary key\.<\/span><\/td><\/tr>$/);
  // The trigger's name as Chopmark shows names, in the code face (audit C11). One trigger on all
  // three events is one sentence, not three near-copies (design section 26.14, craft S8).
  assert.match(row('public.ledger'), /<td class="wrap"><span class="lim">Not supported: trigger <span class="name">audit_all<\/span> runs on update, insert and delete \(a row trigger\), which this release does not support\.<\/span><\/td>/);
  assert.equal((row('public.ledger').match(/class="lim"/g) ?? []).length, 1);
  // Changeable first, then read only.
  assert.ok(html.indexOf('data-table="public.notes"') < html.indexOf('data-table="public.events"'));
  // How the rules were set, and how to change them: this install's command.
  assert.match(html, /Set when you ran <span class="mono">[^<]*init<\/span>\. This page shows the rules; it does not change them\. To change them, run <span class="mono">[^<]*init --replace<\/span>\./);
  assert.match(html, /<div class="fact-l">Waiting at once<\/div><div class="fact-v plain">Up to 100 changes<\/div>/, 'maxPendingChanges, its default');
  assert.match(html, /<div class="fact-l">Unlocked<\/div><div class="fact-v plain">For 12 hours\. Approving or rejecting asks for the passphrase again<\/div>/);
  // Asked again within 30 seconds, the page is the same: the tables are read once.
  const again = await browser.get(browser.path('/database'));
  assert.equal(again.status, 200);
  assert.equal(/<tbody>[\s\S]*?<\/tbody>/.exec(again.text)![0], /<tbody>[\s\S]*?<\/tbody>/.exec(html)![0]);
});

// Ruling R44 of the owner's decisions (Addendum 10): the MySQL Database page says that MySQL support
// in this release is a preview (mysql/page-states.test.ts, MY-R44-01); the Postgres one never says
// "preview".
test('PG-R44-01 (R44): the Postgres Database page never says "preview"', async () => {
  const r = await browser.get(browser.path('/database'));
  assert.equal(r.status, 200);
  const text = decodeHtml(r.text.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');
  const at = text.search(/\bpreview/i);
  assert.equal(at, -1, `the Postgres Database page says "preview": ${JSON.stringify(text.slice(Math.max(0, at - 120), at + 80))}`);
});

// Ruling R52 of the owner's decisions (Addendum 11, accessibility): the Database page's tables box
// is a named region a keyboard can reach and scroll, as the rows table's wrapper is. R51 (a neutral
// "Preview" chip beside the MySQL server's version) has no Postgres form: PG-R44-01 above holds it
// (the Postgres page never says "preview").
test('PG-R52-03 (R52): the Database page\'s tables box is a named region a keyboard can reach and scroll (role="region", tabindex="0", aria-label "Tables the agent may change, scrolls sideways")', async () => {
  const r = await browser.get(browser.path('/database'));
  assert.equal(r.status, 200);
  assert.deepEqual(tablesRegionProblems(r.text), []);
});

test('the Setup pages are an unlocked session\'s own: locked, another session, and outside paths show nothing about the database or the agent', async () => {
  const leaks = ['public.things', 'ledger', 'chopmark_reader', 'chopmark_writer', 'PostgreSQL', 'chopmark-tests', 'side-agent', 'class="ws"', 'mcpServers', `:${s.cluster.port}`, s.token];
  // The stylesheet names every class; the page is what is outside it.
  const none = (html: string, where: string) => {
    const page = html.replace(/<style>[\s\S]*?<\/style>/, '');
    for (const leak of leaks) assert.ok(!page.includes(leak), `${where} shows ${leak}`);
  };
  for (const page of ['/database', '/agent']) {
    // No cookie: the passphrase page, with nothing else.
    const fresh = await new Browser(s.port).get(browser.path(page));
    assert.equal(fresh.status, 200, page);
    assert.match(fresh.text, /<form class="unlock-card" method="post" action="\/unlock">/);
    assert.match(fresh.text, /<title>Unlock · Chopmark<\/title>/);
    none(fresh.text, `${page} without a session`);
    // Another unlocked session, under this one's private path: the passphrase page.
    const other = await Browser.unlocked(s.port, PASSPHRASE);
    const theirs = await other.get(browser.path(page));
    assert.match(theirs.text, /action="\/unlock"/, `${page} under another session's path`);
    none(theirs.text, `${page} under another session's path`);
    // Outside the private path, nothing is there.
    const outside = await browser.get(page);
    assert.equal(outside.status, 404, page);
    assert.match(outside.text, /<title>Not found · Chopmark<\/title>/);
    none(outside.text, `${page} outside the private path`);
    // GET pages only.
    const post = await browser.post(browser.path(page), { csrf: 'x' });
    assert.equal(post.status, 404, `POST ${page}`);
  }
});

test('the agent\'s name: escaped and shown with tokens on every page, stored on the record, and the ring holds tool, time, table and outcome, never a value or a reason', async () => {
  // A client whose name holds markup and a control character.
  const init = await mcp(s.token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: EVIL, version: '1' } } });
  assert.equal(init.status, 200);
  const proposed = await call('propose', { table: 'public.things', reason: 'REASON-SECRET-77ab', operations: [{ key: { id: '1' }, set: { v: 'VALUE-SECRET-41c9' } }] });
  assert.equal(proposed.isError, false, proposed.text);
  const id: string = JSON.parse(proposed.text).change_id;
  const refused = await call('propose', { table: 'public.TABLE-SECRET', reason: 'REASON-SECRET-refused', operations: [{ key: { id: '1' }, set: { v: 'VALUE-SECRET-refused' } }] });
  assert.equal(refused.isError, true);
  assert.equal((await call('read', { sql: "SELECT 'SQL-SECRET-3' AS x FROM public.things LIMIT 1" })).isError, false);
  assert.equal((await call('status', { change_id: id })).isError, false);
  assert.equal((await call('describe', {})).isError, false);
  // The record keeps the name as the client gave it, outside the digest.
  const record = changeFiles(s.dataDir).find((c) => c.id === id);
  assert.equal(record.agentName, EVIL);
  // Escaped, with the control character as its token, wherever it is shown.
  const escaped = '&lt;script&gt;alert(1)&lt;/script&gt;<span class="tok" data-u="U+0007" title="a character that does not show"><span class="vh">\u0007</span></span>agent';
  const change = await browser.get(browser.path(`/changes/${id}?decide=reject`));
  // Chopmark's own word first, then the name (design section 26.14, C2).
  assert.ok(change.text.includes(` ago by agent <span class="mono an">${escaped}</span></span>`) || change.text.includes(`Proposed just now by agent <span class="mono an">${escaped}</span></span>`), 'the meta line');
  assert.ok(change.text.includes(`<div class="r-by">Reason from agent <span class="mono an">${escaped}</span></div>`), 'the reason');
  assert.ok(change.text.includes(`<b>Agent</b> <span class="mono an">${escaped}</span> proposed this change`), 'the Timeline');
  assert.ok(change.text.includes(`<p id="rejNote">Agent <span class="mono an">${escaped}</span> sees this the next time it checks the change.`), 'the reject form');
  assert.ok(change.text.includes(`<span class="sa-n">${escaped}</span><span class="sa-s">Connected</span>`), 'the sidebar');
  const agent = await browser.get(browser.path('/agent'));
  assert.equal(agent.status, 200);
  assert.match(agent.text, /<title>Agent · Chopmark<\/title>/);
  assert.ok(agent.text.includes(`<div class="p-title"><h2>${escaped}</h2></div>`), 'the Agent page');
  for (const html of [change.text, agent.text]) {
    assert.ok(!html.includes('<script>alert'), 'never raw');
    assert.ok(!html.replaceAll('<span class="vh">\u0007</span>', '').includes('\u0007'), 'the control character only inside its token');
  }
  assert.match(agent.text, new RegExp(`<span class="chip ok"><svg [\\s\\S]*?<\\/svg>Connected<\\/span><span>over MCP at <span class="mono">localhost:${s.port}/mcp<\\/span><\\/span>`));
  // The ring: tool, time, what it touched, and the outcome.
  const feed = /<div class="feed" role="list" aria-labelledby="calH">([\s\S]*?)<\/div><\/section>/.exec(agent.text)![1]!;
  const rows = [...feed.matchAll(/<div class="feed-row" role="listitem" data-outcome="(ok|refused)"><span class="t">(\d\d:\d\d:\d\d)<\/span><span class="tool">([a-z_]+)<\/span><span class="x">([\s\S]*?)<\/span><\/div>/g)].map((m) => [m[1], m[3], m[4]]);
  assert.deepEqual(rows.slice(0, 5), [
    ['ok', 'describe', '4 tables'],
    ['ok', 'status', `<a class="link mono" href="${browser.prefix}/changes/${id}">${id.slice(0, 8)}</a> → pending`],
    ['ok', 'read', '1 row'],
    // A refused call keeps none of the agent's words; the line says why in Chopmark's own short
    // words from a fixed list (design section 26.14, walk-through F13; rulings U8 and X6 of the page states).
    ['refused', 'propose', '<span class="ref">Refused</span> <span class="dim">· the table was not given to Chopmark</span>'],
    ['ok', 'propose', `<span class="name">public.things</span> · 1 row → <a class="link mono" href="${browser.prefix}/changes/${id}">${id.slice(0, 8)}</a>`],
  ]);
  // Ruling X6: serve made this refusal itself, so the row never says "the agent's answer said why".
  assert.ok(!rows[3]![2]!.includes('the agent’s answer said why'), 'the refused propose gives its own short reason');
  // Never a value, a reason, SQL, or the text of a refused call.
  assert.ok(!agent.text.includes('SECRET'), 'the Agent page holds no value, reason or SQL');
  // The tools the agent has, counted since serve started.
  assert.match(agent.text, /<tr><th scope="row" class="t"><span class="mono">propose<\/span><\/th><td class="wrap">Proposes one change for you to review, with a reason\.<\/td><td class="r" data-l="Calls">\d+<\/td><td class="r" data-l="Last used">just now<\/td><\/tr>/);
  // How to connect: this install's address; the token is never there.
  assert.ok(agent.text.includes(`&quot;url&quot;: <span class="str">&quot;http://localhost:${s.port}/mcp&quot;</span>,`));
  assert.ok(agent.text.includes('&quot;Authorization&quot;: &quot;Bearer &lt;token&gt;&quot;'));
  // Design section 26.14: the agent is heard from, so nothing is broken and the steps are folded
  // under "Connect another client" (a native details element, closed); and the page says the
  // name is the client's own word for itself, the last one's when several share the token.
  assert.match(agent.text, /<section class="connect" aria-labelledby="conH"><details class="tech steps-more"><summary><svg [^>]*>[\s\S]*?<\/svg><span id="conH">Connect another client<\/span><\/summary><div class="tech-body steps"><div class="step"><div><h3>Already ran init\?<\/h3>/);
  assert.doesNotMatch(agent.text, /<details class="tech steps-more" open|<div class="panel steps">|Chopmark is not hearing from an agent/);
  assert.ok(agent.text.includes('The name is the one the agent’s MCP client reported about itself; with several clients on one token, it is the name the last of them reported.'));
  for (const [path, html] of await everyPage(browser, id)) assert.ok(!html.includes(s.token), `${path} holds the agent token`);
  // Fix round 1 (audit E12): the name is never raw on any page a person reaches, nor in the
  // toast and the banner after a rejection; checked on two pages only before.
  const second = await call('propose', { table: 'public.things', reason: 'Another.', operations: [{ key: { id: '3' }, set: { v: 'three' } }] });
  assert.equal(second.isError, false, second.text);
  const secondId: string = JSON.parse(second.text).change_id;
  assert.equal((await browser.decide(id, 'reject', PASSPHRASE, { message: 'Not this.' })).status, 303);
  const right = await browser.get(browser.path(`/changes/${id}`));
  assert.ok(right.text.includes(`Agent <span class="mono an">${escaped}</span> sees your message the next time it checks the change.`), 'the toast after the rejection');
  assert.ok(right.text.includes(`<p class="b-sm">Agent <span class="mono an">${escaped}</span> sees this the next time it checks the change.</p>`), 'the rejected banner');
  const pages: [string, string][] = [['the page right after the rejection', right.text], ...(await everyPage(browser, id)), ...(await everyPage(browser, secondId))];
  for (const [path, html] of pages) {
    assert.ok(!html.includes('<script>alert'), `${path}: never raw`);
    assert.ok(!html.replaceAll('<span class="vh">\u0007</span>', '').includes('\u0007'), `${path}: the control character only inside its token`);
  }
  assert.equal(pages.filter(([, html]) => html.includes(escaped)).length >= 10, true, 'the name is shown on the pages checked');
  // At most 40 characters of a name are shown, with a mark a screen reader says (audit M8).
  const long = 'abcdefghij'.repeat(5);
  const named = await mcp(s.token, { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: long, version: '1' } } });
  assert.equal(named.status, 200);
  const third = await call('propose', { table: 'public.things', reason: 'Long name.', operations: [{ key: { id: '4' }, set: { v: 'four' } }] });
  const thirdId: string = JSON.parse(third.text).change_id;
  assert.equal(changeFiles(s.dataDir).find((c) => c.id === thirdId).agentName, long, 'the record keeps the whole name');
  const cut = `<span class="mono an">${long.slice(0, 40)}<span class="ell" aria-hidden="true">…</span><span class="vh">, cut</span></span>`;
  const shown = (await browser.open(thirdId)).html;
  assert.ok(shown.includes(`by agent ${cut}`) && shown.includes(`<div class="r-by">Reason from agent ${cut}</div>`), 'cut at 40, in the meta line and the reason');
  assert.ok(!shown.includes(long.slice(0, 41)), 'no more than 40 characters');
  for (const x of [secondId, thirdId]) assert.equal((await browser.decide(x, 'reject', PASSPHRASE)).status, 303);
});

test('a client of the 2026 revision gives its name in each request, and that request\'s change carries it', async () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'modern-client', version: '1' } };
  const r = await mcp(
    s.token,
    { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'propose', arguments: { table: 'public.things', reason: 'Set 2.', operations: [{ key: { id: '2' }, set: { v: 'two' } }] }, _meta: meta } },
    { 'MCP-Protocol-Version': '2026-07-28', 'Mcp-Method': 'tools/call', 'Mcp-Name': 'propose' },
  );
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const id = JSON.parse(r.json.result.content[0].text).change_id;
  assert.equal(changeFiles(s.dataDir).find((c) => c.id === id).agentName, 'modern-client');
  const page = await browser.open(id);
  assert.match(page.html, /Proposed [^<]+ by agent <span class="mono an">modern-client<\/span><\/span>/);
});

test('first run: with no change and no agent heard since serve started, the Inbox says how to connect one, with this install\'s commands', async () => {
  const fresh = await startScenario({ schema: 'CREATE TABLE things (id integer PRIMARY KEY, v text);', tables: ['public.things'], noAgent: true, serveEnv: { CHOPMARK_INVOKED_AS: 'npx chopmark' } });
  try {
    const b = fresh.browser;
    const inbox = await b.get(b.path('/'));
    assert.equal(inbox.status, 200);
    assert.match(inbox.text, /<title>Inbox, getting started · Chopmark<\/title>/);
    assert.match(inbox.text, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">nothing yet<\/span>/);
    assert.match(inbox.text, /<p class="list-empty">No changes yet\.<\/p>/);
    assert.match(inbox.text, /<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-first-run="true">/);
    assert.match(inbox.text, /No agent connected<\/span><span><span class="mono"><span class="v">app<\/span><\/span> is connected<\/span>/);
    assert.match(inbox.text, /<h2 id="dTitle" tabindex="-1">Connect an agent to start<\/h2>/);
    // The real command, as the person runs the program, for this install's tables and port.
    assert.ok(inbox.text.includes(`<pre tabindex="0" aria-label="Command">npx chopmark init --tables public.things --port ${fresh.port} --client claude --replace</pre>`), /aria-label="Command">[^<]*/.exec(inbox.text)?.[0]);
    assert.ok(inbox.text.includes(`data-copy="npx chopmark init --tables public.things --port ${fresh.port} --client claude --replace"`));
    assert.ok(inbox.text.includes(`<span class="str">&quot;http://localhost:${fresh.port}/mcp&quot;</span>`));
    // Design section 26.14: the common case first, the other client second, and init --replace
    // under its own heading with what it replaces; open, since no agent has been heard.
    // Under the page's h2, the steps' headings are h3 (accessibility review, at risk 9); on a
    // phone they show in the Inbox, under the list (design section 26.14, walk-through B2).
    assert.match(inbox.text, /<div class="split first-run" id="split">/);
    assert.match(inbox.text, /<div class="panel steps"><div class="step"><div><h3>Already ran init\?<\/h3><p>Start your agent in this project; it reads <span class="mono">\.mcp\.json<\/span>\./);
    assert.equal((inbox.text.match(/<div class="step">/g) ?? []).length, 2);
    assert.match(inbox.text, /<div class="redo"><h3>Lost the token, or setting up again\?<\/h3><p>Run init again with <span class="mono">--replace<\/span>\. It replaces the agent token, both roles’ passwords and grants, and the passphrase, [^<]*<span class="mono">\.mcp\.json<\/span>, and saves Chopmark’s configuration again\. Stop serve while it runs: init does not start while serve uses the data directory\. [^<]*<\/p><div class="code"><pre tabindex="0" aria-label="Command">npx chopmark init --tables /);
    assert.doesNotMatch(inbox.text, /init asks which tables/, 'the tables are named');
    assert.match(inbox.text, /<span class="sa-n">No agent yet<\/span><span class="sa-s">Not connected<\/span>/);
    assert.match(inbox.text, /<span class="dot sm off" aria-hidden="true">/);
    assert.doesNotMatch(inbox.text, />Connected</, 'never Connected before a request');
    assert.ok(!inbox.text.includes(fresh.token));
    // The live Inbox's list alone says it is the first run too, so the script knows when it ends.
    assert.match((await b.get(b.path('/?pane=list'))).text, /data-first-run="true"/);
    const agent = await b.get(b.path('/agent'));
    assert.match(agent.text, /<h2 class="plain">No agent yet<\/h2>/);
    assert.match(agent.text, /Not connected<\/span><span>no agent has connected since Chopmark started at \d\d:\d\d today<\/span>/);
    assert.match(agent.text, /<h3 id="calH">Recent calls<\/h3><span class="sub">none yet<\/span><\/div><p class="cfg">Calls show up here once an agent connects\.<\/p>/);
    assert.ok(agent.text.includes('<h3 id="conH">Connect an agent</h3></div><div class="panel steps"><div class="step">'), 'the steps open before any agent is heard');
    assert.doesNotMatch(agent.text, /<details class="tech steps-more">/, 'not folded');
    const database = await b.get(b.path('/database'));
    assert.match(database.text, /Set when you ran <span class="mono">npx chopmark init<\/span>\.[\s\S]*?run <span class="mono">npx chopmark init --replace<\/span>\./);
    // A request with a wrong token is not the agent.
    const wrong = await rawRequest(fresh.port, 'POST', '/mcp', { Host: `localhost:${fresh.port}`, Authorization: 'Bearer wrong', Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' }, '{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
    assert.equal(wrong.status, 401);
    assert.match((await b.get(b.path('/'))).text, /data-first-run="true"/);
    // The first request with the token ends the first run: the agent is connected, unnamed.
    const body = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}';
    const list = await rawRequest(fresh.port, 'POST', '/mcp', { Host: `localhost:${fresh.port}`, Authorization: `Bearer ${fresh.token}`, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'Content-Length': String(body.length) }, body);
    assert.equal(list.status, 200);
    const after = await b.get(b.path('/'));
    assert.match(after.text, /<title>Inbox, nothing waiting · Chopmark<\/title>/);
    assert.doesNotMatch(after.text, /data-first-run/);
    assert.match(after.text, /<span class="sa-n">The agent<\/span><span class="sa-s">Connected<\/span>/);
    const heard = (await b.get(b.path('/agent'))).text;
    assert.match(heard, /Connected<\/span><span>over MCP at <span class="mono">localhost:\d+\/mcp<\/span>/);
    // Heard from: the steps fold under "Connect another client"; an unnamed client gets no
    // sentence about its name.
    assert.match(heard, /<details class="tech steps-more"><summary><svg [^>]*>[\s\S]*?<\/svg><span id="conH">Connect another client<\/span><\/summary>/);
    assert.doesNotMatch(heard, /<div class="panel steps">|The name is the one/);
  } finally {
    await fresh.stop();
  }
});

test('a table whose name could act on a terminal is left out of the command to copy, and init asks for the tables (audit D1)', async () => {
  // ESC [201~ ends a bracketed paste; U+202E turns the text right to left; a carriage return
  // ends the line (inside the name: --tables trims each name's ends). The name is chosen at
  // init, as the auditor's was.
  const evil = 'x\u001b[201~y\r\u202ez';
  const fresh = await startScenario({
    schema: `CREATE TABLE things (id integer PRIMARY KEY, v text); CREATE TABLE "${evil}" (id integer PRIMARY KEY, v text);`,
    tables: ['public.things', `public.${evil}`],
    noAgent: true,
    serveEnv: { CHOPMARK_INVOKED_AS: 'npx chopmark' },
  });
  try {
    const b = fresh.browser;
    const command = `npx chopmark init --port ${fresh.port} --client claude --replace`;
    const sentence = '<p>Because a table’s name holds a character this command cannot carry, it does not name the tables: init asks which tables to give Chopmark.</p>';
    for (const path of ['/', '/agent']) {
      const page = (await b.get(b.path(path))).text;
      assert.ok(page.includes(`<pre tabindex="0" aria-label="Command">${command}</pre>`), `${path}: ${/aria-label="Command">[^<]*/.exec(page)?.[0]}`);
      assert.ok(page.includes(`data-copy="${command}"`), `${path}: the copy text is the command shown`);
      assert.ok(page.includes(sentence), `${path}: the page says init asks`);
      for (const raw of ['\u001b', '\u202e', '\r']) assert.ok(!page.includes(raw), `${path} holds ${JSON.stringify(raw)} raw`);
      assert.ok(!page.includes('&#13;'), `${path}: a carriage return the browser would turn back into one`);
    }
  } finally {
    await fresh.stop();
  }
});
