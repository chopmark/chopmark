// Saves three snapshots of the review page from a real run, for people to look
// at without running Chopmark: a pending change, an applied one, a stale one.
//
//   cargo build --release && node tools/review-page-snapshots.ts
//
// It starts a throwaway Postgres (as the conformance suite does), sets
// Chopmark up, proposes and decides three changes, and writes
//   docs/review-page-sample.html    (pending)
//   docs/review-page-applied.html
//   docs/review-page-stale.html
// The session's anti-forgery token is replaced by a placeholder. Everything it
// started is stopped and removed at the end.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASSPHRASE, startScenario } from '../conformance/test/helpers/scenario.ts';

const DOCS = fileURLToPath(new URL('../docs/', import.meta.url));

const SCHEMA = `
CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  email text NOT NULL,
  plan text NOT NULL,
  note text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at := clock_timestamp(); RETURN NEW; END $$;
CREATE TRIGGER set_updated_at BEFORE UPDATE ON customers FOR EACH ROW EXECUTE FUNCTION touch();
INSERT INTO customers VALUES
 (41, 'Ada Lovelace', 'ada@example.com', 'free', NULL, '2026-11-30 09:15:00+00'),
 (42, 'Grace Hopper', 'grace@example.com', 'free', 'Asked for an invoice in December.', '2026-12-01 10:00:00+00'),
 (43, 'Edsger Dijkstra', 'edsger@example.com', 'team', '', '2026-12-02 11:30:00+00');
`;

function scrub(html: string): string {
  return html.replace(/name="csrf" value="[^"]*"/g, 'name="csrf" value="SAMPLE-ANTI-FORGERY-TOKEN"');
}

const s = await startScenario({
  schema: SCHEMA,
  tables: ['public.customers'],
  initArgs: ['--acknowledge-trigger', 'public.customers.set_updated_at', '--automatic', 'public.customers.updated_at'],
});
try {
  const pending = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Customer 42 moved to the pro plan after paying the December invoice.',
    operations: [{ key: { id: '42' }, set: { plan: 'pro', note: null } }],
  });
  writeFileSync(join(DOCS, 'review-page-sample.html'), scrub((await s.browser.open(pending.change_id)).html));

  const applied = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Correct the spelling of a customer name the agent was asked to fix.',
    operations: [{ key: { id: '41' }, set: { name: 'Ada King, Countess of Lovelace' } }],
  });
  await s.browser.decide(applied.change_id, 'approve', PASSPHRASE);
  writeFileSync(join(DOCS, 'review-page-applied.html'), scrub((await s.browser.open(applied.change_id)).html));

  const stale = await s.agent.call('propose', {
    table: 'public.customers',
    reason: 'Move customer 43 from the team plan to the pro plan.',
    operations: [{ key: { id: '43' }, set: { plan: 'pro' } }],
  });
  await s.db.query("UPDATE customers SET email = 'e.w.dijkstra@example.com' WHERE id = 43");
  await s.browser.decide(stale.change_id, 'approve', PASSPHRASE);
  writeFileSync(join(DOCS, 'review-page-stale.html'), scrub((await s.browser.open(stale.change_id)).html));
  console.log('Wrote docs/review-page-sample.html, docs/review-page-applied.html and docs/review-page-stale.html.');
} finally {
  await s.stop();
}
