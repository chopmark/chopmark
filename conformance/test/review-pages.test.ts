// Design sections 24 and 26 (the review app): the shell (the sidebar, the skip link, one main,
// one h1, a title that names the page), Lock, the typefaces and the one script served from this
// origin, Unlock, the Inbox, History, and the accessibility rules every page keeps, checked
// over every page kind and every status a change can show. Layout checks that need a
// browser are not here.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, decodeHtml, rawRequest, startServer } from './helpers/chopmark.ts';
import { digestOf } from './helpers/edited-record.ts';
import { PASSPHRASE, changeFiles, startScenario, type Scenario } from './helpers/scenario.ts';
import { beingCheckedProblems, groupsOf, offered } from './helpers/closing.ts';
import { attrsOfElement, byClass, outer } from './helpers/page-states.ts';

/** The small warning mark before a cell's "Now ..., was ... when proposed" line (design section 26.6). */
const WARN_MARK = '<svg class="i sm" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.3 4.6 2.9 17.5a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.6a2 2 0 0 0-3.4 0z"/><path d="M12 10v3.5"/><path d="M12 17h.01"/></svg>';

// Autovacuum is off for the table (Addendum 10, J3). Once it analyses the table, Postgres has an
// estimate of its rows, and an update's or a delete's facts gain "of about N rows in the table"
// (design section 26.14, D3). Autovacuum does that about 80 s after the cluster starts, so in a slow
// full run "Rows deleted" lost its exact match and alone it never did. With it off the table has no
// estimate for the whole file, whatever the run's speed; live-states.test.ts tests the estimate.
const SCHEMA = `
CREATE TABLE customers (id integer PRIMARY KEY, plan text, note text);
ALTER TABLE customers SET (autovacuum_enabled = false);
INSERT INTO customers SELECT g, 'free', 'note ' || g FROM generate_series(1, 80) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.customers'], serveEnv: { CHOPMARK_LIMIT_PASSPHRASE_MAX_FAILURES: '20' } });
});

after(async () => {
  await s?.stop();
});

/** The words of a status chip (design section 26.4), and of the chips that count flags. */
const STATUS_WORDS: Record<string, string> = {
  pending: 'Waiting for you',
  applied: 'Applied',
  rejected: 'Rejected',
  stale: 'Not applied',
  'not applied': 'Not applied',
  approved: 'Checking',
  unknown: 'Checking',
};
const CHIP_WORDS = new Set(Object.values(STATUS_WORDS));

function count(html: string, pattern: RegExp): number {
  return (html.match(new RegExp(pattern.source, 'g')) ?? []).length;
}

function textOf(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, ''));
}

/** The detail pane: the change shown beside the list. */
function pane(html: string): string {
  const at = html.indexOf('<section class="detail-pane"');
  assert.ok(at >= 0, 'no detail pane');
  return html.slice(at);
}

/** The list pane: the Inbox's or History's list. */
function listPane(html: string): string {
  const m = /<section class="list-pane"[\s\S]*?<\/section>/.exec(html);
  assert.ok(m, 'no list pane');
  return m[0];
}

/**
 * The words a page itself writes (design section 24.13, M6): its body without the values it
 * shows (code elements, the agent's reason and the person's message in `.v`, names), the
 * database's own message (pre), the delete's undo sentence and the text of its fields.
 */
function ownWords(html: string): string {
  const at = html.indexOf('<body');
  let body = at >= 0 ? html.slice(at) : html;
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

/**
 * A decided change is a record: nothing on it speaks of what approving will do (design section
 * 24.13, M8). The record is the detail pane; the list beside it may hold changes still waiting.
 */
function checkDecided(html: string, what: string): void {
  const words = ownWords(pane(html));
  assert.ok(words.length > 200, `${what}: the pane's words were found`);
  // The words of design section 24 and those of the new pages that speak of what approving
  // will do (fix round 1, audit E6).
  for (const pending of ['Approving', 'to delete', 'will be', 'Writes only if', 'Deletes only if', 'Rows that change', 'Columns that change', 'before you approve', 'Asks for your passphrase', 'Passphrase to']) {
    assert.ok(!words.includes(pending), `${what}: "${pending}" on a decided page`);
  }
  assert.ok(!pane(html).includes('that change<'), `${what}: a decided page names what would change`);
}

/** The accessibility rules of design sections 24.8 and 26 that the markup shows. */
function checkPage(html: string, what: string): void {
  assert.equal(count(html, /<h1\b/), 1, `${what}: one h1`);
  assert.equal(count(html, /<main\b/), 1, `${what}: one main`);
  assert.match(html, /<a class="skip" href="#main">Skip to the content<\/a>/, `${what}: a skip link`);
  assert.match(html, /<main\b(?=[^>]*\sid="main")(?=[^>]*\stabindex="-1")[^>]*>/, `${what}: the skip link's target takes focus`);
  // One script, by its path on this origin, and nothing inline: no script element with a body,
  // no event handler attribute, no style attribute (design section 26.9).
  assert.equal(count(html, /<script\b/i), 1, `${what}: one script element`);
  assert.match(html, /<script src="\/app-[0-9a-f]{12}\.js" integrity="sha256-[A-Za-z0-9+/]{43}=" defer><\/script>/, `${what}: the one script, from this origin, pinned to its bytes`);
  const markup = html.replace(/<style>[\s\S]*?<\/style>/, '').replace(/<code[\s\S]*?<\/code>/g, '');
  assert.ok(!/ on[a-z]+="/i.test(markup), `${what}: no event handler attributes`);
  assert.ok(!/\sstyle="/i.test(markup), `${what}: no style attribute`);
  // One polite live region, empty when the page loads (design section 26.8).
  assert.equal(count(html, /aria-live=/), 1, `${what}: one live region`);
  assert.match(html, /<div id="sr" class="vh" aria-live="polite" aria-atomic="true"><\/div>/, `${what}: the live region, empty`);
  assert.ok(count(html, /type="password"/) <= 1, `${what}: at most one passphrase field`);
  // At most one decision form on any page (fix round 1, audit M3); the two Lock forms are not.
  assert.ok(count(html, /<form\b[^>]*\saction="[^"]*\/(?:approve|reject)"/) <= 1, `${what}: at most one decision form`);
  assert.ok(!/formaction=/.test(html), `${what}: no second action in a form`);
  for (const m of html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)) {
    assert.ok(count(m[1]!, /<button\b/) <= 1, `${what}: a form with more than one button`);
    assert.ok(count(m[1]!, /type="submit"/) <= 1, `${what}: a form with more than one submit button`);
  }
  // Tables: a name, scoped headers, no empty header, a row header on every body row of the rows table.
  for (const m of html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/g)) {
    const [, attributes, body] = m as unknown as [string, string, string];
    const label = /aria-labelledby="([^"]+)"/.exec(attributes)?.[1];
    assert.ok(label || /aria-label="[^"]+"/.test(attributes), `${what}: a table without a name: <table${attributes}>`);
    if (label) assert.ok(new RegExp(`\\sid="${label}"`).test(html), `${what}: the table's name ${label} is not on the page`);
    for (const th of body.matchAll(/<th\b([^>]*)>([\s\S]*?)<\/th>/g)) {
      assert.match(th[1]!, /\bscope="(col|row|rowgroup|colgroup)"/, `${what}: a header without scope: <th${th[1]}>`);
      assert.ok(textOf(th[2]!).trim().length > 0, `${what}: an empty header: <th${th[1]}>${th[2]}</th>`);
    }
    for (const td of body.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)) {
      assert.ok(td[1]!.trim().length > 0, `${what}: an empty cell`);
    }
    if (/class="diff\b/.test(attributes)) {
      const tbody = /<tbody>([\s\S]*)<\/tbody>/.exec(body)?.[1] ?? '';
      for (const tr of tbody.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/g)) {
        assert.match(tr[1]!, /^<td class="g">[\s\S]*?<\/td><th scope="row" class="k/, `${what}: a body row without a row header`);
      }
    }
  }
  // Every form control has a label.
  for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
    if (/type="hidden"/.test(m[2]!)) continue;
    const id = /\sid="([^"]+)"/.exec(m[2]!)?.[1];
    const labelled = (id && new RegExp(`<label[^>]*\\bfor="${id}"`).test(html)) || /aria-label="[^"]+"/.test(m[2]!);
    assert.ok(labelled, `${what}: a control without a label: <${m[1]}${m[2]}>`);
  }
  // Ids are unique (data-id is not an id).
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(new Set(ids).size, ids.length, `${what}: an id twice: ${ids.filter((x, i) => ids.indexOf(x) !== i).join(', ')}`);
  // Chips (the badges of design section 24): the word as text; the icon hidden from screen readers.
  const chips = count(html, /<span class="chip(?: (?:ok|bad|warn))?">/);
  const wellFormed = [...html.matchAll(/<span class="chip(?: (?:ok|bad|warn))?"><svg ([^>]*)>[\s\S]*?<\/svg>([^<]+)<\/span>/g)];
  assert.equal(wellFormed.length, chips, `${what}: a chip whose icon is missing or whose word is not text`);
  for (const c of wellFormed) {
    assert.match(c[1]!, /aria-hidden="true"/, `${what}: a chip's icon is not hidden`);
    assert.ok(CHIP_WORDS.has(c[2]!) || /^\d+ flagged values?$/.test(c[2]!) || c[2] === 'Cannot be undone', `${what}: a chip says ${c[2]}`);
  }
  // Every status the page states holds its word as text.
  for (const m of html.matchAll(/<div class="d-meta" data-status="([a-z ]+)"><span class="chip[^"]*"><svg [^>]*>[\s\S]*?<\/svg>([^<]+)<\/span>/g)) {
    assert.equal(m[2], STATUS_WORDS[m[1]!], `${what}: the status ${m[1]} does not hold its word`);
  }
  for (const m of html.matchAll(/data-status="applied">[\s\S]*?<h3 id="rcH">([^<]*)<\/h3>/g)) {
    assert.match(m[1]!, /^Applied\./, `${what}: the receipt does not say Applied`);
  }
  // Disclosures: the box, or the chevron, is hidden from screen readers.
  for (const m of html.matchAll(/<summary\b[^>]*>([\s\S]*?)<\/summary>/g)) {
    assert.match(m[1]!, /^(?:<span class="dbox" aria-hidden="true"><\/span>|<svg [^>]*aria-hidden="true")/, `${what}: a disclosure's box is not hidden`);
  }
  // The links of the flagged values, of the "Checked" fact and of a stale change's banner lead
  // to targets that take focus.
  const linking = [/<section class="flags"[\s\S]*?<\/section>/, /<div class="fact-v warn">[\s\S]*?<\/div>/, /<section class="banner warn" aria-labelledby="bnH">[\s\S]*?<\/h3>/];
  for (const part of linking) {
    for (const m of (part.exec(html)?.[0] ?? '').matchAll(/href="([^"]*)"/g)) {
      const href = decodeHtml(m[1]!);
      if (!href.startsWith('#')) continue;
      const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\sid="${href.slice(1)}"[^>]*>`).exec(html)?.[0];
      assert.ok(tag && /tabindex="-1"/.test(tag), `${what}: the target ${href} does not take focus`);
    }
  }
  // No semicolon in a sentence the page writes (design section 24.13, M6), except where
  // design section 26.10 and the interface keep one: the summary under the title, and the note
  // on a cell that becomes empty text.
  const words = ownWords(html.replace(/<p class="d-sub">[\s\S]*?<\/p>/g, ' ').replace(/<span class="note flag" data-becomes="empty">[\s\S]*?<\/span>/g, ' '));
  assert.ok(!words.includes(';'), `${what}: a semicolon in the page's own words: …${words.slice(Math.max(0, words.indexOf(';') - 100), words.indexOf(';') + 20)}`);
  // The decision bar: Reject, then Approve, always (design section 26.7).
  const bar = /<div class="decide" data-mode="idle">[\s\S]*?<\/div><\/div><\/div>/.exec(html)?.[0];
  if (bar !== undefined) assert.deepEqual([...bar.matchAll(/data-act="([a-z]+)"/g)].map((m) => m[1]), ['reject', 'approve'], `${what}: the bar`);
}

