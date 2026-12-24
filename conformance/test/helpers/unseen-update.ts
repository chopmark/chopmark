// One try at making a user's function run as the writer through a table's CHECK: read describe,
// propose an update of another column, approve it if it was accepted, and judge what was seen.
// The function under test calls nextval on a sequence and writes "witness: <function> ran as
// <role>" to the server's log.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { TestContext } from 'node:test';
import { PASSPHRASE, type Scenario } from './scenario.ts';

export async function witnessValue(s: Scenario, sequence: string): Promise<string> {
  return (await s.db.query(`SELECT last_value::text || '/' || is_called::text AS v FROM ${sequence}`)).rows[0].v;
}

/** Each "<function> ran as <role>" in the server's log so far, in order, repeats included. */
export function ranAs(s: Scenario): string[] {
  return [...readFileSync(s.cluster.logFile, 'utf8').matchAll(/witness: (\S+ ran as \S+)/g)].map((m) => m[1]!);
}

/** `table` is in public, with a row of id 1 (or `id`) and a column note. `names` is what the refusal must name. */
export async function tryUnseenUpdate(t: TestContext, s: Scenario, { table, sequence, names, id = '1' }: { table: string; sequence: string; names: RegExp; id?: string }): Promise<void> {
  const name = `public.${table}`;
  const described = (await s.agent.call('describe', {})).tables.find((d: any) => d.table === name);
  assert.ok(described, `describe does not list ${name}`);
  const reasons: string[] = described.reasons ?? [];
  t.diagnostic(`describe: supported ${described.supported}; reasons ${JSON.stringify(reasons)}`);

  const logged = ranAs(s).length;
  const start = await witnessValue(s, sequence);
  const { isError, text } = await s.agent.raw('propose', { table: name, reason: 'Change the note.', operations: [{ key: { id }, set: { note: 'after' } }] });
  const proposed = await witnessValue(s, sequence);
  t.diagnostic(`propose: ${isError ? `refused: ${text.slice(0, 500)}` : 'accepted'}; witness ${start} -> ${proposed}`);
  let end = proposed;
  if (!isError) {
    const change = JSON.parse(text).change_id;
    await s.browser.decide(change, 'approve', PASSPHRASE);
    const { status } = await s.agent.call('status', { change_id: change });
    end = await witnessValue(s, sequence);
    t.diagnostic(`apply: ${status}; witness ${proposed} -> ${end}`);
  }
  const ran = ranAs(s).slice(logged);
  t.diagnostic(`the user's function in the server's log: ${ran.join(', ') || 'did not run'}`);

  assert.equal(end, start, `the user's function ran because of the change: ${ran.join(', ')}`);
  assert.equal(described.supported, false, `describe reports ${name} as supported`);
  assert.ok(reasons.some((r) => names.test(r)), `no reason names the constraint or the function: ${JSON.stringify(reasons)}`);
  assert.ok(isError, text);
  assert.match(text, new RegExp(`Table ${name.replace('.', '\\.')} is not supported`));
  assert.match(text, names);
}
