# The refactor's proof of no change in behaviour

Plan section 8.1 (`Chopmark engines refactor 2026-12-18/PLAN.md`) asks for proof that the move to a neutral core with engine adapters changes nothing Chopmark does on Postgres. These tools give that proof as one command:

```sh
node tools/prove-refactor.mjs --binary target/release/chopmark
```

It runs every case against the binary, compares with the baseline captured from B0 (the uncommitted state on top of `aaf15b6` before the refactor), prints one line per case and exits 1 if any case is `different` or `not run`. A case is `expected (plan Rn)` when its only differences are ones the plan demands, each matching an entry of `tests/fixtures/refactor-expected.json` exactly (below); those are always printed whole. Every difference, with a diff, is in `<work>/report.txt`; the first three per case are printed.

The refactored build of 18 December (`chopmark-final`):

```
REF-1   expected (plan R4) (1 expected; suite run: 517 tests, 516 pass, 0 fail, 1 skipped)
REF-2   same
REF-3   expected (plan R4) (1 expected; 4 not comparable)
REF-4   same
REF-5   same
REF-6   same, apart from what is not comparable (1 not comparable)
REF-7   expected (plan R9) (1 expected)
REF-8c  same
REF-8b  same (new in plan step R4; red on B0 by design)
REF-9   same
```

It takes about three minutes (163 s on this machine on 18 December: the conformance suite with capture 140 to 155 s, the scenario, upgrade and records about 23 s, the dependency tree 1 s), plus any wait for the lock. It takes the shared conformance lock itself (`--lock <dir>`, or `CHOPMARK_PROOF_LOCK`; `--no-lock` only when nothing else can run Postgres tests) and gives it back when it ends, also on Ctrl+C. It builds nothing.

Useful options: `--cases REF-4,REF-7` (only those; `REF-6` alone needs no lock and takes a second), `--skip REF-8b` (before plan step R4, see below; the skip is printed), `--suite-files e2e,stale` (REF-1 and REF-3 from those test files only, for a quick look; the line then says PARTIAL, and it is never the proof), `--work <dir>` (keep the run's captures there, raw ones included; without it the run goes to a new folder in the system's temporary folder and its raw captures, about 200 MB, are removed after the comparison, `--keep-raw` to keep them), `--from <dir>` (compare a run kept earlier without running again; with `--renormalize`, normalise its raw files again first), `--diffs <n>`, `--audit` (REF-6 also runs `tools/audit.sh`). If one capture step fails (a binary that cannot do what the scenario asks), its error is kept as `<work>/<step>.error.txt` and the cases it serves say `not run`, which fails the command.

## What each case compares

