// What ruling R3-5 (fix round 3) fixes in the sentences recovery gives, as facts the older files
// assert since the sixth round (TESTCASES.md, "Sixth round", D-4). Where the ruling fixes words
// (A-R3-13: "Chopmark cannot decide this from the database"; the replaced advice with the verb
// "prove"; "holds no marker row"), the words are matched; where it gives properties, the facts
// are.

import assert from 'node:assert/strict';

/** The advice marker.rs:304 gave before fix round 3, false since M5-68. */
export const OLD_ADVICE = "if the change's rows hold its after values, it was applied";

/**
 * An unknown change that recovery has judged the same way three times (R3-5): it says it cannot
 * decide from the database, gives the replaced advice (rows do not prove it either way), and no
 * longer says there is nothing to do or that status will settle it.
 */
export function assertCannotDecide(reason: string): void {
  assert.match(reason, /^Unknown\. /, reason);
  assert.ok(reason.includes('Chopmark cannot decide this from the database'), `R3-5's words after three rounds: ${reason}`);
  assert.ok(!reason.includes(OLD_ADVICE), `the old advice (M5-68): ${reason}`);
  assert.match(reason, /after values do not prove/, `the replaced advice: rows that hold the after values do not prove this change wrote them: ${reason}`);
  assert.match(reason, /other values do not prove/, `the replaced advice: rows that hold other values do not prove it did not: ${reason}`);
  assert.doesNotMatch(reason, /nothing to do|status will settle it/i, `shown only while recovery can still settle the change: ${reason}`);
}

/**
 * PD-4 (sixth round): in a state where Chopmark's own apply wrote in this change's name (the sealed
 * marker row it holds says so), the sentence may not say, unqualified, that "Chopmark wrote
 * nothing": that is true only of recovery's check, and the reader is told the opposite of what the
 * marker row in the same sentence shows. A qualified form ("Recovery wrote nothing", "wrote nothing
 * now") is true.
 */
export function assertNoUnqualifiedWroteNothing(reason: string): void {
  assert.doesNotMatch(reason, /(^|\. )Chopmark wrote nothing(?! (now|this time|in this check|while it decided))/, `false in this state: Chopmark's apply wrote this change's sealed marker row (PD-4): ${reason}`);
}
