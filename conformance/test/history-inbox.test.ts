// Design section 24.12: the Inbox and History take their rows from the store's index alone,
// so their work is bounded by what they show; Needs attention shows at most 50 changes and
// says how many more there are; History shows every change exactly once, an undo of an
// undo included.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Browser, connectAgent, decodeHtml, startServer } from './helpers/chopmark.ts';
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
  const { html } = await page('/history');
  for (const id of [a, b, c]) {
    assert.equal((html.match(new RegExp(`href="\\./changes/${id}"`, 'g')) ?? []).length, 1, `change ${id.slice(0, 8)} is shown once`);
  }
  // One page: the count only, no buttons that do nothing (design section 24.13, S9).
  assert.match(html, /<p class="paging meta">3 changes<\/p>/);
  assert.doesNotMatch(html, /aria-disabled="true">Previous/);
  // Each id is one code element, in its own cell (M1: the stylesheet keeps it on one line).
  assert.match(html, new RegExp(`<td class="id" role="cell"><code>${a.slice(0, 8)}</code><span class="go" aria-hidden="true">→</span></td>`));
  // B sits under A; C, an undo of an undo, is its own row and says what it undoes.
  // The table says its roles: it becomes blocks on a phone (design section 24.13, AR7).
  assert.match(html, new RegExp(`<tr class="r has-undo" role="row">[\\s\\S]*?href="\\./changes/${a}"[\\s\\S]*?</tr><tr class="r undo" role="row">[\\s\\S]*?href="\\./changes/${b}"`));
  const row = new RegExp(`<tr class="r" role="row"><td class="t" role="cell">[^<]*</td><td class="st" role="cell">[\\s\\S]*?href="\\./changes/${c}"[\\s\\S]*?</tr>`).exec(html)?.[0] ?? '';
  assert.match(decodeHtml(row.replace(/<[^>]*>/g, ' ')), new RegExp(`undoes\\s+${b.slice(0, 8)}`));
});

test('inbox: Needs attention shows at most 50, says how many more and links to them; the Inbox and History read no record per row', async () => {
  const stale = (await s.agent.call('propose', { table: 'public.plans', reason: 'Row 2 to team.', operations: [{ key: { id: '2' }, set: { plan: 'team' } }] })).change_id;
  await s.db.query("UPDATE plans SET plan = 'trial' WHERE id = 2");
  assert.equal((await s.browser.decide(stale, 'approve', PASSPHRASE)).status, 303);
  await s.agent.close();
  await s.server.stop();
  // 54 more changes that went stale just now, copies of that record under new ids.
  const dir = join(s.dataDir, 'changes');
  const template = JSON.parse(readFileSync(join(dir, `${stale}.json`), 'utf8'));
  const copies: string[] = [];
  for (let i = 0; i < 54; i++) {
    const id = randomUUID();
    copies.push(id);
    writeFileSync(join(dir, `${id}.json`), JSON.stringify({ ...template, id, reason: `Copy ${i}.`, updatedAt: new Date().toISOString() }, null, 2) + '\n', { mode: 0o600 });
  }
  s.server = await startServer({ cwd: s.projectDir, dir: s.dataDir, port: s.port });
  s.agent = await connectAgent(s.server.base, s.token);
  s.browser = await Browser.unlocked(s.port, PASSPHRASE);
  // A record that can no longer be read: the pages that list it use the index, not the file.
  writeFileSync(join(dir, `${copies[0]}.json`), '{ not a record', { mode: 0o600 });
  const inbox = await page('/');
  assert.equal(inbox.status, 200, inbox.html.slice(0, 200));
  const needs = /<section class="dsec" aria-labelledby="needs-h"[\s\S]*?<\/section>/.exec(inbox.html)?.[0] ?? '';
  assert.equal((needs.match(/<a class="irow"/g) ?? []).length, 50, 'Needs attention shows 50');
  assert.match(needs, /<p class="line">5 more need attention\. <a href="\.\/history\?status=attention">See them in History<\/a><\/p>/);
  assert.match(inbox.html, /<span class="dot" aria-hidden="true">·<\/span> 55 need attention<\/h1>/);
  const history = await page('/history?status=attention');
  assert.equal(history.status, 200);
  assert.match(history.html, /1 to 50 of 55/);
  assert.match(history.html, /<title>History, needs attention · Chopmark<\/title>/);
  const all = await page('/history?page=2');
  assert.equal(all.status, 200);
});
