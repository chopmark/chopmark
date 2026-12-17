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

/**
 * The words a page itself writes (design section 24.13, M6): its body without the values it
 * shows (code elements, the agent's reason and the person's message in `.v`, names), the
 * database's own message (pre), the delete's undo sentence and the text of its fields.
 */
function ownWords(html: string): string {
  let body = html.slice(html.indexOf('<body>'));
  const values: [string, string][] = [['<code', 'code'], ['<span class="v"', 'span'], ['<span class="name"', 'span'], ['<pre', 'pre'], ['<span data-undo', 'span'], ['<textarea', 'textarea']];
  for (const [open, tag] of values) {
    for (let start = body.indexOf(open); start >= 0; start = body.indexOf(open)) {
      // The end of the element, counting elements of the same tag inside it.
      let depth = 0;
      let at = start;
      for (;;) {
        const nextOpen = body.indexOf(`<${tag}`, at + 1);
        const nextClose = body.indexOf(`</${tag}>`, at + 1);
        assert.ok(nextClose >= 0, `an unclosed ${tag}`);
        if (nextOpen >= 0 && nextOpen < nextClose) {
          depth++;
          at = nextOpen;
          continue;
        }
        at = nextClose;
        if (depth === 0) break;
        depth--;
      }
      body = `${body.slice(0, start)} ${body.slice(at + tag.length + 3)}`;
    }
  }
  return textOf(body);
}

/** A decided change is a record: nothing on it speaks of what approving will do (design section 24.13, M8). */
function checkDecided(html: string, what: string): void {
  const words = ownWords(html);
  for (const pending of ['Approving', 'to delete', 'will be']) assert.ok(!words.includes(pending), `${what}: "${pending}" on a decided page`);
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
  // Badges: the word as text; the glyph, where the status has one, hidden from screen readers.
  const badges = count(html, /class="badge /);
  const wellFormed = [...html.matchAll(/<span class="badge badge-[a-z-]+">(?:<span class="g" aria-hidden="true">[^<]+<\/span>)?([^<]+)<\/span>/g)];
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
  // No semicolon in a sentence the page writes (design section 24.13, M6).
  const words = ownWords(html);
  assert.ok(!words.includes(';'), `${what}: a semicolon in the page's own words: …${words.slice(Math.max(0, words.indexOf(';') - 100), words.indexOf(';') + 20)}`);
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
  assert.match(wrong.text, /<p class="err" id="unlock-err" role="alert">That passphrase is not right\.<\/p>/);
  assert.match(wrong.text, /aria-invalid="true" aria-describedby="unlock-err" autofocus>/);
});

