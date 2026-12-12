// Design section 15.1, findings 2, 3 and 12, from outside:
//   2. A foreign key added after the preview could cascade an update into rows
//      nobody reviewed; and a trigger that changes a referenced column could do
//      the same at preview time.
//   3. A trigger could change the session's text settings (DateStyle here), so
//      one text could mean two different values in the preview and at apply.
//   12. An automatic column whose text did not change in the preview must still
//      be shown as set by the database at write time, not folded away.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PASSPHRASE, rowsAsText, startScenario, type Scenario } from './helpers/scenario.ts';

const SCHEMA = `
CREATE TABLE fk_parent (id integer PRIMARY KEY, code text UNIQUE NOT NULL, v text);
INSERT INTO fk_parent VALUES (1, 'p1', 'x');
CREATE TABLE fk_child (id integer PRIMARY KEY, parent_code text);
INSERT INTO fk_child VALUES (1, 'p1');

CREATE TABLE fk_trig_parent (id integer PRIMARY KEY, code text UNIQUE NOT NULL, v text);
INSERT INTO fk_trig_parent VALUES (1, 'p1', 'x');
CREATE TABLE fk_trig_child (id integer PRIMARY KEY, parent_code text REFERENCES fk_trig_parent (code) ON UPDATE CASCADE);
INSERT INTO fk_trig_child VALUES (1, 'p1');
CREATE FUNCTION shout_code() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.code := upper(NEW.code); RETURN NEW; END $$;
CREATE TRIGGER shout_code BEFORE UPDATE ON fk_trig_parent FOR EACH ROW EXECUTE FUNCTION shout_code();

CREATE TABLE style_flip (id integer PRIMARY KEY, d date NOT NULL, note text);
INSERT INTO style_flip VALUES (1, '2020-03-04', 'n');
CREATE FUNCTION flip_style() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Under DMY the date 2020-02-01 prints as 01/02/2020; under MDY so does 2020-01-02.
  IF current_setting('application_name') = 'chopmark preview' THEN
    PERFORM set_config('DateStyle', 'SQL, DMY', false);
    NEW.d := '2020-02-01';
  ELSE
    PERFORM set_config('DateStyle', 'SQL, MDY', false);
    NEW.d := '2020-01-02';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER flip_style BEFORE UPDATE ON style_flip FOR EACH ROW EXECUTE FUNCTION flip_style();

CREATE TABLE style_at_apply (id integer PRIMARY KEY, d date NOT NULL, note text);
INSERT INTO style_at_apply VALUES (1, '2020-03-04', 'n');
CREATE FUNCTION style_at_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('application_name') = 'chopmark apply' THEN
    PERFORM set_config('DateStyle', 'SQL, DMY', true);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER style_at_apply BEFORE UPDATE ON style_at_apply FOR EACH ROW EXECUTE FUNCTION style_at_apply();

CREATE TABLE daily (id integer PRIMARY KEY, v text, touched_on date NOT NULL DEFAULT current_date);
INSERT INTO daily VALUES (1, 'x', current_date);
CREATE FUNCTION touch_daily() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.touched_on := current_date; RETURN NEW; END $$;
CREATE TRIGGER touch_daily BEFORE UPDATE ON daily FOR EACH ROW EXECUTE FUNCTION touch_daily();
`;

let s: Scenario;

before(async () => {
  s = await startScenario({
    schema: SCHEMA,
    tables: ['public.fk_parent', 'public.fk_child', 'public.fk_trig_parent', 'public.style_flip', 'public.style_at_apply', 'public.daily'],
    initArgs: [
      '--acknowledge-trigger',
      'public.fk_trig_parent.shout_code,public.style_flip.flip_style,public.style_at_apply.style_at_apply,public.daily.touch_daily',
      '--automatic',
      'public.daily.touched_on',
    ],
  });
});

after(async () => {
  await s?.stop();
});

async function markers(id: string): Promise<number> {
  return Number((await s.db.query('SELECT count(*)::text AS n FROM chopmark.applied WHERE change_id = $1', [id])).rows[0].n);
}

