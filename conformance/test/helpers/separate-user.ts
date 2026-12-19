// Ruling P1-3 of the 0.4.0 hardening round (P1-rulings-postgres-0.4.0.md), with Addendum 2, B1:
// the paragraph init prints last, the same on Postgres and on MySQL. It says that an agent running
// as the same operating-system user as Chopmark can read the database passwords in its
// configuration file and use them, and then the ruled sentence: "Running Chopmark as a separate
// user stops that; the guide has the steps and their limits:", with the link to the guide. Exact, as init prints it through a pipe: 80 columns, so prose wraps at 78,
// each line with init's indent of two spaces. tests/fixtures/proof-expected-0.4.0.json holds the
// same lines for the proof tool; tools/prove-refactor.test.ts checks that the two agree.

import assert from 'node:assert/strict';

export const SEPARATE_USER_LINES = [
  '  An agent running as the same operating-system user as Chopmark can read the',
  '  database passwords in its configuration file and use them. Running Chopmark',
  '  as a separate user stops that; the guide has the steps and their limits:',
  '  https://github.com/chopmark/chopmark/blob/main/docs/SEPARATE-USER.md',
];

export const SEPARATE_USER_PARAGRAPH = SEPARATE_USER_LINES.join('\n');

/**
 * Init's standard output ends with a blank line and the paragraph, and holds it once; standard
 * error holds none of it.
 */
export function assertClosingParagraph(result: { stdout: string; stderr: string }, label: string): void {
  const last = result.stdout.split('\n').slice(-10).join('\n');
  assert.ok(result.stdout.endsWith(`\n\n${SEPARATE_USER_PARAGRAPH}\n`), `${label}: init's output does not end with a blank line and the paragraph of ruling P1-3. It ends:\n${last}`);
  assert.equal(result.stdout.split(SEPARATE_USER_LINES[0]!).length - 1, 1, `${label}: the paragraph is printed more than once`);
  assert.ok(!result.stderr.includes('configuration file'), `${label}: the paragraph went to standard error:\n${result.stderr}`);
}
