// MG-PAGE-L-01 (TESTCASES.md): the document pages over HTTP from real changes (an update, an
// insert, a delete, a stale change, a receipt), with the rows pages' rules: the words of plan
// 7.10, escaping, the same policy header as every page, the decision form only where it
// belongs. The pane's markup is tested in detail in src/engine/documents/tests_pane.rs; this
// file checks that the served pages are that pane, for changes the server really made.
//
// Assumptions: A1 to A11 (ASSUMPTIONS.md).

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { decodeHtml } from '../helpers/chopmark.ts';
import { i32, oid, str, type Field } from './helpers/bson.ts';
import { SKIP_WITHOUT_SERVER } from './helpers/mongo-server.ts';
import { approve, ownerSet, PASSPHRASE, startMongoScenario, type MongoScenario } from './helpers/scenario.ts';

const id = (n: number) => `6566a1b2c3d4e5f6012345${n.toString(16).padStart(2, '0')}`;
const order = (n: number): Field[] => [['_id', oid(id(n))], ['status', str('open')], ['qty', i32(100)], ['<script>alert(1)</script>', str('x‮y')]];

describe('document pages on MongoDB', { skip: SKIP_WITHOUT_SERVER }, () => {
  let s: MongoScenario;
  before(async () => {
    s = await startMongoScenario({ collections: [{ name: 'orders', docs: [order(1), order(2), order(3)] }], tables: ['shop.orders'] });
  });
  after(async () => {
    await s?.stop();
  });

  function common(html: string, what: string): string {
    assert.equal(html.match(/<h2/g)?.length, 1, `${what}: one h2`);
    assert.ok(!/<script>alert/i.test(html), `${what}: a field name is never markup`);
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), `${what}: the name, escaped`);
    assert.ok(html.includes('data-u="U+202E"'), `${what}: the hidden control as a token`);
    return decodeHtml(html.replace(/<[^>]+>/g, ' '));
  }

  test('MG-PAGE-L-01 an update, an insert and a delete are drawn as plan 7.10 says, with the same policy as every page', async () => {
    const upd = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Order 1 is paid.', operations: [{ key: { _id: { $oid: id(1) } }, set: { status: 'paid', qty: '100' } }] });
    const page = await s.browser.get(s.browser.path(`/changes/${upd.change_id}`));
    const text = common(page.text, 'update');
    for (const said of ['Update 1 document in shop.orders', 'Fields that change', 'Writes only if this document is exactly as the agent read it', 'was int32 100, becomes string "100"', 'Approve 1 document']) {
      assert.ok(text.includes(said), `update says ${said}`);
    }
    const home = await s.browser.get(s.browser.path('/'));
    assert.equal(page.headers['content-security-policy'], home.headers['content-security-policy'], 'the policy of every page');
    const ins = await s.agent.call('propose', { collection: 'shop.orders', reason: 'New.', operations: [{ insert: { status: 'new' } }] });
    const insText = decodeHtml((await s.browser.open(ins.change_id)).html.replace(/<[^>]+>/g, ' '));
    for (const said of ['Insert 1 document into shop.orders', 'Filled in by Chopmark', 'new ObjectId, made when proposed']) assert.ok(insText.includes(said), `insert says ${said}`);
    const del = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Gone.', operations: [{ delete: { _id: { $oid: id(2) } } }] });
    const delText = common((await s.browser.open(del.change_id)).html, 'delete');
    assert.ok(delText.includes('MongoDB keeps no record of which documents point at these, so Chopmark cannot tell whether anything still refers to them'));
    const approveMode = await s.browser.open(upd.change_id, '?decide=approve');
    assert.ok(decodeHtml(approveMode.html).includes('Passphrase to write 1 document'));
    assert.ok(approveMode.digest.length > 0);
  });

  test('MG-PAGE-L-01 a stale change and a receipt', async () => {
    const p = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Order 3.', operations: [{ key: { _id: { $oid: id(3) } }, set: { status: 'paid' } }] });
    await ownerSet(s.owner, 'orders', oid(id(3)), [['status', str('void')]]);
    assert.equal((await approve(s, p.change_id)).status, 'stale');
    const staleText = common((await s.browser.open(p.change_id)).html, 'stale');
    assert.match(staleText, /changed after the agent proposed this/);
    assert.ok(!(await s.browser.open(p.change_id)).html.includes('name="digest"'), 'no decision form on a decided change');
    const q = await s.agent.call('propose', { collection: 'shop.orders', reason: 'Order 1 back.', operations: [{ key: { _id: { $oid: id(1) } }, set: { status: 'open' } }] });
    await s.browser.decide(q.change_id, 'approve', PASSPHRASE);
    const receipt = decodeHtml((await s.browser.open(q.change_id)).html);
    assert.match(receipt, /Applied/);
    assert.ok(!/Transaction\s*<\/dt>|>Transaction</.test(receipt), 'no transaction id is shown on MongoDB (plan 3.1, Receipts)');
  });
});
