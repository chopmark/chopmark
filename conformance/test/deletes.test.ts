// Design section 23: deletes (D6, A5, A6, A7). A table can be deleted from only when
// every foreign key that points at it comes from this table or a chosen table without
// row-level security, and does nothing on delete (NO ACTION or RESTRICT); not validated
// keys and partitions' copies count. The rows are compared with the review, then one
// DELETE removes the whole key set and returns each row, which must be the reviewed row.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, changeFiles, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE plain (id integer PRIMARY KEY, v text, c char(4));
INSERT INTO plain VALUES (1, 'a', 'x'), (2, 'b', 'y'), (3, 'c', 'z'), (4, 'd', 'w');
CREATE TABLE parents (id integer PRIMARY KEY);
INSERT INTO parents VALUES (1), (2), (3);
CREATE TABLE kids (id integer PRIMARY KEY, parent_id integer REFERENCES parents (id));
INSERT INTO kids VALUES (1, 1);
CREATE TABLE watched (id integer PRIMARY KEY);
INSERT INTO watched VALUES (1), (2);
CREATE TABLE watcher (id integer PRIMARY KEY, watched_id integer REFERENCES watched (id));
INSERT INTO watcher VALUES (1, 1);
CREATE TABLE cascaded (id integer PRIMARY KEY);
INSERT INTO cascaded VALUES (1);
CREATE TABLE cascader (id integer PRIMARY KEY, cascaded_id integer REFERENCES cascaded (id) ON DELETE CASCADE);
CREATE TABLE nulled (id integer PRIMARY KEY);
CREATE TABLE nuller (id integer PRIMARY KEY, nulled_id integer REFERENCES nulled (id) ON DELETE SET NULL);
CREATE TABLE guarded (id integer PRIMARY KEY);
INSERT INTO guarded VALUES (1), (2);
CREATE TABLE guard (id integer PRIMARY KEY, guarded_id integer);
ALTER TABLE guard ENABLE ROW LEVEL SECURITY;
INSERT INTO guard VALUES (1, 1);
ALTER TABLE guard ADD CONSTRAINT guard_fk FOREIGN KEY (guarded_id) REFERENCES guarded (id);
CREATE TABLE validated_later (id integer PRIMARY KEY);
INSERT INTO validated_later VALUES (1);
CREATE TABLE loose_refs (id integer PRIMARY KEY, ref integer);
INSERT INTO loose_refs VALUES (1, 99);
ALTER TABLE loose_refs ADD CONSTRAINT loose_refs_fk FOREIGN KEY (ref) REFERENCES validated_later (id) NOT VALID;
CREATE TABLE part_target (id integer PRIMARY KEY);
INSERT INTO part_target VALUES (1);
CREATE TABLE part_refs (id integer, target_id integer REFERENCES part_target (id), PRIMARY KEY (id)) PARTITION BY RANGE (id);
CREATE TABLE part_refs_1 PARTITION OF part_refs FOR VALUES FROM (0) TO (100);
CREATE TABLE tree (id integer PRIMARY KEY, up integer REFERENCES tree (id) ON DELETE RESTRICT, v text);
INSERT INTO tree VALUES (1, NULL, 'root'), (2, 1, 'branch'), (3, 2, 'leaf');
CREATE TABLE deferred_parent (id integer PRIMARY KEY);
INSERT INTO deferred_parent VALUES (1);
CREATE TABLE deferred_kid (id integer PRIMARY KEY, parent_id integer REFERENCES deferred_parent (id) DEFERRABLE INITIALLY DEFERRED);
INSERT INTO deferred_kid VALUES (1, 1);
`;

let s: Scenario;
let described: any;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: [
      'public.plain', 'public.parents', 'public.kids', 'public.watched', 'public.cascaded', 'public.cascader', 'public.nulled', 'public.nuller',
      'public.guarded', 'public.guard', 'public.validated_later', 'public.part_target', 'public.part_refs', 'public.tree',
      'public.deferred_parent', 'public.deferred_kid',
    ],
  });
  described = await s.agent.call('describe', {});
});

after(async () => {
  await s?.stop();
});

function actions(table: string): any {
  return described.tables.find((t: any) => t.table === table).actions;
}

async function approve(id: string): Promise<any> {
  assert.equal((await s.browser.decide(id, 'approve', PASSPHRASE)).status, 303);
  return s.agent.call('status', { change_id: id });
}

test('delete: the rows are shown whole with their before text and removed on approval', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.plain', reason: 'Remove two.', operations: [{ delete: { id: '2' } }, { delete: { id: '1' } }] });
  assert.equal(proposal.action, 'delete');
  assert.deepEqual(
    proposal.rows.map((r: any) => r.key.id),
    ['1', '2'],
    'rows in primary-key order',
  );
  const c = proposal.rows[0].cells.find((x: any) => x.column === 'c');
  assert.deepEqual([c.kind, c.before, 'after' in c], ['deleted', 'x   ', false]);
  assert.equal((await rowsAsText(s.db, 'plain')).length, 4, 'the preview wrote nothing');
  const page = await s.browser.open(proposal.change_id);
  // Design section 26.6: the title is the pane's h2, and Chopmark's summary follows it; the rows
  // are one table whose rows are headed by their key, after the row's mark; char(n)'s padding
  // is white space at the end, shown as the token.
  assert.match(page.html, /<h2 class="d-title" id="dTitle" tabindex="-1" data-action="delete">Delete 2 rows from <span class="mono"><span class="name">public\.<wbr>plain<\/span><\/span><\/h2><p class="d-sub">Removes 2 rows\. Nothing else changes\.<\/p>/);
  assert.match(page.html, /<tr class="r-del" id="row-0"><td class="g"><span aria-hidden="true">−<\/span><span class="vh">row to delete 1<\/span><\/td><th scope="row" class="k r" data-col="id" id="c-0-0" tabindex="-1"><svg class="i sm kk"[^>]*>[\s\S]*?<\/svg><code data-text="">1<\/code><\/th>/);
  assert.match(page.html, /<td class="" data-col="c" data-kind="deleted" id="c-0-2" tabindex="-1"><span class="cn" aria-hidden="true"><span class="name">c<\/span><\/span><code data-text="">x<span class="tok" data-u="3 spaces" title="white space at the end"><span class="vh"> {3}<\/span><\/span><\/code><\/td>/);
  // Each column's header says its name and its type. (The cards of design section 24, with a
  // heading per row, are gone: on a phone the stylesheet draws this table as cards, design
  // section 26.1.)
  assert.match(page.html, /<th scope="col" class="" id="h-2" tabindex="-1" data-col="c" title="c"><span class="th-n"><span class="name">c<\/span><\/span><span class="ty">character\(4\)<\/span><\/th>/);
  const approving = await s.browser.open(proposal.change_id, '?decide=approve');
  assert.match(approving.html, /<label class="one" for="passphrase">Passphrase to delete 2 rows<\/label>/);
  assert.match(approving.html, /<button type="submit" class="btn lg destroy">Delete 2 rows <kbd aria-hidden="true">↵<\/kbd><\/button>/);
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'applied', status.status_reason);
  assert.equal(status.receipt.execution.row_digests.length, 2);
  assert.deepEqual(
    (await rowsAsText(s.db, 'plain')).map((r) => r.id),
    ['3', '4'],
  );
  const record = changeFiles(s.dataDir).find((r) => r.id === proposal.change_id);
  assert.ok(!('after' in record.rows[0]), 'a deleted row has no after image');
  assert.equal(record.appliedRows[0][1], 'a', 'the rows as deleted are kept, for an undo');
});

test('delete: a row changed after the review makes the change stale, and nothing is deleted', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.plain', reason: 'Remove one.', operations: [{ delete: { id: '3' } }] });
  await s.db.query("UPDATE plain SET v = 'changed' WHERE id = 3");
  const status = await approve(proposal.change_id);
  assert.equal(status.status, 'stale');
  assert.match(status.status_reason, /The row with primary key \["3"\] changed since the review: column "v" was "c" and is now "changed"/);
  assert.ok((await rowsAsText(s.db, 'plain')).some((r) => r.id === '3'));
});

test('delete: the same key twice is refused before anything runs (A5)', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.plain', reason: 'Twice.', operations: [{ delete: { id: '4' } }, { delete: { id: '4' } }] });
  assert.equal(said, 'Two operations name the same row (primary key ["4"]). Give one operation per row.');
});

test('delete: a key from a chosen table is checked; the delete of a referenced row is refused by Postgres', async () => {
  assert.equal(actions('public.parents').delete.possible, true);
  const said = await s.agent.refusal('propose', { table: 'public.parents', reason: 'Remove a parent.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /The database refused the change in the preview: .*violates foreign key constraint "kids_parent_id_fkey"/);
  const ok = await s.agent.call('propose', { table: 'public.parents', reason: 'Remove an unused one.', operations: [{ delete: { id: '3' } }] });
  assert.equal((await approve(ok.change_id)).status, 'applied');
});

test('delete: a table that a table not given points at cannot be deleted from, whatever the key', async () => {
  const a = actions('public.watched');
  assert.equal(a.delete.possible, false);
  assert.match(a.delete.reasons[0], /the foreign key "watcher_watched_id_fkey" of public\.watcher points at it, and public\.watcher is a table the agent was not given/);
  for (const id of ['1', '2']) {
    const said = await s.agent.refusal('propose', { table: 'public.watched', reason: 'Probe.', operations: [{ delete: { id } }] });
    assert.match(said, /^Rows cannot be deleted from public\.watched: the foreign key "watcher_watched_id_fkey"/);
    assert.doesNotMatch(said, /violates/);
  }
  assert.equal(a.update.possible, true);
  assert.equal(a.insert.possible, true);
});

test('delete: ON DELETE CASCADE or SET NULL would change rows the review does not show: refused', async () => {
  assert.match(actions('public.cascaded').delete.reasons[0], /points at it with ON DELETE CASCADE, so a delete would change rows the review does not show/);
  assert.match(actions('public.nulled').delete.reasons[0], /points at it with ON DELETE SET NULL/);
  const said = await s.agent.refusal('propose', { table: 'public.cascaded', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /Rows cannot be deleted from public\.cascaded/);
});

test('delete: a referencing table with row-level security counts as not given (A6)', async () => {
  const reasons = actions('public.guarded').delete.reasons;
  assert.match(reasons[0], /the foreign key "guard_fk" of public\.guard points at it, and public\.guard is a table with row-level security enabled/);
  for (const id of ['1', '2']) {
    const said = await s.agent.refusal('propose', { table: 'public.guarded', reason: 'Probe.', operations: [{ delete: { id } }] });
    assert.match(said, /^Rows cannot be deleted from public\.guarded/);
  }
});

test('delete: a key that is not validated, and the copy of a key Postgres keeps on a partition, count (A7)', async () => {
  // public.loose_refs, not given, holds a row its key never validated.
  assert.match(actions('public.validated_later').delete.reasons[0], /the foreign key "loose_refs_fk" of public\.loose_refs points at it/);
  const part = actions('public.part_target').delete.reasons.join('\n');
  assert.match(part, /of public\.part_refs_1 points at it, and public\.part_refs_1 is a table the agent was not given/);
});

test('delete: a parent and its child in one change go in one statement, with a key onto the table itself (A5)', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.tree', reason: 'Prune the branch.', operations: [{ delete: { id: '2' } }, { delete: { id: '3' } }] });
  assert.equal((await approve(proposal.change_id)).status, 'applied');
  assert.deepEqual(
    (await rowsAsText(s.db, 'tree')).map((r) => r.id),
    ['1'],
  );
});

test('delete: a deferred key is checked in the preview (A5)', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.deferred_parent', reason: 'Remove.', operations: [{ delete: { id: '1' } }] });
  assert.match(said, /The database refused the change in the preview: .*violates foreign key constraint "deferred_kid_parent_id_fkey"/);
});

test('delete: a key added after the review from a table not given makes the change stale', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.plain', reason: 'Remove one.', operations: [{ delete: { id: '4' } }] });
  await s.db.query('CREATE TABLE late_refs (id integer PRIMARY KEY, plain_id integer REFERENCES plain (id))');
  try {
    const status = await approve(proposal.change_id);
    assert.equal(status.status, 'stale', status.status_reason);
    assert.ok((await rowsAsText(s.db, 'plain')).some((r) => r.id === '4'));
  } finally {
    await s.db.query('DROP TABLE late_refs');
  }
});

test('delete: a key that is not exactly a row is refused', async () => {
  const said = await s.agent.refusal('propose', { table: 'public.plain', reason: 'Nothing there.', operations: [{ delete: { id: '04' } }] });
  assert.equal(said, 'No row of public.plain has exactly the primary key text ["04"]. Give keys as the text Postgres shows for them.');
  const missing = await s.agent.refusal('propose', { table: 'public.plain', reason: 'No key.', operations: [{ delete: { v: 'x' } }] });
  assert.match(missing, /Operation 1: "v" is not a primary key column of public\.plain/);
});