/**
 * Design sections 24.14, D1, and 26.6: a change's pane opens with its status and its title and
 * has no facts row of the old sheet. The page still names the database (the sidebar and
 * Technical details, in the same words; the receipt once applied; the banner of a change not
 * written), the table (the title) and the id (the pane's header and Technical details).
 */
function checkWhole(html: string, what: string, id: string, database: 'receipt' | 'banner' | 'none'): void {
  assert.match(html, /<div class="dscroll" id="dscroll" tabindex="0" role="region" aria-label="(?:Change|Record) details"><div class="dbody"><div class="d-meta" data-status="[a-z ]+"><span class="chip[^"]*"><svg [\s\S]*?<\/svg>[^<]+<\/span><span title="[^"]+">Proposed [^<]+ by (?:agent <span class="mono an">chopmark-tests<\/span>|the agent)<\/span><span class="vh">, on \d{1,2} [A-Z][a-z]{2} \d{4}, \d\d:\d\d:\d\d<\/span><\/div><h2 class="d-title" id="dTitle" tabindex="-1" data-action="(?:update|insert|delete)">/, `${what}: the pane opens with the status and the title`);
  // Design section 26.13: a change the scenario's agent proposed names it, as its client named itself.
  assert.match(html, /<span title="[^"]+">Proposed [^<]+ by agent <span class="mono an">chopmark-tests<\/span><\/span>/, `${what}: by the agent's name`);
  assert.doesNotMatch(html, /<dt>Change<\/dt>/, `${what}: no facts row`);
  // Design section 26.13: the database's block is a link to the Database page.
  const ws = /<a class="ws" href="\/s\/[A-Za-z0-9_-]{43}\/database" data-name="[^"]*"><span class="slot"><svg [\s\S]*?<\/svg><\/span><span class="ws-t"><span class="ws-n"><span class="v">([^<]+)<\/span><\/span><span class="ws-s">(127\.0\.0\.1:\d+)<\/span><\/span>(?:<span class="dot sm ok" aria-hidden="true"><\/span><span class="vh">, reachable<\/span>)?<span class="vh">\. Open Database<\/span><\/a>/.exec(html);
  assert.ok(ws, `${what}: the sidebar names the database`);
  const [, name, where] = ws;
  assert.ok(html.includes(`<dt>Database</dt><dd><span class="mono"><span class="v">${name}</span></span> on <span class="mono">${where}</span></dd>`), `${what}: Technical details name the database as the sidebar does`);
  assert.match(/<h2 class="d-title"[^>]*>([\s\S]*?)<\/h2>/.exec(html)![1]!, / (?:in|into|from) <span class="mono"><span class="name">public\.<wbr>customers<\/span><\/span>$/, `${what}: the title names the table`);
  const short = id.slice(0, 8);
  assert.ok(html.includes(`<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="${id}" data-here="${s.browser.prefix}/changes/${id}`), `${what}: the pane is this change's`);
  assert.ok(html.includes(`<span class="mono dh-id" title="${id}">${short}</span>`), `${what}: the pane's header holds the id`);
  assert.ok(html.includes(`<dt>Change id</dt><dd><span class="mono">${id}</span>`), `${what}: Technical details keep the full id`);
  const db = `<span class="mono"><span class="v">${name}</span></span>`;
  const receipt = /<section class="receipt [a-z]+" aria-labelledby="rcH" data-status="applied">[\s\S]*?<\/section>/.exec(html)?.[0];
  const banner = /<section class="banner (?:info|warn|bad)" aria-labelledby="bnH">[\s\S]*?<\/section>/.exec(html)?.[0];
  assert.equal(Boolean(receipt?.includes(`Committed to ${db} in one transaction`)), database === 'receipt', `${what}: the receipt names the database`);
  if (database === 'banner') assert.ok(banner?.includes(db), `${what}: the banner names the database`);
}

/** The title of a change's page: what it does, its status, and the list (interface section 2). */
function changeTitle(what: string, status: string, list = 'Inbox'): string {
  return `${what}, ${STATUS_WORDS[status]!.toLowerCase()} · ${list} · Chopmark`;
}

/**
 * Checks a page and that its title names it as the interface says. Design section 24 gave
 * every change its own title, with its id; design section 26 titles a change by what it does
 * and its status, so two changes that do the same thing share a title, and the Inbox shows its
 * first change under that change's title. The title is checked against the page it names.
 */
function checkTitled(html: string, what: string, expected: string): void {
  checkPage(html, what);
  const title = /<title>([\s\S]*?)<\/title>/.exec(html)![1]!;
  assert.match(title, / · Chopmark$/, `${what}: the title ends with the product's name`);
  assert.equal(title, expected, `${what}: the title`);
}

/** The title the change shown beside a list should give the page. */
function titleOfPane(html: string, list = 'Inbox'): string {
  const p = pane(html);
  const status = /<div class="d-meta" data-status="([a-z ]+)">/.exec(p)![1]!;
  const h2 = textOf(/<h2 class="d-title"[^>]*>([\s\S]*?)<\/h2>/.exec(p)![1]!);
  return changeTitle(h2, status, list);
}

async function page(path: string): Promise<string> {
  const r = await s.browser.get(s.browser.path(path));
  assert.equal(r.status, 200, `${path}: ${r.status}`);
  return r.text;
}

async function propose(id: string, set: Record<string, string | null> = { plan: `p${id}` }): Promise<string> {
  return (await s.agent.call('propose', { table: 'public.customers', reason: `Change row ${id}.`, operations: [{ key: { id }, set }] })).change_id;
}

