// Design sections 24.12 and 26.4: the Inbox and History take their lists from the store's
// index alone, so their work is bounded by what they show (and the one change shown beside
// the list); Needs a look shows at most 50 changes and says how many more there are; History
// shows every decided change exactly once, an undo of an undo included.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, startServer } from './helpers/chopmark.ts';
import { digestOf } from './helpers/edited-record.ts';
import { PASSPHRASE, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE plans (id integer PRIMARY KEY, plan text);
INSERT INTO plans SELECT g, 'free' FROM generate_series(1, 9) g;
`;

let s: Scenario;

before(async () => {
  s = await startScenario({ schema: SCHEMA, tables: ['public.plans'] });
});

after(async () => {
  await s?.stop();
});

async function page(path: string): Promise<{ status: number; html: string }> {
  const r = await s.browser.get(s.browser.path(path));
  return { status: r.status, html: r.text };
}

test('history: an undo, an undo of that undo, and the change are each shown exactly once', async () => {
  const a = (await s.agent.call('propose', { table: 'public.plans', reason: 'Upgrade row 1.', operations: [{ key: { id: '1' }, set: { plan: 'pro' } }] })).change_id;
  assert.equal((await s.browser.decide(a, 'approve', PASSPHRASE)).status, 303);
  const b = (await s.agent.call('propose_undo', { change_id: a, reason: 'Put it back.' })).change_id;
  assert.equal((await s.browser.decide(b, 'approve', PASSPHRASE)).status, 303);
  const c = (await s.agent.call('propose_undo', { change_id: b, reason: 'Upgrade it after all.' })).change_id;
  // History lists decided changes; a pending one is in the Inbox (design section 26.4).
  assert.equal((await s.browser.decide(c, 'reject', PASSPHRASE)).status, 303);
  const { html } = await page('/history');
  // The list, without the change shown beside it (whose summary links to the change it undoes).
  const list = /<div class="list" id="list" data-list="history"[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  for (const id of [a, b, c]) {
    assert.equal((list.match(new RegExp(`href="${s.browser.prefix}/changes/${id}\\?in=history"`, 'g')) ?? []).length, 1, `change ${id.slice(0, 8)} is shown once`);
  }
  assert.equal((list.match(/<a class="item" /g) ?? []).length, 3);
  // One page: the count only, no pages that do nothing (design section 24.13, S9).
  assert.match(html, /<h1 id="listH" tabindex="-1">History<\/h1><span class="sub">3 decisions<\/span>/);
  assert.doesNotMatch(html, /class="list-pages"|aria-disabled="true">Previous/);
  // Each undo names the change it undoes by the first 8 characters of its id, one element
  // that the stylesheet keeps on one line. (History's id column of design section 24 is gone:
  // the list names a change by what it does; the change beside it shows its id.)
  const item = (id: string) => new RegExp(`<a class="item" id="opt-${id}"[^>]*>[\\s\\S]*?</a>`).exec(list)?.[0] ?? '';
  assert.match(item(b), new RegExp(`<span class="i-note">undoes <span class="mono">${a.slice(0, 8)}</span></span>`));
  assert.match(item(c), new RegExp(`<span class="i-note">undoes <span class="mono">${b.slice(0, 8)}</span></span>`));
  assert.doesNotMatch(item(a), /undoes/);
  // Design section 24 put B under A; History is now ordered by when each was decided, newest
  // first (design section 26.4), so C, an undo of an undo, comes first, each its own item.
  assert.ok(list.indexOf(`id="opt-${c}"`) < list.indexOf(`id="opt-${b}"`) && list.indexOf(`id="opt-${b}"`) < list.indexOf(`id="opt-${a}"`), 'newest first');
});

test('inbox: Needs a look shows at most 50, says how many more and links to them; the Inbox and History read no record per row', async () => {
  const stale = (await s.agent.call('propose', { table: 'public.plans', reason: 'Row 2 to team.', operations: [{ key: { id: '2' }, set: { plan: 'team' } }] })).change_id;
  await s.db.query("UPDATE plans SET plan = 'trial' WHERE id = 2");
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  await s.agent.close();
  await s.server.stop();
  // 54 more changes that went stale just now, copies of that record under new ids.
  const dir = join(s.dataDir, 'changes');
  const template = JSON.parse(readFileSync(join(dir, `${stale}.json`), 'utf8'));
  const copies: string[] = [];
  // Each copy a millisecond after the one before, so the order of the lists is known: the
  // pages show the newest first, and the change shown beside a list is its first one.
  const base = Date.now();
  for (let i = 0; i < 54; i++) {
    const id = randomUUID();
    copies.push(id);
    const copy = { ...template, id, reason: `Copy ${i}.`, updatedAt: new Date(base + i).toISOString() };
    copy.digest = digestOf(copy);
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(copy, null, 2) + '\n', { mode: 0o600 });
  }
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  // A record that can no longer be read: the pages that list it use the index, not the file.
  writeFileSync(join(dir, `${copies[0]}.json`), '{ not a record', { mode: 0o600 });
  const inbox = await page('/');
  assert.equal(inbox.status, 200, inbox.html.slice(0, 200));
  const needs = /<div role="group" aria-label="Needs a look, 55 changes">[\s\S]*?<\/p><\/div>/.exec(inbox.html)?.[0] ?? '';
  assert.equal((needs.match(/<a class="item"/g) ?? []).length, 50, 'Needs a look shows 50');
  assert.match(needs, /<p class="list-more">5 more need a look\. <a class="link" href="\/s\/[A-Za-z0-9_-]{43}\/history\?status=attention">See them in History<\/a><\/p>/);
  assert.match(inbox.html, /<span class="sub look">· 55 need a look<\/span>/);
  const history = await page('/history?status=attention');
  assert.equal(history.status, 200);
  assert.match(history.html, /<span>1 to 50 of 55<\/span>/);
  assert.match(history.html, /<title>History, needs a look · Chopmark<\/title>/);
  // The record that cannot be read is the oldest copy: listed on History's second page, after
  // the change shown beside it, and the page is still whole.
  const all = await page('/history?page=2');
  assert.equal(all.status, 200);
  assert.match(all.html, new RegExp(`<a class="item" id="opt-${copies[0]}" `), 'the record that cannot be read is listed');
  assert.doesNotMatch(all.html, new RegExp(`<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="${copies[0]}"[ >]`), 'it is not the change shown beside the list');
  assert.match(all.html, /<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="[0-9a-f-]+" data-here="[^"]+">/, 'a change is shown beside the list');
  // Fix round 1 (audit E3): the record above is the oldest copy, which the Inbox never shows,
  // so it proved nothing about the Inbox. A record that cannot be read among the 50 it shows:
  // still listed, from the index, and the page is whole.
  writeFileSync(join(dir, `${copies[30]}.json`), '{ not a record', { mode: 0o600 });
  const shown = await page('/');
  assert.equal(shown.status, 200, shown.html.slice(0, 200));
  assert.match(shown.html, new RegExp(`<a class="item" id="opt-${copies[30]}" `), 'listed in Needs a look, from the index');
  assert.match(shown.html, new RegExp(`<section class="detail-pane" id="detail" aria-labelledby="dTitle" data-id="${copies[53]}" `), 'the first change, readable, is shown beside the list');
  // And the first one, which the Inbox and History show beside their lists (design section
  // 26.11): each page is still whole, says so where the change would be, and the change's own
  // address answers 500.
  writeFileSync(join(dir, `${copies[53]}.json`), '{ not a record', { mode: 0o600 });
  for (const path of ['/', '/history', '/history?status=attention']) {
    const first = await page(path);
    assert.equal(first.status, 200, `${path}: ${first.html.slice(0, 200)}`);
    assert.equal(/<a class="item" id="opt-([0-9a-f-]+)" /.exec(first.html)?.[1], copies[53], `${path}: the record that cannot be read is first`);
    assert.match(first.html, /<p>Chopmark could not read this change's record\. The other changes in the list can be opened\.<\/p>/, path);
    assert.equal((first.html.match(/<a class="item"/g) ?? []).length, 50, `${path}: the list is whole`);
  }
  for (const path of [`/changes/${copies[53]}`, `/changes/${copies[53]}?in=history`]) {
    const asked = await page(path);
    assert.equal(asked.status, 500, path);
    assert.match(asked.html, /Chopmark could not read its records\./, path);
  }
  // A readable change of the same list still opens.
  assert.equal((await page(`/changes/${copies[52]}`)).status, 200);
});