test('every change page, in every status and mode, keeps the rules; titles are unique per change', async () => {
  // Pending: a small update (cards), its reject mode; a large update (table, patterns, paging).
  const small = await propose('1', { plan: 'pro', note: null });
  for (const q of ['', '?decide=reject', '?view=table', '?decide=approve&view=table']) checkTitled((await s.browser.open(small, q)).html, `pending ${q}`, small);
  const ops = [];
  for (let id = 10; id < 70; id++) ops.push({ key: { id: String(id) }, set: { plan: id % 7 === 0 ? 'team' : 'pro' } });
  const large = (await s.agent.call('propose', { table: 'public.customers', reason: 'Many rows.', operations: ops })).change_id;
  const largeTitles = new Set<string>();
  for (const q of ['', '?page=2', '?view=cards', '?pattern=r0', '?decide=reject&page=2']) {
    const html = (await s.browser.open(large, q)).html;
    checkTitled(html, `large ${q}`, large);
    largeTitles.add(/<title>([\s\S]*?)<\/title>/.exec(html)![1]!);
  }
  // The title says the view, the pattern and the rows (design section 24.13, BP): the
  // reject mode of page 2 shows the rows of page 2.
  assert.equal(largeTitles.size, 4, [...largeTitles].join('\n'));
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
  checkDecided(applied, 'applied');
  // One clock on the receipt: the stamp's time is the commit's, local, whole seconds (design section 24.13, M5).
  const committed = /<dt>Committed<\/dt><dd><code>(\d{4}-\d\d-\d\d (\d\d:\d\d:\d\d) [+-]\d\d:\d\d)<\/code><\/dd>/.exec(applied);
  assert.ok(committed, 'the receipt says when it committed, in local time');
  assert.match(applied, new RegExp(`<span class="st2">${committed[2]} · tx \\d+</span>`));
  assert.match(applied, /<dt>Committed, database clock \(UTC\)<\/dt><dd><code>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+\+00<\/code><\/dd>/);
  const rejected = await propose('2');
  assert.equal((await s.browser.decide(rejected, 'reject', PASSPHRASE, { message: 'Not now.' })).status, 303);
  const rejectedPage = (await s.browser.open(rejected)).html;
  checkTitled(rejectedPage, 'rejected', rejected);
  checkDecided(rejectedPage, 'rejected');
  // Stale: the row changed after the review, in the column the change sets and in one it
  // leaves as it is, the second to a text with a character that does not show.
  const stale = await propose('3');
  await s.db.query("UPDATE customers SET plan = 'changed behind back', note = 'changed\u200bmeanwhile' WHERE id = 3");
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  // What the agent is told is what it was: the message names the first changed column.
  const staleStatus = await s.agent.call('status', { change_id: stale });
  assert.equal(staleStatus.status_reason, 'The row with primary key ["3"] changed since the review: column "plan" was "free" and is now "changed behind back". Nothing was written.');
  assert.equal(staleStatus.next_step, 'Propose the change again from the current data: read the rows first. Nothing was written.');
  assert.equal(staleStatus.person_message, null);
  assert.deepEqual(Object.keys(staleStatus).sort(), ['action', 'change_id', 'history', 'kind', 'next_step', 'person_message', 'receipt', 'recovery', 'review_url', 'status', 'status_reason', 'table', 'undo_of']);
  const stalePage = (await s.browser.open(stale)).html;
  checkTitled(stalePage, 'stale', stale);
  assert.match(stalePage, /<p class="lead">Stale: not applied\.<\/p>/);
  checkDecided(stalePage, 'stale');
  // The sentence for the agent wraps: a field that can be read whole (design section 24.13, M4 and F1).
  assert.match(stalePage, /<textarea class="field copy" id="tell" readonly rows="3">\nChange [0-9a-f]{8} went stale\. Propose it again from the current data\.<\/textarea>/);
  // One sentence in the band, naming the row; Chopmark's own message is in Technical details (M3).
  assert.match(stalePage, /<p class="lead">Stale: not applied\.<\/p><p>You approved it at \d\d:\d\d:\d\d, but <a href="#c-0-1">row <code>3<\/code><\/a> had changed, so nothing was written\.<\/p>/);
  assert.match(stalePage, /<dt>What changed<\/dt><dd><span class="v">The row with primary key/);
  // In the rows, each changed cell is flagged with what it held when proposed and when
  // approved, the value from the database drawn like any other (M3): in the cards, and in
  // the table with a sub-row under the row. The phone's blocks are the same markup.
  const planSaid = '<span class="fw">Changed since</span><span class="note flag" data-changed="since"><span class="name">plan</span> was <code>free</code> when proposed and <code>changed behind back</code> when you approved.</span>';
  const noteSaid = '<span class="fw">Changed since</span><span class="note flag" data-changed="since"><span class="name">note</span> was <code>note 3</code> when proposed and <code>changed<span class="tok" data-u="U+200B" title="a character that does not show"><span class="vh">\u200b</span></span>meanwhile</code> when you approved.</span>';
  assert.ok(stalePage.includes(`<td class="after flag" data-label="After" id="c-0-1" tabindex="-1" role="cell"><span class="side">After</span><code data-text="">p3</code>${planSaid}</td>`), 'cards: the After cell of plan');
  assert.ok(stalePage.includes(`<tr data-col="note" data-kind="unchanged" role="row">`), 'cards: note, which the change leaves as it is, is in the rows');
  assert.ok(stalePage.includes(`id="c-0-2" tabindex="-1" role="cell"><span class="side">After</span><code data-text="">note 3</code>${noteSaid}</td>`), 'cards: the After cell of note');
  assert.ok(!stalePage.includes('untouched cell'), 'cards: nothing flagged is folded away');
  const staleTable = (await s.browser.open(stale, '?view=table')).html;
  checkTitled(staleTable, 'stale, table', `${stale} table`);
  checkDecided(staleTable, 'stale, table');
  assert.match(staleTable, /<td class="cell flag" data-col="plan" data-kind="asked" id="c-0-1" tabindex="-1" role="cell">/);
  assert.match(staleTable, /<td class="cell same flag" data-col="note" data-kind="unchanged" id="c-0-2" tabindex="-1" role="cell">/);
  for (const said of [planSaid, noteSaid]) {
    assert.ok(staleTable.includes(`<th scope="row" class="k" role="rowheader"><span class="vh">Row 3, changed since</span></th><td class="flag" colspan="2" role="cell">${said}</td></tr>`), `table: a sub-row ${said}`);
  }
  assert.equal(count(staleTable, /<tr class="flagrow/), 2);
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
  // The stale record holds the row outside the digest; without it, as an earlier build
  // wrote it, the record still shows (M3).
  rewrite(stale, (r) => {
    assert.deepEqual(r.staleRow, { row: 0, cells: [{ column: 1, now: 'changed behind back' }, { column: 2, now: 'changed​meanwhile' }], moreCells: 0, moreRows: 0 });
    assert.equal(r.digest, r.authorisation.digest, 'the digest is the one approved');
    delete r.staleRow;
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
  const earlierStale = (await s.browser.open(stale)).html;
  checkTitled(earlierStale, 'stale, earlier record', stale);
  assert.match(earlierStale, /<p class="lead">Stale: not applied\.<\/p><p>You approved it at \d\d:\d\d:\d\d, but a row or the table had changed since the agent proposed it, so nothing was written\.<\/p>/);
  assert.ok(!/Changed since|data-changed|class="after flag"|id="c-0-2"/.test(earlierStale), 'no flag without the row, and note is back with the untouched cells');
  assert.match(earlierStale, /1 untouched cell of row/);
  assert.deepEqual(await s.agent.call('status', { change_id: stale }), staleStatus, 'the agent is told the same with the row and without it');
  const naPage = (await s.browser.open(notApplied)).html;
  checkTitled(naPage, 'not applied', notApplied);
  checkDecided(naPage, 'not applied');
  assert.match(naPage, /<pre class="mono-block">The database refused the change: duplicate key value/);
  const unknownPage = (await s.browser.open(unknown)).html;
  checkTitled(unknownPage, 'unknown', unknown);
  checkDecided(unknownPage, 'unknown');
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
  // The count of what needs attention is text, not a link to the section under it (design section 24.13, S5).
  assert.match(inbox, /<h1 class="h1">4 waiting for review <span class="dot" aria-hidden="true">·<\/span> 3 need attention<\/h1>/);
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
  assert.match(all, /<table class="tbl ht" aria-labelledby="history-h" role="table">/);
  assert.match(all, /<tr class="day" role="row"><th scope="rowgroup" colspan="4" role="rowheader">Today<\/th><\/tr>/);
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
    assert.match(merged, new RegExp(`<tr class="r has-undo" role="row">[\\s\\S]*?href="\\./changes/${id}"[\\s\\S]*?</tr><tr class="r undo" role="row">[\\s\\S]*?href="\\./changes/${undo}"`));
  }
  const none = await page('/history?status=unknown&page=9');
  assert.match(none, /Nothing matches\./);
  assert.match(none, /<a href="\.\/history">Clear the filters<\/a>/);
});

test('decided inserts and deletes are records: "Inserted rows" and "Deleted rows", and nothing says what approving will do', async () => {
  // Design section 24.13, M8.
  const ins = (await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 82.', operations: [{ insert: { id: '82', plan: 'free', note: null } }] })).change_id;
  const del = (await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 79.', operations: [{ delete: { id: '79' } }] })).change_id;
  for (const [id, heading, word] of [
    [ins, 'Inserted rows', 'Inserted row'],
    [del, 'Deleted rows', 'Deleted row'],
  ]) {
    assert.equal((await s.browser.decide(id!, 'approve', PASSPHRASE)).status, 303);
    for (const q of ['', '?view=cards']) {
      const html = (await s.browser.open(id!, q)).html;
      checkPage(html, `${heading} ${q}`);
      checkDecided(html, `${heading} ${q}`);
      assert.match(html, new RegExp(`>${heading}</h2>`), `${heading} ${q}`);
      assert.match(html, new RegExp(`${word}: `), `${heading} ${q}`);
    }
  }
});

test('the stylesheet holds what the markup cannot show: forced colours, the History id on one line, no ellipsis', async () => {
  // Design section 24.13, F2, AR1, M1 and AR4.
  const style = /<style>([\s\S]*?)<\/style>/.exec(await page('/'))![1]!;
  const forced = style.slice(style.indexOf('@media (forced-colors:active){'));
  assert.ok(forced.includes('.tabs a,.nav a,.status-links a{border-bottom-color:Canvas}'), 'tabs not current: no mark');
  assert.ok(forced.includes('.tabs a[aria-current],.nav a[aria-current],.status-links a[aria-current]{border-bottom-color:Highlight;border-bottom-width:4px}'), 'the current tab: width and Highlight');
  assert.ok(forced.includes('.dbox::before,.dbox::after{background:CanvasText;forced-color-adjust:none}'), 'the disclosure signs survive');
  assert.match(style, /\.ht \.id code\{[^}]*white-space:pre;overflow-wrap:normal\}/, 'a History id on one line');
  assert.doesNotMatch(style, /text-overflow:ellipsis/, 'the database label is never cut');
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