test('shell: the Inbox, empty, has the sidebar, the skip link, one main and one h1, and says nothing is waiting', async () => {
  const html = await page('/');
  checkTitled(html, 'inbox (empty)', 'Inbox, nothing waiting · Chopmark');
  const body = html.slice(html.indexOf('<body'));
  // The sidebar: the brand and version, the database, Inbox (no count at zero) and History, and Lock.
  assert.match(body, /<aside class="side" aria-label="Sidebar"><div class="side-head"><svg [\s\S]*?<\/svg><span class="brand">Chopmark<\/span><span class="ver">\d+\.\d+\.\d+[^<]*<\/span><\/div><a class="ws" href="\/s\/[A-Za-z0-9_-]{43}\/database" data-name="[^"]*">/);
  assert.match(body, /<nav class="nav" aria-labelledby="navReview"><a class="nav-item" href="\/s\/[A-Za-z0-9_-]{43}\/" aria-current="page"><svg [\s\S]*?<\/svg><span>Inbox<\/span><\/a><a class="nav-item" href="\/s\/[A-Za-z0-9_-]{43}\/history"><svg [\s\S]*?<\/svg><span>History<\/span><\/a><\/nav>/, 'no count at zero');
  assert.match(body, /<div class="nav-l" id="navReview">Review<\/div>/);
  assert.match(body, /<form class="lock lock-side" method="post" action="\/s\/[A-Za-z0-9_-]{43}\/lock"><input type="hidden" name="csrf" value="[^"]+"><button class="nav-item" type="submit"><svg [\s\S]*?<\/svg><span>Lock<\/span><\/button><\/form>/);
  // A phone has the sidebar as a tab bar, and Lock in the Inbox's header.
  assert.match(body, /<form class="lock ph-lock" method="post" action="\/s\/[A-Za-z0-9_-]{43}\/lock"><input type="hidden" name="csrf" value="[^"]+"><button class="icon-btn" type="submit" aria-label="Lock">/);
  assert.match(body, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">0 waiting<\/span>/);
  // Fix round 1, phase 2 (craft S10): the curly apostrophe; nothing applied yet, so no stamp.
  assert.match(body, /<p class="sum">Nothing waiting\.<\/p><p>Your agent’s next change shows up here\. Reload to check\.<\/p><div><a class="btn" href="\/s\/[A-Za-z0-9_-]{43}\/history">Open History /);
  assert.match(body, /<h2 id="emptyH" tabindex="-1">Nothing waiting\.<\/h2>/);
  // The empty Inbox's detail pane has its header line, and its hints bar names no key with
  // nothing to decide (design section 26.14, craft S10).
  assert.match(body, /<section class="detail-pane" id="detail" aria-label="Change"><header class="pane-head dh"><div class="dh-in"><\/div><\/header>/);
  assert.match(body, /<footer class="list-foot" id="listFoot" hidden><span aria-hidden="true" class="fk"><\/span>/);
  // The shortcuts panel lists every key, Home and End included, and holds both switches
  // (accessibility review, at risk 5; the ruling on auto-advance).
  assert.match(body, /<div id="kbdPanel" class="kbd-panel" role="dialog" aria-modal="true" aria-labelledby="kbdTitle" hidden>/);
  for (const row of ['<dt><kbd>Home</kbd><kbd>End</kbd></dt><dd>First and last change in the list</dd>', '<dt><kbd>↵</kbd></dt><dd>Open the change and move to its title</dd>', '<dt><kbd class="mod">Ctrl ↵</kbd></dt><dd>Send a rejection</dd>']) assert.ok(body.includes(row), row);
  assert.match(body, /<button class="kp-sw" type="button" data-act="automove" aria-pressed="true">/);
  // Design section 26.13: Setup holds Database and Agent; the agent's block opens the Agent page.
  assert.match(body, /<div class="nav-l" id="navSetup">Setup<\/div><nav class="nav" aria-labelledby="navSetup"><a class="nav-item" href="\/s\/[A-Za-z0-9_-]{43}\/database"><svg [\s\S]*?<\/svg><span>Database<\/span><\/a><a class="nav-item" href="\/s\/[A-Za-z0-9_-]{43}\/agent"><svg [\s\S]*?<\/svg><span>Agent<\/span><\/a><\/nav>/);
  assert.ok(body.includes(`<a class="side-agent" href="${s.browser.prefix}/agent"><span class="slot"><span class="dot sm ok" aria-hidden="true"></span></span><span class="sa-t"><span class="sa-n">chopmark-tests</span><span class="sa-s">Connected</span></span><span class="vh">. Open Agent</span></a>`), /<a class="side-agent"[\s\S]*?<\/a>/.exec(body)?.[0]);
  assert.doesNotMatch(body, /Access/, 'no place that is not built');
});

test('the typefaces and the one script are served from this origin without a session, kept a year, and the policy allows only them', async () => {
  const html = await page('/');
  const fonts = [...html.matchAll(/url\("(\/fonts\/[a-z0-9-]+-[0-9a-f]{12}\.woff2)"\)/g)].map((m) => m[1]!);
  // Hanken Grotesk, and Commit Mono at 400, 500 and 600 (design section 26.2).
  assert.equal(fonts.length, 4);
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
  // The one script (design section 26.9): its path holds the first 12 hex digits of its
  // SHA-256; no session needed; kept a year; the same headers as every response.
  const script = /<script src="(\/app-([0-9a-f]{12})\.js)" integrity="sha256-[A-Za-z0-9+/]{43}=" defer><\/script>/.exec(html);
  assert.ok(script, 'the one script');
  const [, scriptPath, scriptHash] = script;
  const js = await rawRequest(s.port, 'GET', scriptPath!, { Host: `localhost:${s.port}` });
  assert.equal(js.status, 200);
  assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(js.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(js.headers['x-content-type-options'], 'nosniff');
  assert.equal(js.headers['referrer-policy'], 'strict-origin');
  assert.equal(js.headers['x-frame-options'], 'DENY');
  assert.equal(createHash('sha256').update(js.text, 'utf8').digest('hex').slice(0, 12), scriptHash, 'the path names its content');
  assert.equal((await rawRequest(s.port, 'GET', scriptPath!, { Host: 'evil.example' })).status, 403, 'the Host rule holds for the script');
  assert.equal((await rawRequest(s.port, 'GET', scriptPath!, { Host: `localhost:${s.port}`, Origin: 'http://evil.example' })).status, 403, 'and the Origin rule');
  const posted = await rawRequest(s.port, 'POST', scriptPath!, { Host: `localhost:${s.port}`, 'Content-Length': '0' }, '');
  assert.equal(posted.status, 405);
  assert.equal(posted.headers.allow, 'GET');
  assert.equal((await rawRequest(s.port, 'GET', '/app-000000000000.js', { Host: `localhost:${s.port}` })).status, 404);
  // Pages are still no-store. The policy pins the one style element by its hash and the one
  // script by its path on the address the browser used.
  const response = await s.browser.get(s.browser.path('/'));
  assert.equal(response.headers['cache-control'], 'no-store', 'pages are still no-store');
  const style = /<style>([\s\S]*?)<\/style>/.exec(response.text)![1]!;
  const styleHash = createHash('sha256').update(style, 'utf8').digest('base64');
  const policy = (scriptSrc: string) =>
    `default-src 'none'; style-src 'sha256-${styleHash}'; script-src ${scriptSrc}; connect-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
  assert.equal(response.headers['content-security-policy'], policy(`http://localhost:${s.port}${scriptPath}`));
  const byAddress = await rawRequest(s.port, 'GET', s.browser.path('/'), { Host: `127.0.0.1:${s.port}`, Cookie: s.browser.cookie() });
  assert.equal(byAddress.headers['content-security-policy'], policy(`http://127.0.0.1:${s.port}${scriptPath}`), 'the address the browser used');
  // A bracketed IPv6 address cannot be written as a source, and a refused Host has no address of its own.
  const v6 = await rawRequest(s.port, 'GET', '/', { Host: `[::1]:${s.port}` });
  assert.equal(v6.headers['content-security-policy'], policy("'self'"));
  const refused = await rawRequest(s.port, 'GET', '/', { Host: 'evil.example' });
  assert.equal(refused.status, 403);
  assert.equal(refused.headers['content-security-policy'], policy("'self'"));
  assert.equal(js.headers['content-security-policy'], policy(`http://localhost:${s.port}${scriptPath}`));
  assert.equal(count(html, /<style>/), 1, 'one style element');
});

test('unlock: the page and its wrong-passphrase state', async () => {
  const fresh = new Browser(s.port);
  const first = await fresh.get('/');
  checkTitled(first.text, 'unlock', 'Unlock · Chopmark');
  assert.match(first.text, /<h1 id="uTitle">Unlock to review changes<\/h1>/);
  assert.match(first.text, /Enter the passphrase you chose when you ran <span class="mono">chopmark init<\/span>\. Your agent keeps working while this is locked\. Nothing is written until you approve it\./);
  assert.match(first.text, /<button class="btn primary xl" type="submit" data-keys="Enter">Unlock <kbd aria-hidden="true">↵<\/kbd><\/button>/);
  assert.match(first.text, /Stays unlocked for 12 hours\. Approving or rejecting asks for the passphrase again\./);
  // Design section 24 said "Anyone who has the passphrase can approve a change, a script
  // included. Keep it from the agent." here; the words of design section 26.3 (the mock's) do
  // not, and that sentence was dropped.
  assert.match(first.text, /<label class="u-label" for="passphrase">Passphrase<\/label>/);
  assert.doesNotMatch(first.text, /class="nav"|class="side"/, 'no places before unlocking');
  const csrf = decodeHtml(/name="csrf" value="([^"]*)"/.exec(first.text)![1]!);
  const wrong = await fresh.post('/unlock', { csrf, next: '/', passphrase: 'not it' });
  assert.equal(wrong.status, 401);
  checkTitled(wrong.text, 'unlock, wrong', 'Wrong passphrase · Unlock · Chopmark');
  // The real count: 20 tries in the window, this the first wrong one of the file.
  assert.match(wrong.text, /<p class="u-err" id="unlock-err" tabindex="-1" data-say="Wrong passphrase\. 19 tries left\.">Wrong passphrase\. 19 tries left\.<\/p>/);
  assert.match(wrong.text, /<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus aria-invalid="true" aria-describedby="unlock-err">/);
});

test('every change page, in every status and mode, keeps the rules and is titled by what it does and its status', async () => {
  // Pending: a small update, in each mode of the bar and with changed columns only (an
  // address that asks for cards is ignored); a large update (paging).
  const small = await propose('1', { plan: 'pro', note: null });
  for (const q of ['', '?decide=reject', '?decide=approve', '?cols=changed', '?view=cards']) {
    const html = (await s.browser.open(small, q)).html;
    checkTitled(html, `pending ${q}`, changeTitle('Update 1 row in public.customers', 'pending'));
    checkWhole(html, `pending ${q}`, small, 'none');
  }
  const ops = [];
  for (let id = 10; id < 70; id++) ops.push({ key: { id: String(id) }, set: { plan: id % 7 === 0 ? 'team' : 'pro' } });
  const large = (await s.agent.call('propose', { table: 'public.customers', reason: 'Many rows.', operations: ops })).change_id;
  for (const [q, rows] of [
    ['', '1 to 50'],
    ['?page=2', '51 to 60'],
    ['?cols=changed', '1 to 50'],
    ['?pattern=r0', '1 to 50'],
    ['?decide=reject&page=2', '51 to 60'],
  ] as const) {
    const html = (await s.browser.open(large, q)).html;
    checkTitled(html, `large ${q}`, changeTitle('Update 60 rows in public.customers', 'pending'));
    checkWhole(html, `large ${q}`, large, 'none');
    // Design section 24.13, BP put the view, the pattern and the rows in the title. The title
    // of design section 26 names the change only; the rows shown are named by the table.
    assert.ok(html.includes(`<table class="diff" aria-label="Changed rows ${rows} of 60 in public.customers">`), `large ${q}: the rows shown`);
  }
  // A delete, in each mode.
  const del = (await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 80.', operations: [{ delete: { id: '80' } }] })).change_id;
  for (const q of ['', '?decide=approve', '?decide=reject', '?view=cards']) {
    const html = (await s.browser.open(del, q)).html;
    checkTitled(html, `delete ${q}`, changeTitle('Delete 1 row from public.customers', 'pending'));
    checkWhole(html, `delete ${q}`, del, 'none');
  }
  // An insert.
  const ins = (await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 81.', operations: [{ insert: { id: '81', plan: 'free', note: null } }] })).change_id;
  const insPage = (await s.browser.open(ins)).html;
  checkTitled(insPage, 'insert', changeTitle('Insert 1 row into public.customers', 'pending'));
  checkWhole(insPage, 'insert', ins, 'none');
  // The Inbox with one group: its items have no status chip (design section 24.14, D4).
  const oneList = await page('/');
  checkPage(oneList, 'inbox, one list');
  assert.equal(count(listPane(oneList), /<a class="item" /), 4);
  assert.match(listPane(oneList), /<div role="group" aria-label="Waiting for you, 4 changes"><a class="item" /, 'one group, named');
  assert.doesNotMatch(listPane(oneList), /<div class="grp|<\/svg>Waiting for you<\/span>/, 'one group: no group heading and no status chip');
  // Wrong passphrase, in each mode: the page comes back whole.
  const wrong = await s.browser.decide(small, 'approve', 'not the passphrase');
  checkPage(wrong.text, 'wrong passphrase, approve');
  checkPage((await s.browser.decide(small, 'reject', 'not the passphrase', { message: 'hm' })).text, 'wrong passphrase, reject');
  // Applied, and rejected (with a message).
  assert.equal((await s.browser.decide(small, 'approve', PASSPHRASE)).status, 303);
  const applied = (await s.browser.open(small)).html;
  checkTitled(applied, 'applied', changeTitle('Update 1 row in public.customers', 'applied'));
  checkWhole(applied, 'applied', small, 'receipt');
  // The receipt, with the stamp, sits right under the summary, above the reason (design
  // section 26.6). It says when: no line under the title says it again (design section 24.15, S12).
  assert.match(pane(applied), /<\/h2><p class="d-sub">[^]*?<\/p><section class="receipt (?:live|static)" aria-labelledby="rcH" data-status="applied"><div class="seal" aria-hidden="true">/);
  assert.ok(pane(applied).indexOf('<section class="receipt') < pane(applied).indexOf('<div class="reason"'), 'the receipt is above the reason');
  assert.doesNotMatch(applied, /Approved by passphrase at/);
  // The digests are whole, in their own elements (design section 24.15, S10).
  assert.match(applied, /<dt>Approved digest<\/dt><dd><code class="digest">[0-9a-f]{64}<\/code><\/dd>/);
  assert.match(applied, /<dt>Fingerprint<\/dt><dd class="fp"><span class="fp-v"><code class="digest">[0-9a-f]{64}<\/code>/);
  assert.match(applied, /<h3 id="rcH">Applied\. 1 row written\.<\/h3>/);
  // The receipt says honestly what a passphrase shows (fix round 1, audit E15).
  const HONEST = /<dt>Note<\/dt><dd>Approved with the passphrase, not a key\. This shows that someone who knew the passphrase approved this digest\. It does not show who\.<\/dd>/;
  assert.match(applied, HONEST);
  assert.doesNotMatch(applied, /class="sn"/, 'a decided change has no numbers');
  checkDecided(applied, 'applied');
  // One clock on the receipt: "Committed" is the commit's time on the database's clock, shown
  // in local time to the second (design section 24.13, M5); the Timeline names the transaction.
  const tx = /<dt>Transaction<\/dt><dd><span class="mono">(\d+)<\/span>/.exec(applied)?.[1];
  assert.ok(tx, 'the receipt names the transaction');
  // With this machine's offset from UTC beside it (walk-through F9).
  const committed = /<dt>Committed<\/dt><dd>\d{1,2} [A-Z][a-z]{2} \d{4}, (\d\d:\d\d:\d\d) <span class="tz">UTC[+−](\d\d):(\d\d)<\/span><\/dd>/.exec(applied);
  assert.ok(committed, 'the receipt says when it committed, in local time');
  const utc = /<dt>Committed, database clock \(UTC\)<\/dt><dd><span class="mono">(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)\.\d+\+00<\/span><\/dd>/.exec(applied);
  assert.ok(utc, 'Technical details keep the database clock');
  const at = new Date(Date.UTC(Number(utc[1]), Number(utc[2]) - 1, Number(utc[3]), Number(utc[4]), Number(utc[5]), Number(utc[6])));
  const pad = (n: number) => String(n).padStart(2, '0');
  assert.equal(committed[1], `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`, 'the local time is the commit\'s');
  // The Timeline says the approval and the write as one event, in Chopmark's words (design
  // section 26.14, craft M4).
  assert.ok(applied.includes(`<span class="tl-x"><b>You</b> approved. Written in transaction <span class="mono">${tx}</span></span>`), 'the Timeline names the transaction');
  // The undo line is a sentence to act on, with the whole request and a labelled Copy (design
  // section 26.14).
  const undoId = /data-id="([0-9a-f-]{36})"/.exec(applied.slice(applied.indexOf('<section class="detail-pane"')))![1]!;
  assert.ok(applied.includes(`To reverse this, paste this into your agent: <code class="ask">Undo Chopmark change ${undoId}.</code> It proposes the reverse, and you approve it here.</span>`), 'the undo line');
  assert.ok(applied.includes(`data-copy="Undo Chopmark change ${undoId}." data-copy-label="Undo request" hidden>`) && applied.includes('<span class="c-to">Copy</span><span class="c-done">Copied</span></button></p>'), 'its labelled Copy');
  assert.doesNotMatch(applied.slice(applied.indexOf('<ol class="timeline">'), applied.indexOf('</ol>', applied.indexOf('<ol class="timeline">'))), /applying now|tl-n/, 'no note of the record on the Timeline');
  const rejected = await propose('2');
  assert.equal((await s.browser.decide(rejected, 'reject', PASSPHRASE, { message: 'Not now.' })).status, 303);
  const rejectedPage = (await s.browser.open(rejected)).html;
  checkTitled(rejectedPage, 'rejected', changeTitle('Update 1 row in public.customers', 'rejected'));
  checkWhole(rejectedPage, 'rejected', rejected, 'none');
  checkDecided(rejectedPage, 'rejected');
  // One plain sentence for the decision on the Timeline, never the record's note (design section 26.14).
  assert.ok(rejectedPage.includes('<span class="tl-x"><b>You</b> rejected it with a message</span>'), 'the Timeline says the rejection');
  assert.doesNotMatch(rejectedPage, /Rejected by a person/);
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
  // The cards view is gone (design section 26.1): an address that asks for it shows the table.
  const stalePage = (await s.browser.open(stale, '?view=cards')).html;
  checkTitled(stalePage, 'stale', changeTitle('Update 1 row in public.customers', 'stale'));
  checkWhole(stalePage, 'stale', stale, 'banner');
  // The chip says Not applied; the banner says what that did (design section 24.15, S5).
  assert.match(stalePage, /<div class="d-meta" data-status="stale"><span class="chip warn">/);
  assert.doesNotMatch(stalePage, /Stale: not applied/);
  checkDecided(stalePage, 'stale');
  // One sentence in the banner, naming the row by its number in the table, a link to its first
  // moved cell; Chopmark's own message is in Technical details (M3).
  assert.match(stalePage, /<h3 id="bnH">Not applied\. Row <a class="link" href="#c-0-1">1<\/a> changed after the agent proposed this\.<\/h3><p>Chopmark checked the rows when you approved\. They no longer held the values you reviewed, so nothing was written and the database <span class="mono"><span class="v">[^<]+<\/span><\/span> is unchanged\. The cells that moved are marked below\.<\/p>/);
  assert.match(stalePage, /<dt>What changed<\/dt><dd><span class="v">The row with primary key/);
  // The Timeline says it as one event, in Chopmark's words; the key as JSON stays in Technical
  // details (design section 26.14, craft M4).
  assert.ok(stalePage.includes('<span class="tl-x"><b>You</b> approved, but the rows had changed first</span>'), 'the Timeline says the stale outcome');
  const staleTimeline = stalePage.slice(stalePage.indexOf('<ol class="timeline">'), stalePage.indexOf('</ol>', stalePage.indexOf('<ol class="timeline">')));
  assert.doesNotMatch(staleTimeline, /primary key|\[&quot;|applying now/, 'no note of the record on the Timeline');
  // The message for the agent can be read whole, and copied (design sections 24.13, M4 and
  // F1, and 26.6): a box that wraps, and a Copy button with the same text.
  const tell = `Change ${stale} was not applied. After you proposed it, row id 3 changed. Nothing was written. Read the current rows of public.customers and propose again.`;
  assert.ok(stalePage.includes(`<div class="msgbox"><span id="tell">${tell}</span><button class="btn sm" type="button" data-copy="${tell}" data-copy-label="Message for the agent" hidden>`), 'the message for the agent');
  // In the rows, each cell that moved is marked with what it holds now and what it held when
  // proposed, the value from the database drawn like any other (M3); one table serves the phone too.
  const planSaid = '<div class="dv-now">' + WARN_MARK + '<span class="note flag" data-changed="since"><span class="vh">plan changed since: </span>Now <code>changed behind back</code>, was <code>free</code> when proposed</span></div>';
  const noteSaid = '<div class="dv-now">' + WARN_MARK + '<span class="note flag" data-changed="since"><span class="vh">note changed since: </span>Now <code>changed<span class="tok" data-u="U+200B" title="a character that does not show"><span class="vh">\u200b</span></span>meanwhile</code>, was <code>note 3</code> when proposed</span></div>';
  assert.ok(stalePage.includes('<tr class="r-stale" id="row-0">'), 'the row is marked');
  assert.match(stalePage, new RegExp(`<td class="c-chg c-stale" data-col="plan" data-kind="asked" id="c-0-1" tabindex="-1">[^]*?</div>${planSaid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</td>`), 'plan: the cell that moved');
  assert.ok(stalePage.includes(`<td class="u c-stale" data-col="note" data-kind="unchanged" id="c-0-2" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">note</span></span><code data-text="">note 3</code>${noteSaid}</td>`), 'note, which the change leaves as it is: the cell that moved');
  assert.equal(count(stalePage, /data-changed="since"/), 2);
  assert.ok(!stalePage.includes('untouched cell'), 'nothing flagged is folded away');
  const staleTable = (await s.browser.open(stale)).html;
  checkTitled(staleTable, 'stale, table', changeTitle('Update 1 row in public.customers', 'stale'));
  const rowsOf = (html: string) => /<table class="diff[\s\S]*?<\/table>/.exec(html)![0];
  assert.equal(rowsOf(staleTable), rowsOf(stalePage), 'the address cannot ask for another view');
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
  // The stale record holds the rows outside the digest (design section 24.15, M2); without
  // them, as an earlier build wrote it, the record still shows (M3).
  rewrite(stale, (r) => {
    assert.deepEqual(r.staleRows, { rows: [{ row: 0, cells: [{ column: 1, now: 'changed behind back' }, { column: 2, now: 'changed​meanwhile' }], moreCells: 0 }], moreRows: 0 });
    assert.equal(r.staleRow, undefined, 'the one-row field of the build before is not written');
    assert.equal(r.digest, r.authorisation.digest, 'the digest is the one approved');
    delete r.staleRows;
  });
  rewrite(unknown, (r) => {
    approved(r);
    r.status = 'unknown';
    // Another installation id: recovery cannot decide, so the change stays unknown.
    r.database.installationId = '00000000-0000-4000-8000-000000000000';
    r.digest = r.authorisation.digest = digestOf(r);
    r.statusReason = 'Unknown. The reply to COMMIT was lost.';
    r.updatedAt = now;
    r.history.push({ at: now, status: 'unknown', note: 'The reply to COMMIT was lost.' });
  });
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const earlierStale = (await s.browser.open(stale)).html;
  checkTitled(earlierStale, 'stale, earlier record', changeTitle('Update 1 row in public.customers', 'stale'));
  checkWhole(earlierStale, 'stale, earlier record', stale, 'banner');
  assert.match(earlierStale, /<h3 id="bnH">Not applied\. A row or the table changed after the agent proposed this\.<\/h3><p>Chopmark checked the rows when you approved\. They no longer held the values you reviewed, so nothing was written/);
  assert.ok(!/data-changed|c-stale|r-stale|id="c-0-2"/.test(pane(earlierStale)), 'no mark without the rows');
  // note is back with the cells the change leaves as they are.
  assert.match(earlierStale, /<td class="u lbl qc" data-col="note" data-kind="unchanged"><span class="cn" aria-hidden="true"><span class="name">note<\/span><\/span><code data-text="">note 3<\/code><\/td>/);
  assert.ok(earlierStale.includes(`<span id="tell">Change ${stale} was not applied. After you proposed it, a row or the table changed. Nothing was written.`), 'the message for the agent, without the rows');
  assert.deepEqual(await s.agent.call('status', { change_id: stale }), staleStatus, 'the agent is told the same with the row and without it');
  const naPage = (await s.browser.open(notApplied)).html;
  checkTitled(naPage, 'not applied', changeTitle('Update 1 row in public.customers', 'not applied'));
  checkWhole(naPage, 'not applied', notApplied, 'banner');
  checkDecided(naPage, 'not applied');
  // Ruling U8 of the page states (20 December 2026) changed what stood here (the heading "Not
  // applied. Nothing was written." and Chopmark's reason in the agent's message box): the cause
  // is in the heading, as the stale and locked pages have it; the message for the agent is in the
  // box with Copy; Chopmark's own reason is not drawn in that box. The database's words stay on the page.
  const naBanner = /<section class="banner (?:info|warn|bad)" aria-labelledby="bnH">[\s\S]*?<\/section>/.exec(naPage)?.[0] ?? '';
  const naHeading = textOf(/<h3 id="bnH">([\s\S]*?)<\/h3>/.exec(naBanner)?.[1] ?? '');
  assert.match(naHeading, /^Not applied\./, 'the heading says Not applied');
  assert.ok(naHeading.replace(/^Not applied\.\s*/, '').replace(/Nothing was written\.?/, '').trim().length >= 10, `the heading names the cause: ${JSON.stringify(naHeading)}`);
  const naTell = /<div class="msgbox"><span id="tell">([^<]*)<\/span><button class="btn sm" type="button" data-copy="([^"]*)" data-copy-label="Message for the agent"/.exec(naBanner);
  assert.ok(naTell, `the message for the agent, in the box with Copy: ${naBanner.slice(0, 600)}`);
  assert.ok(naTell[1]!.includes(notApplied) && decodeHtml(naTell[2]!) === decodeHtml(naTell[1]!), 'the message names the change, and Copy copies it');
  for (const box of naBanner.matchAll(/<[a-z]+\b[^>]*\bclass="[^"]*\bmsgbox\b[^"]*"[^>]*>/g)) {
    assert.match(outer(naBanner, box.index!), /\sdata-copy="/, `Chopmark's own reason is drawn in a message box without Copy: ${box[0]}`);
  }
  assert.ok(textOf(naPage).includes('duplicate key value violates unique constraint'), "the database's own words are still on the page");
  const unknownPage = (await s.browser.open(unknown)).html;
  checkTitled(unknownPage, 'unknown', changeTitle('Update 1 row in public.customers', 'unknown'));
  checkWhole(unknownPage, 'unknown', unknown, 'banner');
  checkDecided(unknownPage, 'unknown');
  assert.match(unknownPage, /<h3 id="bnH">Checking whether this was written\.<\/h3>/);
  // Ruling U5 of the page states: a change Chopmark is still settling keeps "Checking", neutral.
  assert.match(unknownPage, /<div class="d-meta" data-status="unknown"><span class="chip(?: (?!warn\b|bad\b)[a-z]+)?"><svg [^>]*>[\s\S]*?<\/svg>Checking<\/span>/, 'the status chip: Checking, neutral');
  assert.match(unknownPage, /It asks <span class="mono"><span class="v">[^<]+<\/span><\/span> again every 2 seconds and marks this change Applied or Not applied\./);
  assert.match(unknownPage, /<h3 id="tlH">Timeline<\/h3>/);
  // What was to be written: the rows, and a safety check that ran but whose outcome is not known.
  assert.match(unknownPage, /<div class="fact"><div class="fact-l">Safety check<\/div><div class="fact-v plain">Run, but the outcome is not known yet<\/div><\/div>/);
  assert.match(unknownPage, /<table class="diff" aria-label="Rows in public\.customers">/);
  assert.match(unknownPage, /<span class="one" id="decInfo"><b>Checking whether the rows were written\.<\/b>/);
  // The safety advice while the outcome is not known (fix round 1, audit E9): no second
  // proposal yet, and the bar says why its choices are off.
  assert.match(unknownPage, /Do not ask the agent to propose it again yet, or the change may be made twice\./);
  assert.match(unknownPage, /<b>Checking whether the rows were written\.<\/b><span class="dk-only"> Approve and Reject are off until this settles\.<\/span>/);
  // Ruling R6 of the owner's decisions (21 December 2026): the decision bar of a change Chopmark is
  // still settling has a neutral icon, not the warning one. Ruling R1: such a change offers none of
  // the three actions that close a change Chopmark cannot decide.
  const checkingInfo = attrsOfElement(byClass(unknownPage, 'decide-info')[0] ?? '<div>').class ?? '';
  assert.doesNotMatch(checkingInfo, /\b(?:warn|bad)\b/, `the decision bar of a change Chopmark is still settling is not neutral: class "${checkingInfo}"`);
  for (const q of ['', '?in=history', '?decide=approve']) assert.deepEqual(offered((await s.browser.open(unknown, q)).html), [], `a change Chopmark is still settling offers none of the three actions (${q || 'the Inbox'})`);
  // The records' own note ("Unsigned.") is never shown; the receipt's honest one is (audit E15).
  for (const [what, html] of [['unknown', unknownPage], ['not applied', naPage]] as const) {
    assert.match(html, HONEST, what);
    assert.doesNotMatch(html, /Unsigned\./, what);
  }
  // A change that is not there.
  const missing = await s.browser.get(s.browser.path('/changes/00000000-0000-4000-8000-000000000000'));
  assert.equal(missing.status, 404);
  checkTitled(missing.text, 'not found', 'Not found · Chopmark');
  // The Inbox now: what needs a look, then what waits, with the count in the sidebar. It shows
  // its first change beside the list, under that change's title.
  const inbox = await page('/');
  checkTitled(inbox, 'inbox', titleOfPane(inbox));
  // Waiting: the large update, the delete, the insert and the one that clears a note. The
  // count of what needs a look is text, not a link (design section 24.13, S5).
  // Ruling R6 of the owner's decisions (21 December 2026) changed what stood here ("Checking"
  // under Needs a look and in its count, "3 need a look"): a change Chopmark is still settling is
  // not under Needs a look and not in its count. It sits where the approved mock puts it, with
  // the changes waiting for you, or in a group of its own; this case does not fix which.
  assert.match(inbox, /<h1 id="listH" tabindex="-1">Inbox<\/h1><span class="sub" id="waitSub">4 waiting<\/span>/);
  assert.match(inbox, /<span class="sub look">· 2 need a look<\/span>/, 'the header counts what needs a look, without the change Chopmark is still settling');
  assert.match(inbox, /<span>Inbox<\/span><span class="count"><span aria-hidden="true">4<\/span><span class="vh">4 waiting<\/span><\/span>/);
  const list = listPane(inbox);
  const groups = groupsOf(inbox);
  const needs = groups.find((g) => g.name === 'Needs a look');
  const waiting = groups.find((g) => g.name === 'Waiting for you');
  assert.ok(needs && waiting && groups.indexOf(needs) < groups.indexOf(waiting), `Needs a look, then Waiting for you: ${JSON.stringify(groups.map((g) => g.name))}`);
  assert.match(list, /<div role="group" aria-label="Needs a look, 2 changes"><div class="grp look" aria-hidden="true"><span>Needs a look<\/span><span class="n">2<\/span><\/div>/);
  assert.deepEqual([...needs.ids].sort(), [stale, notApplied].sort(), 'Needs a look holds the two that were not applied, not the change Chopmark is still settling');
  // Ruling R41 of the owner's decisions (Addendum 10, 22 December 2026) changed what stood here
  // (the change Chopmark is still settling was only asserted to be in the Inbox, in any group, and
  // "Waiting for you" was read without it: it held and counted five, "Waiting for you, 5 changes",
  // while the header and the badge said 4): it has a group of its own, headed "Being checked" with
  // its count, between "Needs a look" and "Waiting for you"; "Waiting for you" holds and counts only
  // the four changes that wait, as the header and the badge do.
  assert.deepEqual(beingCheckedProblems(inbox, [unknown]), [], 'R41: the change being checked has a group of its own');
  const waitingIds = waiting.ids;
  assert.equal(waitingIds.length, 4, 'Waiting for you holds the four changes that wait, and no other');
  // One status chip on each item that needs a look, with a short note; none on a change that waits (design section 24.14, D4).
  const item = (part: string, id: string) => new RegExp(`<a class="item" id="opt-${id}"[^>]*>[\\s\\S]*?</a>`).exec(part)?.[0] ?? '';
  assert.equal(needs.ids.map((id) => count(item(list, id), /<span class="chip(?: [a-z]+)?"><svg/)).reduce((a, b) => a + b, 0), 2);
  // Ruling U5 of the page states (20 December 2026) changed the chip asserted here: "Checking"
  // is kept for a change Chopmark is still settling by itself (this one: its page says Chopmark
  // asks again every 2 seconds), and is shown neutral, not with the warning chip.
  assert.match(item(list, unknown), /<span class="chip(?: (?!warn\b|bad\b)[a-z]+)?"><svg [^>]*>[\s\S]*?<\/svg>Checking<\/span><span class="i-note">whether it was written<\/span>/);
  assert.match(item(list, stale), /<span class="chip warn"><svg [^>]*>[\s\S]*?<\/svg>Not applied<\/span><span class="i-note">rows changed first<\/span>/);
  assert.match(item(list, notApplied), /<span class="chip warn"><svg [^>]*>[\s\S]*?<\/svg>Not applied<\/span><span class="i-note">nothing was written<\/span>/);
  assert.doesNotMatch(textOf(inbox), /Stale: not applied/);
  const waitingList = waitingIds.map((id) => item(list, id)).join('');
  assert.doesNotMatch(waitingList, /Waiting for you<\/span><\/span>|>(?:Applied|Rejected|Not applied|Checking)<\/span>/, 'no status chip on a change that waits');
  assert.equal(count(waitingList, /<span class="chip warn"><svg [^>]*>[\s\S]*?<\/svg>1 flagged value<\/span>/), 1, 'the change that clears a note has a flag');
  // That is the one chip on the changes that wait (fix round 1, audit E17: a chip followed by a
  // note slipped past the text match above).
  assert.equal(count(waitingList, /<span class="chip(?: [a-z]+)?"><svg/), 1, 'one chip on the changes that wait, the flag count');
  // Every status in every mode, over HTTP (fix round 1, audit M2): a decision form only for a
  // change waiting in the Inbox, in the mode asked for; then it is for the change the pane
  // shows, with the digest of its record.
  for (const [id, status] of [[del, 'pending'], [small, 'applied'], [rejected, 'rejected'], [stale, 'stale'], [notApplied, 'not applied'], [unknown, 'unknown']] as const) {
    const digest = (await s.browser.changeJson(id)).digest;
    assert.match(digest, /^[0-9a-f]{64}$/);
    for (const q of ['?decide=approve', '?decide=reject', '?in=history&decide=approve', '?in=history&decide=reject']) {
      const html = (await s.browser.open(id, q)).html;
      const forms = [...html.matchAll(/<form\b[^>]*\saction="([^"]*)\/(approve|reject)"[^>]*>([\s\S]*?)<\/form>/g)];
      const one = status === 'pending' && !q.includes('in=history');
      assert.equal(forms.length, one ? 1 : 0, `${status} ${q}: decision forms`);
      assert.equal(/<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="([^"]+)"/.exec(html)?.[1], id, `${status} ${q}: the pane`);
      for (const f of forms) {
        assert.equal(f[1], `${s.browser.prefix}/changes/${id}`, `${status} ${q}: the form's change`);
        assert.equal(f[2], q.includes('reject') ? 'reject' : 'approve', `${status} ${q}: the form's mode`);
        assert.ok(f[0].includes(` data-id="${id}"`), `${status} ${q}: the form names its change`);
        assert.equal(decodeHtml(/name="digest" value="([^"]*)"/.exec(f[3]!)?.[1] ?? ''), digest, `${status} ${q}: the record's digest`);
      }
    }
  }
});

test('history: every decided change, filters with their counts, pages of 50, day groups, an undo that names its change, and the real retention', async () => {
  // An applied change and its undo. History lists the decided changes, and pending ones are in
  // the Inbox (design section 26.4), so the changes for a second page are decided too.
  const id = await propose('20');
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  const undo = (await s.agent.call('propose_undo', { change_id: id, reason: 'Put it back.' })).change_id;
  for (let i = 30; i < 75; i++) assert.equal((await s.browser.decide(await propose(String(i)), 'reject', PASSPHRASE)).status, 303);
  assert.equal((await s.browser.decide(undo, 'reject', PASSPHRASE)).status, 303);
  const all = await page('/history');
  checkTitled(all, 'history', 'History · Chopmark');
  assert.match(all, /<h1 id="listH" tabindex="-1">History<\/h1><span class="sub">\d+ decisions<\/span>/);
  const decided = Number(/<span class="sub">(\d+) decisions<\/span>/.exec(all)![1]);
  assert.ok(decided > 50, `${decided} decisions: enough for a second page`);
  assert.match(all, /<div class="list" id="list" data-list="history" aria-labelledby="listH">/);
  // One status chip on every item (design section 24.14, D4), and no change still waiting.
  const items = [...listPane(all).matchAll(/<a class="item" id="opt-([0-9a-f-]+)" href="\/s\/[A-Za-z0-9_-]{43}\/changes\/([0-9a-f-]+)\?in=history"[^>]*>([\s\S]*?)<\/a>/g)];
  assert.equal(items.length, 50);
  for (const m of items) {
    assert.equal(m[1], m[2]);
    assert.equal(count(m[3]!, /<span class="chip(?: [a-z]+)?"><svg/), 1, `${m[1]}: one status chip`);
  }
  assert.doesNotMatch(listPane(all), /Waiting for you/);
  assert.match(all, /<div role="group" aria-label="Today, 50 changes"><div class="grp" aria-hidden="true"><span>Today<\/span><span class="n">50<\/span><\/div>/);
  assert.ok(all.includes(`<nav class="list-pages" aria-label="Pages of History"><span>1 to 50 of ${decided}</span><a class="link" href="${s.browser.prefix}/history?page=2">Next</a></nav>`), 'pages of 50');
  assert.match(all, /<p class="keep">Decided changes are kept for 30 days\.<\/p>/);
  // The filters, each a link with its count; All is the current one.
  assert.match(all, new RegExp(`<nav class="seg" aria-label="Show"><a class="sg" href="${s.browser.prefix}/history" aria-current="page">All<span class="n">${decided}</span></a><a class="sg" href="${s.browser.prefix}/history\\?status=applied">Applied<span class="n">\\d+</span></a><a class="sg" href="${s.browser.prefix}/history\\?status=rejected">Rejected<span class="n">\\d+</span></a><a class="sg" href="${s.browser.prefix}/history\\?status=not-applied">Not applied<span class="n">\\d+</span></a></nav>`));
  const second = await page('/history?page=2');
  checkTitled(second, 'history, page 2', 'History, page 2 · Chopmark');
  assert.ok(second.includes(`<span>51 to ${decided} of ${decided}</span><a class="link" href="${s.browser.prefix}/history?page=1">Previous</a></nav>`));
  // The count is the records', not the page's own, and the two pages hold every decided change
  // once (fix round 1, audit E11 and M5).
  const decidedIds = changeFiles(s.dataDir).filter((c) => c.status !== 'pending').map((c) => c.id as string);
  assert.equal(decided, decidedIds.length, 'the count of decisions');
  const idsOf = (html: string) => [...listPane(html).matchAll(/<a class="item" id="opt-([0-9a-f-]+)"/g)].map((m) => m[1]!);
  const [one, two] = [idsOf(all), idsOf(second)];
  assert.equal(one.length, 50);
  assert.equal(two.length, decided - 50);
  assert.equal(new Set([...one, ...two]).size, one.length + two.length, 'no change on both pages, or twice on one');
  assert.deepEqual([...one, ...two].sort(), decidedIds.sort(), 'every decided change, on one of the two pages');

  // An undo names the change it undoes, in the list and on its record. (Design section 24 put
  // an undo right under its change; History is now ordered by time, grouped by day, so that
  // order has no equivalent.)
  const short = id.slice(0, 8);
  assert.equal(count(all, new RegExp(`href="${s.browser.prefix}/changes/${undo}\\?in=history"`)), 1);
  assert.match(item(all, undo), new RegExp(`<span class="i-note">undoes <span class="mono">${short}</span></span>`));
  const undoRecord = await page(`/changes/${undo}?in=history`);
  checkTitled(undoRecord, 'history, the undo', changeTitle('Update 1 row in public.customers', 'rejected', 'History'));
  assert.ok(undoRecord.includes(`<p class="d-sub undo-of">Undo of <a class="link" href="${s.browser.prefix}/changes/${id}?in=history">${short}</a>: puts back the values it changed. Nothing else changes.</p>`));
  const applied = await page('/history?status=applied');
  checkTitled(applied, 'history, applied', 'History, Applied · Chopmark');
  assert.match(applied, /<a class="sg" href="\/s\/[A-Za-z0-9_-]{43}\/history\?status=applied" aria-current="page">Applied/);
  const pending = await page('/history?status=pending');
  checkPage(pending, 'history, pending');
  const none = await page('/history?status=unknown&page=9');
  // One message, in the list, with the note on how long decisions are kept (design section
  // 26.14, craft S17); the detail pane says nothing.
  assert.match(none, /<div class="list-empty hist-empty"><p>Nothing matches\.<\/p><p class="keep">Decided changes are kept for \d+ days?\.<\/p><\/div>/);
  assert.equal((none.match(/Decided changes are kept/g) ?? []).length, 1);
  assert.match(none, /<section class="detail-pane" id="detail" aria-label="Change"><header class="pane-head dh"><div class="dh-in"><\/div><\/header><div class="dscroll"><\/div><\/section>/);
  // The way back to every decision is the All filter.
  assert.match(none, /<a class="sg" href="\/s\/[A-Za-z0-9_-]{43}\/history">All<span class="n">\d+<\/span><\/a>/);
});

/** A list item, whole. */
function item(html: string, id: string): string {
  return new RegExp(`<a class="item" id="opt-${id}"[^>]*>[\\s\\S]*?</a>`).exec(html)?.[0] ?? '';
}

test('decided inserts and deletes are records: "Rows inserted" and "Rows deleted", and nothing says what approving will do', async () => {
  // Design section 24.13, M8. The table has no estimate (autovacuum is off for it, see SCHEMA), so
  // the delete's fact is the count alone.
  const estimate = (await s.db.query("SELECT reltuples::bigint::text AS n FROM pg_catalog.pg_class WHERE oid = 'public.customers'::pg_catalog.regclass")).rows[0].n;
  assert.equal(estimate, '-1', 'Postgres has no estimate of the table');
  const ins = (await s.agent.call('propose', { table: 'public.customers', reason: 'Add row 82.', operations: [{ insert: { id: '82', plan: 'free', note: null } }] })).change_id;
  const del = (await s.agent.call('propose', { table: 'public.customers', reason: 'Remove row 79.', operations: [{ delete: { id: '79' } }] })).change_id;
  for (const [id, rows, done, word] of [
    [ins, 'Rows inserted', 'inserted', 'inserted row'],
    [del, 'Rows deleted', 'deleted', 'deleted row'],
  ]) {
    assert.equal((await s.browser.decide(id!, 'approve', PASSPHRASE)).status, 303);
    // In the Inbox, where it was decided, and as History's record.
    for (const q of ['', '?in=history']) {
      const html = (await s.browser.open(id!, q)).html;
      checkPage(html, `${rows} ${q}`);
      checkDecided(html, `${rows} ${q}`);
      assert.ok(html.includes(`<div class="fact"><div class="fact-l">${rows}</div><div class="fact-v"><span class="big">1</span></div></div>`), `${rows} ${q}`);
      assert.ok(html.includes(`<h3 id="rcH">Applied. 1 row ${done}.</h3>`), `${rows} ${q}`);
      assert.ok(html.includes(`<span class="vh">${word} 1</span>`), `${rows} ${q}`);
    }
  }
});

test('stale: every row that had changed is named and marked, a row that is gone too; a record of the build before, with one row, still shows', async () => {
  // Design section 24.15, M2: four rows; 76 changed in the column the change sets and in one it
  // leaves as it is (to a text with a character that does not show), 78 deleted.
  const stale = (await s.agent.call('propose', { table: 'public.customers', reason: 'Four plans.', operations: [75, 76, 77, 78].map((id) => ({ key: { id: String(id) }, set: { plan: 'gold' } })) })).change_id;
  await s.db.query("UPDATE customers SET plan = 'silver', note = 'now\u200bhere' WHERE id = 76");
  await s.db.query('DELETE FROM customers WHERE id = 78');
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  // What the agent is told is as before: the first row that differs, in the same words.
  const status = await s.agent.call('status', { change_id: stale });
  assert.equal(status.status, 'stale');
  assert.equal(status.status_reason, 'The row with primary key ["76"] changed since the review: column "plan" was "free" and is now "silver". Nothing was written.');
  assert.equal(status.next_step, 'Propose the change again from the current data: read the rows first. Nothing was written.');
  assert.deepEqual(Object.keys(status).sort(), ['action', 'change_id', 'history', 'kind', 'next_step', 'person_message', 'receipt', 'recovery', 'review_url', 'status', 'status_reason', 'table', 'undo_of']);
  const band = (html: string) => /<section class="banner warn" aria-labelledby="bnH"><svg [\s\S]*?<\/svg><div><h3 id="bnH">([\s\S]*?)<\/h3>/.exec(html)?.[1] ?? '';
  const targets = (html: string) => {
    for (const m of band(html).matchAll(/href="#([^"]+)"/g)) {
      const tag = new RegExp(`<[a-z0-9]+\\b[^>]*\\sid="${m[1]}"[^>]*>`).exec(html)?.[0];
      assert.ok(tag && /tabindex="-1"/.test(tag), `the banner's link to ${m[1]} leads to a target that takes focus`);
    }
  };
  const planSaid = '<div class="dv-now">' + WARN_MARK + '<span class="note flag" data-changed="since"><span class="vh">plan changed since: </span>Now <code>silver</code>, was <code>free</code> when proposed</span></div>';
  const noteSaid = '<div class="dv-now">' + WARN_MARK + '<span class="note flag" data-changed="since"><span class="vh">note changed since: </span>Now <code>now<span class="tok" data-u="U+200B" title="a character that does not show"><span class="vh">\u200b</span></span>here</code>, was <code>note 76</code> when proposed</span></div>';
  const goneSaid = /<td class="gone-cell" colspan="2" id="gone-3" tabindex="-1"><span class="note flag" data-changed="gone"><svg [\s\S]*?<\/svg>This row no longer exists, or its key changed\.<\/span><\/td><\/tr>/;
  const table = (await s.browser.open(stale)).html;
  checkTitled(table, 'stale, two rows', changeTitle('Update 4 rows in public.customers', 'stale'));
  checkDecided(table, 'stale, two rows');
  // The rows by their number in the table (design section 26.6), each a link to where it is.
  assert.equal(band(table), 'Not applied. Row <a class="link" href="#c-1-1">2</a> changed after the agent proposed this, and row <a class="link" href="#gone-3">4</a> no longer exists.');
  targets(table);
  assert.ok(table.includes(`<tr class="r-stale" id="row-1">`));
  assert.match(table, /<td class="c-chg c-stale" data-col="plan" data-kind="asked" id="c-1-1" tabindex="-1">/);
  assert.ok(table.includes(planSaid), 'plan');
  assert.ok(table.includes(`<td class="u c-stale" data-col="note" data-kind="unchanged" id="c-1-2" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">note</span></span><code data-text="">note 76</code>${noteSaid}</td>`), 'note');
  assert.match(table, /<tr class="r-stale r-gone" id="row-3"><td class="g">4<\/td><th scope="row" class="k r" data-col="id"><svg [\s\S]*?<\/svg><code data-text="">78<\/code><\/th>/);
  assert.match(table, goneSaid, 'the row that is gone');
  assert.equal(count(table, /data-changed="/), 3);
  assert.doesNotMatch(table, /id="c-[023]-2"/, 'rows 75, 77 and 78 are not marked in note');
  assert.ok(table.includes(`<span id="tell">Change ${stale} was not applied. After you proposed it, row id 76 changed and row id 78 was deleted or its key changed. Nothing was written. Read the current rows of public.customers and propose again.</span>`), 'the message for the agent names the rows by their keys');
  // The cards view of design section 24 is gone: on a phone the stylesheet draws this same
  // table as cards (design section 26.1), so the same marks serve both.
  // The record: every changed row, outside the digest; the one-row field of the build before is not written.
  await s.agent.close();
  await s.server.stop();
  const path = join(s.dataDir, 'changes', `${stale}.json`);
  const record = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(record.staleRows, {
    rows: [
      { row: 1, cells: [{ column: 1, now: 'silver' }, { column: 2, now: 'now\u200bhere' }], moreCells: 0 },
      { row: 3, gone: true, cells: [], moreCells: 0 },
    ],
    moreRows: 0,
  });
  assert.equal(record.staleRow, undefined);
  assert.equal(record.digest, record.authorisation.digest, 'the digest is the one approved');
  // As the build before this one wrote it: the first row only, and a count of the others.
  delete record.staleRows;
  record.staleRow = { row: 1, cells: [{ column: 1, now: 'silver' }, { column: 2, now: 'now\u200bhere' }], moreCells: 0, moreRows: 1 };
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  const earlier = (await s.browser.open(stale)).html;
  checkTitled(earlier, 'stale, one-row record', changeTitle('Update 4 rows in public.customers', 'stale'));
  assert.equal(band(earlier), 'Not applied. Row <a class="link" href="#c-1-1">2</a> changed after the agent proposed this, and 1 more row changed too.');
  targets(earlier);
  assert.equal(count(earlier, /data-changed="since"/), 2);
  assert.doesNotMatch(earlier, /data-changed="gone"|id="gone-3"/, 'the record does not name the row that is gone');
  assert.deepEqual(await s.agent.call('status', { change_id: stale }), status, 'the agent is told the same with either record');
});

test('the stylesheet holds what the markup cannot show: forced colours, an id on one line, the database label not cut', async () => {
  // Design section 24.13, F2, AR1, M1 and AR4, as design section 26.2's stylesheet keeps them.
  const style = /<style>([\s\S]*?)<\/style>/.exec(await page('/'))![1]!;
  const forcedBlocks = style.split('@media (forced-colors:active){').slice(1).map((b) => b.slice(0, b.indexOf('\n}')));
  const forced = forcedBlocks.join('\n');
  // In forced colours the current place, the current filter, the selected change and the
  // current page of rows are marked with Highlight; a link that is not current has no mark.
  assert.ok(forced.includes('.nav-item[aria-current=page]::before{forced-color-adjust:none;background:Highlight}'), 'the current place');
  assert.ok(forced.includes('.seg a[aria-current=page]{outline:2px solid Highlight;outline-offset:-2px}'), 'the current filter');
  assert.ok(forced.includes('.item[aria-current=true]{outline:2px solid Highlight;outline-offset:-2px}'), 'the selected change');
  assert.ok(forced.includes('.pg[aria-current=page]{outline:2px solid Highlight;outline-offset:-2px}') || forced.includes('.seg button[aria-pressed=true],.pg[aria-current=page]{outline:2px solid Highlight;outline-offset:-2px}'), 'the current page of rows');
  for (const rule of forced.split('\n')) {
    const selectors = rule.split('{')[0]!.split(',').map((x) => x.trim());
    for (const sel of selectors) {
      if (/^\.(?:nav-item|seg a|item|pg)\b/.test(sel) && /Highlight/.test(rule)) assert.match(sel, /\[aria-(?:current|selected)=/, `tabs not current: no mark (${sel})`);
    }
  }
  assert.ok(forced.includes('.dbox::before,.dbox::after{background:CanvasText;forced-color-adjust:none}'), 'the disclosure signs survive');
  // A removed and an added value keep a mark of their own where colours are forced.
  assert.ok(forced.includes('.del{text-decoration:line-through}') && forced.includes('.ins{text-decoration:underline}'), 'before and after');
  // An id on one line: History's id column is gone; an undo's note names its change's id on one line.
  assert.match(style, /\n\.i-l3 \.mono,\.i-note\{[^}]*white-space:nowrap[^}]*\}\n/, 'an undo note\'s id on one line');
  // Design section 24.14, D10 drew a ring on a target reached by a link (:target); design
  // section 26.2's stylesheet has no :target rule. A target takes focus (tabindex -1), and
  // focus draws the ring.
  assert.ok(style.includes('\n:focus-visible{outline:2px solid var(--focus);outline-offset:2px}\n'), 'the focus ring');
  // Design section 24.15: an open fold hides its first part (M3); digests in two lines (S10);
  // code points kept with their brackets (S11); a chip as wide as its word (S1).
  for (const rule of [
    ':has(> details.more[open])>code.cut{display:none}',
    'details.more .c,details.more[open] .o{display:none}',
    'details.more[open] .c{display:inline}',
    '.digest{display:inline-block;max-width:32ch;overflow-wrap:anywhere}',
    '.nw{white-space:nowrap}',
  ]) {
    assert.ok(style.includes(`\n${rule}\n`), rule);
  }
  assert.doesNotMatch(/\n\.chip\{[^}]*\}/.exec(style)![0], /min-width/, 'S1');
  // The message box can be made taller to read a message whole (S4: design section 26.2 has
  // no field-sizing; the field can be resized).
  assert.match(style, /\n\.rej textarea\{[^}]*resize:vertical[^}]*\}/, 'S4');
  // The database label is never cut (design section 24.13, AR4): no rule cuts the database's
  // name or address with an ellipsis, in the sidebar or in Technical details.
  const rules = [...style.matchAll(/(?:^|\n)\s*([^{}\n@][^{}]*)\{([^}]*)\}/g)].map((m) => ({ selectors: m[1]!.split(',').map((x) => x.trim()), body: m[2]! }));
  const cut = rules.filter((r) => /text-overflow:ellipsis/.test(r.body) && r.selectors.some((sel) => /^(?:\.ws(?:-[a-z]+)?|\.ws-t \S+|\.kv dd \.mono|\.kv dd)$/.test(sel)));
  assert.deepEqual(cut.map((r) => `${r.selectors.join(',')}{${r.body}}`), [], 'the database label is never cut');
  // At full strength again (fix round 1, audit E1; design section 26.14, C9): every rule in the
  // stylesheet that ends text with an ellipsis is one of a short list, list items and a phone
  // card's label, where the whole text is one step away. Any new one fails here until someone
  // looks at it. A name a decision rests on, the database's name and address in the bar across
  // the app and in the decision bar among them, is never cut.
  const mayCut = ['.ph-t', '.i-tbl', '.i-l2', '.i-l3 .mono,.i-note', '.diff td.lbl'];
  const ellipsis = rules.filter((r) => /text-overflow:\s*ellipsis/.test(r.body)).map((r) => r.selectors.join(','));
  assert.ok(ellipsis.length >= mayCut.length, 'the check finds the rules it is about');
  for (const selector of ellipsis) assert.ok(mayCut.includes(selector), `${selector} cuts its text with an ellipsis`);
  for (const selector of mayCut) assert.ok(ellipsis.includes(selector), `${selector} is on the list but cuts nothing: take it off`);
  assert.equal(style.split('text-overflow').length - 1, ellipsis.length, 'no ellipsis outside a rule the scan reads');
  for (const name of ['.sysbar', '.decide-info', '.ws', '.kv', '.th-n', '.d-title', '.f-where', '.chip.col']) {
    assert.ok(!ellipsis.some((selector) => selector.split(',').some((one) => one.trim().startsWith(name))), `${name} is never cut`);
  }
  for (const selector of ['.sysbar span', '.decide-info .one', '.ws-n', '.ws-s', '.d-title', '.diff th .th-n', '.f-where']) {
    assert.ok(rules.some((r) => r.selectors.includes(selector) && /overflow-wrap:anywhere|white-space:normal/.test(r.body)), `${selector} wraps`);
  }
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
  // Unlock then says "Locked." (walk-through F17); the address asks only for those words.
  assert.equal(locked.headers.location, '/?locked=1');
  const lockedPage = await rawRequest(s.port, 'GET', '/?locked=1', { Host: `localhost:${s.port}` });
  assert.match(lockedPage.text, /<p class="u-locked" data-say="Locked\.">Locked\. Nothing waiting is lost\.<\/p>/);
  assert.doesNotMatch(lockedPage.text, /waiting<\/span>|class="side"|id="list"|data-id=/, 'nothing of any change');
  // The old cookie and path no longer reach anything: the passphrase page, and no Inbox.
  const after = await rawRequest(s.port, 'GET', person.path('/'), { Host: `localhost:${s.port}`, Cookie: cookie });
  assert.match(after.text, /action="\/unlock"/);
  assert.doesNotMatch(after.text, /waiting|class="side"|id="list"|data-id=/);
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
  assert.equal(/<title>([\s\S]*?)<\/title>/.exec(last!.text)![1], 'Too many tries · Unlock · Chopmark');
  const wait = Number(last!.headers['retry-after']);
  assert.ok(wait > 0);
  const said = wait < 60 ? `${wait} s` : wait % 60 === 0 ? `${wait / 60} min` : `${Math.floor(wait / 60)} min ${wait % 60} s`;
  assert.ok(last!.text.includes(`<p class="u-err" id="unlock-err" tabindex="-1" data-wait="${wait}" data-say="Too many tries. Wait ${said}.">Too many tries. Wait ${said}.</p>`), 'the wait, as Retry-After says it');
  // The field and the button are off until the wait is over.
  assert.match(last!.text, /<input id="passphrase" name="passphrase" type="password" autocomplete="current-password" required autofocus aria-invalid="true" aria-describedby="unlock-err" disabled>/);
  assert.match(last!.text, /<button class="btn primary xl" type="submit" data-keys="Enter" disabled>Unlock/);
});