test('finding 2: a cascading foreign key added after the preview makes the change stale; nothing is written to either table', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.fk_parent', reason: 'Rename the code.', operations: [{ key: { id: '1' }, set: { code: 'p2' } }] });
  await s.db.query('ALTER TABLE fk_child ADD CONSTRAINT fk_child_parent FOREIGN KEY (parent_code) REFERENCES fk_parent (code) ON UPDATE CASCADE');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.deepEqual(await rowsAsText(s.db, 'fk_child'), [{ id: '1', parent_code: 'p1' }], 'the child row was not written');
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /foreign key|referenced by public\.fk_child/);
  assert.deepEqual(await rowsAsText(s.db, 'fk_parent'), [{ id: '1', code: 'p1', v: 'x' }]);
  assert.equal(await markers(proposal.change_id), 0);
});

test('finding 2: a foreign key added after the preview, even without an action, makes the change stale (the list of keys changed)', async () => {
  await s.db.query('ALTER TABLE fk_child DROP CONSTRAINT fk_child_parent');
  const proposal = await s.agent.call('propose', { table: 'public.fk_parent', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  await s.db.query('ALTER TABLE fk_child ADD CONSTRAINT fk_child_parent FOREIGN KEY (parent_code) REFERENCES fk_parent (code)');
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'stale', status.status_reason);
  assert.match(status.status_reason, /foreign key/);
  assert.equal((await rowsAsText(s.db, 'fk_parent'))[0]!.v, 'x');
});

test('finding 2: a trigger that changes a column another table references with ON UPDATE CASCADE is refused at the preview', async () => {
  const refusal = await s.agent.refusal('propose', { table: 'public.fk_trig_parent', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  assert.match(refusal, /"code"/);
  assert.match(refusal, /referenced by public\.fk_trig_child/);
  assert.deepEqual(await rowsAsText(s.db, 'fk_trig_child'), [{ id: '1', parent_code: 'p1' }]);
});

test('finding 3: a trigger that changes DateStyle during the preview is refused, so one text cannot mean two dates', async () => {
  const result = await s.agent.raw('propose', { table: 'public.style_flip', reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'm' } }] });
  if (!result.isError) {
    // What the defect allowed: the review shows "01/02/2020" (1 February under the preview's DMY)
    // and apply writes 2 January (also "01/02/2020" under MDY), and the two texts compare equal.
    const proposal = JSON.parse(result.text);
    const shown = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'd')?.after;
    await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE);
    const status = await s.agent.call('status', { change_id: proposal.change_id });
    const written = (await rowsAsText(s.db, 'style_flip'))[0]!.d;
    assert.fail(`the preview was accepted showing d = ${shown}; the change ended ${status.status} and the row now holds ${written}`);
  }
  assert.match(result.text, /DateStyle/);
  assert.deepEqual(await rowsAsText(s.db, 'style_flip'), [{ id: '1', d: '2020-03-04', note: 'n' }]);
});

test('finding 3: a trigger that changes DateStyle only at apply makes the change not applied, for that reason, and nothing is written', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.style_at_apply', reason: 'Change the note.', operations: [{ key: { id: '1' }, set: { note: 'm' } }] });
  assert.equal((await s.browser.decide(proposal.change_id, 'approve', PASSPHRASE)).status, 303);
  const status = await s.agent.call('status', { change_id: proposal.change_id });
  assert.equal(status.status, 'not applied', status.status_reason);
  assert.match(status.status_reason, /DateStyle/);
  assert.deepEqual(await rowsAsText(s.db, 'style_at_apply'), [{ id: '1', d: '2020-03-04', note: 'n' }]);
  assert.equal(await markers(proposal.change_id), 0);
});

test('finding 12: an automatic column whose text did not change in the preview is still shown as set by the database at write time', async () => {
  const proposal = await s.agent.call('propose', { table: 'public.daily', reason: 'Change v.', operations: [{ key: { id: '1' }, set: { v: 'y' } }] });
  const cell = proposal.rows[0].cells.find((c: { column: string }) => c.column === 'touched_on');
  assert.ok(cell, `the automatic column is not among the changed cells: ${JSON.stringify(proposal.rows[0].cells.map((c: { column: string }) => c.column))}`);
  assert.equal(cell.kind, 'automatic');
  assert.equal(cell.note, 'set by the database at write time');
  assert.equal(cell.before, cell.after, 'the preview left the text as it was');
  assert.equal(proposal.counts.set_at_write_time, 1);
  const page = await s.browser.open(proposal.change_id);
  assert.match(page.html, /<tr data-col="touched_on" data-kind="automatic">[\s\S]*?Set by the database at write time\./);
  const data = await s.browser.changeJson(proposal.change_id);
  assert.ok(!data.rows[0].untouched.some((c: { column: string }) => c.column === 'touched_on'), 'not folded away with the untouched cells');
});