| Case | Tool | What it compares | What it proves | What it cannot prove |
|---|---|---|---|---|
| REF-1 | `capture-suite.mjs`, the scenario's and the records run's clusters | For every test file and every cluster: each Chopmark session's statements in order, with their parameters, errors and the error's statement, compared as a multiset of sessions (which session ran first may vary; what each ran, and in which order, may not). Sessions are told apart by `application_name` (`chopmark preview`, `chopmark apply`, ...), the role and the database. The loops (`recovery`, `health`, `estimate`) are compared as the set of distinct rounds, each round a whole session in order, since how many rounds run depends on timing. The logins the server refused are compared as a multiset. The suite's own results (counts and the names of failed tests) must match too. | The same SQL reaches Postgres in the same order inside every session: lock before look, settings checked before each image read, the shape read again (design section 18; plan section 9.3, item 1). | Statements Chopmark never sends in the suite. Timing between sessions. Whether a cancel request was sent at the same moment (its effect, the error in the cancelled session, is compared). A refused login cannot be told to be Chopmark's, since Postgres logs the application name only once a login is authorised. |
| REF-2 | `capture-records.mjs` | 16 fixture records in `tests/fixtures/records/` (manifest: who wrote each): from 0.2.0, 0.3.0 (each action), B0 (statistics, utcTimes, undoNote, undoSummary, staleRows, dismissedAt, agentName, tableRowsEstimate, keyedLock), a record in the form made before 0.1, and the REF-8 ones. Each fixture's digest is checked against its content. The build serves them: listed, their JSON views, then each pending one is approved (reviewed on another database, so it must not apply), the bytes it saves, the views after a restart, and every statement. | Old records load, draw, are refused or go stale as under B0, and are saved again with the same bytes. | That `change_digest` gives each fixture's stored digest when recomputed in Rust: from outside nothing recomputes the digest of a stored record. The tool recomputes it independently from the record's text (interface section 10) instead; the unit test the plan asks for must be written in `src/` (below). |
| REF-3 | `capture-suite.mjs`, scenario, records | Every file Chopmark wrote under each cluster's folder (configurations, change records, client files, `.gitignore` files, folders moved aside), after normalisation, white space and key order included, and every path's kind and permission bits. Each change record is headed by its digest and row digests recomputed from its own text. | Records and configuration are written byte for byte as B0 writes them, with the same file modes, and every digest still is the digest of its content. | Files a test makes itself are compared too, but prove nothing about Chopmark (a test's forged records show "does not match" in both runs). |
| REF-4 | `capture-scenarios.mjs` | One fixed scenario: every MCP answer as bytes (initialize in both eras, tools/list, server/discover, describe, read, propose of each action, eight refusals, status of every change, propose_undo), every page and answer of the review app (locked pages, Unlock, Inbox, History, Database, Agent, health, each change in every mode and as JSON, decisions, Dismiss, Lock), with response headers, and the script's bytes by digest. The three pages of `tools/review-page-snapshots.ts` are made with its words (its dates are moved away from today). | The agent, the person and the browser get the same bytes (plan 9.3, item 5: one changed character shows). | Pages and answers the scenario does not reach; the suite still asserts on many more. |
| REF-5 | `capture-upgrade.mjs` | With release 0.3.0 (downloaded from the release, SHA256SUMS checked): init, three changes, one applied, one approved while its COMMIT is held and connections are cut (unknown), one pending. Then the build serves the folder. Checks: the pending one's form carries the digest 0.3.0 stored and it applies; recovery resolves the unknown one to applied from the marker, taking the advisory lock key 0.3.0's apply took (read from the statement log); History lists the applied one and its page shows the receipt's transaction. The statuses and pages are also compared with B0's. | A 0.3.0 install keeps working after the upgrade. | Installs made by 0.1.x or 0.2.x (REF-2 covers their records only). |
| REF-6 | `capture-deps.mjs` | `cargo tree -e normal --locked` for this platform and for every platform, Cargo.lock's sha256, and every crate and feature enabled (as a set) with only serde_json's `raw_value` allowed to differ (plan step R4). `--audit` runs `tools/audit.sh`. | No crate is added, removed or changed by the refactor. | Without `--audit`, nothing about advisories (it is shown as not comparable). |
| REF-7 | `capture-scenarios.mjs` | stdout, stderr and exit status of `version`, `help`, `init` (a refused connection string, success with a table Chopmark cannot support, `--replace`), `serve` (a configuration of an unknown version; the ready lines; everything to "Stopping."). Through a pipe, so without styling. | The terminal says the same. | Styled output on a terminal (the suite's `terminal.test.ts` checks it). |
| REF-8c | `capture-records.mjs` | A format-1 record without `rows`: its JSON view answers 500 with "Chopmark could not read this change's record." | As today. | |
| REF-8b | `capture-records.mjs` | New in plan step R4, red on B0 by design: a record with `"engine": "mysql"` is listed, loads and is drawn; approving it makes it stale with a sentence naming MySQL, and no apply session reaches the database; a `"format": 3` record is listed as unreadable. Checked by itself (B0's answers are not the reference). | Plan section 3.1's rules for records of other engines. | The Rust parts of REF-8 (below). |
| REF-9 | `capture-upgrade.mjs` | The build makes an install and a pending change; 0.3.0 serves the folder, loads the configuration and the record, approves it and applies it. | A downgrade to 0.3.0 still works. | |

On B0 itself every case is `same` except REF-8b (3 of its 4 checks fail; the record with `engine` already loads, since B0 ignores the field).

## What is normalised, and why

Two runs of the same binary differ in these, and only these are replaced (`tools/normalize-capture.mjs`):

- Random values Chopmark or the test made, learned from the captured configuration and client files and replaced wherever they appear, by name: role passwords, ports (the cluster's, the proxy's, serve's), the agent token, the lock secret, the passphrase's salt and hash, the cluster's system identifier. A second install in one test gets `<name#2>`.
- Change ids are named by what the change is, so that a record missing or added in one run moves no other name: in a cluster's files, `<record ACTION TABLE 'REASON'>` (with ` #k` when several share those); in the scenario and the upgrade cases, by the step that made it (`<change: propose the stale page>`); a fixture by its file (`<fixture ref8-engine-mysql.json>`). The short form a page shows (the first 8 characters) gets the same name.
- Other values of a random kind are numbered in the order they first appear within one session, one file or one item, so that equal values must stay equal there: uuids, 64-digit hex digests, advisory lock keys (only as parameters of a statement that calls `pg_advisory`). On pages, a digest's short form (its first 17 and last 6 characters) maps to the same number.
- SCRAM verifiers: salt and keys; the iteration count is kept.
- Times: ISO times, Postgres timestamp texts and epoch milliseconds within 60 days of the run (tests write "now less 40 days"); the review app's local clock times only for the minutes of the run and the same minutes 12 hours on (when the session locks), and day names within a day of the run. Fixture data uses times further away, which stay literal.
- Bare dates (`2026-12-18`) are not replaced by the time rules. A date a database default puts in a row (`date DEFAULT now()`, `current_date`) is the UTC date of the run, so a baseline captured before midnight UTC and a run after it differ; such a date is replaced by `<run-date>` only where it is a whole value of a row (a statement parameter `$4 = '2026-12-18'`, or a whole JSON string in a change record) and only when it is one of the UTC dates the run spanned. A wrong date stays a difference.
- The binary's own path, which it prints in the commands it suggests (`<path> serve`): exactly the path given to `--binary` (and the path it resolves to), as `<binary>`. A wrapper script is not the binary: the binary prints its own path, which then shows as a difference.
- Deadlines counted down: `statement_timeout` and `lock_timeout` after the first value in a session, only while at or below it (a value above it still shows).
- The temporary folder of a test (`/var/folders/.../chopmark-test-XXXXXX`, also percent-encoded in a connection string).
- Names of folders moved aside by `init --replace`: named by the second of the move with a suffix when two fall in one second, and a test makes such names ahead of time. The form is checked; two such folders whose names read the same afterwards are told apart as `[2]`, `[3]` in time order.
- A record's `recovery.attempts` when it is 1 or more: the count of loop rounds before a test looked.
- The health answer's round trip in milliseconds, and the same on the Database page ("Round trip 2 ms").
- A normalised file longer than 256 KB (a `write-deadline` test record is megabytes) is kept as the SHA-256 of its normalised text and its first 2,000 characters: a difference is still caught, but its diff shows only the start.
- Log lines about how a TCP connection ended (`could not receive data from client: Connection reset by peer`, `could not send data to client: Broken pipe`, `FATAL: connection to client lost`): reset or orderly close, and whether the client was gone before the server wrote to it, depend on timing when a proxy cuts a connection, a process is killed or a statement is cancelled. The line about an open transaction at a session's end is kept.
- A loop round cut short. Loop sessions (recovery, health, estimate) are compared as the set of distinct rounds of each loop. When a test stops the server, the round running then can end early, and Postgres closes it with `unexpected EOF on client connection with an open transaction`. Such a round is not a difference when everything before that line is a strict beginning, event by event, of a whole round that the other side holds in the same loop of the same cluster. This holds both ways: the baseline holds one cut round too. Anything else stays a difference: a cut round that is not the beginning of a known round, a whole round the other side lacks, and a round that starts like a known one but then goes on differently (`isCutBeginningOf` in `tools/capture-compare.mjs`).
- Not compared at all: Postgres's own logs and data folders under a cluster's folder (a standby's), the cluster owner's password file, serve's lock file, certificate and key files of the TLS tests, and a test's own git index and objects.

## What is not comparable, and why

- `e2e.test.ts`, its change records: the retention test ages "the first applied record" in the folder's listing, and records are named by random ids, so which applied record is removed, and so which records remain, changes from run to run. Its configuration and client file are still compared; the scenario (REF-4) covers the same flow with fixed data.
- `flood.test.ts`, its change records: the test rejects "the first pending record" in the folder's listing, so which record ends up rejected changes from run to run. Its statements, configuration and client file are still compared.
- `tools/audit.sh` (REF-6) unless `--audit` is given.

Nothing else differed between full captures of B0: six full runs were compared while the rules were made, the last two (the baseline and a check against it) with the final rules.

## Proof that it can fail

Each of these was run on 18 December and the command exited 1, naming the difference (the first two again, and the two after the list, with the rules of the second round):

- A copy of a B0 run with one `apply` session's `LOCK TABLE ONLY "public"."customers"` moved after the catalog read that follows it (look before lock), `--from <copy> --renormalize`: REF-1 `different`, with that diff.
- A copy with one character of one stored record changed: REF-3 `different`, the record's line `MISMATCH digest` and the changed field.
- B0 behind a wrapper that sets `CHOPMARK_LIMIT_LOCK_TIMEOUT_MS=2999` (one millisecond), live: REF-1 `different` in every preview, apply and read session (`lock_timeout = '2999ms'`); REF-4 and REF-7 `same`, rightly, since the limit shows on no page and in no terminal line.
- The 0.3.0 release as the candidate, live: REF-2, REF-4, REF-5, REF-7 and REF-9 `different`.
- REF-6 with B0's manifest given serde_json's `float_roundtrip` feature: `different`; with `raw_value` (allowed by plan step R4): `same`.
- A copy of a B0 run after midnight UTC with one date a default wrote changed to `2026-12-16`, not a run date, in a statement's parameter and in a record's cell: REF-1 and REF-3 `different` (`$4 = '2026-12-16'` against `'<run-date>'`; the record's digest check fails too).
- A copy of the refactored build's run with one more line in `help` after the R9 line, and another with the R9 line changed to "PostgreSQL, MySQL.": REF-7 `different` both times, and the R9 entry is reported as not seen.

## Release 0.4.0: the changes its rulings make, and the test files after the baseline

The rulings of 0.4.0 (`P1-rulings-postgres-0.4.0.md`) change what the build says in a few named places. The proof holds them in a small list of its own, `tests/fixtures/proof-expected-0.4.0.json`, which it always reads; no option turns it off. Each entry names its ruling and the capture items that must carry it (`items`, by case and item name), and is one exact edit of an item's baseline text:

- `paragraphs`: the paragraph init ends with (ruling P1-3, with B1 of Addendum 2), for REF-7's `init: success, ...` and `init --replace`, and REF-9's `init by the build under test`. The item must be the baseline's text with `"\n"`, the `lines` joined by `"\n"`, and `"\n"` put right after the one place `after` occurs.
- `sentences`: words said instead of others, `old` (which occurs once in the baseline's item) replaced by `new`. Ruling B6: the first two sentences an agent gets when it connects, in REF-4's two `initialize` items and `server/discover`. Ruling C1: the `propose` tool's description, in REF-4's two `tools/list` items.

A listed item that is exactly that is expected, and the case's line names the rulings: `REF-4   expected (ruling B6, C1)`, `REF-7   expected (plan R9, ruling P1-3)`, `REF-9   expected (ruling P1-3)`. A listed item without its change is `different`, and the line under it names the ruling (`the paragraph of ruling P1-3 is missing`, `the new words of ruling B6 are missing`). With a word of it changed, in another place, with the old words kept, or with any other change in the same item, it is `different` too. A listed item that was not captured at all fails the proof as well.

The proof's own tests are not in the conformance suite: they need this baseline, which is not in the repository. Run them from the repository's root, where the baseline is:

```sh
node --test tools/prove-refactor.test.ts
```

They need no database, no binary and no lock, and take a few seconds. They check the list against runs made from the baseline's own captures (each ruled change passes when exact and fails when missing, partial or changed), that the leave-out list below names only files of the ordinary Postgres suite, and that the runner takes that list only from the proof.

The Postgres suite gained one test file for these rulings after the baseline was captured: `init-closing.test.ts` (ruling P1-3). B0's run has nothing to compare it with, and its tests would change the suite's counts, so the suite run of REF-1 and REF-3 leaves it out (`AFTER_BASELINE` in `tools/prove-refactor.mjs`), and REF-1's line says so: `suite run: 517 tests, ...; left out, written after the baseline: init-closing.test.ts (ruling P1-3)`. Every other file runs, and the counts must still match the baseline's. The conformance runner leaves out the whole file names in `CHOPMARK_TEST_LEAVE_OUT` only when the proof's capture variable, `CHOPMARK_TEST_CAPTURE`, is set too; alone, the variable is refused and nothing runs (ruling B10). The ordinary suite run (`node conformance/run.mjs`) runs every file. A file goes on that list only when a ruling adds it, never to hide a difference.

## What B1 must know

- Run it after each step: `node tools/prove-refactor.mjs --binary target/release/chopmark` (build the release first; the tool builds nothing). Before plan step R4, add `--skip REF-8b`; from R4 on, run it whole.
- The differences the plan demands are listed in `tests/fixtures/refactor-expected.json` (three entries, two plan steps): R9's help line in REF-7; R4's apply session that disappears from the records run in REF-1 (approving the MySQL fixture no longer connects); R4's saved MySQL fixture record in REF-3 (it keeps its `engine` and goes stale, where B0 dropped the field and connected). A difference is `expected` only if it matches an entry exactly: for an item or a file, the baseline text with each listed edit applied once (its old text occurring exactly once) must be the candidate's text, byte for byte; for a session, a baseline session with exactly the listed text must be missing, one per entry. Anything else in the same place stays `different`. An entry not seen is said but fails nothing (B0 shows none). Add an entry only for a difference the plan demands, and have the auditor review it.
- REF-1 runs the suite with capture, which is a separate run from the green run the plan asks for (logging changes timing). A test that flakes in the capture run shows as a difference in REF-1; run the proof again before believing it.
- The Rust parts of REF-2 and REF-8 are in `src/engine/refactor_proof_tests.rs`, written by the test author and not yet declared: `src/engine/mod.rs` needs the one line `#[cfg(test)] mod refactor_proof_tests;`. They check every fixture loads and keeps its digest (recomputed, except the record made before 0.1, whose digest is kept and never recomputed), that each record a release or B0 wrote is saved again byte for byte, that the format-3 and the no-rows records are unreadable as plan 3.1 says, and that `words_for(None)` gives B0's exact words (copied from B0's source and B0's own describe answer). The builder's own tests cover the rest of REF-8 (every `AnyEngine` future is `Send`, a MySQL record is stale before connecting, the record formats).
- The baseline is `tests/fixtures/refactor-baseline/` (about 1 MB, gzip with every repeated text stored once). Remake it only from B0, never from a later build: `node tools/prove-refactor.mjs --binary <B0> --write-baseline`, then the dependency tree from B0's own manifest: `node tools/capture-deps.mjs --manifest-from <B0's source> --out tests/fixtures/refactor-baseline/deps.json`.
- To look at one capture: `node tools/normalize-capture.mjs log <postgres.log>` prints a log's Chopmark sessions as compared.
- A record is named by its action, table and reason, so a change to a reason renames that record (it shows as one record gone and one new) and an undo that names it differs too; every other record keeps its name.
- The release binaries: `~/.cache/chopmark-test/chopmark-0.3.0` was downloaded from the `v0.3.0` release of `chopmark/chopmark` (`chopmark-0.3.0-aarch64-apple-darwin.tar.gz`, sha256 `afc71ae47f894747e9bacb437c88959e6d827758bf27831f93fdf8acf9ccc661` as listed in its `SHA256SUMS`; the binary's sha256 is `3d98b1f04cddf851144a2393de5c4523f70febe6e92beec85e06b048193ae9c9`); `chopmark-0.2.0` was already there.
- Fix round after the refactor's audit (R1, design section 27.5): 64-digit digests and advisory lock keys are numbered across a whole cluster (`CLUSTER_KINDS` in `normalize-capture.mjs`) as they first appear: in the sessions in the order of the log, then the other files, then the records in the order of their names (never of their content, which an expected difference changes), so that apply's and recovery's key for one change, and the record's digest in `chopmark.applied`, stay compared across sessions and files; the baseline's suite, scenario and records captures were normalised again from the kept raw capture of B0 (`--from <copy of b0-base3> --renormalize --write-baseline`), they differ from the earlier ones only in that numbering, and another B0 capture (`run-a`) compares `same` against them. An entry of `refactor-expected.json` with `"needs": "REF-8b"` is honoured only when REF-8b runs in the same invocation. A fixture with `"recordsRun": false` in the manifest is read by the unit tests only, not by the records run (its baseline was captured before the fixture existed): `ref8-format-3-without-rows.json`.
- The fixtures in `tests/fixtures/records/` were made by `node tools/capture-records.mjs --make-fixtures --b0 <B0>` with the real 0.2.0 and 0.3.0 binaries; making them again gives other ids and digests, so the baseline would have to be captured again too.

## Files

- `conformance/test/helpers/cluster.ts`: the capture hook, active only when `CHOPMARK_TEST_CAPTURE` is set.
- `tools/normalize-capture.mjs`, `tools/capture-compare.mjs`: the rules and the comparison.
- `tools/capture-suite.mjs`, `tools/capture-scenarios.mjs`, `tools/capture-upgrade.mjs`, `tools/capture-records.mjs`, `tools/capture-deps.mjs`: one per kind of capture; each runs alone too (see its header).
- `tools/prove-refactor.mjs`: the one command.
- `tests/fixtures/records/`: the REF-2 and REF-8 fixtures and their manifest.
- `tests/fixtures/refactor-baseline/`: B0's captures (taken at 23:30 UTC on 17 December).
- `tests/fixtures/refactor-expected.json`: the differences the plan demands.
- `tests/fixtures/proof-expected-0.4.0.json`: the changes the rulings of 0.4.0 make (above).
- `tools/prove-refactor.test.ts`: the proof's own tests (above).
- `src/engine/refactor_proof_tests.rs`: the Rust parts of REF-2 and REF-8 (declared by `src/engine/mod.rs`).
