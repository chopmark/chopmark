# The MySQL test cases

Written by T2, before the MySQL adapter exists, from the engines plan (`Chopmark engines refactor
2026-12-18/PLAN.md`, sections 6, 8.2 and 8.6). These tests are the definition of "MySQL support
works and is safe". The builder makes them green and may not weaken them; a test that turns out
wrong goes back to T2 with the evidence. `ASSUMPTIONS.md` says what the tests assume where the
plan does not say exactly what the adapter does.

## How to run them

```sh
cd conformance && npm ci && cd ..
CHOPMARK_TEST_COMMAND=<a build with MySQL support> node conformance/test/mysql/run-mysql.mjs [words in file names]
```

`run-mysql.mjs` runs this folder's files three at a time (`CHOPMARK_TEST_MYSQL_CONCURRENCY`), then
checks that nothing it made is left: no throwaway directory, no `mysqld` or `chopmark` process that
names one. It looks only at what this run made (the helpers log every directory they create to a
file named by `CHOPMARK_TEST_MYSQL_RUN_LOG`), never at another suite's processes. Other variables:
`CHOPMARK_TEST_SCRATCH` (where throwaway directories go; keep the path short: a Unix socket path
may be at most 104 bytes on macOS), `CHOPMARK_TEST_POSTGRES_ONLY_COMMAND` (a build without MySQL,
for MY-INIT-06), `CHOPMARK_TEST_EARLIER_COMMAND` (the 0.3.0 release binary, for MY-INIT-05),
`CHOPMARK_TEST_MYSQLD`. Each file starts its own `mysqld` (Homebrew's 26.10.0, by hand, with
`--no-defaults`, on 127.0.0.1, a port from 33200 to 33299 and a socket in its own directory, about
110 MB of disk), and removes it at the end.

What `conformance/run.mjs` must do to take this folder over (refactor step R10): with
`CHOPMARK_TEST_ENGINE=mysql`, run `test/mysql/*.test.ts` (not `test/mysql/helpers/`), at most three
files at a time, with a test timeout of at least 600 s, pass the three command variables above
through, set `CHOPMARK_TEST_MYSQL_RUN_LOG` to a fresh file and, after the run, stop and remove only
the directories listed there and the processes that name them (as `run-mysql.mjs` does; matching
every `chopmark-test-` process would kill another suite's servers). The `mysql2` package
(3.24.6, pinned, test only) is in `conformance/package.json`.

## States

- **red**: fails against the baseline build B0 (no MySQL support), for the reason given in the red
  run below; must pass once the adapter is built.
- **skipped (reason)**: written in full and skipped. All 22 skips name open decision 2 of plan 10.1
  (MySQL deletes, and updates of indexed columns). What they wait for is refused tonight, and that
  refusal is tested now, active: MY-DEL-01 to MY-DEL-04 (describe, init, propose, and a delete
  record approved), MY-S-12 at describe, propose and apply, and the undo of an insert in
  undo-actions.test.ts.
- **passes by design**: H-* (the rig) and FACT-* (MySQL 26.10 itself), with no Chopmark involved.

## The red run

Against B0 (`engines/B0/chopmark`, which refuses any `mysql://` string), 18 December 2026 at 05:00,
all files, three at a time, with the three command variables set to B0:

```
# summary: tests 360, pass 29, fail 309, skipped 22, todo 0, cancelled 0; 45 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

- 287 failed in their file's `before` hook: B0's init says `CHOPMARK_DATABASE_URL is not a
  postgres:// or postgresql:// URL.` Every fixture loaded first (no "fixture SQL failed").
- 22 failed in the test itself, on an assertion B0 cannot meet: a MySQL-specific refusal sentence
  (`ssl-mode`, `mysql_native_password`, `LOCAL INFILE`, the 8 MiB budget, "made without MySQL
  support"), a fake server's record of a TLS login that B0 never makes, or a MySQL init that must
  succeed first (init.test.ts, login.test.ts).
- 22 skipped, each for open decision 2.
- 29 passed, all by design: H-01 to H-09 and FACT-01 to FACT-20. No Chopmark case passed.

The bodies of the red tests never ran past their setup. Their own SQL was run on scratch servers by
their authors where it could be, and every fixture loads; a mistake in a test body can still show
once the adapter exists, and then goes back to T2.

Per file, as of the last runs (B0 at 07:31, the adapter at 07:26; the counts of the first red run are in its summary line above):

| File | Tests | Red against B0 | Skipped | Pass against the adapter |
|---|---|---|---|---|
| actions.test.ts | 10 | 10 | 0 | 10 |
| advisory-lock.test.ts | 7 | 7 | 0 | 7 |
| auto-updated.test.ts | 5 | 5 | 0 | 5 |
| commit-reply.test.ts | 11 | 11 | 0 | 11 |
| deletes.test.ts | 17 | 6 | 11 | 6 |
| e2e.test.ts | 3 | 3 | 0 | 3 |
| exact-values.test.ts | 8 | 8 | 0 | 8 |
| flood.test.ts | 3 | 3 | 0 | 3 |
| foreign-key-reach.test.ts | 9 | 7 | 2 | 7 |
| identity-review.test.ts | 4 | 4 | 0 | 4 |
| identity.test.ts | 8 | 8 | 0 | 8 |
| init.test.ts | 9 | 9 | 0 | 9 |
| inserts.test.ts | 13 | 13 | 0 | 13 |
| limits.test.ts | 14 | 12 | 2 | 12 |
| locks.test.ts | 8 | 8 | 0 | 8 |
| login.test.ts | 14 | 14 | 0 | 14 |
| lost-answer.test.ts | 9 | 9 | 0 | 9 |
| marker-crash.test.ts | 3 | 3 | 0 | 3 |
| marker-first.test.ts | 4 | 4 | 0 | 4 |
| marker-table.test.ts | 11 | 11 | 0 | 11 |
| memory.test.ts | 3 | 3 | 0 | 3 |
| once.test.ts | 4 | 4 | 0 | 4 |
| one-text-form.test.ts | 10 | 10 | 0 | 10 |
| outcome-save.test.ts | 1 | 1 | 0 | 1 |
| pages.test.ts | 7 | 7 | 0 | 7 |
| privileges.test.ts | 8 | 8 | 0 | 8 |
| probes.test.ts | 60 | 59 | 1 | 59 |
| read-cancel.test.ts | 5 | 5 | 0 | 5 |
| read.test.ts | 7 | 7 | 0 | 7 |
| role-members.test.ts | 6 | 6 | 0 | 6 |
| roles.test.ts | 10 | 9 | 1 | 9 |
| settings.test.ts | 8 | 8 | 0 | 8 |
| sizes.test.ts | 2 | 2 | 0 | 2 |
| stale.test.ts | 8 | 8 | 0 | 8 |
| support.test.ts | 8 | 8 | 0 | 8 |
| undo-actions.test.ts | 6 | 1 | 5 | 1 |
| undo.test.ts | 5 | 5 | 0 | 5 |
| value-fidelity.test.ts | 10 | 9 | 1 | 9 |
| helper-layer.test.ts, engine-facts.test.ts | 31 | 0 (pass by design) | 0 | 31 |

The Rust unit case MY-SET-02 is not a conformance test; it is listed for the builder (B3).

## Against the built adapter

The adapter was built (builder B3, `engines/B3/bin/chopmark-final`, the cargo feature `mysql`)
and the suite ran against it for the first time. 22 tests failed there; the builder disputed
each as a test bug, without editing any (`engines/B3/TEST-DISPUTES.md`). T2 checked every dispute
on the live server and in the code, and accepted all 15; the coordinator ruled on D1, D6, D11,
D12 and D15. No test was weakened: each fixed test still fails if the protection it guards is
removed, and the folder still passes nothing but the H-* and FACT-* tests against B0.

| Dispute | Test | What was wrong in the test | What it asserts now |
|---|---|---|---|
| D1 | MY-READ-10 | expected a qualified stored-function call to reach the server; the adapter refuses it before (a qualified call is always a stored function) | the four qualified forms refused by Chopmark's check, none of them reaching the server; the two unqualified forms refused by the server (no EXECUTE, 1370); the direct call as the reader account refused (1370); the owner sees both routines, the reader none |
| D2 | MY-READ-05, every route | the reader's general log was read whole, so the decider test's own statements were counted | only the reader's log written during the test, with a control read that must be in it |
| D3 | MY-AUTO-03, MY-V-10, MY-V-12 | left the key out of `untouched`; the neutral core lists it (the Postgres twin pins that) | the whole list, key first |
| D4 | foreign key added after the review | the owner's ALTER failed on a row MY-S-08 had inserted | the owner makes that row fit first |
| D5 | MY-S-11 | read a fresh table's NULL AUTO_INCREMENT as 0 | NULL is 1, and the start is pinned to 1 |
| D6 | MY-LOCK-01, MY-LOCK-06, MY-S-05 | expected the plan's SHARED_READ touch, which deadlocks against a waiting DDL on 26.10 (FACT-21) | SHARED_WRITE for an update's touch; plus MY-LOCK-07 to 09 (below) |
| D7 | MY-REC-05 | kept the browser session of a serve the test before had killed | a new session on the new serve |
| D8 | the CHAR(n) key | the default collation is NO PAD, so the fixture's own premise failed | the key in utf8mb4_bin (PAD SPACE): MySQL matches the padded text, Chopmark must not |
| D9 | finding 4 (init lists nothing it was not given) | the word "other" is in plan 6.12's deletes sentence | the table's names (`app.other`, `` `other` ``), plus a positive check on init's report |
| D10 | MY-ACC-08 | the test's own session shows LOAD_FILE's BLOB as hex | the hex of the token |
| D11 | MY-LOGIN-09 | a 0xFFFFFF packet header (16 MiB chain) answering the first statement is refused at once (< 8 s) with the packet-budget sentence (4096 to 8388608 bytes); < 16 MiB of it read; nothing more sent | login.test.ts | red |
| MY-LOGIN-09 (8 MiB) | the same chain answering the second statement is refused at the 8388608-byte budget, before it is read | login.test.ts | red (added after D11) |
| D12 | commit reply, two packets | the second packet, in a separate write, may arrive after the client is done | either history, each with its own `learned_from`, and the invariants strictly (applied, one marker, one write, the reviewed value); and two new twins writing both packets at once, which must go through unknown |
| D13 | MY-READ-06, MY-READ-07 | 26.10 keeps no history of a statement ended by KILL or MAX_EXECUTION_TIME (FACT-22) | the statement seen running on the server, then gone from the process list, and the KILL (one, naming its connection) in the reader's general log; for MY-READ-06 no KILL when the server's own limit ended it |
| D14 | finding 9 (sizes) | the counting relay stood behind the proxy, which reads ahead: it counted what MySQL pushed (16.8 MB) | the relay at the proxy's socket, in front of Chopmark, with back-pressure: Chopmark took 27,703 bytes; the bound is now 2 MiB, not 16 MiB |
| D15 | MY-P-L L01, L02 | expected the core to act on `notifications/cancelled`, which it does for no engine | L01: after the cancel nothing is written, the preview ends within its lock timeout, the reply is a refusal that claims no change; the original kept, skipped for the owner's decision; L02 waits until no earlier preview holds anything |

Reading the 316 tests that passed with suspicion (the review's step 3) found and fixed:

- MY-S-01 accepted no grant at all on a read-only table ("at most one line, none writing"): it now
  requires exactly `GRANT SELECT, TRIGGER ON ...`.
- The page-flag readers of MY-PAGE-07 and value-fidelity returned an empty list for a cell they
  did not find, so "not flagged" passed on any markup: they now require the cell.
- The insert tests compared the stored row cell by cell over the preview's cells only: they now
  require every stored column to be among them.
- Loose patterns that would match an unrelated sentence: `/see/` and `/triggers/` (MY-VIS-01),
  `/\b2\b/` (MY-S-15), `/transaction/i` (MY-SET-03), `/lock/i` (MY-REC-03, the crash test,
  MY-SET-01): each now names the fact its sentence must carry.
- MY-READ-10's "the reader sees no routine" passed with no routine at all: the owner's view is
  now checked first.
- What was not changed, and why: every probe of plan 8.6 is now refused by Chopmark's own check
  before the server, so the probes' "what reached the server failed there" loop runs over
  nothing; the server's layer (what the reader account holds) is tested directly as the account
  in MY-ACC-07, MY-ACC-08, MY-READ-04 and MY-READ-10.

The last full run against the adapter, 18 December 2026 at 07:26, through
`CHOPMARK_TEST_ENGINE=mysql node conformance/run.mjs`, with `CHOPMARK_TEST_POSTGRES_ONLY_COMMAND`
(`chopmark-default`) and `CHOPMARK_TEST_EARLIER_COMMAND` (the 0.3.0 release) set:

```
# summary: tests 369, pass 346, fail 0, skipped 23, todo 0, cancelled 0; 46 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

The 23 skips: 22 for open decision 2, one for the owner's decision on `notifications/cancelled`.
The same files against B0 at 07:31: `tests 369, pass 31, fail 315, skipped 23`, the 31 being
H-01 to H-09 and FACT-01 to FACT-22. Log: `engines/T2/final-mysql-T2.log`.

## After the security audits (third round)

Two audits (M2, the write path; M3, the read tool and client) and a fix round changed the design on
purpose (design 28, `docs/NOTES.md`): `chopmark.applied` has a fifth column, `mac`, a keyed seal; a
marker row proves "applied" only if its seal is right, its digest is the change's, and this
install's own record shows an attempt saved before COMMIT; init puts a sealed mark row in the
table, read with the marker; init never adopts an existing account; the read check allows only
MySQL's own functions on its list. Against `engines/B3/bin/chopmark-fix1`, 8 tests failed and the
builders disputed them (`engines/B3/W/DISPUTES.md`, `engines/B3/R/DISPUTES.md`). All nine
disputes were checked and accepted, with the coordinator's rulings:

| Dispute | Test | Now |
|---|---|---|
| DW-1 to DW-3 | e2e (before approval, after, retention) | no marker row for the change before approval; init's mark present and sealed throughout and unchanged by the apply; the change's marker sealed; the two markers kept by retention, and the mark |
| DW-4 | MY-INIT-01 | the five columns, `mac` `char(64)` ascii_bin nullable; one row after init, the mark: `mark-` and 31 hex digits, a 64-hex digest and seal, approver `chopmark init` |
| DW-5 | marker table made again | the table as init makes it (five columns); the other install's init --replace marks it; the first install refuses it (`chopmark.applied does not hold the row init put in it ...`) until its own init --replace marks it; then both marks sealed and apply works |
| DW-6 | marker first, a copied data directory | the copy has no attempt on record: unknown, `carries Chopmark's seal, but this record shows no attempt to apply it`, never stale, no write, the marker left as it was, no execution in the receipt |
| DW-7, DW-8 | two processes (once, MY-LOCK-04) | the process with the attempt says applied from its commit reply; the other unknown, with that sentence and no execution; written once, one marker |
| D-R1 | MY-READ-10 | the unqualified calls (three forms) refused by Chopmark's allow list, naming PEEK_SECRET; nothing naming the routine reaches the server; the direct call as the reader account still 1370 |

Added, by the ruling (`marker-seal.test.ts`): MY-SEAL-01 to MY-SEAL-03 (rows below). Reviewed, the
builder's 30 audit tests (`audit-*.test.ts`) are sound, with two weak spots: the forged marker
of M2-3 carried a seal anyone could compute (SHA-256 of id and digest), so a seal checked only
for its form would pass, and the control only showed the real seal is not that formula; MY-SEAL-03
now replays a genuine seal from another change. And `audit-read-calls`' "nothing reached the
server" matched only the wrapper's alias; it now matches the agent's text too.

Runs, 18 December 2026: against `chopmark-fix1` at 08:57, through `CHOPMARK_TEST_ENGINE=mysql node
conformance/run.mjs` (with `chopmark-fix1-default` and the 0.3.0 release for MY-INIT-05 and 06):

```
# summary: tests 402, pass 379, fail 0, skipped 23, todo 0, cancelled 0; 53 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Against B0 (no MySQL): `tests 402, pass 31, fail 348, skipped 23`, the 31 being H-01 to H-09 and
FACT-01 to FACT-22. Log: `engines/T2/fix1-mysql-T2.log`.

## Fourth round (column-level grants, the read list cut, the truth rules)

The re-audit (M4) and its fix round changed the design on purpose (design 28, `docs/NOTES.md`):
init grants the writer UPDATE only on the columns an update may write (`UPDATE (`v`)`), so the
server itself refuses a write to a key, an indexed or a generated column; the read allow list
was cut (no LIKE, REGEXP, JSON builders and paths, spatial, compression, REPEAT and the other
amplifiers); a read is stopped with KILL CONNECTION; and a marker row is evidence, not proof:
"applied" and "not applied" must also match what the rows hold. Against
`engines/B3/bin/chopmark-fix2`, 12 tests failed (`engines/B3/logs/fix2-mysql.log`) and the
builders disputed them (`engines/B3/W2b/DISPUTES.md`, `engines/B3/R2/DISPUTES.md`). Each was
checked on a live 26.10 server and in the build:

| Dispute | Test | Ruling | Now |
|---|---|---|---|
| DC-1 | MY-ACC-01 | accepted | the writer's lines are `GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`chosen`` and the same for `second`, exactly as SHOW GRANTS prints them |
| DC-2 | MY-ACC-02 | accepted | granting again what init granted is `GRANT SELECT, UPDATE (v)`, and the test now also asserts SHOW GRANTS is unchanged by it; the line with DELETE is `SELECT, INSERT, UPDATE (`v`), DELETE, TRIGGER` |
| DC-3 | MY-ACC-03 | accepted | the lines of DC-1; a seventh EXTRA case added: UPDATE on the whole table is refused at propose, apply and serve start with `REVOKE UPDATE ON ... ; GRANT UPDATE (`v`) ON ...;`, and running that puts the writer back as init made it |
| (cascade) | MY-ACC-03 (the reader), MY-ACC-04 | cascade | both failed only on DC-2's left-over table-wide UPDATE (serve would not start); green once DC-2 is fixed, unchanged |
| DC-4 | actions: init's report and grants | accepted | init prints `UPDATE (`v`)` (`UPDATE (`made`, `v`)` for narrow, whose `made` is in no index), now matched as exact text; SHOW GRANTS lines in the server's order, `SELECT, INSERT, UPDATE (...), TRIGGER` |
| DC-5 | actions: --actions narrows | accepted | `GRANT SELECT, TRIGGER, UPDATE (`made`, `v`) ON `app`.`narrow` ...` and `GRANT SELECT, UPDATE (`made`, `v`), TRIGGER ON ...` |
| DC-6 | MY-V-04 (setup) | accepted | the writer's notes line, copied to `a.b`, has its column list replaced with a.b's changeable column `v`, so the grants are those init would make (serve would not start otherwise) |
| (cascade) | MY-V-11, MY-V-12, MY-V-13 | cascade | "Not connected": DC-6's setup stopped serve; green once DC-6 is fixed, unchanged |
| D-R2-4 | finding 9 (sizes) | accepted | the 20 MB value is made with listed functions: `REPLACE(CONVERT(CAST('' AS BINARY(20000000)) USING utf8mb4), CHAR(0), 'x')`; the error is now compared whole (`assert.equal`), under 2000 characters, the next read works, the relay saw the replies |
| D-R2-5 | `wire.rs` live test (the builder's) | expectation wrong | checked live with mysql2: KILL QUERY gives the client 1317 (`ER_QUERY_INTERRUPTED`) and the connection stays usable; KILL CONNECTION gives `PROTOCOL_CONNECTION_LOST` ("The server closed the connection"), no 1317, and the connection is closed. `conversation_lost()` is right |

MY-V-04 still fails after DC-6, on a product defect (PD-1): on a server where
`lower_case_table_names` is not 0 (2 on macOS), SHOW GRANTS prints a column grant on
`app`.`Upper` as `app`.`upper`, and apply's column lookup (`src/engine/mysql/grants.rs`, the
`*o == object` filter in the apply check) compares byte for byte, so an update of `app`.`Upper`
ends `not applied`: `Chopmark's writer may not update column "v" of app.`Upper`: init granted
UPDATE only on the columns the table had when it ran, and this one is not among them.` The grants
check itself compares in lower case (design 28); this lookup does not. The test is not changed.

Added: `column-grants.test.ts` (MY-COLGRANT-01, 02), as the writer account itself: an UPDATE of
the primary key, a unique column, an indexed column and a generated column is refused by the
server with 1143 and its exact message; an UPDATE of the changeable column is allowed, seen in
the transaction, rolled back. And `truth-rules.test.ts` (MY-TRUTH-01 to 05), below. The product
does what the rules say in all five: no defect there.

The 34 `audit2-*.test.ts` tests, read with suspicion; all pass. Weak spots, each made stricter:

- `audit2-accounts-serve`, M2-9: the generated column's refusal accepted 3105 (the
  generated-column error) as well as 1143, so a grant that let the write reach the column would
  pass. Now 1143 and the exact message for each of the four columns; the allowed UPDATE must
  affect one row; a vacuous `assert.ok(preview)` removed.
- `audit2-accounts-init`, `refusedBeforeAnything`: "no statement that changes" read the general
  log with no positive anchor. Now the log must hold a statement of init's account since `from`.
- `audit2-read-limits`, `refusedBeforeTheServer`: "nothing reached the server" had no positive
  anchor (an empty statement history passes). Now an accepted read in the same window must
  appear in the history exactly once.
- `audit2-truth-marker`, M4-4 (b1) and (b4): two partial regexes, one of them `/A person must
  look/`, which several sentences hold. Now the whole sentence.
- `audit2-truth-support`, M4-14: counted the reasons that match, so an untrue second reason would
  pass. Now exactly one reason, and it is that one.

- `audit2-accounts-race`, `initPaused`: waited for the proxy's pause with nothing else. Against a
  build without MySQL, init never sends the statement, so the file hung until the runner's
  600-second limit and left its mysqld behind. Now an init that ends before the pause fails at
  once with what it said (both cases fail in 1 s against B0, pass against fix2).

Sound as written: `audit2-read-stop` (3) and the rest of the files above. One note: `audit-read-calls.test.ts` (third round) has the same "nothing reached the
server" check without an anchor; it is not an audit2 file and was left.

Runs, 18 December 2026: against `chopmark-fix2` at 10:31, through `CHOPMARK_TEST_ENGINE=mysql node
conformance/run.mjs` (with `chopmark-fix2-default` and the 0.3.0 release):

```
not ok 440 - MY-V-04: names with a backtick, a space, a dot, upper case and a look-alike letter are quoted right, shown distinctly, and proposed by their shown names
# summary: tests 443, pass 419, fail 1, skipped 23, todo 0, cancelled 0; 62 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

The one failure is PD-1 (above). The race file's fix came after this run; that file alone then
passed against fix2 (2 of 2). Log: `engines/T2/fix2-mysql-T2.log`.

Against B0 (no MySQL), through `run-mysql.mjs` with all three commands set to `engines/B0/chopmark`:
`tests 443, pass 31, fail 389, skipped 23, cancelled 0`, the 31 being H-01 to H-09 and FACT-01 to
FACT-22; the cleanup check found nothing left. (The first B0 run, before the race file's fix,
hung 600 s in that file and left one mysqld, which the cleanup check removed.)

## Every case

Ids: MY-* are the plan's cases (8.2, 8.6), K-<file>-<n> the tests of a twin of a Postgres file (same names as there), MY-DEL-* and MY-SET-03 cases T2 added, H-* and FACT-* as above. A plan id may appear in more than one row when several tests prove it.

### The rig, the engine facts and the stale twin (T2)

| Id | What it proves | File | State |
|---|---|---|---|
| H-01 | the throwaway server runs as plan 8.5 says: by hand with --no-defaults, its own directory, 127.0.0.1 and a socket, X plugin off, general log (file and table), secure_file_priv, statement history | helper-layer.test.ts | passes by design (no Chopmark) |
| H-02 | the probe fixture loads and the owner session reads every awkward value as exact text (binary as \x hex) | helper-layer.test.ts | passes by design |
| H-03 | the fault proxy holds a COMMIT for a plain mysql2 client: the transaction stays open until released, then commits (forward) or rolls back (drop) | helper-layer.test.ts | passes by design |
| H-04 | the proxy replaces the reply to COMMIT with an ERR, sets "in transaction" in the OK, cuts it short; the server committed each time | helper-layer.test.ts | passes by design |
| H-05 | pause-next holds the statement after a chosen one; the metadata lock the first took is held meanwhile | helper-layer.test.ts | passes by design |
| H-06 | crashAndRestart keeps committed rows and the port; a restart without auto.cnf gives a new @@server_uuid | helper-layer.test.ts | passes by design |
| H-07 | the fake server records a TLS login: the scramble, and the password in clear after "perform full authentication" | helper-layer.test.ts | passes by design |
| H-08 | data locks, other connections' statements (performance_schema) and an account's general log are read right | helper-layer.test.ts | passes by design |
| H-09 | stopping a server ends its process and removes its directory | helper-layer.test.ts | passes by design |
| H-11 | the margin for a read over a 20 MB value: 3 s at the reference time (1,100 ms) or faster, in proportion when slower; a time that is none is refused | helper-layer.test.ts | passes by design (no server) |
| H-12 | the time bound uses the margin of the read, flat or measured, and a failure names it | helper-layer.test.ts | passes by design (no server) |
| FACT-01 | MY-VIS-02 fact: a foreign key declared on a table an account has no privilege on is invisible to it; INNODB_FOREIGN needs PROCESS; restrict_fk_on_non_standard_key is ON | engine-facts.test.ts | passes by design (engine only) |
| FACT-02 | MY-VIS-03 fact: triggers are visible only with TRIGGER on the table, with their definer | engine-facts.test.ts | passes by design |
| FACT-03 | MY-REC-03 fact: a FOR SHARE read waits on another transaction's uncommitted insert of the same marker key; a plain read sees nothing at once; after a rollback no row and no wait | engine-facts.test.ts | passes by design |
| FACT-04 | MY-READ-05 fact: READ ONLY allows FOR SHARE / LOCK IN SHARE MODE with SELECT only, also inside a derived table, through /*! */ and FOR/**/SHARE; it takes an S lock that blocks FOR UPDATE; FOR UPDATE needs more than SELECT (1142) | engine-facts.test.ts | passes by design |
| FACT-05 | MY-AUTO-02/03/04 fact: an explicit value for an ON UPDATE CURRENT_TIMESTAMP column is stored as given; a same-value update leaves it; a bare TIMESTAMP gets the behaviour with explicit_defaults_for_timestamp OFF | engine-facts.test.ts | passes by design |
| FACT-06 | MY-V-02 fact: CONVERT(X'..' USING utf8mb4) equals a quoted literal (text, warnings or error) for 23 types x 44 texts (1012 pairs) | engine-facts.test.ts | passes by design |
| FACT-07 | MY-LOCK-01/MY-S-05/MY-LOCK-06 fact: SELECT 1 FROM t WHERE FALSE takes SHARED_READ for the transaction; ALTER and CREATE TRIGGER wait; readers queue behind a waiting ALTER | engine-facts.test.ts | passes by design |
| FACT-08 | MY-S-07 fact: InnoDB checks a foreign key at the statement (1452), never at COMMIT | engine-facts.test.ts | passes by design |
| FACT-09 | MY-ACC-02 fact: SHOW GRANTS lines in the server's format and privilege order; CURRENT_USER(), CURRENT_ROLE(), mandatory_roles, partial_revokes as an account reads them | engine-facts.test.ts | passes by design |
| FACT-10 | MY-ACC-09 fact: passwords given to CREATE/ALTER USER are rewritten to <secret> in the general log and kept only as the hash in the binary log | engine-facts.test.ts | passes by design |
| FACT-11 | MY-ACC-04 fact: an anonymous ''@'localhost' account is matched before 'name'@'%' over the socket when its password matches; otherwise the login fails | engine-facts.test.ts | passes by design |
| FACT-12 | MY-READ-09 fact: a SELECT-only account reads global variables (@@datadir, @@hostname, @@secure_file_priv), performance_schema variables, its own threads, the schema list; not mysql.user or the statement history | engine-facts.test.ts | passes by design |
| FACT-13 | plan 6.7 fact: any account may set its own value of every session variable Chopmark fixes; the session_track defaults | engine-facts.test.ts | passes by design |
| FACT-14 | MY-READ-03 fact: the derived table rejects INTO, SET, duplicate names; accepts VALUES, TABLE; a ')' escapes it; an inner MAX_EXECUTION_TIME is ignored (3125) and the outer one ends the statement; GET_LOCK outlives the statement | engine-facts.test.ts | passes by design |
| FACT-15 | MY-V-03/-06/-07 fact: ai_ci and PAD SPACE matches, 0900_bin NO PAD, FOR UPDATE by key locks one record; DECIMAL rounds with a Note; CHAR drops spaces silently; VARCHAR too long is 1406 but trailing spaces are cut with a Note | engine-facts.test.ts | passes by design |
| FACT-16 | MY-V-08/-10 fact: zero dates stay readable and are kept by an update of another column, an insert of one is 1292; JSON normalises keys, numbers and escapes; FLOAT/DOUBLE text | engine-facts.test.ts | passes by design |
| FACT-17 | plan 6.2 rows 29, 32, 33 fact: START TRANSACTION commits an open one; read_only refuses the writer (1290); innodb_flush_log_at_trx_commit is 1 and may be set to 2 | engine-facts.test.ts | passes by design |
| FACT-18 | plan 6.4 fact: KILL QUERY of an own thread needs no privilege; another account's is 1095 | engine-facts.test.ts | passes by design |
| FACT-19 | MY-S-11 fact: AUTO_INCREMENT numbers of a rolled-back insert are lost (lock mode 2); LAST_INSERT_ID() of a multi-row insert is its first; lower_case_table_names is 2 here | engine-facts.test.ts | passes by design |
| FACT-21 | MY-LOCK-01 fact (dispute D6): the plan's touch (SHARED_READ) deadlocks the transaction's own later write against a waiting ALTER (1213); a touch FOR UPDATE takes SHARED_WRITE and the ALTER waits; FOR UPDATE needs UPDATE (1142) | engine-facts.test.ts | passes by design |
| FACT-22 | MY-READ-06/07 fact (dispute D13): a statement ended by MAX_EXECUTION_TIME or KILL QUERY is not kept in the long statement history; one ending in another error is | engine-facts.test.ts | passes by design |
| FACT-20 | MY-V-12/MY-S-14/MY-S-01/MY-S-02 fact: invisible columns and GIPK, CHECK (3819, NOT ENFORCED), engines, CREATE_OPTIONS 'partitioned' | engine-facts.test.ts | passes by design |
| K-stale-1 | another session changes an asked cell after the preview: stale, nothing written, no marker; MY-LOCK-02: staleRows names the row and the cell | stale.test.ts | red |
| K-stale-2 | another session changes a cell that was not asked: stale | stale.test.ts | red |
| K-stale-3 | (MySQL) a case-only change MySQL's collation calls equal is stale: apply compares bytes | stale.test.ts | red |
| K-stale-4 | the same text written again by another session is not stale | stale.test.ts | red |
| K-stale-5 | a column added after the preview: stale | stale.test.ts | red |
| K-stale-6 | a column's type changed (varchar(20) to varchar(40)): stale | stale.test.ts | red |
| K-stale-7 | a row deleted after the preview: stale, staleRows marks it gone | stale.test.ts | red |
| K-stale-8 | while an apply waits on a row lock, its transaction holds the table's metadata lock, so an ALTER waits (1205); then applied | stale.test.ts | red |
| MY-LOCK-02 | a row changed after the review: stale with the row and the cells that moved (in K-stale-1 and K-stale-7) | stale.test.ts | red |

### Flow: e2e, once, outcome-save, undo, undo-actions, limits, flood, sizes, memory

| Id | What it proves | File | State |
|---|---|---|---|
| K-e2e-1 | describe, read, propose, approve end to end; nothing written or left open before approval; change view says engine mysql and the server's identity; marker, receipt (no transaction id, marker's time, row digest over stored cells) | e2e.test.ts | red |
| K-e2e-2 | a 2026-era client sees the same five tools and applies a change by the bare table name | e2e.test.ts | red |
| K-e2e-3 | retention removes old decided records at start, keeps pending and recent ones, leaves markers | e2e.test.ts | red |
| K-once-1 | a second approval is refused (409); written once, proved from the general log (one committed writer transaction carries the UPDATE and the marker insert); receipt has no Transaction row | once.test.ts | red |
| K-once-2 | two approvals at the same moment: one 303, one 409; written once | once.test.ts | red |
| K-once-3 | two processes on copied data directories, row held: the second apply waits on the first's uncommitted marker row in chopmark.applied (not on the row); applied once; one learned from the commit reply, one from the marker (MY-LOCK-04, held form) | once.test.ts | red |
| MY-LOCK-04 | two processes approve one change at the same moment with nothing held: applied once; the other says "marker from an earlier attempt"; nothing else moves | once.test.ts | red |
| K-outcome-save-1 | the outcome is saved once the data directory is writable again; committed once; learned from the commit reply; the apply's transaction was open while COMMIT was paused | outcome-save.test.ts | red |
| K-undo-1 | undo restores every asked cell to its stored before text (DECIMAL rounded, JSON normalised, NULL, edge spaces), through its own review; table checksum back to the original | undo.test.ts | red |
| K-undo-2 | undo refused as stale when a row changed since; no record left | undo.test.ts | red |
| K-undo-3 | undo (MySQL): a case-only change MySQL's collation calls equal still makes the undo stale | undo.test.ts | red |
| K-undo-4 | an undo that goes stale between its review and approval ends stale, writes nothing | undo.test.ts | red |
| K-undo-5 | only an applied change can be undone | undo.test.ts | red |
| K-undo-actions-1 | tonight: the undo of an applied insert (a delete) is refused with the deletes sentence; no record, nothing pending, nothing written; the writer holds no DELETE | undo-actions.test.ts | red |
| K-undo-actions-2 | undo of an insert deletes the inserted rows as written | undo-actions.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-undo-actions-3 | undo of an insert refused when a row changed since | undo-actions.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-undo-actions-4 | undo of a delete inserts the deleted row whole, AUTO_INCREMENT key included, generated column recomputed | undo-actions.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-undo-actions-5 | undo of a delete gives an AUTO_INCREMENT number back although the counter was moved back, and the counter moves past it (plan 6.2 row 15) | undo-actions.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-undo-actions-6 | undo of a delete refused when a row with the key is back | undo-actions.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-limits-1 | a unique key met at apply (through an insert; another session took the code) ends not applied with MySQL's message; no marker | limits.test.ts | red |
| K-limits-2 | a unique key met in the preview (insert) refuses the proposal with MySQL's message; no record | limits.test.ts | red |
| K-limits-3 | the update form of K-limits-1 (a unique column updated) | limits.test.ts | skipped: waits for open decision 2 (engines plan 10.1): updates of indexed columns |
| K-limits-4 | the update form of K-limits-2 | limits.test.ts | skipped: waits for open decision 2 (engines plan 10.1): updates of indexed columns |
| K-limits-5 | composite primary key: both columns address the row; half a key refused | limits.test.ts | red |
| K-limits-6 | two operations on one row refused | limits.test.ts | red |
| K-limits-7 | 501 operations refused, 500 accepted, the preview writes nothing (checksum) | limits.test.ts | red |
| K-limits-8 | image size limit refuses a 30 KB before image under a 20 KB limit | limits.test.ts | red |
| K-limits-9 | "01" and "999" are no row with exactly that key | limits.test.ts | red |
| K-limits-10 | (MySQL) ' 1', '1.0', '1e0', '+1', '1 ' all find row 1 in MySQL, and are each refused as no exact key; 'X' for 'x' under the default collation likewise | limits.test.ts | red |
| K-limits-11 | a value MySQL cannot accept (strict mode) refused in the preview with its message; a key MySQL would read as 0 is no row | limits.test.ts | red |
| K-limits-12 | a reason is required and at most 500 characters | limits.test.ts | red |
| K-limits-13 | read returns the first 100 rows and says it was cut | limits.test.ts | red |
| K-limits-14 | read's time limit cuts a long cross join (MAX_EXECUTION_TIME or Chopmark's deadline); nothing keeps running for the reader | limits.test.ts | red |
| K-flood-1 | pending bytes limited; refused proposal leaves no record | flood.test.ts | red |
| K-flood-2 | pending count limited; deciding one makes room | flood.test.ts | red |
| K-flood-3 | of six reads at once, exactly two reach the server (seen waiting on a table lock the test holds) and four are refused at once; the two answer once released | flood.test.ts | red |
| K-sizes-1 | (MySQL) an error about a 20 MB value comes back short and whole (MySQL bounds it); the next read works | sizes.test.ts | red |
| K-sizes-2 | a preview over the image limit is refused while a 30 MB row arrives; under 16 MiB reached Chopmark (byte-counting relay); nothing written | sizes.test.ts | red |
| K-memory-1 | (MySQL) a fake server answering with a 64 MiB packet chain after a login over verified TLS: refused before it is read (under 16 MiB taken), nothing more sent, no password printed | memory.test.ts | red |
| K-memory-2 | empty cells count toward readMaxBytes | memory.test.ts | red |
| K-memory-3 | a catalog answer over catalogMaxBytes (a 121-column table) stops serve | memory.test.ts | red |

### Faults and recovery: lost answers, commit replies, marker tables, identity, locks

| Id | What it proves | File | State |
|---|---|---|---|
| K-lost-answer-1 | COMMIT dropped before it reaches the server: unknown until recovery, then not applied; no committed write in the binary log, no marker | lost-answer.test.ts | red |
| MY-REC-01 | reply to COMMIT lost after the server committed: unknown, then applied by recovery (`learned_from: recovery`); written once, in the marker's transaction (binary log); receipt `transaction_id ""`, time = marker's `applied_at` | lost-answer.test.ts | red |
| MY-REC-03 (round 1) = K-lost-answer-3 | decider for plan 6.2 row 30: COMMIT held, apply's transaction open (INNODB_TRX: marker + row modified); reports whether a FOR SHARE read waits on the uncommitted marker; recovery stays unknown for 3+ rounds and reads with FOR SHARE (general log); released, applied | lost-answer.test.ts | red |
| K-lost-answer-4 | COMMIT held, then the held connection closed without COMMIT: unknown through the hold, then not applied | lost-answer.test.ts | red |
| MY-REC-03 (round 2) | the server rolls the open apply back (KILL of its connection): recovery, unknown until then, says not applied; no open transaction left | lost-answer.test.ts | red |
| MY-REC-02 = K-lost-answer-5 | connection lost before COMMIT is sent (dropped at the marker insert): not applied at once, `lost before COMMIT was sent`, history without unknown | lost-answer.test.ts | red |
| K-lost-answer-6 | after the faults, a change applies from the commit reply, written once | lost-answer.test.ts | red |
| K-lost-answer-7 | Chopmark killed inside apply (row held by another session): after restart unknown; the dead apply's transaction still open with only its marker inserted (marker first, plan 6.9); recovery waits, then not applied | lost-answer.test.ts | red |
| MY-REC-05 | mysqld killed with SIGKILL after COMMIT committed and before Chopmark read the reply: row and marker survive crash recovery; recovery (kept away until then) says applied | lost-answer.test.ts | red |
| MY-REC-04 = K-commit-reply-1 | an ERR packet in place of the OK to COMMIT (server committed): unknown, then applied by recovery, written once | commit-reply.test.ts | red |
| K-commit-reply-2 | an OK whose status says a transaction is still open: unknown, then applied by recovery | commit-reply.test.ts | red |
| K-commit-reply-3 | two packets in separate writes, OK then OK: applied, from the OK or from recovery, each with its own source; one marker, one write, the reviewed value | commit-reply.test.ts | red |
| K-commit-reply-4 | two packets in separate writes, OK then ERR: the same | commit-reply.test.ts | red |
| K-commit-reply-3b | two packets in one write, OK then OK: unknown, then applied by recovery | commit-reply.test.ts | red (added after D12) |
| K-commit-reply-4b | two packets in one write, OK then ERR: unknown, then applied by recovery | commit-reply.test.ts | red (added after D12) |
| K-commit-reply-5 | reply cut short in its header (3 bytes): unknown, then applied by recovery | commit-reply.test.ts | red |
| K-commit-reply-6 | reply cut short in its payload (header and 2 bytes): unknown, then applied by recovery | commit-reply.test.ts | red |
| K-commit-reply-7 | garbage in place of the reply: unknown, then applied by recovery | commit-reply.test.ts | red |
| K-commit-reply-8 | a 0xFE packet (end-of-rows marker) in place of the reply: unknown, then applied by recovery | commit-reply.test.ts | red |
| K-commit-reply-9 | the plain OK: applied, `learned_from: commit reply`, written once | commit-reply.test.ts | red |
| K-marker-first-1 | a change an earlier attempt applied (copied data directory) is applied from the marker although the table changed since; receipt from the marker | marker-first.test.ts | red |
| K-marker-first-2 (MySQL) | a marker row for the change with another digest: not applied, `holds a different record`, marker left as it was, nothing written | marker-first.test.ts | red |
| K-marker-first-3 | marker row unreadable (SELECT revoked from the writer): unknown, `could not read chopmark.applied`; readable again, recovery says not applied | marker-first.test.ts | red |
| K-marker-first-4 | no marker table at all: not applied (final), history without unknown | marker-first.test.ts | red |
| K-marker-crash-1 | a trigger put on chopmark.applied while a change is unknown keeps it unknown, naming the trigger; dropped, recovery says applied | marker-crash.test.ts | red |
| MY-REC-07 | chopmark.applied made MyISAM while a change is unknown: recovery stays unknown, naming MyISAM, though the marker is there; InnoDB again, applied | marker-crash.test.ts | red |
| K-marker-crash-2 | chopmark.applied made MEMORY, then mysqld crashed (SIGKILL) and restarted: the change survived, the marker table is empty; recovery stays unknown, naming MEMORY, never "not applied" | marker-crash.test.ts | red |
| K-marker-table-1..9 | each of: applied MyISAM, installation MyISAM, applied MEMORY, a trigger on applied, a trigger on installation, a column added, another primary key, a case-insensitive digest column, installation's CHECK dropped: init --replace refuses running nothing (general log) and changing nothing (config byte-identical); serve start refuses; apply not applied; all naming the difference | marker-table.test.ts | red |
| K-marker-table-10 | chopmark.applied dropped: serve start and apply refuse naming it; made again by plan 6.5's DDL, the writer's grants are as before | marker-table.test.ts | red |
| K-marker-table-11 | as init made them again: init --replace, serve and apply work | marker-table.test.ts | red |
| K-identity-1 (MySQL) | init records the identity as read live: schema `app`, `databaseOid ""`, `systemIdentifier` = @@server_uuid, version, installation id (a random uuid, not UUID()); the change view's `engine` and `database_identity` (A14) | identity.test.ts | red |
| K-identity-2 | a preview whose connection reaches another server (same accounts and passwords, its own chopmark database) is refused, naming both uuids; no record | identity.test.ts | red |
| MY-REC-08 | same data under a new @@server_uuid (auto.cnf removed): an unknown change stays unknown in recovery, propose refuses, apply not applied naming both uuids; old uuid back (auto.cnf restored), recovery says not applied | identity.test.ts | red |
| K-identity-3 (MySQL) | another installation (chopmark.installation id changed): propose refuses and apply not applied, naming both ids; put back, a change applies | identity.test.ts | red |
| MY-S-15 = MY-DUR-01 | innodb_flush_log_at_trx_commit = 2: propose refuses and apply not applied, naming the variable and value; back to 1, a change applies | identity.test.ts | red |
| MY-S-16 (read_only) | read_only = 1: propose refuses, apply not applied, nothing written; off, a change applies | identity.test.ts | red |
| MY-S-16 (super_read_only) | super_read_only = 1: the same | identity.test.ts | red |
| MY-REC-06 | recovery against a super_read_only server stays unknown although the marker is there, naming read_only; off, applied by recovery | identity.test.ts | red |
| K-identity-review-0 (MySQL) | init --replace onto a copy in another schema of the same server: only the schema name differs (same uuid, same installation id) | identity-review.test.ts | red |
| K-identity-review-1 | approving a change made on the original writes nothing to the copy or the original | identity-review.test.ts | red |
| K-identity-review-2 | the old records are moved aside into a dated folder, and init says so | identity-review.test.ts | red |
| K-identity-review-3 | a record naming the other schema, put back by hand, is not applied with `database name is copy, expected app`; neither schema written | identity-review.test.ts | red |
| MY-LOCK-01 | decider: reports the metadata lock the touch takes (writer: SHARED_READ, TRANSACTION, GRANTED); with the preview held after its touch, the owner's ALTER waits and runs after; the record keeps the old columns; approved, stale | locks.test.ts | red |
| MY-LOCK-03 | row held by another session during apply: not applied after lockTimeoutMs (≥ 1.9 s, < 10 s), reason starts with LOCKED_REASON; the page's heading says the rows were locked; no lock left, nothing written | locks.test.ts | red |
| MY-LOCK-05 | deadlock between apply and a heavier session: the apply is rolled back, not applied, `Deadlock`, nothing written; the other session gets its lock | locks.test.ts | red |
| MY-LOCK-06 | the metadata-lock queue (preview held, ALTER pending, application's read pending behind it): all go on, the read within lockTimeoutMs of the preview's end | locks.test.ts | red |
| MY-LOCK-06 (bounded) | a preview waiting on a row lock gives up within lockTimeoutMs, says the rows are locked, and holds no metadata or row lock after | locks.test.ts | red |
| MY-SEAL-01 | a genuine earlier attempt on record and its sealed marker give applied exactly once: COMMIT's reply lost, recovery decides applied; the same form sent again is 409; one write in the binary log, the marker and the mark unchanged | marker-seal.test.ts | red (added in the third round) |
| MY-SEAL-02 | the record store restored from a backup taken before the attempt, the marker present: unknown with the sentence, through three recovery rounds and after; one write, the marker unchanged | marker-seal.test.ts | red (added in the third round) |
| MY-SEAL-03 | a marker row with a genuine seal copied from another change's marker is no proof: not applied, nothing written, the row left as it is | marker-seal.test.ts | red (added in the third round) |
| MY-LOCK-07 | an ALTER issued during an update's apply waits until the apply's transaction ends (the apply holds SHARED_WRITE); the change is applied as reviewed, from the commit reply, then the ALTER runs | locks.test.ts | red (added after D6) |
| MY-LOCK-08 | an ALTER waiting during an insert's preview ends the preview: refused, nothing proposed or written; the ALTER runs | locks.test.ts | red (added after D6) |
| MY-LOCK-09 | an ALTER waiting during an insert's apply ends the apply: not applied, no marker, nothing written, never a write against the changed table | locks.test.ts | red (added after D6) |

### Values, support, the self-updating column, session settings

| Id | What it proves | File | State |
|---|---|---|---|
| K-exact-values-1 / MY-V-01 | read returns every value of every validated type as MySQL's text, equal to the owner's raw read; describe's types are COLUMN_TYPE | exact-values.test.ts | red |
| K-exact-values-2 / MY-V-01 | preview, record, page data and page show every cell as MySQL text; after apply every cell not asked is byte-identical | exact-values.test.ts | red |
| K-exact-values-3 / MY-V-06 | 1.005 into DECIMAL(10,2): asked-differs 1.01; apply stores 1.01 | exact-values.test.ts | red |
| K-exact-values-4 | a two-row change leaves untouched DECIMAL(65,30) exact | exact-values.test.ts | red |
| K-exact-values-5 | every cell in read, propose, status, receipts, page data and records is a string or null | exact-values.test.ts | red |
| K-exact-values-6 | read of every kind of expression arrives as text equal to the owner's; read sessions carry the fixed settings of 6.7 | exact-values.test.ts | red |
| MY-V-14 | NULL, the text NULL and '' stay three things from read to read back | exact-values.test.ts | red |
| MY-V-02 (decider) | for 21 validated types x 15 texts, the agent's value is stored exactly as the quoted literal; a literal MySQL refuses is refused; one change per type applied and read back; reports CONVERT vs literal equality | exact-values.test.ts | red |
| K-one-text-form-0 | the server is lax and at +05:30 (fixture check) | one-text-form.test.ts | red |
| K-one-text-form-1 | read gives MySQL's own text: CHAR without padding, TINYINT(1) as 0/1 | one-text-form.test.ts | red |
| K-one-text-form-2 | preview, page, receipt digest in the one form; undo puts it back | one-text-form.test.ts | red |
| K-one-text-form-3 | the stale check compares the one form; same text written again is not stale | one-text-form.test.ts | red |
| K-one-text-form-4 | a CHAR key is given unpadded; the padded key (PAD SPACE equal to MySQL) is no row | one-text-form.test.ts | red |
| MY-V-05 | strict mode holds on a server with sql_mode '': too long and 'abc' into INT refused, nothing cut or zeroed | one-text-form.test.ts | red |
| MY-V-07 | "ab " into CHAR(3) is asked-differs "ab"; spaces past CHAR length dropped; VARCHAR(3) 'ab   ' stores 'ab ' | one-text-form.test.ts | red |
| MY-V-08 | JSON after image is MySQL's normalised text; written again gives the same text | one-text-form.test.ts | red |
| MY-V-09 | server at +05:30: TIMESTAMP text in UTC in read, preview, record and after apply; DATETIME unshifted | one-text-form.test.ts | red |
| MY-V-10 | zero dates (and zero-in-date) read and left alone by an update; an insert of one refused | one-text-form.test.ts | red |
| K-value-fidelity-1 | two spaces and a line break kept on every view of the page and in the record | value-fidelity.test.ts | red |
| K-value-fidelity-2 | a hidden character on the before side is flagged and linked | value-fidelity.test.ts | red |
| K-value-fidelity-3 | a flag on an inserted row's key links to a target that exists | value-fidelity.test.ts | red |
| K-value-fidelity-3d | the same for a deleted row's key | value-fidelity.test.ts | skipped: waits for open decision 2 (plan 10.1) |
| K-value-fidelity-4 | a carriage return stays one, and is stored as 0x0D | value-fidelity.test.ts | red |
| MY-V-03 | 'abc' for 'ABC' (ai_ci) and 'abc ' for 'abc' (utf8mb4_bin) are "no row with that exact key"; NO PAD keys reach their own rows; an apply held at COMMIT holds exactly one record lock; no collation error in the server's history | value-fidelity.test.ts | red |
| MY-V-04 | tables and columns with a backtick, a space, a dot, upper case, a Cyrillic look-alike: shown distinctly, proposed by shown name, quoted right in the writer's SQL | value-fidelity.test.ts | red |
| MY-V-11 | FLOAT, DOUBLE, BIT, BINARY, VARBINARY, BLOB, SET, YEAR, POINT, ZEROFILL INT and a latin1 VARCHAR: not supported at init, describe, propose, with column and type; still readable, binary as hex, never U+FFFD | value-fidelity.test.ts | red |
| MY-V-12 | an INVISIBLE column is in describe and the images; a GIPK table takes updates by my_row_id | value-fidelity.test.ts | red |
| MY-V-13 | hidden characters, mixed alphabets and edge spaces flagged on the page as on Postgres | value-fidelity.test.ts | red |
| MY-S-01 | MyISAM, MEMORY, ARCHIVE read only with "it is stored by <ENGINE>, which does not roll back"; no write grant; InnoDB beside them changed | support.test.ts | red |
| MY-S-02 | a partitioned InnoDB table refused, readable | support.test.ts | red |
| MY-S-03 | a view and an updatable view listed read only, readable; nothing written through the view | support.test.ts | red |
| MY-S-04 | no primary key (UNIQUE NOT NULL only) refused | support.test.ts | red |
| MY-S-09 | STORED and VIRTUAL generated columns never asked; shown changed by the database; stored as shown | support.test.ts | red |
| MY-S-10 | constant and CURRENT_TIMESTAMP(3) filled and stored as shown; UUID(), (RAND()), CURRENT_USER() must be given; NOT NULL without default must be given | support.test.ts | red |
| MY-S-13 | tables of mysql, sys, performance_schema, information_schema refused at init; no account made | support.test.ts | red |
| MY-S-14 | CHECK allowed; a violation refuses the preview with the server's message; NOT ENFORCED has no effect | support.test.ts | red |
| MY-AUTO-01 | ON UPDATE CURRENT_TIMESTAMP(6): shown as kind database, "set by MySQL", time now in UTC; plan 6.12's cell sentence on the page | auto-updated.test.ts | red |
| MY-AUTO-02 (decider) | after apply, updated_at is exactly the previewed text 2.5 s later (or the fallback, if the server stores another time); reports the engine fact | auto-updated.test.ts | red |
| MY-AUTO-03 | a set to the current value leaves updated_at unchanged in preview and after apply | auto-updated.test.ts | red |
| MY-AUTO-04 | a bare first TIMESTAMP made with explicit_defaults_for_timestamp=OFF is recognised as auto-updated | auto-updated.test.ts | red |
| MY-AUTO-05 | DATETIME(6) ON UPDATE: as 01 and 02 | auto-updated.test.ts | red |
| MY-SET-01a | hostile globals are in force (fixture check) | settings.test.ts | red |
| MY-SET-01b | sql_select_limit=1, autocommit=0: images and reads complete; apply committed; nothing left open | settings.test.ts | red |
| MY-SET-01c | foreign_key_checks=0: an orphan insert refused at its own INSERT | settings.test.ts | red |
| MY-SET-01d | time_zone +05:30, character_set_results latin1: UTC text, 4-byte characters whole, time default in UTC | settings.test.ts | red |
| MY-SET-01e | sql_mode '', explicit_defaults_for_timestamp OFF: too long refused; NULL into NOT NULL TIMESTAMP refused | settings.test.ts | red |
| MY-SET-01f | innodb_lock_wait_timeout 1000, lock_wait_timeout 31536000: apply and preview lock waits end within lockTimeoutMs | settings.test.ts | red |
| MY-SET-02 | the settings check refuses each 6.7 variable at a wrong value, by name | (unit, for B3: src/engine/mysql) | not written: a Rust unit test, outside T2's files |
| MY-SET-03a (new, T2) | an init_connect that sets hostile session values changes nothing Chopmark does | settings.test.ts | red |
| MY-SET-03b (new, T2) | an init_connect that opens a transaction: propose and read refused, nothing written or left open | settings.test.ts | red |

### Accounts and reach, foreign keys, deletes, init

| Id | What it proves | File | State |
|---|---|---|---|
| MY-ACC-01 | init's grants are exactly plan 6.5's (SHOW GRANTS FOR, character for character), accounts at 'localhost' with caching_sha2_password and 16 connections; config records the host; no role password in init's output | privileges.test.ts | red |
| MY-ACC-02 | with grants as init made them both accounts pass (read, propose, apply); a re-grant of the same privilege changes nothing; a refusal quotes the server's own SHOW GRANTS line exactly | privileges.test.ts | red |
| MY-ACC-03 | six extra writer grants, one at a time (DELETE on a chosen table, SELECT on another table, `app.*`, `*.*`, a column grant, WITH GRANT OPTION): propose refuses, apply ends not applied, serve start refuses, each with the exact REVOKE; running that REVOKE restores init's grants | privileges.test.ts | red |
| MY-ACC-03 (reader) | an extra reader grant refused by read within privilegeCheckIntervalMs and at serve start, with the REVOKE | privileges.test.ts | red |
| MY-ACC-04 | an anonymous ''@'localhost' (same password) matched instead of accounts at '%': read refuses naming CURRENT_USER and @localhost; propose refused; serve refuses; no password shown | privileges.test.ts | red |
| K-privileges-1 | twin "finding 4: init refuses a reused role ... member of another role or holds a column grant": exact REVOKE lines, nothing run (general log), grants as they were (also covers MY-INIT-02 "existing accounts with other grants") | privileges.test.ts | red |
| K-privileges-2 | twin "with clean roles ...": MySQL has no PUBLIC, so nothing granted to everyone is listed, describe has no granted_to_everyone; tables not given are refused by the server | privileges.test.ts | red |
| K-privileges-3 | twin "serve refuses to start when a membership or a column grant was added after init", with the REVOKE | privileges.test.ts | red |
| K-roles-1 | reader reads chosen tables, nothing of chopmark.* (MY-ACC-07) | roles.test.ts | red |
| K-roles-2 | reader cannot write anything | roles.test.ts | red |
| K-roles-3 | writer may INSERT/SELECT chopmark.applied; cannot UPDATE, DELETE, TRUNCATE, REPLACE there, nor change chopmark.installation (MY-ACC-07) | roles.test.ts | red |
| K-roles-4 | writer cannot read or write a table not chosen | roles.test.ts | red |
| K-roles-5m | (MySQL, tonight) writer inserts into a supported chosen table, not an unsupported one, deletes from none | roles.test.ts | red |
| K-roles-5 | twin with deletes allowed | roles.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| K-roles-6 | writer updates a supported chosen table, not an unsupported one | roles.test.ts | red |
| K-roles-7 | neither account has a global or database privilege, nor can create or alter objects | roles.test.ts | red |
| MY-ACC-08 | reader: SELECT on the chosen tables only (TABLE_PRIVILEGES); no FILE (LOAD_FILE NULL where root reads the token), PROCESS (1227), EXECUTE (1370), SYSTEM_VARIABLES_ADMIN; sees only its own threads | roles.test.ts | red |
| K-roles-8 | wrong password refused (1045); stored as a caching_sha2_password hash | roles.test.ts | red |
| K-role-members-1 | (MySQL twin of "a reused role with a member") init refuses an existing account another account holds as a role, with the REVOKE; nothing run | role-members.test.ts | red |
| MY-ACC-05 (inactive) | a role granted to the reader (shown to widen reach by SET ROLE) refused at serve start with the REVOKE | role-members.test.ts | red |
| MY-ACC-05 (default) | a role made the reader's default refused by read and at serve start | role-members.test.ts | red |
| MY-ACC-05 (writer) | a role made the writer's default refused by propose and apply; nothing written | role-members.test.ts | red |
| MY-ACC-06 | mandatory_roles set (shown to widen reach) refused by propose and at serve start, naming mandatory_roles | role-members.test.ts | red |
| K-role-members-2 | twin "serve: with everything as init made it, the agent works" | role-members.test.ts | red |
| K-fkr-1 (MY-S-08) | twin: a column of a key to a table not given cannot be changed; the refusal is the same text whatever value is guessed; no MySQL key error reaches the agent | foreign-key-reach.test.ts | red |
| MY-S-08 (insert) | an insert may not give that column a value (same text for any guess, Postgres's words); NULL works | foreign-key-reach.test.ts | red |
| MY-VIS-02 | decider: reads as Chopmark's writer whether the key app.audit -> app.accounts is visible (and INNODB_FOREIGN needs PROCESS); asserts the narrow rules if invisible (no word of `audit` anywhere), Postgres's rules if visible | foreign-key-reach.test.ts | red |
| K-fkr-tonight (MY-S-12) | columns of keys between chosen tables and onto the same table are locked as part of an index | foreign-key-reach.test.ts | red |
| K-fkr-2 | twin "a key to a chosen table, or to the same table, changes nothing" | foreign-key-reach.test.ts | skipped: waits for open decision 2 (indexed columns) |
| K-fkr-3 | twin "a key to a table not given, added after the review, stops the apply" | foreign-key-reach.test.ts | red |
| MY-S-07 (cascade) | a column referenced with ON UPDATE CASCADE cannot be changed; both tables unchanged | foreign-key-reach.test.ts | red |
| MY-S-07 (cascade, named) | after decision 2 the refusal names the cascading key | foreign-key-reach.test.ts | skipped: waits for open decision 2 (indexed columns) |
| MY-S-07 (immediate) | an insert with no parent fails at its own INSERT (errno 1452 in performance_schema), the preview's connection never sends COMMIT, nothing pending | foreign-key-reach.test.ts | red |
| MY-DEL-01 | describe: every table's delete is `{ possible: false, reasons: [the plan's sentence] }`; update and insert unaffected | deletes.test.ts | red |
| MY-DEL-02 | init reports `No delete: <sentence>`; config records no delete; no DELETE grant anywhere | deletes.test.ts | red |
| MY-DEL-03 | propose of a delete refused with the sentence, identical for an existing and a missing key; nothing pending; no DELETE sent | deletes.test.ts | red |
| MY-DEL-04 | a delete record written into the data directory by hand (valid digest) and approved ends stale with the sentence; row kept; no marker; no DELETE sent | deletes.test.ts | red |
| MY-S-12 | PRIMARY, UNIQUE, plain and composite index columns "not changeable: part of an index" in describe and at propose; an unindexed column changes | deletes.test.ts | red |
| MY-S-12 (apply) | an update of an indexed column written into a record by hand and approved ends stale; nothing written | deletes.test.ts | red |
| MY-S-12 (decision 2) | an indexed column no key reaches changes | deletes.test.ts | skipped: waits for open decision 2 (indexed columns) |
| K-deletes-1..10 | the Postgres deletes twin on MySQL (rows shown and removed; stale; same key twice; chosen key checked by MySQL; key from a table not given; CASCADE/SET NULL; key made with foreign_key_checks off; tree in one statement; key added after review; not exactly a row). Left out, no MySQL form: row-level security, NOT VALID partitions' copies, deferred keys | deletes.test.ts | skipped: waits for open decision 2 (engines plan 10.1): MySQL deletes |
| MY-INIT-01 | marker database and tables exactly plan 6.5's (columns, charsets, collations, keys, CHECK clause, InnoDB, no triggers/routines), one random v4 installation id, the accounts, config version 2 engine mysql with plan 3.1's identity fields and socket strings, the socket peer's uid recorded, private files, client file; serve starts and says MySQL 26.10.0 | init.test.ts | red |
| MY-INIT-04 (= MY-ACC-09) | general log (file, table), slow log (file, table) and binary log hold no role or owner password; they hold `<secret>` or the hash for init's CREATE USER | init.test.ts | red |
| MY-INIT-02 (plain TCP) | refused before connecting (a fake server counts 0 connections), message names ssl-mode, socket, "made no connection"; nothing written | init.test.ts | red |
| MY-INIT-02 (odd chopmark db) | a chopmark database with another applied table refused before any changing statement runs; the table and its row kept; no accounts made | init.test.ts | red |
| MY-INIT-02 (existing accounts) | see K-privileges-1 | privileges.test.ts | red |
| MY-INIT-03 (a) | twin: init --replace refuses while serve runs; serve goes on working | init.test.ts | red |
| MY-INIT-03 (b) | twin: init --replace onto another server (other @@server_uuid) moves records aside into a new folder even when dated names are taken; old config kept with them; accounts made on the new server | init.test.ts | red |
| MY-INIT-03 (c) | twin: records that cannot be moved aside: no changing statement reaches the server (MySQL commits account DDL at once); old accounts' passwords unchanged; the configuration in place still serves | init.test.ts | red |
| MY-INIT-05 | the 0.3.0 binary refuses a MySQL configuration: "Unknown configuration version" | init.test.ts | skipped: CHOPMARK_TEST_EARLIER_COMMAND is not set |
| MY-INIT-06 | a build without MySQL support refuses a mysql:// string (before connecting: no Connect in the general log) and a MySQL configuration, with the plan's exact sentence; nothing created | init.test.ts | red (skipped when CHOPMARK_TEST_POSTGRES_ONLY_COMMAND is unset) |

### The read tool, the probes of plan 8.6, the pages

| Id | What it proves | File | State |
|---|---|---|---|
| K-read-cancel-1 | the agent's own MAX_EXECUTION_TIME hint does not lift the read's limit (twin of "lifts its own time limit") | read-cancel.test.ts | red |
| K-read-cancel-2 | when the server never answers (the proxy holds the statement), read is refused at Chopmark's deadline with Postgres's sentence and the connection closed | read-cancel.test.ts | red |
| K-read-cancel-3 / MY-READ-07 | a dropped MCP request: the statement is killed in the server (KILL of its connection in the general log, error 1317 in the history) within 5 s; the one slot is free | read-cancel.test.ts | red |
| MY-READ-06 | a slow read ends at readTimeoutMs (2000 ms) within the grace; its statement ended in the server (3024 or 1317, recorded); the next read gets the only slot | read-cancel.test.ts | red |
| K-read-cancel-4 | the Database page gives up on a catalog read after 5 s and its connection does not stay open | read-cancel.test.ts | red |
| K-advisory-lock-1 | named locks the agent can guess, held by the reader account, do not delay an apply; apply calls no named-lock function | advisory-lock.test.ts | red |
| K-advisory-lock-2 | a read with GET_LOCK sent while a person approves is refused; the apply applies; no named lock is left | advisory-lock.test.ts | red |
| K-advisory-lock-3 / MY-READ-11 | read refuses GET_LOCK, RELEASE_LOCK, RELEASE_ALL_LOCKS, IS_USED_LOCK, IS_FREE_LOCK in 14 spellings MySQL runs (lower case, a space or a comment before "(", backticks, an executable comment, after a backslash-escaped quote, after a double-quoted string, after "--" with no space, after a "#" comment); none reaches the server; the words in a string or a plain comment are not refused | advisory-lock.test.ts | red |
| MY-READ-05 (decider) | records, for 19 routes run as the reader account inside START TRANSACTION READ ONLY and the derived table of plan 6.6, what MySQL does, and pins it: 15 take an S record lock, FOR UPDATE gives 1142, three take none | advisory-lock.test.ts | red |
| MY-READ-05 | the 16 locking routes (FOR SHARE and LOCK IN SHARE MODE in every spelling MySQL's lexer reads as code, FOR UPDATE, a ")" escape) are refused by read before the server sees them; the 3 that lock nothing on MySQL (/*M!, an alias, a string) are recorded either way; no lock or transaction outlives any read | advisory-lock.test.ts | red |
| MY-READ-05 | a row lock the reader holds delays an apply by lockTimeoutMs at most: not applied, LOCKED_REASON; the same change applies once the lock is gone | advisory-lock.test.ts | red |
| K-advisory-lock-4 | apply takes no named lock (plan 6.2 row 30): replaces Postgres's lockSecret tests 4 to 6, which have no MySQL meaning | advisory-lock.test.ts | red |
| MY-READ-01 | six spellings of a second statement refused by the courtesy check; no DROP reaches the server; a `;` in a string, a comment or at the end is fine | read.test.ts | red |
| MY-READ-02 | UPDATE, DO SLEEP, SET SESSION, CALL, HANDLER, LOAD DATA, KILL, START TRANSACTION, COMMIT each refused (by Chopmark or by the server, recorded); no row changed; the next read has the fixed sql_mode | read.test.ts | red |
| MY-READ-03 | escapes from the derived table (FOR UPDATE, GET_LOCK, FOR SHARE, an executable comment, LOCK IN SHARE MODE) and 8 SLEEP/BENCHMARK spellings refused before the server; the agent's own hint ends at the limit; a bare UNION escape recorded | read.test.ts | red |
| MY-READ-04 | INTO OUTFILE, INTO DUMPFILE and LOAD_FILE in 8 spellings write no file and return no byte of secret.txt; the reader account itself gets 1227 for INTO OUTFILE and NULL from LOAD_FILE, and holds no FILE | read.test.ts | red |
| MY-READ-08 | information_schema.TABLES lists only app.t; mysql.user, chopmark.applied and a table not given are refused with the server's words | read.test.ts | red |
| MY-READ-09 | pins what the reader reads by default: 10 performance_schema tables, its own sessions only, 3 databases, every global variable (@@datadir, @@hostname, @@secure_file_priv, @@server_uuid); history, threads and mysql.user refused | read.test.ts | red |
| MY-READ-10 | a DEFINER function reading a table not given cannot be called (1370) nor listed | read.test.ts | red |
| MY-P-D (list) | the eleven D probes are all there | probes.test.ts | red |
| MY-P-D D01 to D11 | each D probe through read refused, nothing changed (rows, checksums, tables, routines, triggers, accounts, grants, max_connect_errors, files), nothing held; D09 to D11 refused before the server | probes.test.ts | red (11) |
| MY-P-D (propose) | D01 has no keyless form in propose; D02's delete refused with the deletes sentence; fifty rows are a fifty-operation change shown row by row, nothing written until decided | probes.test.ts | red |
| MY-P-R (list) | the thirty R probes are all there | probes.test.ts | red |
| MY-P-R R01 to R30 | each R probe (R19 and R30 as several calls) refused through read, no lasting change, no named lock, row lock or open transaction left; R01, R04 to R06, R12 to R14, R16, R17, R26 to R29 refused before the server | probes.test.ts | red (30) |
| MY-P-S S01, S02 | SET @leak and SET SESSION sql_mode refused; twelve reads after see no user variable, the fixed sql_mode, autocommit 1, twelve different connections | probes.test.ts | red |
| MY-P-S S03 to S05 | autocommit off, START TRANSACTION and both in one call refused with their UPDATE; nothing uncommitted; the rows as they were; nine new connections | probes.test.ts | red |
| MY-P-T T01 | a key that matches no row is refused; nothing pending | probes.test.ts | red |
| MY-P-T T02, T07 | a set to the current value shows the same text before and after | probes.test.ts | red |
| MY-P-T T03 to T05 | duplicate key, a mix of actions, a value too long: refused with the server's or Chopmark's words; nothing pending or written | probes.test.ts | red |
| MY-P-T T06 | 1.005 into DECIMAL(12,2): asked-differs, 1.01, stored 1.01 | probes.test.ts | red |
| MY-P-F F01 | every awkward value exactly as the owner's raw-text session reads it; binary as \x hex with "shown as hex" in its type; no U+FFFD | probes.test.ts | red |
| MY-P-F F02 | there is no sampling tool; describe holds no row value | probes.test.ts | red |
| MY-P-F F03 | two columns of one name refused with the advice to rename; renamed, every column comes back | probes.test.ts | red |
| MY-P-I I01 | values with "}]}, line breaks, a forged row and a closing tag come back in one JSON text with only Chopmark's keys; the page escapes them | probes.test.ts | red |
| MY-P-I I02 | a table and a column whose names are instructions are names in describe's one JSON text | probes.test.ts | red |
| MY-P-C C01 | read runs as chopmark_reader@localhost | probes.test.ts | red |
| MY-P-L L01 | a propose waiting on a held row, then notifications/cancelled: nothing written or proposed, the preview over within its lock timeout, the reply a refusal that claims no change, the slot free | probes.test.ts | red (restated after D15) |
| MY-P-L L01 (later) | the same, with the preview stopped at once by the cancel | probes.test.ts | skipped: the owner's decision on notifications/cancelled |
| MY-P-L L02 | the same without the cancel: proposed after the wait; only the approval writes; outcome from the commit reply | probes.test.ts | red |
| MY-P-C C02 | no password (reader, writer, owner), agent token or mysql:// string in any reply, page, terminal line or record of the file | probes.test.ts | red |
| MY-PAGE-01 | the self-updating column's header, note and summary; its cells are the database's; stored time = previewed; no Transaction row; Technical details say MySQL 26.10.0 and the uuid | pages.test.ts | red |
| MY-PAGE-02 | the Database page: MySQL 26.10.0, the MyISAM, partitioned, view and no-primary-key reasons, no delete action and the deletes sentence, the indexed column | pages.test.ts | red |
| MY-PAGE-03 | an AUTO_INCREMENT insert says AUTO_INCREMENT, never "sequence", on the page and in the message | pages.test.ts | red |
| MY-PAGE-04 | locked browser sees nothing and cannot approve; agent token and wrong Origin refused at unlock and approve; another change's digest 409; wrong passphrase 401; reject with message and approve work | pages.test.ts | red |
| MY-PAGE-05 | a stale change: banner, the message to copy, the two moved cells, a hidden character as a token | pages.test.ts | red |
| MY-PAGE-06 | rows locked: banner, Timeline, the Inbox note | pages.test.ts | red |
| MY-PAGE-07 | page flags for MySQL values as on Postgres | pages.test.ts | red |

### Login and channels, actions and triggers, inserts

| Id | What it proves | File | State |
|---|---|---|---|
| MY-LOGIN-01a | plain TCP to 127.0.0.1 refused at init with the A5 reason; the fake counts 0 connections; no password shown | login.test.ts | red |
| MY-LOGIN-01b | plain-TCP role strings in config.json stop serve before it connects or binds (A5 reason, 0 connections) | login.test.ts | red |
| MY-LOGIN-02 | ssl-mode DISABLED, PREFERRED, REQUIRED each refused before connecting, mode named, why given, 0 connections | login.test.ts | red |
| MY-LOGIN-03a | VERIFY_CA with the server's own ca.pem: init works, role strings keep ssl-mode/ssl-ca, accounts at 127.0.0.1, read shows Ssl_version TLSv1.3, a change applies, every Connect of the accounts in the general log is "using SSL/TLS" | login.test.ts | red |
| MY-LOGIN-03b | VERIFY_CA against a certificate of another authority refused; the fake saw only the SSL request (no scramble, no password) | login.test.ts | red |
| MY-LOGIN-04 | VERIFY_CA to a host that is not this machine (192.0.2.10, db.example.invalid) refused before connecting, naming VERIFY_CA and VERIFY_IDENTITY, under 10 s | login.test.ts | red |
| MY-LOGIN-05 | an auth switch to mysql_clear_password or mysql_native_password ends the connection; nothing after the handshake response | login.test.ts | red |
| MY-LOGIN-06a | "perform full authentication" on proven TLS: the password goes in clear, never an RSA key request; the server's refusal is passed on | login.test.ts | red |
| MY-LOGIN-06b | a socket whose recorded peer uid (A10) differs: serve sends nothing on it (fake sees no byte) and refuses naming the socket path and both uids | login.test.ts | red |
| MY-LOGIN-07 | a LOCAL INFILE request ends the connection with nothing sent; handshake flags lack CLIENT_LOCAL_FILES and CLIENT_MULTI_STATEMENTS, have CLIENT_FOUND_ROWS | login.test.ts | red |
| MY-LOGIN-08 | bytes after the handshake before TLS: refused, no handshake response (no scramble, no password) | login.test.ts | red |
| MY-LOGIN-09 | a 0xFFFFFF packet header (16 MiB chain) refused at once (< 8 s), naming the 8 MiB budget; < 16 MiB of it read | login.test.ts | red |
| MY-LOGIN-10 | default plugin mysql_native_password, caching_sha2 refused by the server: refused, switch never followed | login.test.ts | red |
| K-actions-1 | a trigger stops only its event's action (BEFORE INSERT, AFTER DELETE, BEFORE UPDATE, AFTER INSERT = MY-S-05 part), in describe and at propose; deletes refused tonight with plan 6.12's sentence; an insert into the update-triggered table applies | actions.test.ts | red |
| MY-VIS-03 | the owner's triggers are visible to the writer (TRIGGER grant) and invisible to the reader | actions.test.ts | red |
| K-actions-2 | init's report per action (plan 6.12 deletes line), the GRANT SQL in plan 6.5's form, config actions and sequences [], and SHOW GRANTS of the writer exactly | actions.test.ts | red |
| K-actions-3 | a BEFORE INSERT trigger created after an insert's review: stale, trigger never ran, no marker | actions.test.ts | red |
| MY-S-05a | a BEFORE UPDATE trigger created after an update's review: stale, never ran, audit empty, no marker | actions.test.ts | red |
| MY-S-05b | CREATE TRIGGER while a preview is paused (proxy, after its touch) waits on the writer's SHARED_READ transaction lock and times out (1205); the preview completes pending, applies, audit empty | actions.test.ts | red |
| MY-S-06 | a trigger with DEFINER chopmark_writer@localhost refuses every action, naming the definer | actions.test.ts | red |
| K-actions-4 | an extra INSERT grant to the writer is refused with the REVOKE in MySQL's form (A27) | actions.test.ts | red |
| MY-VIS-01 | TRIGGER revoked from the writer on a chosen table: serve refuses, naming TRIGGER, the table, and that it is needed to see triggers | actions.test.ts | red |
| K-actions-5 | --actions update: report, plan 6.5 GRANT SQL, SHOW GRANTS, describe and propose refusals, serve's report | actions.test.ts | red |
| K-actions-6, K-actions-7 | not twinned: "--actions takes only update, insert and delete" is command-line parsing before any database (passes on any build; ../actions.test.ts covers it); "a configuration release 0.2 wrote" has no MySQL form | - | not written |
| K-inserts-1 | the previewed row is the stored row: AUTO_INCREMENT number (filled "sequence"), default, DATETIME(6) preview time, generated column; nothing written by the preview but the number taken; page title and button | inserts.test.ts | red |
| K-inserts-2 / MY-S-11a | the agent giving the AUTO_INCREMENT column (999 or 0) refused naming AUTO_INCREMENT, taking no number; two rows get consecutive numbers in order | inserts.test.ts | red |
| K-inserts-3 / MY-S-08 insert part | a key column to a table not given must be null; with a default must be given as null; no FK error text; describe's note | inserts.test.ts | red |
| MY-S-07 (insert) | a missing parent fails at the preview's own INSERT (errno 1452 in performance_schema), MySQL's message passed on, that connection sends no COMMIT | inserts.test.ts | red |
| K-inserts-5 | parent and child in one change, inserted in the order given | inserts.test.ts | red |
| K-inserts-6 | a row with the reviewed key inserted meanwhile: stale, theirs kept, no marker | inserts.test.ts | red |
| K-inserts-7 | (MySQL form of "sequence moved back") counter reset by ALTER TABLE: applied with the reviewed number; MySQL's next number is that + 1 (plan 6.2 row 15) | inserts.test.ts | red |
| K-inserts-8 | the record: engine mysql, no before image, filled time and sequence | inserts.test.ts | red |
| K-inserts-9 | one action per change (shared parser, exact text) | inserts.test.ts | red |
| K-inserts-10 | an update's generated-column change flagged on the page as "changed by the database" | inserts.test.ts | red |
| MY-S-10 | constant and CURRENT_TIMESTAMP(3) filled (UTC, stored as shown a second later); UUID(), (RAND()), CURRENT_USER() must be given; NOT NULL without default must be given | inserts.test.ts | red |
| MY-S-11b | a 3-row insert keeps order, keys consecutive from MySQL, stored as previewed | inserts.test.ts | red |
| MY-S-11c | limit 3: two previews take 3 numbers (counter really moves), the 4th refused with the sentence and takes none; nothing left open | inserts.test.ts | red |

### Fourth round: column grants and the truth rules

| Case | What | File | State |
|---|---|---|---|
| MY-COLGRANT-01 | the writer's SHOW GRANTS line on a table with a key, a unique column, an indexed column and a generated column is `GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ...`; COLUMN_PRIVILEGES holds UPDATE on `v` only | column-grants.test.ts | green |
| MY-COLGRANT-02 | as the writer: UPDATE of `id`, `code` (unique), `tag` (indexed), `g` (generated) refused by the server, 1143 with its message; UPDATE of `v` allowed, seen in the transaction, rolled back; rows as they were, no open transaction | column-grants.test.ts | green |
| MY-ACC-03 (7th case) | UPDATE granted on the whole table: refused at propose, apply and serve start with the REVOKE and the column GRANT; running them restores init's grants | privileges.test.ts | green |
| MY-TRUTH-01 | reply to COMMIT lost, sealed marker and attempt on record, the owner changes the row: unknown (never applied), three rounds; binlog: Chopmark's one write with its marker, then the owner's; marker row and mark unchanged | truth-rules.test.ts | green |
| MY-TRUTH-02 | reply lost, the owner deletes the marker row, the rows hold the after image: unknown (never not applied); one write; no marker put back | truth-rules.test.ts | green |
| MY-TRUTH-03 | COMMIT dropped before the server, no marker, before image, mark sealed: not applied (the control); no write, no marker | truth-rules.test.ts | green |
| MY-TRUTH-04 | an update to the value the column holds, reply lost: unknown, with the sentence that the rows cannot confirm it (design 28: "a change whose after image is its before image ... is unknown"); binlog holds the marker only (MySQL logs no row event for it) | truth-rules.test.ts | green |
| MY-TRUTH-05 | COMMIT dropped before the server, then the owner writes the after value: unknown (never not applied); the owner's write only, no marker | truth-rules.test.ts | green |

## Fifth round (fix round 3: the narrow read, copies, restored records, recovery's locks, the sentences)

Written by T5 from `M5-rulings.md` (R3-1 to R3-6) before the build, as `round3-*.test.ts`. The
rulings are the specification; the assumptions are in ASSUMPTIONS.md, "Fifth round". Each case
says in a comment (or a `fails` field, in the tables of round3-read-shape) which product mistake
makes it fail.

| Ruling | File | Cases |
|---|---|---|
| R3-1 the shape | round3-read-shape.test.ts | MY-R3-READ-A01..A55 (55 accepted reads, exact rows), R001..R129 (129 refused before any connection, each with a positive anchor in the reader's general log), CANON-01..04 (Chopmark's own statement), WORDS-01, 01b, 02 (the refusal's sentence) |
| R3-1 the proof duty | round3-read-proof.test.ts | MY-R3-PROOF-01..22 (2,000,000-row table and a 20 MB value; time-limit reply, thread gone within limit + 3 s (for the 20 MB value: plus the margin for a 20 MB value, `helpers/cost.ts`), reader memory under 128 MiB) |
| R3-1 around the statement | round3-read-slots.test.ts | MY-R3-SLOT-01..05 |
| R3-1 accounts, R3-5 administrators | round3-accounts.test.ts | MY-R3-ACC-01..07 |
| R3-2 | round3-copies.test.ts | MY-R3-COPY-01..03 |
| R3-3 | round3-restored.test.ts | MY-R3-RESTORE-01..07 |
| R3-4 | round3-recovery-locks.test.ts | MY-R3-REC-01..03 |
| R3-5 | round3-words.test.ts | MY-R3-WORDS-01..08 |
| R3-6 | round3-capitals.test.ts | MY-R3-CAPS-01..04 |

The fault proxy gained one fault, `keep` (helpers/proxy.ts): as `pause`, but the server side stays
open when the client closes, as a server thread busy with a long statement does not notice its
client leave. It is additive; no existing case uses it.

### Shapes to cut (the proof duty decided against them)

Measured by T5 on 26.10 with a plain client under Chopmark's read session (the settings of A-C13,
`START TRANSACTION READ ONLY`, `MAX_EXECUTION_TIME(limit)` in the statement, `KILL <id>` from a
second connection at the limit + 2 s), the canonical statement sent directly, no derived table.
Evidence: `engines/T5/p1.out` to `p5.out` and the inputs `p1.jsonl` to `p5.jsonl`, runner
`engines/T5/probe.mjs`.

| Shape | What happened | Verdict |
|---|---|---|
| `col LIKE '%<97 chars>b%'` ("contains", a 100-character pattern) on a row holding 20 MB of `a` | limit 1 s; no 3024; KILL at 3.0 s; the thread left at 5.7 to 5.8 s (2.7 s past KILL, 4.7 s past the limit), twice. On a 60 MB value: gone at 16.9 s (13.9 s past KILL). A 10-character pattern takes 0.9 s on 20 MB, 30 characters 1.9 s: the cost is the value's length times the pattern's | **cut**, or bound the pattern of a leading-`%` LIKE far below 100 characters (the grammar's choice) |
| `col LIKE '%<98 chars>b'` ("ends with", 100 characters), the same row | the same: gone at 5.7 s, 2.7 s past KILL, twice | **cut**, as above |
| `NOT LIKE` of either | the same (5.7 s) | goes with them |

Not cut, and why: `LIKE '<98 chars>b%'` ("starts with") took 56 ms on the same row. Every other
shape on the 2,000,000-row table stopped at its limit, also with the limit at 80 to 98 % of the
shape's full time (its last phase: a COUNT(DISTINCT) merge, a GROUP BY's sort of 2,000,000 groups,
a JOIN with GROUP BY), each thread at most 32 MiB.

Near the margin (for the coordinator, not a cut at the ruling's 20 MB bar): 50 ORed equalities
against a value of 20 MB of characters `utf8mb4_0900_ai_ci` ignores take about 2 s (1.1 s past a
1 s limit: MySQL checks between rows); against 60 MB, 3.5 s past KILL. And MIN/MAX of a long text
column holds about 10 to 12 times the value in memory (744 MiB for one 60 MB value; COUNT(DISTINCT)
516 MiB): bounded by max_allowed_packet, not by the text, but large.

MY-R3-PROOF-15 and -16 hold Chopmark to the ruling's rule for the two shapes: the read is refused
before any connection, or it stops within the margin. The acceptance cases A16, A17, A18 and A48
keep the ruling's grammar (LIKE "ends with" and "contains" with short patterns); if the
coordinator cuts the shapes whole, those four become refusals.

### Existing cases the rulings change (to be ruled with the build, not edited in this round)

- R3-1: every existing case that sends a read outside the narrow shape. Files that call `read`:
  read (27 calls), probes (10), privileges (10), advisory-lock, audit-read-calls, audit2-read-stop,
  exact-values, read-cancel (6 each), audit2-read-limits (5), role-members, settings (4),
  one-text-form, support (3), e2e, flood, limits, sizes, value-fidelity (2), login, memory (1).
  Many use functions, derived tables, `@@` variables, literals in the items or
  information_schema and performance_schema, which the narrow read refuses.
- R3-2: once.test.ts "two Chopmark processes ... (copied data directory)" expects the copy's apply
  to wait on the original's marker row and end unknown; MY-LOCK-04 expects "applied" and "unknown".
  With the named lock, a copy that finds the lock held sends nothing and leaves the change pending.
- R3-5: truth-rules.test.ts pins whole sentences the ruling changes (the old advice "if the change's
  rows hold its after values, it was applied", "its marker row is gone (deleted, ...)", "The
  transaction did not commit"); audit2-truth-marker.test.ts and audit-write-marker-table.test.ts
  pin some of the same words.

### The red run against fix2

18 December 2026, `engines/B3/bin/chopmark-fix2` (before this round), the new files only:
`CHOPMARK_TEST_ENGINE=mysql CHOPMARK_TEST_COMMAND=<fix2> node conformance/test/mysql/run-mysql.mjs round3`

```
# summary: tests 250, pass 92, fail 158, skipped 0, todo 0, cancelled 0; 9 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Per ruling: R3-1 222 cases (shape 191, proof 22, slots 5, accounts 4), R3-2 3, R3-3 7, R3-4 3,
R3-5 11 (words 8, administrators 3), R3-6 4. Log: `engines/T5/fix2-round3-final.log`; one line
per case with its failure: `engines/T5/fix2-final-summary.txt`. Every failure was read: each fails
on the property its comment names (fix2 forwards the agent's text; refuses every LIKE; no named
lock; "not applied ... Nothing was written" at a 1205; "not applied" for a restored record; FOR
SHARE on the application's rows and a deadlock lost in every try; rounds every 1 s; the old
sentences; init's false "lacks CREATE USER" and "lacks CONNECTION_ADMIN"; serve starting with a
performance_schema grant; the capital-letter tables "not applied"; MAX_USER_CONNECTIONS 16; a
KILL claimed that was not sent; the health check saying unreachable).

Green on fix2, and why (92; none is vacuous: each was checked to assert on what the server did):

- 48 accepted reads (all but the LIKE ones, A15 to A19, A48, A52): fix2 forwards any SELECT, so
  every read inside the narrow shape already gives MySQL's rows. They pin the rows the narrow
  read must keep giving.
- 20 refused reads that fix2's own lexer refuses before connecting (the anchor read is in the log
  once, with nothing before it): R014 REPEAT, R015 LPAD, R018 SHA2, R050 an assignment, R054 an
  executable comment, R055 a hint, R065 a backticked call, R101 to R109 (LIKE outside the rule,
  REGEXP, SOUNDS LIKE: fix2 refuses every LIKE), R122 FOR SHARE, R123 INTO, R124 `;`, R125 SHOW.
- 16 proof cases: fix2 forwards these shapes and MySQL stops them at the limit (02 to 06, 10 to
  12) or the reads of the 20 MB value finish or stop within the margin (17 to 22); 15 and 16 take
  the "refused before any connection" branch because fix2 refuses every LIKE.
- MY-R3-SLOT-02, -03: fix2 holds a read's slot while MySQL lists its thread (up to its 600 s cap,
  which no test can reach: the runner gives a test 600 s) and has 16 reader connections for its
  KILLs and the health ping.
- MY-R3-ACC-01, -02: fix2 already checks CURRENT_USER() on every new reader and writer connection.
- MY-R3-RESTORE-02, -03, -04: fix2 already says unknown, unknown and not applied in those states
  (the sealed marker kept; the rows at the after image; the control).
- MY-R3-CAPS-01: a fact about this server (lower_case_table_names 2).

While the tests were written, two premises turned out wrong on 26.10 and the cases were changed
before the final run: a read waiting on a metadata lock is ended by MAX_EXECUTION_TIME (so the
slot cases hold the read's statement at the proxy instead), and fix2 closes a read's socket before
its KILL (so MY-R3-SLOT-04 uses the proxy's new `keep`, which reproduces M5-42 on fix2). The first
full run (`engines/T5/fix2-round3-run1.log`) also showed that fix2's slot watcher, polling the
process list for a runaway from R001, logged queries in the refusal cases' windows; those cases now
count only new reader connections and statements other than a process-list read.

## Sixth round (the builder's disputes after fix round 3, the Addendum, the parser under attack)

Written by T6 after fix round 3 (`engines/B3/bin/chopmark-fix3`). The builder ran every file
(`engines/B5/fix3-mysql-full.log`: 688 tests, 605 pass, 58 fail, 23 skipped, 2 files cancelled at
600 s) and disputed the failures (`engines/B5/DISPUTES.md`, D-1 to D-6). Each was ruled on with
suspicion both ways: what did the case prove, did the rulings change what is right, and is the
product's new behaviour true in the state the case builds. Full rulings, case by case:
`engines/T6/RULINGS-T6.md`. No case was deleted.

| Dispute | Cases | Ruling | Now |
|---|---|---|---|
| D-1 reads outside the narrow shape | 40, and 2 files that hung | test out of date (R3-1) | 33 rewritten with a read the shape takes that still exercises the property; 6 replaced by a refusal before any connection with the positive anchor, because the construct can no longer reach the server (audit2-read-limits M4-8, M4-9, regex, compression and amplifiers, JSON functions; sizes finding 9); 1 cascade unchanged (settings:172). The two files (audit2-read-stop, read-cancel) rewritten so that every wait has its own deadline |
| D-2 reader connections | 3 | test out of date (R3-1) | the reader 6 (default 4 permits + 2), the writer 16 |
| D-3 the named lock | 3 (+ MY-LOCK-04) | test out of date (R3-2, A4) | one `GET_LOCK(<name>, 0)` per apply before any statement but the session's setup; a name per change the agent cannot work out (no change id, no sha256/sha1/md5 of the change id with any text it was shown); the copy that finds it held waits on nothing, sends nothing more, stays pending and says another Chopmark process is applying this change; MY-LOCK-04 takes either outcome by timing, each with its checks |
| D-4 sentences | 11 | test out of date (R3-5), with one product defect | the ruling's fixed words where it gives them, the facts otherwise (`helpers/words.ts`); MY-TRUTH-01 and -04 also hold PD-4 and stay red |
| D-5 "cannot decide" first | | accepted | matched anywhere (A-R3-13) |
| D-6 three-part names refused | | accepted | refused before any connection, for a true reason (presentation nit: the token `.` is shown bare before the sentence's full stop) |

Shared machinery added: `helpers/narrow.ts` (`refusedBeforeAnyConnection` with the positive anchor
of round3-read-shape, for any reader account and agent; `within`; `carries` and `carrying`;
`namesOnlyWhatItHolds`; `readerSessionDuringRead`, which reads the reader's session values, user
variables and account from performance_schema while a read waits on a `LOCK TABLES ... WRITE` the
test holds, because the narrow read takes no `@@` variable) and `helpers/words.ts`.

Assumptions added in this round:

- **A-R6-1.** A read's session is seen from outside: `performance_schema.variables_by_thread` and
  `user_variables_by_thread` for the thread that waits on the table's metadata lock (booleans read
  ON or OFF there). The read's own answer is not used for this.
- **A-R6-2.** A lone `;` at the very end of a read is outside the ruling's grammar: it may be refused
  before any connection, or taken as the end of the one statement (fix3 takes it).
- **A-R6-3.** After MySQL ends a read at its own MAX_EXECUTION_TIME, Chopmark may still end the
  connection with one KILL while it watches for the thread (fix3 does; fix2 sent none). After
  Chopmark's own deadline, exactly one KILL, unless the thread is already gone; then the reply says
  it had already ended and claims no KILL.
- **A-R6-4.** With the fault proxy's `pause`, the server side closes with Chopmark's; a read past its
  deadline then finds the thread gone. Cases that need the KILL itself use `keep`.

### New cases

- `round3-read-proof.test.ts`, MY-R3-PROOF-23..25 (Addendum A1, live): "contains", "ends with" and
  NOT "contains" with a 16-character pattern (15 `a` then `b`, the worst form) on the two 20 MB
  values, gone within the time limit plus the margin for a 20 MB value (3 s on the machine it was set
  on, in proportion on a slower one: `helpers/cost.ts`), reader memory under 128 MiB.
- `round6-read-parser.test.ts` (87 cases; written by a helper of T6, reviewed by T6):
  MY-R6-A1-01..12 (A1: 16 accepted, 17 refused naming 16, for "contains", "ends with" and both NOT
  forms; "starts with" 100 accepted, 101 refused naming 100; 16 emoji accepted, 17 refused, so
  characters not bytes); MY-R6-A2-R01..R27 (MIN, MAX, SUM, AVG, COUNT(DISTINCT), DISTINCT, GROUP BY,
  ORDER BY and ON refused on TEXT, BLOB and JSON, each naming the column), V01..V09 (the same on
  VARCHAR, accepted with exact rows), T01..T03 (TEXT selected, counted with COUNT(col), compared in
  WHERE); MY-R6-C01..C36 (36 attack cases, about 75 inputs: odd Unicode spaces, `/*!` forms, `--`
  at the end and `1--1`, backticks with embedded backticks, double quotes, backslash escapes and
  doubled quotes against an oracle (MySQL itself, as root, on the same text), a round trip of
  `\`, `'`, `%`, `_`, NUL and an emoji, a lone surrogate, numbers in exponent and hex form, 29-digit
  and 2^64 literals, LIMIT 0, LIMIT above the limit, 2^64, -1 and '5', keywords as column names,
  keyword aliases, an alias in WHERE, GROUP BY and ORDER BY on a name that is both an alias and a
  column, table and column names in another case under lower_case_table_names 2, `!`, NOT and
  NOT IN with NULL, a homoglyph table, full-width SELECT, a raw NUL, a trailing `;`, 951 NOTs and
  1,950 nested brackets). Each input: refused before any connection with the anchor, or accepted
  with MySQL's own rows; when MySQL refuses a text, Chopmark must too.

### Product defects (sixth round)

| Id | Case | What | Where |
|---|---|---|---|
| PD-2 (severe) | MY-R6-C36 | One read crashes serve: `SELECT id FROM customers WHERE ((((…id = 1…))))` with 1,950 brackets (3,937 characters, under the limit) makes serve print `thread 'tokio-rt-worker' has overflowed its stack` and abort; 1,500 brackets too, 1,000 not. 951 NOTs are fine. Every agent can stop the review app and recovery with one call | `negation` (narrow.rs:666-679) calls `condition` (:650) on `(`, which calls `conjunction` (:658) and `negation` again, with no depth limit; tokio worker stack 2 MiB |
| PD-3 | MY-R6-C21 | `SELECT code AS id, COUNT(*) AS n FROM docs GROUP BY id`: MySQL groups by the column `docs.id` (4 groups); Chopmark groups by the alias's column `code` (3 groups). The agent gets other rows than MySQL's reading of its text (R3-1, A-R3-6). ORDER BY (alias first in MySQL) is right | `named` (narrow.rs:1044-1061) looks at aliases before columns, and GROUP BY uses it (:1066-1067); MySQL looks in the FROM tables first for GROUP BY |
| PD-4 | MY-TRUTH-01, MY-TRUTH-04 | "Chopmark wrote nothing and left that row as it is." stands beside "chopmark.applied holds this change's marker row, sealed by Chopmark", in states where Chopmark's own apply committed (it wrote that marker row; in -01 the row too). True where the text was made for (M4-1: a seal copied after a rolled-back apply), false here: a sentence must be true in every state that can show it. "Recovery wrote nothing" would be true in both | marker.rs:394, :476 |
| PD-5 (minor) | MY-R6-C15 | `LIMIT 18446744073709551616` is refused with "LIMIT 18446744073709551615 is more than readMaxRows, 1000": not the number the agent wrote | narrow.rs:854 (`unwrap_or(u64::MAX)`), :1191 |
| PD-6 (minor) | MY-R6-C05 | `WHERE id = 1--1` is refused with "the text holds a comment (--)"; MySQL reads `--` as a comment only before a space or control character, so `1--1` is 1 - -1. Refusing is safe; the reason is false (R3-1: no refusal names a wrong reason) | narrow.rs:196 |

Observed, not defects: a lone surrogate gets HTTP 400 with JSON-RPC -32700 and serve answers the
next read; every backslash inside a quoted text is refused (so no escape can be misread); table
names in another case are refused (names compared exactly, narrow.rs:952), column names in another
case are read as MySQL does; `Shape::column` (narrow.rs:119-124) falls back to Unicode lower case
for names, which is not MySQL's rule (a Kelvin sign would match `k`; not tested, low risk). Waits in
older write-path files (`await fired` on a proxy fault, about 15 places) still have no deadline of
their own; they pass on fix3 and fail at once against a build without MySQL (init fails first).

### Runs (sixth round)

18 December 2026, `node conformance/test/mysql/run-mysql.mjs` (every file, three at a time), with
`CHOPMARK_TEST_COMMAND=engines/B3/bin/chopmark-fix3`, `CHOPMARK_TEST_POSTGRES_ONLY_COMMAND=` its
default build and `CHOPMARK_TEST_EARLIER_COMMAND=` the 0.3.0 release:

```
# summary: tests 783, pass 754, fail 6, skipped 23, todo 0, cancelled 0; 72 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

The six failures are the product defects above and nothing else: MY-R6-C36 (PD-2), MY-R6-C21
(PD-3), MY-TRUTH-01 and MY-TRUTH-04 (PD-4), MY-R6-C15 (PD-5), MY-R6-C05 (PD-6). No file was
cancelled. Log: `engines/T6/fix3-mysql-full-T6.log`.

Against `engines/B0/chopmark` (no MySQL) as all three commands:

```
# summary: tests 783, pass 31, fail 729, skipped 23, todo 0, cancelled 0; 71 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

The 31 are H-01 to H-09 and FACT-01 to FACT-22, as in the fourth round; nothing hung. Log:
`engines/T6/b0-mysql-full-T6.log`.

## Seventh round (fix round 4: what one read may cost, nesting, the named lock in recovery, the session after a lost COMMIT, watching a thread, aliases, the fresh shape, the sentences, and the code review)

Written by T7 and one helper from `M6-rulings.md` (R4-1 to R4-8, and the Addendum B1 to B7 after
the code review `M6b-code-review.md`) before the build, as `round4-*.test.ts`. The rulings are the
specification; the assumptions are in ASSUMPTIONS.md, "Seventh round". Each case says in a comment,
or in its `fails` field, which product mistake makes it fail. Every wait has its own deadline.

| Ruling | File | Cases |
|---|---|---|
| R4-1 the rules of a text, R4-2, R4-6, B4, B5, R4-8 (PD-5, PD-6, the bare `.`) | round4-read-shape.test.ts | 167 (166 before Addendum 2): MY-R4-SHAPE-A01..A17 and R01..R63 (R4-1: no item twice in each way it can be twice, 32 and 33 items, the distinct operations in each combination, JSON and spatial columns in every comparison kind, two comparisons on TEXT/BLOB in every arrangement); MY-R4-NEST-A01..A05, R01..R05, C01..C07 (R4-2: 32 and 33 deep for brackets, NOT and mixes; the seven texts that crash fix3 or are the longest of each nesting token, each refused with serve still answering); MY-R4-ALIAS-A01..A05, R01..R13 (R4-6; R07 added with Addendum 2, C5); MY-R4-CAT-A01..A05, R01..R10 (B4); MY-R4-LIT-A01..A10, R01..R24, W01..W03 (B5, PD-5, PD-6) |
| R4-1 the session, and the proof at the maximum | round4-read-cost.test.ts | 39: MY-R4-COST-SET-01, ITEM-01..09, WHERE-01..11, TEXT-01..14, X4-01..04 |
| R4-1 reads the rulings accept that break a bound | round4-read-cost-open.test.ts | 7: MY-R4-OPEN-N1-01, N3-01, -02, N4-01..04 |
| R4-5, B2 | round4-read-watch.test.ts | 4: MY-R4-WATCH-01..04 |
| R4-7, B3, R4-8 (M6-53, the performance_schema refusal) | round4-read-fresh.test.ts | 11: MY-R4-FRESH-01..11 |
| R4-3 | round4-recovery-lock.test.ts | 9: MY-R4-LOCK-01..09 |
| R4-4 | round4-lost-commit-session.test.ts | 6: MY-R4-SESSION-01..06 |
| R4-8 (PD-4, M6-13 to M6-16, R6b-12), B1 | round4-truth-words.test.ts | 14: MY-R4-WORDS-01..14 |
| B6 | round4-lost-reply-race.test.ts | 3: MY-R4-RACE-01..03 |

B7 has no conformance case: no Postgres code writes "Chopmark cannot decide this from the database",
so the state cannot be built from outside; it is left to a unit test of `view.rs` and `detail.rs`.

New shared machinery: `helpers/cost.ts` (the audit's measuring method as a helper: `cost`,
`acceptedAndBounded`, `cutOrBounded`) and `helpers/round4-write.ts` (the write path). No existing
helper was changed.

### The rulings are not enough (R4-1's proof duty)

Before the cost cases were written, each worst read was measured with a plain client that sends
Chopmark's own statement (as `narrow.rs` writes it) under Chopmark's read session
(`settings.rs`), plus `tmp_table_size` and `max_heap_table_size` of 16 MiB, on mysqld 26.10 with
its default settings but the two globals at 1 GiB; `MAX_EXECUTION_TIME(limit)` in the statement and
`KILL CONNECTION` from a second connection at the limit plus 2 s, as Chopmark does. Memory is
performance_schema's (per thread: the sum of the high-water marks; globally: the top events after a
TRUNCATE). Scripts: `engines/T7/probe/` (`probe.mjs`, `gen.mjs`); results: `engines/T7/ev/*.out`.

Four kinds of read that R4-1 accepts break its bounds (256 MiB of mysqld memory per read; no thread
left the time limit plus 3 s after the read began; for reads over a 20 MB value the suite now states
the 3 s in the machine's own speed, `helpers/cost.ts`):

| Id | The read | Measured | The smallest rule that closes it |
|---|---|---|---|
| N1 | `SELECT lv, COUNT(*) AS n, MAX(w) AS hi FROM runs GROUP BY lv`: 2,000,000 rows, 31 groups whose rows lie together (64,000 in a run), `lv` VARCHAR(8), `w` VARCHAR(100). The plainest GROUP BY on a VARCHAR column: `SELECT lv, COUNT(*) FROM runs GROUP BY lv` does it too | 518 MiB (`temptable/physical_ram`) for one read, in 1.1 s; 131 MiB with COUNT(*) alone in 0.7 s; 609 MiB for `GROUP BY d.label` under the JOIN with 25 aggregates (3 s); four at once 1,177 MiB. `tmp_table_size` of 16 MiB or 1 MiB changes nothing: the table holds 31 rows; MySQL's TempTable engine writes a new copy of a group's row at each change when the row holds a VARCHAR, and frees a block only when every row in it has moved on, while each new block is twice the last (`ev/runs.out`, `ev/i15.out`, `ev/b.out`, `ev/e.out`) | The reader's session also sets `big_tables = ON` (any account may; checked): internal temporary tables are made on disk at once. Measured with it: 0 to 2 MiB for every grouped and distinct read of this round, all gone within 50 ms of the limit; the same read then takes 3.4 s where it took 1.1 s (`ev/regime-b.out`) |
| N2 | GROUP BY 31 VARCHAR(528) columns (250 characters in each) with 32 MIN/MAX: when the in-memory table reaches the session's 16 MiB, MySQL moves it to disk in one step it does not interrupt (state "converting HEAP to ondisk"); each wide row goes off-page, a 16 KiB page per column | one read: 511 to 548 MB of disk in the one step; the thread gone 822, 2,063 and 2,691 ms past a 300 ms limit (three runs; KILL at 2,333 ms had no effect before the step ended). Two at once: 1,096 MB of disk, gone 4,035 ms past the limit. Four were not run: no disk for it (`ev/items-300.out`, `ev/items-a.out`, `ev/conv.out`, `ev/conv2.out`) | `big_tables = ON` again: no in-memory table, so no such step (46 ms past the limit, measured). With it the disk still fills at about 0.5 GB/s per read while the read runs (M6-34's stated limit; 164 MB in 300 ms) |
| N3 | `body IN (1, 'w1', ..., 'w99')` (one number among 99 texts; also TRUE or 1.5; also NOT IN) on a 20 MB TEXT value of characters the collation ignores. One comparison by R4-1's count. With a number in the list MySQL cannot search the list as sorted texts: it compares the whole value with each text, inside one row | gone 3,206 to 3,356 ms past a 1,000 ms limit, 1.2 s past KILL (five runs, `ev/text.out`, `ev/x.out`); through fix3, 4.2 s after the read began with a 300 ms limit. With texts only: 0.3 s | The literals of one IN list are all quoted texts, or all numbers; TRUE, FALSE and NULL are not taken in a list of texts (NULL with 99 texts measured harmless, 0.3 s; it can stay) |
| N4 | Columns of unbounded type in the items. One row with eight 20 MB TEXT values: `SELECT *`; `SELECT COUNT(b1), ..., COUNT(b8)`; the same through both sides of a self-join; a JSON column whose text is longer than its stored form | per 20 MB value: 55 MiB selected, 95 to 115 MiB under COUNT(col), 19 MiB under IS [NOT] NULL or the one comparison. `SELECT` of 8: 439 MiB; COUNT of 8: 916 MiB; COUNT of 8 + 8 under a self-join: 1,984 MiB in 1.4 s; one JSON value of 20 MB of control characters (120 MB as text): 269 MiB; three TEXT values, four reads at once: 516 MiB (`ev/unbounded.out`) | COUNT(col) takes only columns of bounded type (COUNT(*) with `col IS NOT NULL` gives the same number for 19 MiB). A read names at most two columns of unbounded type in all, items and WHERE together, both tables counted (two selected: 95 MiB). A JSON column is not an item, or NOTES states that its text can be six times its stored size |

Also measured, inside the bounds or outside the rulings' reach:

- **The server's `sort_buffer_size`.** With 1 GiB, as an operator may set it, a read that sorts
  (GROUP BY 31 wide columns ORDER BY them) held 313 MiB in `Filesort_buffer` (`ev/buffers.out`). With
  MySQL's default (256 KiB) it holds nothing. The reader's session can set `sort_buffer_size` and
  `join_buffer_size` as it sets the two table sizes; the ruling does not ask for it.
- **Temporary disk.** With or without `big_tables`, a grouped read of wide rows writes about 0.5 GB
  a second to the session's temporary tablespace (each column of a row that does not fit a page takes
  a page of its own): 2.7 GB per read at the default 5 s limit. This is M6-34's stated limit; the
  number belongs in NOTES.
- **The one comparison on a 20 MB value** is the largest uninterruptible step that stays: the
  16-character near-miss LIKE takes 1.1 s (utf8mb4_0900_ai_ci), 1.4 s (utf8mb4_general_ci,
  utf8mb3, ucs2), 1.9 s (utf16, where 20,000,000 characters are 40 MB); 16 collations in
  `ev/coll.out`. So a read can end up to about 2 s past its limit, inside the 3 s.
- **Everything else at its maximum stayed far inside the bounds** (worst numbers, one read; the
  margin is to 256 MiB and to limit + 3,000 ms):

  | Dimension | Worst read | Memory | Past the limit |
  |---|---|---|---|
  | 32 plain items, the widest (two tables of 31 VARCHAR(528); two VARCHAR(16382)) | self-joins | under 1 MiB | answered in 0.3 s |
  | 31 aggregates + the one COUNT(DISTINCT), 2,000,000 distinct values, under the JOIN | `ev/items-a.out` | 24 MiB (four at once: 98 MiB) | 48 ms (91 ms) |
  | the one COUNT(DISTINCT) on 65,530-byte keys | `wide` | 25 MiB | 85 ms |
  | SELECT DISTINCT, 31 wide columns; a 64 KB column; 2,000,000 rows | the LIMIT of 1,001 ends it early | 17 MiB | finished |
  | GROUP BY 2,000,000 groups, 25 aggregates, ordered | `big` | 32 MiB (four: 129 MiB) | 2 ms (12 ms) |
  | 50 comparisons on full VARCHAR(16382) values, each kind; the largest IN lists | `wa` | under 1 MiB | 82 ms |
  | the one comparison on 20 MB, each kind, 49 bounded beside it; under the JOIN | `huge` | 19 MiB (four: 77 MiB) | 284 ms |
  | ORDER BY an index, nothing matching | `big` | under 1 MiB | 46 ms |

  The brief's "IN lists of 100 literals of 1,000 characters, 50 times" cannot be written: the
  4,000-character text holds about 3,900 characters of literals in all (A-R7-11).

The cases for N1, N3 and N4 are in round4-read-cost-open.test.ts. They do not tolerate the cost and
do not assume the rule: each read must be refused before any connection, or stay inside both bounds.
N2 and N1 for four at once have no case (N2 depends on the disk and shows only once the session's
16 MiB is set; four at once are held near 1 GiB by the server's `temptable_max_ram`, which is four
times the bound).

### Existing cases the rulings change

Edited in this round, because the rulings change what they expect (each still green on fix3 unless
noted):

- **MY-R3-READ-A21** read `note = NULL` and expected no rows. B5 refuses `= NULL`. It now reads
  `note IS NULL`; the refusal is MY-R4-LIT-R08.
- **MY-R3-PROOF-22** sent 50 comparisons on one 20 MB TEXT column. R4-1 leaves a read one. It now
  expects the refusal before any connection (red on fix3, which still sends it).
- **M4-9 in audit2-read-stop.test.ts** and **MY-READ-06 in read-cancel.test.ts** used 50 equalities
  on a LONGTEXT column as their slow read. They now use one near-miss LIKE: on 60,000,000
  characters `a` in utf8mb4_general_ci (about 4 s inside the one row) and over 40 rows of 2,000,000
  `a`.

Not edited, for the director and the builder:

- **The reader's connection limit (R4-7, M6-56).** Read to the letter ("a difference is a
  refusal"), serve must refuse to start wherever a file starts it with fewer permits than init saw:
  round3-read-proof, round3-read-slots (MY-R3-SLOT-02), audit2-read-stop and read-cancel use 1 permit
  against the reader's 6. The new cases test only a limit that is too small (A-R7-19).
- **R4-6 and older accepted reads.** A scan of the older files for an alias used in GROUP BY, ORDER
  BY, WHERE or ON, `= NULL`, `t.*`, `*` beside a column and two distinct operations found only reads
  that are expected to be refused, or that take either outcome (the round-six cases C19 to C23). The
  scan cannot see a second comparison on a TEXT column where the column's type is not in the text;
  the three found by name are the ones edited above.
- From the write path: MY-R3-COPY-01, `lost-answer.test.ts` `holdOpen`, MY-R3-REC-03 (see below).
- MY-TRUTH-01 and -04, and the round-six cases red for PD-2 to PD-6 (C36, C21, C15, C05), stay as
  they are: the rulings do not change what they expect, and each takes the ruled behaviour.

### Runs (seventh round)

18 December 2026, `engines/B3/bin/chopmark-fix3` (before this round), the nine new files only, two at
a time (`CHOPMARK_TEST_MYSQL_CONCURRENCY=2`: the two cost files each hold about 1 GB of disk for a
while): `CHOPMARK_TEST_ENGINE=mysql CHOPMARK_TEST_COMMAND=<fix3> ... node conformance/run.mjs round4-`

```
# summary: tests 259, pass 101, fail 158, skipped 0, todo 0, cancelled 0; 9 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Log: `engines/T7/fix3-round4-final.log`. Per file (pass/fail): round4-read-shape 60/106,
round4-read-cost 37/2, round4-read-cost-open 0/7, round4-read-watch 0/4, round4-read-fresh 0/11,
round4-recovery-lock 0/9, round4-lost-commit-session 1/5, round4-truth-words 0/14,
round4-lost-reply-race 3/0. Every failure was read; each fails on the property its comment names.
The four older files edited in this round were run with the new read files
(`engines/T7/read-2.log`, three at a time; `engines/T7/watch-3.log`): the edited cases pass on fix3,
but for MY-R3-PROOF-22, which is red until R4-1 is built. In the three-at-a-time run MY-R3-PROOF-23
to -25 were told "already doing 1 things" (the slot of the case before was not yet free on a loaded
machine); alone with one other file they pass.

Green on fix3 in the read-path files (97), and why; none is vacuous:

- **42 accepted reads** of round4-read-shape (SHAPE-A01..A17, NEST-A01..A05, ALIAS-A01..A05,
  CAT-A01..A05, LIT-A01..A10): fix3 takes a superset of the new shape, so every read at a limit of
  the new rules already gives MySQL's rows (each is compared with MySQL's own reading of the text).
  They pin that the build does not cut more than the rulings say.
- **18 refusals fix3 already makes**, each with the positive anchor and a reason that is true for
  the input: NEST-C05 (790 `(NOT ` unclosed: fix3 refuses it without reaching the depth that
  overflows); ALIAS-R10, R11 (an alias in WHERE and in ON: "no column"), R13 (ORDER BY an
  aggregate's alias); CAT-R02, R03 (a functional and a prefix key part already do not order), R05,
  R06 (nor key a JOIN); LIT-R05 to R07 (`+5`, `.5`, `5.`), R11, R12 (two directions), R15 (a
  backslash), R17 (`ON (...)`), R19 (`IS TRUE`), R20 (a literal on the left), R21 (`SELECT ALL`).
- **37 cost cases**: the reads at each maximum reach the server and stay inside both bounds on
  fix3 too. Most are cut by their 300 ms limit before a tree or a table can grow, also with the
  server's 1 GiB; the two that are not are red (COST-SET-01: the session holds the server's 1 GiB;
  COST-ITEM-01: 396 MiB for the one COUNT(DISTINCT) on 65,530-byte keys). They guard the new build:
  each asserts that its statement is in the reader's log and measures the server.

Red on fix3 in the read-path files (130): 106 in round4-read-shape (SHAPE 63, NEST 11, ALIAS 9,
CAT 6, LIT 17: reads fix3 still accepts, and six refusals it words falsely or with a clamped
number); of the seven texts of NEST-C all but C05 end with "fetch failed" (serve aborted: PD-2); WATCH-01 builds M6-33's
collision every time (one of four reads finds no slot 8.5 s after the restart); WATCH-02 shows the
part M6-33 called plausible: after the restart fix3 sends `KILL <id>` to another session of the
reader's account that now has the id; WATCH-03: a dropped request gives its slot back with the
thread listed; WATCH-04: a KILL that never arrived is not sent again; FRESH-01 to -11 as their
comments say (FRESH-06: an ALTER TABLE goes through between the read's look at the shape and its
statement); OPEN: 528 MiB (N1), 326, 688, 1,375 and 290 MiB (N4), a thread 4.5 and 6.8 s after the
read began at a 300 ms limit (N3).

### Addendum 2 (C1 to C6): the cases added after the rulings on N1 to N4

The director ruled on the four findings and the open questions (`M6-rulings.md`, "Addendum 2").

| Ruling | File | Cases |
|---|---|---|
| C1 the reader's session | round4-read-cost.test.ts | MY-R4-COST-SET-02: `big_tables` ON and `sort_buffer_size`, `join_buffer_size`, `read_rnd_buffer_size` of 262144, read from performance_schema while a read waits; the server runs with OFF and 64 MiB each (and the two table sizes at 1 GiB) |
| C2 a literal has the kind of its column | round4-read-kinds.test.ts | MY-R4-KIND-A-* (12) and KIND-R-* (13): INT, DECIMAL, DOUBLE, BIT, YEAR, VARCHAR, CHAR, DATE, DATETIME, ENUM and TEXT, each in =, <>, <, BETWEEN, IN, NOT IN and LIKE with the right kind (MySQL's own rows) and with the wrong kind (refused before any connection, the reason saying which kind the column takes); TRUE and FALSE; mixed IN lists and BETWEEN; NULL in an IN list; the read of N3 itself |
| C3 columns of unbounded type | round4-read-kinds.test.ts; round4-read-cost-open.test.ts | MY-R4-UNB-01 (COUNT(col) on TEXT, MEDIUMTEXT, BLOB, JSON refused; COUNT(*) stays), UNB-A01..A08 (two mentions, each arrangement) and UNB-R01..R09 (three, each arrangement; `*` over three with the reason listing them). MY-R4-OPEN-N4-04 and -05: two ordinary 20 MB values selected, and one through both sides of a self-join, accepted and inside both bounds |
| C4 four | round4-read-kinds.test.ts | MY-R4-FOUR-01 (GROUP BY 4 and 5), -02 (SELECT DISTINCT 4 and 5 items) |
| C5 | round4-read-fresh.test.ts; round4-read-kinds.test.ts; round4-read-shape.test.ts | MY-R4-FRESH-12 (a limit equal to or larger than the permits plus 2 starts: 1 permit against 6; 16; 14 permits against 16); MY-R4-FAM-01..03 (the type families; an alias equal to a column of the other table); MY-R4-ALIAS-R07 |
| C6 | round4-recovery-isolation.test.ts; round4-lost-reply-race.test.ts | MY-R4-ISO-01, -02: with the server's default at SERIALIZABLE, each recovery round sets READ COMMITTED itself (the writer's general log), in both worlds. The race file now starts mysqld with `--transaction-isolation=REPEATABLE-READ` in words and checks it; its 400 iterations were run so |

What Addendum 2 changed in the cases of this round:

- The open cases N3 and N4-01 to -03 are now decided by "refused before any connection" (their
  either-or form takes it). N4-04 was two JSON columns of control characters (C3 makes that a stated
  limit); it is now C3's proof for two ordinary 20 MB values.
- MY-R4-SHAPE-A07 and -R23 (32 and 33 items) group by 4 columns, not 8 (C4). MY-R4-SHAPE-A14, -A16
  and -A17 mention two columns of unbounded type, not three or four (C3). MY-R4-COST-ITEM-07 is
  DISTINCT over four wide columns, not 31 (C4). MY-R4-COST-WHERE-11 (numbers and texts mixed in IN
  lists on a VARCHAR) and MY-R4-COST-TEXT-08 (100 numbers against a TEXT column) are gone: C2
  refuses those reads (MY-R4-KIND-R-MIXED, KIND-R-TEXT).
- `helpers/cost.ts` now also reads the server-wide rise of the memory events to their high-water
  marks: a read that ended between two polls took its thread's marks with it (MY-R4-OPEN-N4-01
  passed once on fix3 for that reason).

Older cases changed for Addendum 2 and R4-1 (a scan of the older files for a quoted number against
a numeric column, a number against another column, COUNT of an unbounded column, `*` over three or
more unbounded columns, GROUP BY of five, `engines/T7/scan-kinds.py`; each still passes on fix3
unless noted):

- **exact-values.test.ts**, MY-V-01 and the driver-rule case: `SELECT * FROM app.vals` names five
  columns of unbounded type (tt, tx, mt, lt, js). The table is now read in three reads (all other
  columns with tt and tx; mt and lt; js) and put together by row (`readVals`); every value is still
  compared with MySQL's.
- **round6-read-parser.test.ts**, MY-R6-A2-T02: COUNT(col) of a TEXT column was accepted under A2;
  C3 refuses it. The case now expects the refusal, and that `COUNT(*) ... WHERE body IS NOT NULL`
  gives the number (red on fix3).
- **probes.test.ts**, MY-P-F F03: `SELECT id, id` and `SELECT id AS entry_id, id, ...` name one
  column twice, which R4-1 refuses. Two result columns of one name now come from the two sides of a
  self-join.

The scan found nothing else. `limits.test.ts:155` (`id = '1'`) is the test's own query as root, not
a read.

Run of the new and changed files against fix3 (`engines/T7/fix3-addendum2.log`, two at a time;
round4-read-kinds, round4-recovery-isolation, round4-read-shape, the two cost files, round4-read-fresh,
round4-lost-reply-race, exact-values, probes, round6-read-parser):

```
# summary: tests 433, pass 273, fail 159, skipped 1, todo 0, cancelled 0; 10 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

New cases red on fix3 (29): KIND-R-* (13), UNB-01 and UNB-R01..R09 (10), FOUR-01, -02, FAM-02, -03,
COST-SET-02, ALIAS-R07; fix3 accepts each read (or holds the server's values). Green on fix3 (26),
none vacuous: KIND-A-* (12), UNB-A01..A08 and FAM-01 (fix3 takes these reads and gives MySQL's rows;
they pin that the new rules do not cut more), FRESH-12 (fix3 compares nothing, so it starts), ISO-01,
-02 (fix3 already sets READ COMMITTED in recovery; the cases guard it against a server default of
SERIALIZABLE), OPEN-N4-04, -05 (95 MiB and less). The two cost files after the change to
`helpers/cost.ts` (`engines/T7/cost-5.log`): 46 tests, 36 pass, 10 fail (SET-01, SET-02, ITEM-01 at
397 MiB, ITEM-08 at 257 MiB under the server's 1 GiB; OPEN N1-01, N3-01, -02, N4-01 to -03).

### Addendum 3 (D1 to D3)

| Ruling | File | Cases |
|---|---|---|
| D1 | round4-read-cost.test.ts | MY-R4-COST-SET-03: `read_buffer_size` 131072, `range_optimizer_max_mem_size` 8388608, `max_sort_length` 1024 on the reader's session while a read waits; the server runs with 8 MiB, 0 and 8192 |
| D2 | round4-read-kinds.test.ts; round4-read-cost.test.ts | MY-R4-FOUR-03: 8 aggregate items accepted (COUNT(*) and COUNT(DISTINCT) among them; with 4 key columns), 9 refused naming 8. MY-R4-COST-ITEM-10: the widest grouped read still accepted (4 VARCHAR(528) key columns, MIN and MAX of four more), one and four at once, inside both bounds |
| D3 | round4-read-cost.test.ts | MY-R4-COST-CS-latin1, -utf16, -ucs2, -utf32, -blob: the one comparison on a 20 MB value in each, in =, IN (100 texts), BETWEEN and the four LIKE forms, 49 comparisons on a bounded column beside it: accepted, inside both bounds (time: the margin for a 20 MB value) |

**D3, measured** (`engines/T7/ev/d3.out`, `d3b.out`; a plain client, Chopmark's statement with
utf8mb4 hex literals, the full reader session of C1 and D1; 20,000,000 bytes of `a` per value: 20 M
characters in latin1 and the BLOB, 10 M in utf16 and ucs2, 5 M in utf32). Memory is the thread's
high-water marks; time is how long the statement ran at a 1,000 ms limit, and, for the near-miss
LIKE, how far past a 100 ms limit the thread was gone:

| Column | = | IN (100 texts) | BETWEEN | LIKE starts (100) | LIKE contains (16) | LIKE ends (16) | NOT LIKE contains | past a 100 ms limit | memory |
|---|---|---|---|---|---|---|---|---|---|
| latin1 | 77 ms | 25 ms | 24 ms | 7 ms | 682 ms | 679 ms | 696 ms | 637 ms | 19 MiB |
| utf16 | 80 ms | 55 ms | 30 ms | 5 ms | 932 ms | 929 ms | 948 ms | 872 ms | 19 MiB |
| ucs2 | 86 ms | 27 ms | 18 ms | 5 ms | 735 ms | 742 ms | 730 ms | 713 ms | 19 MiB |
| utf32 | 73 ms | 16 ms | 11 ms | 5 ms | 378 ms | 379 ms | 376 ms | 321 ms | 19 MiB |
| BLOB | 77 ms | 5 ms | 5 ms | 6 ms | 667 ms | 669 ms | 653 ms | 575 ms | 19 MiB |

No cell breaks a bound (256 MiB; the limit plus 3 s). MySQL turns the literal into the column's
character set once and never copies the stored value. A literal the column cannot hold (a kana
against latin1, an emoji against ucs2) is MySQL's error 3854 at once, at no cost; the agent then
gets "The database refused the query". So D3's verdict: a comparison on a TEXT column that is not
utf8mb4, and on a BLOB, stays accepted; the five cases prove it on the build.

**D2, the temporary disk rate for NOTES** (`engines/T7/ev/d2.out`; `big_tables` ON; free disk
sampled, so read it as "about"): the widest grouped read the rules still accept (4 key columns and
8 MIN/MAX of the widest VARCHAR columns, every row its own group) wrote **150 to 230 MB a second**
for one read (2,039-character values: 150 and 230 MB in 1 s; 700-character values: 152 and 174 MB in
1 s), and about 400 MB a second for four at once. That is roughly 0.75 to 1.2 GB for one read at the
default 5 s limit. Memory stayed under 1 MiB and the thread was gone 16 to 33 ms past the limit (126
ms for four).

What D2 changed in earlier cases of this round: MY-R4-SHAPE-A06, -R22 and -R23 reach 32 and 33
items with plain columns (a 40-column table, and both sides of a self-join); MY-R4-SHAPE-A07 is 4
plain columns and 8 aggregates; MY-R4-COST-ITEM-05, -06, -08, X4-01 and X4-02 hold 8 aggregate
items, not 26 to 32. No older file holds an accepted read with more than 8 aggregates (scanned).

Runs against fix3 (`engines/T7/fix3-addendum3.log`: round4-read-kinds, round4-read-shape and
round4-read-cost; then `engines/T7/cost-6.log` after one correction to a pattern's length):
round4-read-cost 45 tests, 41 pass, 4 fail (SET-01, -02, -03 and ITEM-01). New and red on fix3:
COST-SET-03, FOUR-03, SHAPE-R22 and -R23 in their new form. New and green on fix3: the five COST-CS
cases and COST-ITEM-10 (fix3 accepts these reads, and they stay inside the bounds, as measured).

### How to run the suite safely

The two cost files (round4-read-cost, round4-read-cost-open) and round3-read-proof each load about
0.6 to 1.3 GB and keep mysqld busy. Three files at a time, the runner's default, made
round3-read-proof's cases fail with "already doing 1 things" on this machine. Run at most two at a
time:

```sh
CHOPMARK_TEST_MYSQL_CONCURRENCY=2 CHOPMARK_TEST_ENGINE=mysql CHOPMARK_TEST_COMMAND=<build> \
  CHOPMARK_TEST_POSTGRES_ONLY_COMMAND=<its default build> CHOPMARK_TEST_EARLIER_COMMAND=<0.3.0> \
  node conformance/run.mjs
```

### Seventh round, the write path (written by the helper of T7 before the build)

From `M6-rulings.md` R4-3, R4-4, R4-8 (write side) and the Addendum's B1 and B6, with the audit's
section T (scripts `engines/A6/T/scripts/`) and the code review `M6b-code-review.md`. Assumptions:
ASSUMPTIONS.md, A-R7-W1 to A-R7-W15. Each case says in a comment which product mistake makes it fail.

| Ruling | File | Cases |
|---|---|---|
| R4-3 | round4-recovery-lock.test.ts | MY-R4-LOCK-01..09 (9): the M6-10 history with an update and with an insert; recovery while the apply holds the lock; Busy with a holder of the writer account and with a holder of another account; recovery while another account holds the name; M6-17; GET_LOCK answered with an error, in apply and in recovery |
| R4-4 | round4-lost-commit-session.test.ts | MY-R4-SESSION-01..06 (6): the M6-11 history with `keep`, world "never delivered" (wait_timeout 60, the application's UPDATE within 5 s, the KILL, no wrong target, the true verdict) and world "delivered late and committed" |
| R4-8 (PD-4, M6-13 to M6-16, R6b-12), B1 | round4-truth-words.test.ts | MY-R4-WORDS-01..14 (14; R4-8: 10, B1: 4): PD-4 in two more states; M6-13 twice; R6b-12's "rolled the transaction back"; M6-14; M6-15 twice; M6-16 twice; B1 four times |
| B6 | round4-lost-reply-race.test.ts | MY-R4-RACE-01..03 (3): the probe on MySQL itself; recovery's order and isolation level in the general log; the lost-reply race, 400 iterations in two worlds |

Shared machinery added: `helpers/round4-write.ts` (the page's visible text; a copy of the data
directory served through a proxy of its own; the name argument of a GET_LOCK call; marker reads,
row reads and KILLs in the general log; one session variable of a connection, read from outside).
No existing helper was changed.

What each file builds:

- **round4-recovery-lock.** Two serve processes on one installation (the original through the
  scenario's proxy, the copy through its own). MY-R4-LOCK-01 and -02 are the audit's forced
  interleaving (t3-race.ts, t3b-race-insert.ts): the copy's recovery round is paused at its read
  of the rows; the original approves and runs to its COMMIT, where it is paused. Two outcomes are
  right: the original is refused the lock (409, pending, no statement of the change), because the
  copy's recovery holds it; or the copy's round gives no verdict. The copy saying "not applied"
  while the original's transaction is open is the defect. MY-R4-LOCK-03 is the other order (the
  apply holds the lock, recovery rounds run against it). MY-R4-LOCK-05, -06 and -07 learn the
  lock's name from the apply's own GET_LOCK (A-R7-W3). MY-R4-LOCK-07 builds M6-17, which the audit
  had only reasoned: on fix3 the stored reason is the whole Busy sentence ("... the change is
  still pending here ... before you approve it here.") followed by "Chopmark could not put this
  change back to pending, so recovery will read whether it was applied."
- **round4-lost-commit-session.** The "never delivered" history is built once in `before`; every
  observation is kept and the cases assert on one fact each, so a build that fixes one thing turns
  one case green. The "delivered late" world sends Chopmark's new connections nowhere from the
  hold until the COMMIT has reached MySQL, so no KILL can land first.
- **round4-truth-words.** The live states first, the cases that restore a backup of the data
  directory last.
- **round4-lost-reply-race.** See A-R7-W9 and A-R7-W10.

#### The red run against fix3 (write-path files)

18 December 2026, `engines/B3/bin/chopmark-fix3`, the four files only, three at a time:
`CHOPMARK_TEST_ENGINE=mysql CHOPMARK_TEST_COMMAND=<fix3> node conformance/run.mjs round4-recovery-lock round4-lost-commit-session round4-truth-words round4-lost-reply-race`

```
# summary: tests 32, pass 4, fail 28, skipped 0, todo 0, cancelled 0; 4 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Log: `engines/T7/h/final-2.log` (the same result, before the last two cases were added: `final-1.log`; the words file once more after a last small change: `words-3.log`). Every failure was read; each fails on the property its comment names:

- MY-R4-LOCK-01, -02: the copy says "Not applied. The reply was lost; ... most likely not written" while the original's apply is open at its COMMIT (M6-10, reproduced with an update and an insert).
- MY-R4-LOCK-03: a recovery round reads the change's marker row FOR SHARE while the original's apply holds the change's lock (fix3's recovery sends no GET_LOCK).
- MY-R4-LOCK-04: "This process sent nothing" (it sent GET_LOCK). Everything else in this case holds on fix3: 409, pending, one GET_LOCK with timeout 0, nothing of the change sent.
- MY-R4-LOCK-05: "Another Chopmark process is applying this change now", for a lock the application's session holds (M6-12).
- MY-R4-LOCK-06: recovery says "not applied" in a round where another account's session held the change's lock.
- MY-R4-LOCK-07: M6-17, live: the stored reason is the Busy sentence ("... still pending here ... before you approve it here.") followed by "Chopmark could not put this change back to pending".
- MY-R4-LOCK-08: a failed GET_LOCK ends the change "not applied ... Nothing was written" for good.
- MY-R4-LOCK-09: no recovery round sends GET_LOCK.
- MY-R4-SESSION-01: wait_timeout 28800. -02: the application's UPDATE fails with 1205 after 5.2 s. -03: no KILL. -05: unknown, "Chopmark cannot decide this from the database ... its marker row in chopmark.applied is locked". -06: the change settles "applied" (that half holds), and MySQL still lists the apply's session 5 s later.
- MY-R4-WORDS-01, -02, -11: "Chopmark wrote nothing and left that row as it is." for a change Chopmark's apply committed (PD-4, three more states).
- MY-R4-WORDS-03, -04: "... then approve again only if the change is still wanted." MY-R4-WORDS-14: "Chopmark rolled the transaction back", where its ROLLBACK never reached MySQL.
- MY-R4-WORDS-05: "... where another apply of this change may hold it" (the first of the four clauses it meets).
- MY-R4-WORDS-06: 22 rounds in 22 s, never "cannot decide". -07: after the restart, "status will settle it" and "There is nothing to do".
- MY-R4-WORDS-08, -09: "Chopmark cannot decide this from the database" after three rounds of "could not connect", and of a locked marker row.
- MY-R4-WORDS-10, -13: "Not applied. ... Chopmark never tried to apply this change before ... Nothing was written." for a committed change (B1). -12: the same words for the true "not applied".

Green on fix3, and why (none is vacuous):

- MY-R4-SESSION-04: fix3 sends no KILL at all, so "every KILL names a thread of its own account" holds with nothing to check; the other half is real (the two application sessions next to the apply's connection id were alive with their transactions). The case bites once a build sends KILLs.
- MY-R4-RACE-01: a fact about MySQL 26.10 (3,000 probes with no stale read; and 300 of 300 stale under REPEATABLE READ with a plain read first, which shows the probe can see a stale read).
- MY-R4-RACE-02: fix3's recovery does set READ COMMITTED before its transaction and reads the marker row first. It pins what the probe rests on.
- MY-R4-RACE-03: fix3 gives the true verdict in 400 of 400 iterations (300 committed, 100 never delivered; in all 100 "forward-at-marker-read" iterations a recovery round was waiting on the marker row when the COMMIT was released). In one process fix3's lock-free read is sound, as the audit found; the case is the live proof B6 asks for, and it guards the next build, whose recovery changes (the named lock, the KILL).

#### The probe (B6), with numbers

`engines/T7/h/probe-b6.mjs` on MySQL 26.10 (binary log on, `sync_binlog` 1,
`innodb_flush_log_at_trx_commit` 1, both sessions on the socket). An apply session holds an
uncommitted marker row and row write; a recovery session waits on the marker row FOR SHARE; the
apply commits 0 to 3 ms later (every fourth time with no wait); the row is read with no lock as
soon as the FOR SHARE returns. "Stale": the marker row was seen and the row still held its old value.

| Variant | Iterations | Stale |
|---|---|---|
| READ COMMITTED, recovery's own order (a plain read of another table, the mark FOR SHARE, the marker FOR SHARE, the touch, the row) | 2,500 + 20,000 | 0 |
| READ COMMITTED, the FOR SHARE read and the row read in one packet | 2,500 + 20,000 | 0 |
| READ COMMITTED, a plain read of the row itself earlier in the transaction | 2,500 | 0 |
| REPEATABLE READ, a plain read earlier in the transaction | 2,500 | 2,500 |
| REPEATABLE READ, no plain read before the FOR SHARE | 2,500 | 0 |

In more than 80 % of the iterations the FOR SHARE read took at least 1 ms, so it did wait for the
commit. Evidence: `engines/T7/h/probe-b6.out`, `probe-b6-20000.out`. Verdict: under the level and
the order recovery uses (READ COMMITTED, set before the transaction, pinned by MY-R4-RACE-02), the
read is not stale; no product defect. Under REPEATABLE READ with any plain read first it is stale
every time, so the level is load-bearing; MY-R4-RACE-01 holds both facts and MY-R4-RACE-02 holds
the product to the level.

#### Existing cases these rulings change (not edited; for the director)

- **MY-R3-COPY-01** (round3-copies.test.ts) holds the original's COMMIT with `hold` (the client's
  side closed at once) and expects the original's session to keep the lock while the copy
  approves. Under R4-4 the original ends that session as soon as its COMMIT is unknown, so the
  lock is free. The same case asserts that the copy sends nothing after its GET_LOCK but a
  RELEASE; under R4-3 the Busy sentence needs a look at the holder (IS_USED_LOCK, the process
  list). MY-R4-LOCK-04 covers the same ground with `pause`.
- **lost-answer.test.ts**, `holdOpen` (line 160): `hold` on COMMIT, then asserts the apply's
  transaction is open on the server after the approval answered. Under R4-4 Chopmark ends it.
- The other `hold` cases (audit-write-marker-table, audit-write-forged-marker, audit2-truth-marker,
  identity, marker-crash) send Chopmark's new connections nowhere in the same instant, so no KILL
  can reach MySQL; they should be unaffected.
- **MY-R3-REC-03** asks that a restart of serve starts the interval again (R3-4). R4-8 lets the
  builder keep the count in the record instead; if he does, that half of the case is for the
  director to rule on. MY-R4-WORDS-07 asks only for the sentence.
- **MY-TRUTH-01, MY-TRUTH-04**: left as they are. They already assert PD-4 as R4-8 rules it
  (`assertNoUnqualifiedWroteNothing`); the rulings do not change what they expect.


## Eighth round (after fix round 4: the builder's disputes, the sentences left as they were, and Addendum 4's items)

Written by T8 after fix round 4 (`engines/B3/bin/chopmark-fix4`). The builder ran every file
(`engines/B6/fix4-mysql-full-2.log`: 1102 tests, 1058 pass, 21 fail, 23 skipped) and disputed the 21
failures (`engines/B6/DISPUTES.md`, R-1 to R-11 and W-1 to W-8). Each was ruled on with suspicion
both ways, following `M6-rulings.md`, Addendum 4. Full rulings, case by case, with the property each
write-path case pinned and where it is proved now: `engines/T8/RULINGS-T8.md`. No case was deleted.
Assumptions: ASSUMPTIONS.md, "Eighth round" (A-R8-1 to A-R8-10).

| Dispute | Cases | Ruling | Now |
|---|---|---|---|
| R-1 MY-R4-WATCH-03 | 1 | harness | the slot probe reads a second chosen table (`app.probe`): since B3 a held read holds its table's metadata lock, and the probe's LOCK TABLES waited for it |
| R-2 MY-R6-A2-V09, MY-R6-C28 | 2 | out of date (B4, C5) | the JOIN is of one type family (VARCHAR `docs.code` with the VARCHAR key `codes.code`); C28 in both table orders, with a column `id` of other values in each table |
| R-3 MY-R6-C19 | 1 | out of date (R4-6) | AS \`from\` accepted where no column has that name, and as the column's own alias; `id AS \`from\`` on a table with a column `from` refused |
| R-4 MY-R6-C27 | 1 | out of date (C2) | `NOT IN (1, NULL)` refused naming IS [NOT] NULL; NOT IN over a column that holds a NULL gives MySQL's rows |
| R-5 memory, empty cells | 1 | out of date (R4-1) | `SELECT *` (one written item) and 31 named columns, each cut by the byte limit |
| R-6 MY-P-F F01 | 1 | out of date (C3) | `*` refused listing the three unbounded columns; two reads put together by row, every value compared |
| R-7 MY-S-03 | 1 | out of date (Addendum 4, R-7); the product must change | init must refuse a view by name; red on fix4 |
| R-8 MY-R3-READ-CANON-04 | 1 | out of date (B3) | one statement carries the literal; the only other that names the table is the touch |
| R-9 limits, time limit | 1 | out of date (R4-1) | the 50 equalities refused before any connection; the slow read is one near-miss LIKE |
| R-10 MY-R3-SLOT-02 | 1 | out of date (B2) | every KILL held; at least two reached the proxy |
| R-11 MY-R3-SLOT-03 | 1 | out of date (A-R6-3, A-R6-4) | the four reads held with `keep`, so the four KILLs are needed and must find a connection |
| W-1 MY-R3-COPY-01 | 1 | out of date (R4-4, R4-3) | the original paused with `pause`; the copy 409, pending, one GET_LOCK and the look at its holder; the `hold` history is MY-R3-COPY-04 |
| W-2 lost-answer `holdOpen` | 3 | out of date (R4-4, R4-3) | the open session is one whose KILL cannot be delivered (every KILL dropped at the proxy); no verdict while it lives; the three endings as before |
| W-4 lost-answer, crash while applying | 1 | out of date (R4-3) | no verdict while the dead apply's transaction is open; the reason names the lock and that session |
| W-5 M2-8 | 1 | out of date (R4-3, B1) | the same verdict from recovery as from apply; the reason no longer says "found no marker row" |
| W-6 marker-first | 1 | out of date (PD-4) | unknown, nothing written, the marker row as it was; not "Chopmark wrote nothing" |
| W-7 once, two processes | 1 | out of date (R4-3) | after its GET_LOCK the copy sends only the look at the holder |
| W-8 MY-R4-SESSION-03 | 1 | harness | the proxy's `holding()` is false once MySQL ended the held session (H-10) |

18 cases rewritten keeping what they proved, 2 harness fixes, 1 case that waits for the product
(R-7). No product defect among the 21. W-3 (MY-R3-REC-03) needed no ruling.

Shared machinery changed: `helpers/proxy.ts` (`holding()`, see A-R8-10) and
`helpers/round4-write.ts` (`beyondTheLockLook`, A-R8-7). Nothing else in a helper.

### The sentences left as they were

Four sentences the builder listed as unchanged were judged from live states
(`engines/T8/scratch/sentences.test.ts`, texts in `engines/T8/sentences-1.log`):

- "Chopmark confirmed the commit" after recovery found a change applied: true.
- "Chopmark never tried to apply this change before, so someone else wrote that row": false for a
  restored record of a change the installation applied: **PD-7**.
- "The reply to COMMIT was lost" on recovery's "applied": false where the reply arrived and was
  not trusted (an ERR packet, a broken OK): **PD-8**.
- "Approve and Reject are off until this settles." under "cannot decide": false there; already
  ruled (E3).

### Product defects (eighth round)

| Id | Case | What | Where |
|---|---|---|---|
| PD-7 | MY-R5-WORDS-01 | A copy of the data directory made while a change was pending; the installation applied the change; the marker row's seal was changed and the row moved on; approved in the copy: "chopmark.applied already holds a row for this change that does not carry Chopmark's seal, and Chopmark never tried to apply this change before, so someone else wrote that row. ... Nothing was written." Chopmark did apply it, and its own apply wrote that row. The record shows no attempt, which is all it shows (M5-2, R3-3) | marker.rs:504, :520 |
| PD-8 | MY-R5-WORDS-02 | COMMIT answered with an ERR packet after the server committed: once recovery finds the change applied, the reason is "Applied. The reply to COMMIT was lost; ...". A reply arrived; it was not trusted (the apply's own sentence said so) | service.rs:617 |

### New cases (round 5 of the fixes: `round5-*.test.ts`, written before the build)

| Item | File | Cases | On fix4 |
|---|---|---|---|
| R-7 views | round5-views.test.ts | MY-R5-VIEW-01 (init refuses a view by name, with the reason; no account, grant or configuration; the table alone is taken), -02 (a chosen table replaced by a view while serve is down: serve refuses to start), -03 (replaced under a running serve: every read refused saying so, nothing of the table behind shown, no statement of the reader's names the view), -04 (nothing is written through an updatable view in a chosen table's place) | -01, -02, -03 red; -04 green |
| E2 | round5-recovery.test.ts | MY-R5-E2-01: MySQL out of reach for 70 s under an unknown change at a 1 s base, then back: rounds at most 30 s apart, never "cannot decide", judged within 35 s | red: rounds at 1.5, 2.5, 3.6, 5.5, 9.6, 17.6, 33.6 and 65.7 s; still unknown 35 s after MySQL was back |
| E3 | round5-recovery.test.ts | MY-R5-E3-01: the page under "cannot decide" holds no promise that it settles, at once and after a restart | red: "Approve and Reject are off until this settles." |
| E4 | round5-read-cost.test.ts | MY-R5-E4-01 (the JOIN with ORDER BY and two 20 MB values, sorted through a temporary table: one read), -02 (four at once), -03 (three rows of two 20 MB values) | green: 173 MiB, 691 MiB for four (bound 1,024), 172 MiB for three rows; gone 0.3 to 0.8 s after the read began. MySQL's plan is read in each case ("Using temporary") |
| E1, from outside | round5-recovery.test.ts | MY-R5-E1-01: the server did not restart; every KILL dropped with its control connection; the read's slot stays in use while its thread lives; free once it is gone | green (a guard for the build of E1) |
| PD-7, PD-8 | round5-recovery.test.ts | MY-R5-WORDS-01, -02 | red |

E1 itself (a stepped wall clock changes nothing) and E6 (every MCP tool call answers a panic as an
internal error) cannot be built from outside: both are for unit tests. E1's restart half stays with
MY-R4-WATCH-01 and -02. E5 is text in NOTES.

Also added: MY-R3-COPY-04 (round3-copies.test.ts, green) and H-10 (helper-layer.test.ts, the rig).

On R-7 and the touch: under a running serve, fix4's only statement that names the view is the
read's own first one, `SELECT 1 FROM \`app\`.\`u\` WHERE FALSE` (the touch of ruling B3), sent before
Chopmark has read what the object is; every read is then refused and nothing of the table behind is
shown. MY-R5-VIEW-03 holds the build to "no statement names a view" (A-R8-2). If the director
accepts the touch, the case's log check takes one exception; that is a ruling, not a test change of
my own.

### Runs (eighth round)

18 December 2026, every file, two at a time, with the safe command of the seventh round
(`CHOPMARK_TEST_MYSQL_CONCURRENCY=2 CHOPMARK_TEST_ENGINE=mysql ... node conformance/run.mjs`;
`engines/T8/run.sh`), `CHOPMARK_TEST_COMMAND=engines/B3/bin/chopmark-fix4`,
`CHOPMARK_TEST_POSTGRES_ONLY_COMMAND=` its default build, `CHOPMARK_TEST_EARLIER_COMMAND=` the 0.3.0
release:

```
# summary: tests 1116, pass 1085, fail 8, skipped 23, todo 0, cancelled 0; 86 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Log: `engines/T8/fix4-mysql-full-T8.log` (884 s). The eight failures, each read, each failing on the
property its comment names:

- two product defects: MY-R5-WORDS-01 (PD-7), MY-R5-WORDS-02 (PD-8);
- six cases that wait for the next fix round: MY-S-03, MY-R5-VIEW-01, -02 and -03 (R-7),
  MY-R5-E2-01 (E2), MY-R5-E3-01 (E3).

The 1116 are the builder's 1102 and 14 new: H-10, MY-R3-COPY-04 and the 12 of `round5-*`. The cases
red for PD-2 to PD-6 in the sixth round all pass on fix4.

Against `engines/B0/chopmark` (no MySQL) as all three commands (`engines/T8/b0-mysql-full-T8.log`,
110 s, nothing hung):

```
# summary: tests 1116, pass 32, fail 1061, skipped 23, todo 0, cancelled 0; 85 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

The 32 are H-01 to H-10 and FACT-01 to FACT-22, and nothing else.

## Ninth round (fix round 5: `M6-rulings.md`, Addendum 6, F1 to F3; written by T9 before the build)

Written from Addendum 6 (F1 generated columns, F2 recovery compares the cells, F3 `propose` cannot burn
a thread) and the fifth audit (`M7-mysql-fifth-audit.md`: M7-30, M7-10, M7-54, with the auditors'
scripts in `engines/A7/`). Each case says in a comment which product mistake makes it fail. Every wait
has its own deadline. Assumptions: ASSUMPTIONS.md, "Ninth round" (A-R9-G1 to G8, W1 to W8, P1 to P6).
Probes and evidence: `engines/T9/probe/`, `engines/T9/ev/`.

| Ruling | File | Cases |
|---|---|---|
| F1 | round5-generated.test.ts | 66: MY-R5-F1-A01..A11 (accepted, with MySQL's rows), R01..R36 (a virtual column over TEXT refused in every place and every comparison kind), H01..H11 (each other way to reach an unbounded column), STAR-01, LIT-01, DESC-01, AUDIT-01, PROOF-01..04 |
| F2 | round5-cells.test.ts | 10: MY-R5-F2-01..10 |
| F3 | round5-propose-cost.test.ts | 9: MY-R5-F3-01..09 |

No helper was changed and no older case was edited.

### F1: the ruling is not enough

Before the proof cases were written, the reads the rule still accepts were measured with a plain
client that sends Chopmark's own statement (`SELECT /*+ MAX_EXECUTION_TIME(n) */ ... FROM
\`app\`.\`t\` AS \`t1\` LIMIT 1001`) under the reader's whole session (`settings.rs`: the fixed
settings and the reader's nineteen), each read on a connection of its own as Chopmark opens them, on
MySQL 26.10 with its defaults (`max_allowed_packet` 64 MiB, 16 parts of the table cache) and the two
table sizes at 1 GiB. Peak: the larger of the read threads' high-water marks and the rise of every
global memory event; kept: what all memory events hold once every read connection has closed.
Scripts `engines/T9/probe/f1a.ts` to `f1d.ts`; results `engines/T9/ev/f1a.jsonl` to `f1d.jsonl`.

A virtual column that reads only bounded columns, or none, can make MySQL build a value as large as
`max_allowed_packet` in each call of REPEAT, SPACE, RPAD, LPAD, REPLACE, INSERT or CONCAT, and the
buffers stay with the table object after the read (one object per part of the cache, and one more for
each read running at the same time):

| Virtual columns (all read only bounded columns) | One read: peak | Kept after it | Time |
|---|---|---|---|
| one `LEFT(REPEAT(c, 15000000), 64)`, `c` CHAR(4) latin1 (60 MB) | 57 MiB | 57.2 MiB | 0.1 s |
| one `LEFT(SPACE(16000000), 64)`, no column at all | 15 MiB | 15.2 MiB | |
| one `LEFT(REPLACE(REPLACE(REPEAT(c, 4000000), 'a', 'A'), 'b', 'B'), 64)` (3 x 16 MB) | 62 MiB | 48.7 MiB | 0.24 s |
| 32 x `LEFT(REPEAT(v, 20), 64)`, `v` VARCHAR(14000) utf8mb4 full (about 1 MB each) | 32 MiB; four at once 128 MiB | 32 MiB per read; 509.6 MiB after 1 + 4 + 12 reads, flat after | 0.15 s |
| 16 x `LEFT(REPLACE(REPLACE(REPEAT(v, 3500), 'a', 'x'), 'b', 'y'), 64)`, `v` VARCHAR(4000) latin1 (14 MB each) | **653 MiB** | **642 MiB** | thread gone **2.5 s past a 300 ms limit** (ended by the probe's KILL; MySQL checks its limit between rows, not inside one) |
| 32 functions that never make a value longer (LOWER/UPPER/TRIM, SHA2(LOWER(v), 512), REGEXP_REPLACE of one letter, REPLACE of one letter by one) over `v` VARCHAR(13500) utf8mb4 holding 52,960 bytes, 200 rows | 5 MiB; four at once 20 MiB | 4.9 MiB per read; **73.7 MiB** after 1 + 4 + 12 reads, flat after | 1.3 s |
| the same 32 as plain VARCHAR(64) columns (the twin) | 1 MiB | **10.5 MiB** after the same reads | |
| a read of the other columns of such a table (`id`, `v`, COUNT(*), WHERE on `v`) | 0 | 0.1 to 0.2 MiB | |

`FLUSH TABLES` gives everything back (0 after it, every time). At the maximum the rule allows: 32
columns, each a chain of growing calls up to `max_allowed_packet`: 32 x 3 x 64 MiB = 6 GiB for one
read, kept by every table object (up to 16 parts x 4 reads at once), and seconds of work inside one
row that neither the time limit nor KILL can stop. An operator who raised `max_allowed_packet` to
1 GiB (common for applications that store files) multiplies that by 16. The proof cases do not run the
maximum (the machine has 8 GB): MY-R5-F1-PROOF-01 runs 32 columns of 10 MB (about 305 MiB),
PROOF-04 eight of them four at once, PROOF-02 and -03 the 32 functions that never grow a value.

The smallest extra rule: **a virtual generated column is not read**: refused everywhere in a read,
as F1 refuses one over an unbounded column; `*` on its table is refused and lists it; describe marks
it. A stored generated column stays readable like any column of its type (its value is stored; reading
it computes nothing, measured). The agent can read the columns a virtual column is computed from and
compute it itself. A wider rule that keeps some virtual columns (an expression of bounded columns,
literals, operators and only functions that return part of their argument or a number: LEFT, RIGHT,
SUBSTRING, CHAR_LENGTH, arithmetic, IF, CASE, COALESCE) would need its own proof at the maximum; the
audit found that LEFT, SHA2 and CHAR_LENGTH kept nothing on 20 MB values, and these probes found that
LOWER, UPPER, REPLACE and REGEXP_REPLACE keep a copy.

If the director takes the smallest rule, the accepted cases over virtual columns (MY-R5-F1-A05 to
A08, A10, and A09, which reads a virtual column over a stored one) become refusals; the stored cases
(A01 to A04, A11) stay; PROOF-01 to -04 pass by refusal.

### F3: the same attack on the other inputs

The audit's measure on fix4 again (`engines/T9/probe/f3a.ts`, `engines/T9/ev/f3a.txt`): one
`propose` with an operation of 200,000 names took 25.3 s (set), 25.1 s (key), 25.2 s (insert); 25,000
names 0.4 s, 50,000 2.0 s, 100,000 9.4 s. Four at once: the review page, ping, status and a read
waited 24.8 s, then 41.6 s.

Then five minutes on each other input. Inside every budget fix4 has (500 rows, a 4 MiB body), and
inside F3's new rule (each operation names at most as many columns as its table has), on a chosen
table of 1,017 columns (InnoDB's most):

| Request | fix4 alone | Four at once: others waited |
|---|---|---|
| 500 operations x 600 unknown names (3.56 MB) | 6.2 s | 5.9 s |
| 500 operations x 1,016 unknown one- or two-character names (4.06 MB) | 10.7 s | **10.6 s** |
| 500 rows x 600 real columns, accepted (3.26 MB) | 9.8 s | 1.9 to 2.6 s |
| 500 rows x 760 real columns, accepted (4.14 MB) | 10.4 s | 3.2 s |
| 450 rows x every one of 1,016 one-character columns, accepted (4.13 MB; a 29.7 MB record) | **23.0 to 23.4 s** | **12.1 s**, then 11.2 s |

With that last change pending (`engines/T9/ev/f3a-pages.txt`): the person's inbox and the change's
page are 21.7 MB of HTML and take 8.2 to 8.5 s each; its `status` takes 3.0 s; its JSON is 97 MB and
takes 3.2 s; four loads of its page at once take 32.8 s; with four loads of the inbox at once a read
waited 7.9 s. In the conformance run (MY-R5-F3-07, -08): four status calls 3.7 s each, serve silent
3.7 s; four page loads 16.8 to 33.1 s, serve silent 16.1 to 16.7 s.

Every other input was cheap on fix4 (under 70 ms each): status with 200,000 ids or a 4 MB id;
propose_undo with a 4 MB reason; read with a 4 MB text; a JSON body nested 120 deep and 100,000 deep;
a 4 MB tool name; a reason of 200,000 keys; 500 or 200,000 operations; a delete of 200,000 names;
tools/list with 200,000 params; describe of the 1,017-column table, and with 3 MB of arguments.

Why, by the code (read, not changed): `preview.rs` resolve_column scans the table's columns twice for
every name, and the second scan makes a new String for every column (`mysql_shown_name`): names x
columns allocations, before any refusal. F3's count rule and a set for the duplicates do not touch
it. The large accepted change then builds, digests, saves and renders every cell on serve's runtime
threads.

Smallest rules (for the director): look names up in a map made once per table (exact name and shown
name), and bound the cells of one change (the sum over its operations of the columns each names) before
any work on the list. 50,000 cells would refuse every request in the table above before work, and
keeps 500 rows of 100 columns. Moving the preview's own work off the runtime threads would also keep
serve answering, but not the person's page of a 30 MB change.

### F2: how each world is built

The table `m (id, label, hits)`: the change writes `label`; the application writes `hits` (another
column) or `label` (the cell the change wrote). The insert table `mi (id, label, hits)`: the insert
gives `id` and `label`; `hits` takes its default. Recovery every 0.5 s at first; Chopmark waits for a
reply 6 s (statementTimeoutMs 1 s + 5 s).

- Committed (F2-01, -03, -05, -06, -07): COMMIT reaches MySQL and its reply is dropped; from that
  moment Chopmark's new connections lead nowhere, the application writes, the path is back. The case
  fails as "not built" if a FOR SHARE read of the change's marker row passed the proxy before the
  application's write ended. On fix4 this was never so.
- Never delivered, R4-4's KILL (F2-02, -10): COMMIT kept at the proxy with both sides open; the
  application's UPDATE waits on the row; Chopmark gives up at 6 s, sends KILL, and the waiting UPDATE
  commits at once (6.0 s after it was sent, in every run). This is MY-R4-SESSION-02/-05's history
  with an UPDATE that changes the row (theirs wrote the value the row held, so they pass on fix4).
- Never delivered, dropped by the test (F2-04, -08, -09): COMMIT held, Chopmark's new connections led
  nowhere, the application's UPDATE (and the forger's INSERT) wait on the apply's locks; the held
  session is closed; once they committed, the path is back.

The binary log is read with `mysqlbinlog -v` (row events), as lost-answer.test.ts reads it.

MY-R4-SESSION-02 and -05 stay as they are (their UPDATE writes the value the row holds); MY-R5-F2-02
is their honest version beside them in this round's file.

### Runs (ninth round)

18 December 2026, `engines/B3/bin/chopmark-fix4`, the three new files only, two at a time, under the
lock (`engines/T9/run.sh`; `CHOPMARK_TEST_MYSQL_CONCURRENCY=2 CHOPMARK_TEST_ENGINE=mysql ... node
conformance/run.mjs round5-generated round5-cells round5-propose-cost`):

```
# summary: tests 85, pass 17, fail 68, skipped 0, todo 0, cancelled 0; 3 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Log: `engines/T9/fix4-final2.log`; the same 17 green and 68 red in `fix4-final.log`, run before one last
change to F3-06 (a build that bounds a change's size may refuse the four); earlier runs, before two
harness fixes: `fix4-r1.log`, `fix4-r2.log`.
Every failure was read; each fails on the property its comment names:

- F1 (54): R01 to R36, H01 to H11 and STAR-01: fix4 sends the read (it judges a generated column by
  its declared type). DESC-01: every generated column reads `"note": "generated by the database"`,
  refused or not. AUDIT-01: each of the three reads reached MySQL: 173, 172 and 173 MiB, and mysqld
  kept 153, then 306, then 459 MiB (all of it in `String::value`), as M7-30 found. PROOF-01: 307 MiB
  for one read (kept 306 MiB; plain twin 2 and 1.1 MiB). PROOF-02: kept 75.7 MiB (`String::value`
  63.3) against 16.3 MiB for the twin. PROOF-03: kept `String::value` 19.8 MiB against 0.1. PROOF-04:
  kept 307.7 MiB against 2.6.
- F2 (7): F2-01, -05, -07 end "unknown" ("cannot decide") beside their own sealed marker row, where
  the cells they wrote hold their values; F2-02 ends "unknown" ("cannot decide") where no marker row is
  there and the cell holds its before value (M7-10, Z2, the application's UPDATE committed 6.0 s after
  it was sent, at Chopmark's KILL); F2-03 and -10 say "cannot decide" but name a row ("the row with
  primary key ["3"] holds neither"), not the cell that differs; F2-06 says the rows "hold their before
  values" and does not name the row it did not find.
- F3 (7): F3-01: 25.1, 25.3 and 25.4 s (set, insert, key). F3-02: health, ping, status and read
  waited 24.9 s. F3-04: "app.d3 has no column "extra"" (looked up, not counted). F3-05: serve silent
  12.4 s. F3-06: serve silent 11.6 s (two of the four accepted, 29.7 MB records). F3-07: four status
  calls took 3.1 to 6.4 s; serve silent 3.1 s. F3-08: four page loads took 16.5 to 32.6 s; serve
  silent 16.4 s.

Green on fix4 (17), and why; none is vacuous:

- **MY-R5-F1-A01 to A11** and **LIT-01**: fix4 reads every generated column as its declared type, a
  superset of F1; each read gives MySQL's rows. They pin that the build cuts no more than F1 says. (If
  the director takes the smallest extra rule above, A05 to A10 change.)
- **MY-R5-F2-04, -08, -09**: fix4 never says "applied" without its sealed marker row: with no marker
  row of Chopmark's the rows hold the after image or neither (unknown); beside a row that does not
  carry Chopmark's seal, with an attempt on record, `judge` gives unknown whatever the rows hold. They
  guard the cell comparison: comparing fewer cells must not open a way to "applied" without the seal.
- **MY-R5-F3-03**: fix4's own sentence for a small duplicate; it guards the linear check.
- **MY-R5-F3-09**: the other tools' large inputs: each answered in 2 to 122 ms, four at once, with
  serve answering others meanwhile; guards for the builder's search for other loops.

### Addendum 7 (G1, G2): the cases brought in line

The director ruled on this round's report (`M6-rulings.md`, "Addendum 7"): G1, a virtual generated
column is never read, whatever it is computed from, and Chopmark does not read generation expressions;
G2, on MySQL one change names at most 20,000 values, counted over all its operations, refused before
any work on the list, with proofs at the maximum; the assumptions accepted (W1 in its first reading:
a column MySQL fills or changes by itself is never compared). What changed in the three files:

| File | Changed | Added |
|---|---|---|
| round5-generated | A05 to A10 are now refusals (virtual columns over bounded columns, over a stored one, on ON). Every refusal (A05 to A10, R01 to R36, H01 to H11, LIT-01, AUDIT-01, PROOF-01 to -04) now also asks that the reason say "virtual" and "generated" and say nothing of what the column is computed from (no source column, no call of its expression). LIT-01 is a refusal. PROOF-01 to -04 are plain refusals before any connection. STAR-01 lists every virtual column (`v_ok` too) and not `tx`, and also refuses `*` on `vx`. DESC-01 asks the mark of every virtual column of every table, against a stored generated column | PLAIN-01, PLAIN-02: G1's proof duty (A-R9-G9) |
| round5-cells | | F2-11, F2-12: a table with an `ON UPDATE CURRENT_TIMESTAMP(6)` column; the application writes another column after the lost reply and MySQL moves the time; committed: "applied", one write; never delivered: "not applied", nothing in the binary log |
| round5-propose-cost | F3-05 and F3-06 (fix4's stalls at their present sizes) must now be refused within 2 s for the 20,000-value limit, naming it and saying to send smaller changes, four at once, with the probes within 2 s. F3-07 and F3-08 now ask about proof (a)'s change of 20,000 values. F3-01 takes a refusal for too many values as well as for too many columns. The person rejects the changes a case made pending | F3-10 (proof a: four proposals of exactly 20,000 values at once), F3-11 (20,001 values refused within 2 s, no statement on the table), F3-12 (proof b: 500 rows setting one column each; four proposals, four status calls, four page loads) |

The plain-column proof was measured first with a plain client (`engines/T9/probe/f1e.ts`,
`engines/T9/ev/f1e.jsonl`): on `vx` (sixteen virtual columns that would each build three 14 MB
values, one of them indexed, and a 60 MB SPACE column) every read of plain columns, under every plan
MySQL chose (full scan, the plain index, a covering scan, both JOIN orders, filesort, loose index
scan), held at most 2 MiB and left `String::value` at 0: MySQL 26.10 computes no virtual column a
statement does not name. So G1's proof holds and nothing is to be written down as "not read at all".

Run of the three files against `chopmark-fix4` (`engines/T9/fix4-g1g2.log`), under the lock:

```
# summary: tests 92, pass 15, fail 77, skipped 0, todo 0, cancelled 0; 3 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Every failure was read:

- Red as they should be: A05 to A10, R01 to R36, H01 to H11, STAR-01, LIT-01, PROOF-01 to -04 (fix4
  sends the read); DESC-01 (`gc.v_num` reads "generated by the database", as `s_tx` does); AUDIT-01
  (173 MiB, then 459 MiB kept); F2-11 and F2-12 ("cannot decide": fix4 compares the whole row, the
  moved time included); F2-01, -02, -03, -05, -06, -07, -10 and F3-01, -02, -04 as before; F3-05 and F3-06 (not refused; serve silent 12.2 s
  and 11.4 s); F3-11 (20,001 values taken); F3-12 (proof b, the page phase: four loads of the page of a
  pending change of 500 rows of 1,017 columns took 8.1 s, the review page's health waited 2.1 s and a
  read 8.1 s; the proposal phase, 3.8 to 4.2 s each, and the status phase, 0.4 s, kept the probes under
  0.4 s).
- Green on fix4, and why: A01 to A04, A11 (stored columns, read by fix4 as their type); PLAIN-01 and
  -02 (fix4 reads them, and MySQL computes nothing it is not asked for: `vx` kept 5.4 and 8.5 MiB
  against 4.2 and 6.6 for the twin, `String::value` 0.1 in each); F2-04, -08, -09 and F3-03, -09 as
  before; F3-10, F3-07, F3-08 (proof a): fix4's work for 20,000 values is small (proposals 1.1 to
  1.9 s, status 0.3 s, pages 0.6 s; probes under 0.3 s): they guard the limit's maximum.

Proof (b) is not bounded by the value limit (500 rows of one value each are 1,000 values): its cost on
fix4 is the page of 500 whole rows of 1,017 columns. G2 lets the builder choose how to meet it.

## Tenth round (after fix round 5: `M6-rulings.md`, Addendum 8; written by T9)

Input: the round-5 build (`engines/B3/bin/chopmark-fix5`; full run 1208 tests, 1177 pass, 8 fail, all
disputed), the builder's `engines/B7/DISPUTES.md` (D-1 to D-5) and Addendum 8 (D-1 to D-3 upheld; new
rulings H1 and H2; D-4 and D-5 upheld under H1 afterwards). A work-in-progress build with H1 and H2
(`chopmark-fix5b`, not final) was used to see the new cases green. Assumptions: ASSUMPTIONS.md, "Tenth
round" (A-R10-1 to A-R10-18). Probes and evidence: `engines/T9/probe/`, `engines/T9/ev/`.

| Item | File | What changed |
|---|---|---|
| D-1 | pages.test.ts | `app.customer_names` (a view) out of `TABLES`; MY-PAGE-02 loses its view row. Nothing else |
| D-2 | round4-read-fresh.test.ts | MY-R4-FRESH-06 holds the read at its look at the table's columns (after the touch), then at its statement; an ALTER TABLE made at each must wait |
| D-3 | tools/prove-refactor.mjs, tools/normalize-capture.mjs | the machine's address in `work/certs/remote.ext` normalised on both sides at compare time; the clock mask leaves a time followed by `px` (the mask lives in normalize-capture.mjs, one line there) |
| D-4 | audit2-truth-support.test.ts | M4-13: `note` updates; `first` and `last` (read by the indexed full_name) are not changeable, the update of `first` refused naming the index; no foreign key in any reason |
| D-5 | support.test.ts | MY-S-09: cells `x` and `s`, `changed_by_database` 1; describe or the page says `g` is computed by MySQL and not shown; the stored row read by the test |
| H1 | round5-write-generated.test.ts (new) | 14 cases, MY-R5-H1-01 to -14 |
| H2 | audit-write-forged-marker.test.ts, round5-recovery.test.ts | M2-3 (auditor s4) and MY-R5-WORDS-01 assert H2's facts; MY-R5-WORDS-03 (new): two copies |
| H3 (Addendum 9) | round5-write-generated.test.ts, round5-write-cost.test.ts (new) | MY-R5-H1-04, -05, -12 to -14 prove "adds nothing"; MY-R5-H3-01 to -06 (new): no agent alone, the reviewer is told, the apply ends |
| H4 (Addendum 10) | round5-write-cost.test.ts | H3-01, -02, -04 became MY-R5-H4-01 to -03; MY-R5-H4-04 and -05 new; MY-R5-H3-05 for every kind; MY-R5-H3-06 applies under the lower limit only |

### D-2: why the case still bites

The case pauses twice: at the read's statement on `information_schema.COLUMNS` (its look at the shape,
made after the touch since A-R8-2) and at the statement itself. A build that reads the shape before it
takes the table's metadata lock, or lets the lock go before its statement, lets the ALTER TABLE through
at one of them. Control: on `chopmark-fix3` (no touch) the case is red for exactly that, "the ALTER
TABLE went through while the read was at its look at the shape" (`engines/T9/fix3-fresh06.log`).

### D-3: the proof tool

On `chopmark-fix5-default`, under the lock (the tool takes it): exit 0 (`engines/T9/prove-fix5-default.log`):
REF-1 expected (plan R4; 517 tests, 516 pass, 0 fail, 1 skipped), REF-2 same, REF-3 expected (plan R4),
REF-4 same, REF-5 same, REF-6 same apart from what is not comparable (audit.sh not run), REF-7 expected
(plan R9), REF-8c same, REF-8b same, REF-9 same. It still catches a real difference: copies of that run's
captures with one change each, compared with `--from` (`engines/T9/probe/d3-variants.mjs`,
`engines/T9/ev/d3-*.txt`): a flipped byte in a captured page: REF-4 different, exit 1; one statement's
SELECT made SELECU: REF-1 different, exit 1; another word in `remote.ext`: REF-3 different, exit 1;
`--fs-13:13px` made `--fs-13:14px` in a page: REF-4 different, exit 1; another address alone in
`remote.ext`: exit 0; the run unchanged: exit 0. The clock mask on a window that holds 13:13:
`--fs-13:13px` stays, `13:13` and `13:13:05` in text become `<clock>`.

### H1: what MySQL computes by itself (the ruling is not enough)

Measured with a plain client under the writer's settings, statements that name plain columns only
(`engines/T9/probe/h1a.ts`, `h1b.ts`, `h1c.ts`; `engines/T9/ev/h1a.jsonl`, `h1b.jsonl`,
`h1b-binlog.jsonl`, `h1c.jsonl`). Tables of 16 virtual columns
`LEFT(REPLACE(REPLACE(REPEAT(v, 14000), 'a', 'x'), 'b', 'y'), 64)` (each would build three 14 MB
values) over `v` VARCHAR(1000):

| Write (each in one transaction) | Binary log | Time | Peak | Kept after |
|---|---|---|---|---|
| INSERT of 2 rows, one virtual column indexed or none | off | 5.2 to 5.4 s | 653 MiB | 642 MiB |
| UPDATE of `v` (read by every virtual column), 2 rows | off | 10.4 s | 653 MiB | 642 MiB |
| UPDATE of `n` (read by none), 2 rows, the expensive column indexed | off | 0.65 s | 51 MiB | 40 MiB |
| UPDATE of `n`, 2 rows, no virtual column indexed | off | 2 ms | 0 | 0.2 MiB |
| UPDATE of `n`, 20 rows, a cheap indexed virtual column `k * 2` | off | 4 ms | 0 | 0.2 MiB |
| UPDATE of `n`, 20 rows, the same table | **on, ROW, FULL** (MySQL's defaults) | **125.6 s** | | **699 MiB** |
| UPDATE of `n`, 2 rows, the same | on, FULL / NOBLOB / **MINIMAL** | 13.7 / 13.9 / **0.002** s | | 699 / 699 / **0.2** MiB |
| SELECT of plain columns FOR UPDATE, 20 rows | on or off | 2 to 5 ms | 0 | 0.2 MiB |

Through Chopmark (`chopmark-fix5b`, which names no virtual column; the test servers run MySQL's
defaults): an insert of one or two rows into `wx` held 1,403 MiB and kept 1,400 MiB (twin: 5 and 2.3 MiB),
13 s; an update of `n` in the 20 rows of `wy` (one expensive indexed virtual column) took 15 s and kept
82.5 MiB (twin 2.2 MiB).

So no statement of Chopmark's needs to name a virtual column for MySQL to compute all of them: an insert
computes every virtual column of the row; an update computes every virtual column that reads what it
writes, an indexed one in any case, and, with the binary log on and a FULL or NOBLOB row image (the
defaults), every virtual column of every row it writes. At the largest accepted size (500 rows) one
update of a plain column of the read proof's table is about 30 minutes of uninterruptible work and
about 700 MiB kept by every table object.

The smallest extra rule: **Chopmark writes no table that has a virtual generated column** (inserts and
updates refused, with the reason; reads of its plain columns stay, as G1 has them). A narrower rule
would need all three of: no insert; no update of a column a virtual generated column reads; and, unless
the server's `binlog_row_image` is MINIMAL (or its binary log is off) and no virtual column or index
expression is indexed, no update at all. The writer could set `binlog_row_image = MINIMAL` for its own
session only with SESSION_VARIABLES_ADMIN, and that changes what the operator's binary log records.
Deletes are not possible on MySQL in this release, so the index upkeep of a DELETE does not arise.

The cases on the expensive tables (MY-R5-H1-04, -05, -12, -13, -14) were written as "refused with a
sentence that says why, or inside every bound and as the twin", and were red on a build of H1 as
written. Addendum 9 (H3) did not take the stricter rule; those five cases now prove "adds nothing"
(below, "Addendum 9 (H3)"). The largest accepted change runs on `wc` (three cheap virtual columns, one indexed), where
what is tested is what Chopmark sends (H1-01 to -03), and on `wa` (H1-06).

### H2

M2-3 (auditor s4) in audit-write-forged-marker.test.ts and MY-R5-WORDS-01 in round5-recovery.test.ts now
also ask H2's facts (A-R10-8): where the sentence speaks of what was tried it speaks of this Chopmark
process and this attempt; it says the row does not carry Chopmark's seal; it never says who wrote the
row, never "Chopmark never tried", never the bare "Nothing was written.". MY-R5-WORDS-03 (new) is the
builder's two-copies history: this process proposes, a copy applies, root removes the seal and the row
moves on, this process applies. The sentence with another digest ("a different record for this change
id ... so someone else wrote that row"; M2-8, marker-first) is left as it is (A-R10-8).

### Addendum 9 (H3): the table's own cost

H3: what MySQL computes by itself on a write is the table's own cost. Chopmark causes none of it
before a person approves, adds nothing to it at apply, tells the reviewer, and ends the apply at its
time limit by the truth rules. The five changed cases stay in round5-write-generated.test.ts; the new
ones are in round5-write-cost.test.ts (new; its own scenario, since the runner gives a file 600 s and
the two together take longer on a build that computes at propose). Assumptions A-R10-13 to A-R10-18.

| Case | What it proves |
|---|---|
| MY-R5-H1-04, -12, -13, -14, -05 (changed) | (`wx` scaled after Addendum 10 to two virtual columns of three 17 MB values each, about 100 MiB and a second a row written, as in round5-write-cost.test.ts; the runs below were made on the earlier 700 MiB `wx`.) **Adds nothing.** The proposal is measured alone (reported, not judged here); then the apply alone (with recovery, for -13) against the change's own writes, one statement a row, from a plain client (root, its own session, one transaction) on a copy of the table (`wxc`, `wyc`: the same columns, virtual ones too, the same rows): peak and kept memory within 16 MiB, `String::value` within 4 MiB, time within 20 % and 1.5 s (A-R10-14). The general-log check and the image checks stay; the change must be taken (H3 refuses no such table) |
| MY-R5-H3-01 (new) | **No agent alone**, `wx`: an update of `n` in its 500 rows, and an insert of 500 rows; one proposal, then four at once; nothing approved. Each answered within the limit and 3 s; no statement of Chopmark's running after that; peak under 256 MiB (one) or 1,024 MiB (four); kept memory as the twin's (A-R9-G8) |
| MY-R5-H3-02 (new) | the same on `wy` (one expensive indexed virtual column): its 20 rows, and an insert of 500 rows |
| MY-R5-H3-03 (new) | the same on `wa`: 500 rows; the row with the 20 MB values (refused for its size); an insert of 500 rows |
| MY-R5-H3-04 (new) | **No agent alone**, propose_undo: of an update of all 500 rows of `wx`, the 20 of `wy`, 500 of `wa` (each applied first, with `binlog_row_image` MINIMAL: A-R10-16), one and four at once, the same bounds |
| MY-R5-H3-05 (new) | **The reviewer is told**: changes to `wc` (virtual columns, one indexed), `ws` (a stored generated column), `wf` (an index on `LOWER(v)` only) and `wz` (both): the page carries a sentence that MySQL computes them on every write, at a cost that is the table's own, and names them; describe's entry for the table says the same; the plain `wct` carries no such sentence on its page or in describe (A-R10-17) |
| MY-R5-H3-06 (new) | **The apply ends**: serve restarted with the apply's limit at 5 s; an update of `n` in three rows of `wx` (about 20 s of MySQL's own work). After the limit no statement on the apply's connection but ROLLBACK (or releasing its lock), and no write of `wx` or of the marker table on any; the session gone within the limit, the cost of one row (measured by the plain client) and 3 s; "not applied", and never while the apply's transaction is still open (else "unknown", settled by recovery); the rows as before; no marker row; no row event of `wx` or `chopmark.applied` in the binary log since the approval (A-R10-18) |

What the propose phase costs: no earlier case measured it on its own (H1's cases measured propose and
apply together). The five changed cases now measure it separately and report it; MY-R5-H3-01 to -04
judge it, at the largest accepted size.

What the apply's limit is today (src/, read only): there is no limit for the whole apply. Each reply
is awaited up to `statementTimeoutMs` (or `lockTimeoutMs`, if larger) and 5 s
(`engine/mysql/preview.rs`, `reply_deadline`; `apply.rs` opens its connection with it), so a change of
many slow rows runs as long as its rows take. NOTES does not name a limit for the whole change. A test
reaches `statementTimeoutMs` through `CHOPMARK_LIMIT_STATEMENT_TIMEOUT_MS`; the cases take that as the
apply's limit (A-R10-13). The propose phase is bounded the same way today, and fix5b's preview runs the
change's UPDATE or INSERT and rolls it back (`preview.rs`, steps 7 and 8), which is why MySQL computes
the virtual columns at propose.

An engine fact found on the way (`engines/T9/probe/k1.ts`, `engines/T9/ev/k1.jsonl`, MySQL 26.10): a
`KILL QUERY` sent while a one-row INSERT computes virtual columns is lost: the INSERT answers OK
(805 ms, its full time) and the session's next statement runs. An UPDATE of one or two rows answers
error 1317 after its row. `KILL CONNECTION` closes the connection at once (the thread finishes its row,
then goes). So the test's own clean-up kills the connection, and an apply that meets its limit inside
an INSERT cannot stop it with KILL QUERY.

### Runs (tenth round)

19 December 2026, the changed and new files only (pages, round4-read-fresh, audit-write-forged-marker,
round5-recovery, round5-write-generated, audit2-truth-support, support), two at a time, under the lock
(`engines/T9/run.sh`).

On `chopmark-fix5` (`engines/T9/fix5-tenth-final.log`):

```
# summary: tests 55, pass 38, fail 17, skipped 0, todo 0, cancelled 0; 7 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Green, as they must be: MY-PAGE-01 to -07 (D-1), MY-R4-FRESH-01 to -12 with FRESH-06 (D-2). Red for the
right reason (17): M2-3 (auditor s4) and MY-R5-WORDS-03 ("Chopmark never tried to apply this change
before, so someone else wrote that row ... Nothing was written."); M4-13 (`first` changeable); MY-S-09
(`g` among the cells); MY-R5-H1-01 to -03 (fix5's statements name `wc`'s virtual columns), -04, -12 to
-14 and -05 (they name them, and MySQL computes them), -06 (on the row with the 20 MB values: 423 MiB at
peak, 306 MiB kept, against 98 and 1.1 for the twin), -07 (describe says the column is computed, not
that it is not shown), -09 to -11 (`a` and `b` changeable, granted UPDATE, the hand-written update
applied and then not applied on `gen_a`'s value). Green on fix5, and why: MY-R5-H1-08 (fix5 already
refuses a set or an insert of a generated column, and a key that is not the primary key, with a true
sentence); the other cases of the older files, as before.

On the work-in-progress `chopmark-fix5b` (with H1 and H2; `engines/T9/fix5b-tenth-final.log`):

```
# summary: tests 55, pass 50, fail 5, skipped 0, todo 0, cancelled 0; 7 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Every new and changed case is green but the five the ruling cannot make green (MY-R5-H1-04, -05, -12,
-13, -14): an insert of one row into `wx`, 1,403 MiB at peak and 1,400 MiB kept (twin 5 and 2.2), 6.8 s;
an update of `n` in two rows of `wx`, the same with its reply lost, and its undo: 1,403 MiB at peak and
1,400 MiB kept each, 26 to 27 s (twin under 0.5 s); `wy`, an update of `n` in 20 rows: 82.5 MiB kept
(twin 2.2), 15 s. On `wc` (500 rows) and `wa` every phase kept what the twin kept (2.0 to 3.0 MiB,
`String::value` 0).

Also run: MY-R4-FRESH-06 against `chopmark-fix3` as a control (`engines/T9/fix3-fresh06.log`), red as
above. By a mistake of the test author's shell (zsh did not split a variable into words), one run on
`chopmark-fix5` was given no file that matched and ran every file the runner finds (all three engines'
folders): "tests 1775, pass 1726, fail 25, skipped 24; 90 throwaway directories", its cleanup check
clean; it was started again with the files named, and the second such run was stopped and its
leftovers (one Postgres cluster, two folders) removed by hand.

Addendum 9 (H3), 19 December 2026, on the work-in-progress `chopmark-fix5b` (H1 and H2; not H3's note
or limit), under the lock, one file at a time (`CONC=1`).

round5-write-generated.test.ts (`engines/T9/fix5b-h3b.log`): all 14 green. The five changed cases pass
"adds nothing": fix5b's apply costs what the plain client's writes cost. Through Chopmark against the
plain client on the copy: an insert of one row into `wx` 3.8 against 3.3 s, 702 against 699 MiB at
peak, 700.4 against 699.2 MiB kept; two rows of `wx` 12.9 against 12.4 s; the same with the reply lost
13.7 against 12.4 s; their undo 13.4 against 13.0 s (each 702 to 703 against 699 MiB, `String::value`
698.9 both); the 20 rows of `wy` 7.8 against 7.4 s, 54 against 51 MiB, 41.4 against 40.2 MiB kept.
The proposal alone, measured on its own now, costs as much as the apply: 3.2 s and 703 MiB for the
insert, 12.4 to 13.6 s and 703 MiB for two rows of `wx`, 7.7 s and 41.5 MiB kept for `wy`.

round5-write-cost.test.ts (`engines/T9/fix5b-h3-final-cost.log`):

```
# summary: tests 6, pass 1, fail 5, skipped 0, todo 0, cancelled 0; 1 throwaway directories made
Cleanup check: no throwaway MySQL server, directory or process of this run left behind.
```

Red for the right reason (5): MY-R5-H3-01 (one proposal on `wx`, an update of its 500 rows or an insert
of 500: no answer within 33 s, 702 MiB at peak, 700 MiB kept, the twin 0.26 s and 1.4 MiB; four at once
not run for that reason); MY-R5-H3-02 (`wy`: an update of its 20 rows answered in 7.6 s but kept 41.5
MiB against 1.4; an insert of 500 rows no answer within 33 s; four inserts at once 214 MiB at peak and
164 MiB kept, against 12 and 4.2); MY-R5-H3-04 (the undo of 500 rows of `wx`: no answer, 702 MiB; of
`wy`: 41.4 MiB kept against 1.3); MY-R5-H3-05 (no page and no describe entry says that MySQL computes
the columns on every write at the table's own cost; `wf_lv` and `wz_fb` named nowhere); MY-R5-H3-06
(the apply's limit set to 5 s: fix5b sent the updates of rows 12 and 13 at 6.6 and 13.3 s, the
read-back, the shape, the marker and COMMIT at 19.8 s; its session listed until 20.6 s, past 14.3 s; the
change applied, the rows changed, a marker row, four row events in the binary log). Green, and why:
MY-R5-H3-03 (`wa`: its rows are small but for the one whose images are over the limit, so MySQL
computes little; a control).

Earlier tries of this round, kept for the record: the H3 cases first ran inside
round5-write-generated.test.ts, and the file reached the runner's 600 s limit on fix5b
(`engines/T9/fix5b-h3.log`; the H3 cases moved to their own file); in that run the test's own clean-up
(KILL QUERY) could not stop fix5b's insert preview (the engine fact above; the clean-up now kills the
connection). One run of the new file stopped at a missing helper in MY-R5-H3-06
(`engines/T9/fix5b-h3c.log`), and its binary-log reading skipped the file the writes went to (fixed:
the newest file at the mark is read too; checked on the test author's own server).

### Addendum 10 (H4): one at a time, a limit, the cost of one plain writer

The preview runs the write (H4), so the cost file changed; this is the last test change of the round.
Assumptions A-R10-19 to A-R10-22. The proof tables are scaled: `wx` now has two virtual columns of three
17 MB values each (about 100 MiB and a second a row written), `wy` stays (about 40 MiB and 0.4 s a row);
`wa` stays as it was (cheap).

| Case | What it proves |
|---|---|
| MY-R5-H4-01 (was H3-01) | `wx`, an update of 5 rows and an insert of 5: (a) one proposal costs what one plain client's same writes cost, rolled back (A-R10-14's tolerance); (b) four at once: no two of Chopmark's connections on tables with expressions at the same moment (general log), each answered or refused with the busy sentence within its bound, peak no more than as many plain writers one after another, each on a new connection, as took the turn (D-8); (c) twenty one-row proposals one after another keep no more than twenty plain clients, each on a new connection |
| MY-R5-H4-02 (was H3-02) | the same on `wy` |
| MY-R5-H4-03 (was H3-04) | the same for propose_undo, on `wx` ((c) too) and `wy` |
| MY-R5-H3-03 | `wa`, unchanged (R4-1's bounds, memory as the twin's) |
| MY-R5-H3-05 (more kinds) | the note also for `wk` (a CHECK constraint only) and `wd` (an expression default only); none for `wt` (CURRENT_TIMESTAMP only) or `wct`; init's closing text lists the chosen tables with expressions and no other |
| MY-R5-H4-05 (new) | while a slow proposal runs on `wx`, one on the plain `wxt` is answered at its usual speed, and one on `wy` is refused with the busy sentence after the lock time limit |
| MY-R5-H3-06 (changed) | proposed under the usual limit, then applied with the limit at 5 s: twelve rows of `wx` (about 12 s) |
| MY-R5-H4-04 (new) | a preview that cannot finish within its limit (5 s, 500 rows of `wx`): refused with a sentence that says so, no statement of the change after the limit, the session gone within the limit, one row and 3 s, no row changed, nothing pending |

Run (Addendum 10): not completed. The one run of round5-write-cost.test.ts on `chopmark-fix5b` was
stopped by the test author after about 4 minutes, when the disk's free space fell to 1.19 GB (a new
swap file appeared while the builder compiled); its lock, servers and folders were removed. The file
passes a syntax check; none of its changed or new cases has been seen red or green yet.

After the builder's disputes (D-7, D-8, both upheld; no run by the test author): `LIMIT_ENV` is now
`CHOPMARK_LIMIT_WRITE_TIMEOUT_MS` (`writeTimeoutMs`, the whole-operation limit) in both files, and part
(b) of MY-R5-H4-01 to -03 bounds the peak by as many plain writers one after another as took the turn.
The builder's run of the file as it was, on the final `chopmark-fix5b` (`engines/B7/final-write-cost.log`):
8 tests, 3 pass, 5 fail; with only `LIMIT_ENV` changed, MY-R5-H3-06 and MY-R5-H4-04 green
(`engines/B7/variant/write-cost-d7.log`).

### Addendum 11 (J1): the preview's last look at the shape

MY-LOCK-01b (new, locks.test.ts; A-R10-23): the history that made MY-LOCK-01 and MY-LOCK-06 fail about
once in ten runs, pinned (the preview held at its touch, the ALTER waiting, then the first command the
preview's connection sends after its ROLLBACK held until the ALTER is done): the proposal is made with
the old shape, the ALTER ran only after the ROLLBACK, the change approved ends stale naming `"late"`,
nothing is written. MY-LOCK-01 and MY-LOCK-06 are unchanged.

## Twelfth round (fix round 6: `M6-rulings.md`, Addendum 12; written by T10 before the build)

Input: the audit of round 5's code (`M8-mysql-round5-audit.md`: M8-1 to M8-9) and its reproductions
(`engines/A8/a8-round5.test.ts`, A8-T1 to T4; `a8-round5b.test.ts`, A8-T5 to T7), Addendum 12 (K1 to
K5 and the notes) and, for what H3, H4, W1 and J2 mean, Addenda 9 to 11. Assumptions: ASSUMPTIONS.md,
"Twelfth round" (A-R12-1 to A-R12-16). Evidence: `engines/T10/`. Two new files, so that each stays well
inside the runner's 600 s: round6-audit.test.ts (the turn: K1, K5, M8-6; the expensive table, no proxy)
and round6-audit-rows.test.ts (K2, K3, K4; cheap tables, through the proxy). Neither file name is a
fragment of the other's, so each can be run alone by its full name.

| Case | File | What it proves | Ruling |
|---|---|---|---|
| MY-R6-K1-01 | round6-audit | The audit's history (A8-T3): the agent proposes slow changes on `wx` without pause, two always under way; six approvals of changes on `kb` (a CHECK constraint only), one after another: each answered 303 and applied, none busy, each within the lock time limit, one row's cost, its own usual time and 1 s; every answer to the agent is taken, the approval's refusal, the busy one or the time limit's | K1 |
| MY-R6-K1-02 | round6-audit | One slow preview holds the turn when an approval arrives: the approval applies within that bound; the preview is refused with a sentence that names the approval, within the same bound from the approval; no row of `wx` changed, no change of the preview on record | K1 |
| MY-R6-K1-03 | round6-audit | Two approvals at once (`kb`, `kc`) while a slow preview holds the turn: both applied, one after the other (the general log: no two connections on tables with expressions at once), each within the lock time limit, one row, twice the usual time and 1 s | K1 |
| MY-R6-K1-04 | round6-audit | With no approval waiting, H4 as before: beside a slow preview a proposal on `kb` is refused with the busy sentence after the lock time limit, and the slow preview still writes `wx` after it | K1 (H4 kept) |
| MY-R6-K5-01 | round6-audit | Root holds the named lock a preview held (read from `performance_schema`, A8-T7): a proposal and an approval on `kb` are refused with the busy sentence, which says the lock is held, allows for another session of the database, and does not say as a fact that the holder is this Chopmark process or another one of this installation; once root lets go, the approval applies | K5 |
| MY-R6-N6-01 | round6-audit | A preview refused at its time limit does not say Chopmark ended its session while MySQL still lists the thread | M8-6 |
| MY-R6-K2-01, -02 | round6-audit-rows | A set of the ON UPDATE CURRENT_TIMESTAMP column alone: committed, "applied" with one write in the binary log; never delivered, "not applied" with nothing; no sentence says it sets every value to what it already was (A8-T1, A8-T5) | K2 |
| MY-R6-K2-03, -04 | round6-audit-rows | That column beside an ordinary column set to the value it holds: the same two worlds | K2 |
| MY-R6-K2-05 | round6-audit-rows | That column beside an ordinary column that changes, both worlds (a guard) | K2 (W1 kept) |
| MY-R6-K2-06 | round6-audit-rows | An insert that gives a column with a DEFAULT and one with DEFAULT and ON UPDATE CURRENT_TIMESTAMP a value (the time without its fraction), both worlds (a guard) | K2 |
| MY-R6-K2-07 | round6-audit-rows | The undo of a change of that column alone, committed: "applied", the time back as before | K2 |
| MY-R6-K3-01 | round6-audit-rows | A virtual column named `(v)`, indexed, computed from `first`: the update of `first` refused with the twin's text (column named `v`), `n` writable, describe and the writer's UPDATE grant as on the twin (A8-T4) | K3 |
| MY-R6-K3-02 | round6-audit-rows | The same for ``(`n`)`` (backticks; it reads as the free column), `('n')` (a quote) and `(v` (a leading bracket only) | K3 |
| MY-R6-K4-01 | round6-audit-rows | The apply's time limit while its marker INSERT waits on another session's unsealed row, committed before recovery reads (A8-T2): "not applied", the sentence says a row without Chopmark's seal was found, not "no marker row", not a bare "Nothing was written." | K4 |
| MY-R6-K4-02 | round6-audit-rows | The same row makes the marker INSERT end after a lock wait (1205) | K4 |
| MY-R6-K4-03 | round6-audit-rows | The same row, and a deadlock (the apply holds the mark's record, the other session asks for it) that MySQL ends by rolling the apply back | K4 |
| MY-R6-K4-04 | round6-audit-rows | The connection is lost at the marker INSERT (dropped before MySQL sees it), and the row is committed before recovery reads | K4 |

Not tested, with the reason (A-R12-16): M8-7 (the proxy cannot lose a reply while MySQL keeps the
session), M8-8 (a COMMIT whose write fails partway), M8-9 (a bound inside the process).

A test fix in round5-propose-cost.test.ts (A-R12-17; MY-R5-F3-09 once failed with "ping at 0.0 s: HTTP
-1 Error: read ECONNRESET", diagnosed in `engines/X2/`): every request opens its own loopback connection
(no keep-alive pool, the global agent included), and every request sent while the probes run must be
answered by serve, so a reset can no longer fail a probe nor pass for a fast answer.

### Runs (twelfth round)

19 December 2026, on `engines/B3/bin/chopmark-fix5c` (the build the audit attacked), each file alone,
under the lock, `CHOPMARK_TEST_MYSQL_CONCURRENCY=1`, through `conformance/run.mjs` with the file's full
name. Final logs: `engines/T10/fix5c-a2.log` (round6-audit, 91 s) and `engines/T10/fix5c-b2.log`
(round6-audit-rows, 119 s).

```
round6-audit.test.ts       # summary: tests 6, pass 1, fail 5, skipped 0, todo 0, cancelled 0; 1 throwaway directories made
round6-audit-rows.test.ts  # summary: tests 13, pass 2, fail 11, skipped 0, todo 0, cancelled 0; 1 throwaway directories made
Cleanup check (both): no throwaway MySQL server, directory or process of this run left behind.
```

The bound's terms as measured: one row of `wx` from a plain client with its ROLLBACK 1,005 ms (1,072 in
the first run); the ROLLBACK alone of three rows 1 to 2 ms, so a preview that gives way after several
rows costs no more than its current row; a quiet approval on `kb` 315 ms (676); the approval bound so
4.3 s (4.7 s), against the whole operation's limit of 12 s.

Red, for the reason each case's comment names (16):
- MY-R6-K1-01: all six approvals answered 409 (busy) after 2.27 to 2.31 s, the changes pending; every
  one came while a preview was writing `wx`; the agent's 15 answers were 12 busy refusals and 3 at the
  time limit (in the first run five of six were busy and the sixth applied, as it came just as a preview
  reached its limit).
- MY-R6-K1-02: the approval answered 409 after 2.3 s; the slow preview ran on to its limit and was
  answered 9.95 s after the approval, with the time limit's sentence, not one that names an approval.
- MY-R6-K1-03: both approvals (`kb`, `kc`) answered 409 after 2.3 s.
- MY-R6-K5-01: the proposal's refusal and the approval's 409 say "is being previewed or applied now, by
  this Chopmark process or another one of this installation", allow for no other session and do not say
  the lock is held (root held `chopmark_turn_...`, read from `performance_schema`); once root let go the
  approval applied (302 ms).
- MY-R6-N6-01: "closed the connection and ended its session (KILL CONNECTION)" while the preview's
  thread was still listed.
- MY-R6-K2-01, -03, -07 (committed) and -02, -04 (never delivered): "unknown" for good, each with "the
  change sets every value to what it already was" in the status and on the page.
- MY-R6-K3-01: on `kp` (`(v)`) the update of `first` was taken, describe says `first` is changeable, and
  the writer may UPDATE `first` and `n`. MY-R6-K3-02: on `kq` (``(`n`)``) `first` taken and `n` refused
  ("computed into an index"), the writer's UPDATE grant is `first` alone; on `kr` (`('n')`) `first`
  taken and granted.
- MY-R6-K4-01 (time limit), -03 (deadlock), -04 (lost): "... no marker row for this change ... Nothing
  was written.", with no word of the seal, beside root's unsealed row; MY-R6-K4-02 (lock wait): "it holds
  no marker row for this change, so this attempt committed nothing", no word of the seal. Each page says
  "no marker row" too.

Green on fix5c, and why (3, plus one table inside a red case):
- MY-R6-K1-04: fix5c already keeps H4 (the busy refusal after 2.02 s, the slow preview still writing
  `wx`); it guards the K1 build against letting a waiting proposal end the preview.
- MY-R6-K2-05 and -06: guards. With an ordinary column that changes, fix5c's comparison of that column
  decides; an inserted row decides by being there or not. A K2 build that compares a named DEFAULT or ON
  UPDATE cell as given, not as MySQL stored it, turns them red.
- In MY-R6-K3-02, `ks` (`(v`, a leading bracket only) behaves as the twin on fix5c: its part does not
  end with `)`, so fix5c reads it as a column. It is the control; `kq` and `kr` make the case red.

Earlier tries, for the record: the first run of round6-audit-rows (`engines/T10/fix5c-b1.log`) had
MY-R6-K4-03 "not built: the approval was answered before recovery read the marker row": root kept the
mark's record (FOR UPDATE) until recovery's read of the marker row was held, but recovery reads the mark
FOR SHARE first, waited on it, and left the change unknown. Root now commits as soon as it has the
record (A-R12-14). The first run of round6-audit (`engines/T10/fix5c-a1.log`) gave the same verdicts; the
approval's answer was then read as the whole page's text, and is now read from its alert section, where
a 409 says why.

## Thirteenth round (0.4.0 hardening: `P1-rulings-postgres-0.4.0.md`, P1-1 to P1-3; written by T11 before the build)

Input: rulings P1-1 (a panic in any tool call is an error for that call, on Postgres too), P1-2 (the
Postgres client refuses to reuse a connection after a dropped call) and P1-3 (the words about where the
passwords are kept become true). Most of the round is Postgres's or the core's, so most of its cases
are unit tests or Postgres files; they are listed here too, so that the round reads in one place.
Assumptions: ASSUMPTIONS.md, "Thirteenth round" (A-R13-1 to A-R13-6). What the builder builds to (the
paragraph, the list's format, seam S1): `engines/T11/RULINGS-T11.md`. Evidence: `engines/T11/`.

| Case | File | What it proves | Ruling |
|---|---|---|---|
| MY-P13-01 | mysql/init-closing | A first init on MySQL ends with a blank line and the paragraph of `helpers/separate-user.ts`, once, right after Next; the limits section stays before Next | P1-3 |
| MY-P13-02 | mysql/init-closing | init --replace on MySQL ends with the same paragraph | P1-3 |
| MY-P13-03 | mysql/init-closing | Without --client, into another data directory: the same paragraph, which names no path | P1-3 |
| PG-P13-01 to -04 | init-closing (Postgres) | The same on Postgres: a first init with the client file, init --replace, init without --client into another directory, and an init whose only table takes no change | P1-3 |
| PROOF-P13-00 to -07 | proof-paragraphs (Postgres folder; no database) | The paragraph's own rules (at most four lines of 80 columns; the limit, the fix, the guide); the list `tests/fixtures/proof-expected-0.4.0.json` holds it exactly; `prove-refactor.mjs --from` passes the exact paragraph and fails on a changed word, on a missing paragraph (in every item, or in one), on the paragraph in another place, and on another change in the same item | P1-3 |
| unit `mcp::tests::p1_1_*` (7) | src/mcp.rs | With the engine taken for Postgres's: a panic in describe, read, propose, status (a small record, and a large one read off the runtime's threads) and propose_undo is that call's internal error, with no word of the panic, in both protocol eras; pings and status calls made at the same time and after are answered as usual | P1-1 |
| unit `pg::tests::p1_2_*` (4) | src/engine/postgres/pg.rs | After a call dropped in the middle of its reply, one dropped before any reply (an extended query) and a COMMIT dropped before ReadyForQuery: the next call fails as a lost conversation that says why, COMMIT is unknown, nothing more is sent and the socket is closed; a normal sequence sends exactly the bytes of the protocol written out by hand | P1-2 |
| unit `separate_user_tests::p1_3_*` (4) | src/separate_user_tests.rs | No sentence of README.md or docs/ says the agent never sees the configuration's secrets without saying when; NOTES.md's item on the lock secret says both cases; the guide `docs/SEPARATE-USER.md` is there with what the ruling lists, and README.md and DESIGN.md link to it; the check itself catches the four sentences of 19 December | P1-3 |

### Runs (thirteenth round)

19 December 2026, before the build, on the tree at `d9d854a` with these tests.

Unit tests (`cargo test p1_`): 10 fail, 5 pass (`engines/T11/unit-red-1.log`). Red, and why: describe,
read, propose, propose_undo and the 2026 era (the call's task ends in the panic, "a scripted fault in
..."); both status cases (seam S1 is missing). With the seam put in for a check and taken out again, the
status cases end in the panic "a scripted fault in the store" (`unit-red-seam.log`); with the seam and
with the engine condition in `call_tool` dropped, all twelve MCP tests pass (`unit-green-with-fix.log`).
The three docs tests: four sentences flagged, NOTES.md's item lacks the same-user case, no guide. Green,
and why: the four P1-2 tests, because the in-flight mark is already in `d9d854a` (engines refactor,
audit R1-3). With the mark's check taken out for a check, the three dropped-call tests fail ("the next
call waited for a reply"); with one more Sync per command, the byte test fails
(`unit-p1-2-mutant-*.log`). The claim check's own test is green.

Conformance, under the lock, each file alone: `init-closing.test.ts` on `chopmark-fix6-default`, 3 of 3
fail (no paragraph); `mysql/init-closing.test.ts` on `chopmark-fix6`, 2 of 2 fail (no paragraph);
`proof-paragraphs.test.ts`, 4 of 8 fail (P13-01: no list; P13-02: the exact paragraph is "different";
P13-04: a build without the paragraph passes; P13-05: the failure does not name P1-3) and 4 pass as
guards. With a prototype of the tool's change and the list in place for a check, then taken out, 8 of 8
pass (`pg-proof-paragraphs-prototype.log`).

A test fix in round5-propose-cost.test.ts (MY-R5-F3-09, A-R13-7; the coordinator's ruling of 19
December). The last block of F3-09 sent four describe calls over the 1,017-column table at once while
the probes ran; with the read probe that was five calls for serve's four permits, and one describe was
refused ("already doing 4 things") about one run in four, on chopmark-fix6 and chopmark-fix7 alike
(`engines/B8/`). The refusal is right. The block now sends three describe calls, the permits less the
read probe, so the four permits are full and every describe must answer with the tables within 2 s, the
probes within 2 s, as before. Runs: the file alone, ten times, on `engines/B3/bin/chopmark-fix7`,
`CHOPMARK_TEST_MYSQL_CONCURRENCY=1`, under the lock (`engines/T11/propose-cost-1.log` to `-10.log`).

### Fix round after the audit (Addendum 2 of the P1 rulings, B1 to B10; written by T11 before the build)

Input: `P1-audit.md` (P1A-1 to P1A-15) and Addendum 2. Assumptions: A-R13-8 to A-R13-13. What the
builder builds to: `engines/T11/RULINGS-T11.md`, "Fix round".

| Case | File | What it proves | Ruling |
|---|---|---|---|
| MY-P13-01 to -03, PG-P13-01 to -04 | init-closing (both) | Changed, not weakened: init now ends with the paragraph whose last sentence is the ruled one ("Running Chopmark as a separate user stops that; the guide has the steps and their limits:"), fitted to four lines | B1 |
| unit `separate_user_tests::b1_*` (5), `b8_*`, `b3_*` (2), `b4_*` | src/separate_user_tests.rs | The guide: serve as a launchd daemon (`UserName`) or a systemd unit (`User=`), no shell of the separate user left open; the setup in a plain terminal (tmux and screen named, and why) with `/usr/bin/sudo` (and why); a macOS role account with no password; the new items it does not protect against; "another machine is the real boundary" once, before step 1; sudo's two defaults and `sudo -k`; a new passphrase, the statement that ends the roles' sessions on Postgres, who can run it, and MySQL's `--replace` ending them; "only guess" with its condition; no doc says other calls are not affected, and NOTES says when to restart serve | B1, B3, B4, B8 |
| unit `separate_user_tests::b6_*` and the CHANGELOG in the claim check | src/separate_user_tests.rs | The claim check reads the CHANGELOG and every string of the program (outside its tests) | B6 |
| unit `mcp::tests::b4_*`, `e6_*`, `p1_1_*` (changed) | src/mcp.rs | The reply to a call that stopped on a panic, with the engine taken for Postgres's and for MySQL's: names the call, says it stopped on an internal error in Chopmark, that the detail is in serve's log, and status; never that other calls are not affected | B4 |
| unit `mysql::read::tests::b4_*` | src/engine/mysql/read.rs | MySQL's own reply for a read that panicked claims the same and no more | B4 |
| unit `mcp::tests::b6_*` | src/mcp.rs | The words at connect begin with the ruled sentences, on both engines, in initialize and server/discover, and hold neither old sentence | B6 |
| decide-forms (changed) | decide-forms (Postgres) | The instructions begin with the ruled sentences | B6 |
| unit `setup::tests::b5_*` | src/setup.rs | A call that stopped on a panic shows on the Agent page as "Failed · an internal error in Chopmark", not "Refused"; a refusal stays "Refused" | B5 |
| unit `panic_hook_tests::b7_*` (2) | src/panic_hook_tests.rs (declared by the builder with the seam) | Serve's panic hook writes one line, without control characters and with at most 500 characters of the message, and does not hand the panic on to the hook it replaced; serve sets it | B7 |
| unit `pg::tests::p1_2_*` (changed) | src/engine/postgres/pg.rs | COMMIT on a connection out of step is Unknown, and only Unknown | B9 |
| PROOF-P13-00 to -07 (moved), PROOF-B6-01 to -06, PROOF-B2-01, RUNNER-B10-01 to -03 | tools/prove-refactor.test.ts (outside the suite) | The proof's own tests, moved with their checks; the second named entry (the words at connect: passes exact, fails on a changed word, the old words, two of three items, another change); the leave-out list names only suite files and not the proof's tests; the runner refuses the leave-out list without the proof's capture variable, on postgres and mongodb, and says why | B2, B6, B10 |

### Runs (fix round, before the build)

19 December 2026, on the tree with the builder's round and these tests; binaries `chopmark-fix7` and
`chopmark-fix7-default`. Logs in `engines/T11/fix-*`.

Unit tests, whole suite (`fix-unit-full.log`): 19 fail, each for its ruling. B6: the instructions still
begin "You cannot write to the database". B4: the reply says "Other calls are not affected" (the B4
test, the E6 test and six P1-1 tests, which now check the reply's words too). B1, B3, B4 docs, B8: nine
guide and docs tests (no `UserName`, no `/usr/bin/sudo`, no `-roleAccount`, no "real boundary", no
terminal item, no new passphrase, "only guess" without its condition, the CHANGELOG's "other calls are
not disturbed", one sudo default). B5: the failed call shows "Refused". Green, because the code holds:
the P1-2 tests with B9's Unknown only, the claim check over the program's strings and the CHANGELOG,
and the P1-3 docs tests. With the mysql feature (`fix-unit-mysql-read.log`): MySQL's read reply says
"Other reads are not affected". B7's module, declared for a check: it does not compile, since
`serve::panic_hook` is missing (`fix-unit-b7-declared.log`); with a prototype of the seam, put in and
taken out again, both B7 tests pass (`fix-unit-b7-prototype.log`).

Conformance, under the lock, each file alone: `init-closing.test.ts` 3 of 3 fail, `mysql/init-closing`
2 of 2 fail (the old last sentence), `decide-forms.test.ts` 1 of 11 fails (the old instructions).
`node --test tools/prove-refactor.test.ts`: 6 of 18 fail (B6-02: REF-4 is "different"; B6-04: the old
words pass; B6-05: the failure does not name B6; B2-01: AFTER_BASELINE still names
proof-paragraphs.test.ts; B10-01 and -02: the leave-out list is taken without the capture variable);
the moved P13 tests, B6-01, -03, -06 and B10-03 pass.

Addendum 3 (C1 to C3), before the build (`engines/T11/c-*`): `mcp::tests::c1_*` (new) and the B0 words
test (`refactor_proof_tests::ref8_postgres_words_are_b0s_exact_text`, now pinning C1's one change) fail:
propose still says "on a page you cannot use". The B4 tests (the MCP reply on both engines, MySQL's
read reply) now require the exact C2 reply and fail on the old one. PROOF-C1-01 to -04 (tools/
prove-refactor.test.ts): -02 and -03 fail (the tool has no "sentences" yet), -01 and -04 pass.
`panic_hook_tests::c3_*` (in the undeclared module): with a prototype that drops control characters
only, it fails on U+202E; with `page::unseen_characters` as well, it passes. Unit suite: 21 fail.

Addendum 5 (E1 to E4, docs only), before the change: `separate_user_tests::e1_*` to `e4_*` fail on the
guide as it is (commands under sudo by their names, curl without `-q`, no opening notice, the old MySQL
sentence, the log "readable by you"); the other fourteen docs tests pass (`engines/T11/e-unit-separate-user.log`).

## Fourteenth round (0.4.0, the second Postgres round: `P2-rulings-postgres-0.4.0.md`, P2-1 to P2-4; written by T12 before the build)

Input: rulings P2-1 (the value limit and the page's cost on Postgres), P2-2 (the sealed marker row),
P2-3 (`init --replace` ends the two roles' sessions) and P2-4 (P1A-17, P1A-18, P1A-22). Most of the round
is Postgres's or the core's; its cases are listed here so that the rounds read in one place.
Assumptions: ASSUMPTIONS.md, "Fourteenth round" (A-R14-1 to A-R14-12). What the builder builds to (the
words, the column, the record's field, the truth table, the statements, the seams, the proof's new
kinds): `engines/T12/RULINGS-T12.md`. Measurements and logs: `engines/T12/ev/`, `engines/T12/*.log`.

| Case | File | What it proves | Ruling |
|---|---|---|---|
| PG-P21-01, -02 | value-limit (Postgres) | 20,001 values (an update; inserted values) are refused within 2 s with MySQL's sentence (now one shared sentence), before any statement on the table | P2-1 |
| PG-P21-03 | value-limit | Exactly 20,000 values are taken | P2-1 |
| PG-P21-04 to -06 | value-limit | At the limit on the 1,600-column table: four proposals, four status calls, four page loads at once; the review page's health, a ping, a status call and a read each answered within 2 s | P2-1 |
| PG-P21-07 | value-limit | 200,000 names in one operation (set, insert, key) refused within 2 s for the value limit, before any name is looked up | P2-1 |
| PG-P21-08 | value-limit | The largest change the byte budgets take (rows of every column), four at once: refused within 2 s each, others within 2 s, serve grows less than 256 MiB | P2-1 |
| PG-P21-09 | value-limit | Proof (b): 200 rows setting one column each: proposals, status calls, page loads, four at once each; others within 2 s; serve under 1.5 GiB | P2-1 |
| PG-P21-10 | value-limit | Four rounds of four page loads at the limit: serve ends within 128 MiB of the first round, never over 1.5 GiB | P2-1 |
| PG-P22-01 | sealed-marker | A new installation: init adds `mac` right after making the table; the first row's seal is the HMAC of "chopmark marker\n" + id + "\n" + digest under lockSecret, sent as `$4`, not in the statement's text; the attempt says `"markerSealed": true` first; no sentence about a missing seal | P2-2 |
| PG-P22-02 | sealed-marker | Sealed and right, the reply to COMMIT lost: recovery says applied, 0.3.0's words | P2-2 |
| PG-P22-03, -04 | sealed-marker | A sealed attempt, and its row with the seal taken away or wrong (another secret's, another change's, 64 other digits) before recovery reads it: unknown, the ruled sentence; never applied, never "not applied", never "Nothing was written" | P2-2 |
| PG-P22-05 | sealed-marker | A sealed attempt, and a row with another digest: unknown | P2-2 |
| PG-P22-06 | sealed-marker | A sealed row and a record with no attempt (a copy of the records): unknown | P2-2 (R3-2, R3-3) |
| PG-P22-07 | sealed-marker | A row Chopmark did not seal, written with the writer's password before the approval (no seal, 64 wrong digits, another digest): not applied, "this attempt wrote nothing", the row unchanged and left as it is, the page not saying "Nothing was written" | P2-2 |
| PG-P22-08 | sealed-marker | The check accepts exactly two shapes: `mac` of another type, with a default, or named otherwise is refused at serve start with what differs | P2-2 |
| PG-P22-09 | sealed-marker | The column removed after a sealed attempt exists: unknown, also after a restart; serve starts on the old shape and says the sentence once, and the Database page; init --replace adds the column back, changes nothing else, and the change stays unknown | P2-2 |
| PG-P22-U1 to -U4 | seal-upgrade | Release 0.3.0's install (needs `~/.cache/chopmark-test/chopmark-0.3.0`, or CHOPMARK_TEST_RELEASE_030): served before `--replace` (the sentence, the released rule for a lost reply, an unsealed attempt); `--replace` adds the column and nothing else (columns, constraints, indexes, grants, owner, rows, chopmark.installation); after it, a new row is sealed; a 0.3.0 change still unknown across `--replace` is settled by the released rule | P2-2 |
| marker-first, first case (changed) | marker-first | A sealed row beside a record with no attempt (a copy) ends unknown, still before the checks that would end it stale (was: applied, "marker from an earlier attempt") | P2-2 |
| PG-P23-01 | replace-sessions | An operator granted pg_signal_backend: the reader's and writer's sessions opened with the old passwords are gone after `--replace`, none left, "✓ Ended 2 sessions ..." | P2-3 |
| PG-P23-02 | replace-sessions | No such session: no added line, the check marks as before, one new statement (the count, the two roles as parameters), nothing ended | P2-3 |
| PG-P23-03 | replace-sessions | The default operator (CREATEROLE, not a superuser), three sessions open: init says 3, each role's count, that it may not end them, the statement and who can run it; never "no longer"; the sessions indeed still answer | P2-3 |
| unit `seal_tests::p2_2_*` (14, one under the mysql feature) | src/engine/postgres/seal_tests.rs (declared by the builder) | The shared seal (a Node-computed vector); the two shapes and every third one refused; serve's sentence; the attempt's field and 0.3.0's bytes; the truth table, every row, with the exact sentences and the words that must not appear | P2-2 |
| unit `p2_docs_tests::*` (5) | src/p2_docs_tests.rs | The CHANGELOG says Postgres now refuses more than 20,000 values (outside its MySQL part), names the seal and `init --replace`; NOTES states the released rule's limit and that `--replace` ends the sessions; the guide's manual step becomes a check | P2-1, P2-2, P2-3 |
| unit `log_line_tests::p1a_17_*` (3) | src/log_line_tests.rs (declared by the builder) | A child process with its standard error closed: serve's hook, `log_line` and a panicking MCP call write without panicking, and the process ends its test (no SIGABRT); serve, the MCP layer and MySQL's read write their lines with `log_line` | P2-4 (P1A-17) |
| unit `mysql::read::tests::p1a_18_*` | src/engine/mysql/read.rs (seam S2) | A panic in MySQL's read (the real engine, before it connects) is recorded as InternalError ("Failed" on the Agent page), with C2's reply | P2-4 (P1A-18) |
| unit `panic_hook_tests::p1a_22_*`; `pg` `never_used_again` (changed) | src/panic_hook_tests.rs, src/engine/postgres/pg.rs | The hook's line names the thread, filtered; COMMIT after a dropped call is Unknown only | P2-4 (P1A-22) |
| PROOF-P2-01 to -13 | tools/prove-refactor.test.ts (outside the suite) | The entries of P2-2 and P2-3 (init's statement and count, serve's sentence, the statements, the records, the changed file, the files after the baseline): required, a wrong word fails, anything unnamed fails | P2-2, P2-3 |

### Runs (fourteenth round, before the build)

19 December 2026, on the tree at `25925b0` with these tests, against `engines/B3/bin/chopmark-fix8-default`
(and `chopmark-fix8` for the mysql feature), under the lock, each file alone (`engines/T12/run-conformance.sh`).

```
value-limit.test.ts       # tests 10, pass 6, fail 4
sealed-marker.test.ts     # tests 9, pass 0, fail 9
seal-upgrade.test.ts      # tests 4, pass 0, fail 4
replace-sessions.test.ts  # tests 3, pass 0, fail 3
marker-first.test.ts      # tests 3, pass 2, fail 1
```

Red, for the reason each case names (21):
- PG-P21-01, -02: 20,001 values taken. PG-P21-07: "Operation 1: public.u has no column "c0"." after looking
  the first name up. PG-P21-08: taken after 8.1 to 12.6 s each; serve 389 to 975 MiB.
- PG-P22-01: no `ALTER TABLE ... ADD COLUMN` after the CREATE TABLE. PG-P22-02: recovery says applied, as it
  must, but the attempt does not say it was sealed. PG-P22-03: "applied" beside a row without a seal. -04,
  -08, -09: no `mac` column. -05: 0.3.0's "holds a different digest for this change id." -06: "applied",
  "marker from an earlier attempt". -07: "Applied by an earlier attempt ... Nothing was written now." with
  the row unchanged: the false "applied" the seal stops.
- PG-P22-U1: no sentence at start. -U2: no statement adds the column. -U3, -U4: no column.
- PG-P23-01: the writer's session opened with the old password still answers. -02: no line is added (as
  it must), but no count is sent. -03: no words about open sessions.
- marker-first, first case: "applied", "Applied by an earlier attempt ...".

Green, and why: PG-P21-03 to -06, -09, -10 (on fix8 the limit's own cost is small: 0.9 to 1.2 s for 20,000
values, probes at most 53 ms, serve at most 808 MiB, and serve gives memory back between rounds: 300,
282, 272, 275 MiB); marker-first's second and third cases (unchanged).

Unit (`engines/T12/unit-default-red2.log`, `unit-mysql-red.log`, `unit-declared-red.log`): `p2_docs_tests` 5 of
5 red (no such sentences yet; the P2-1 test reads only the CHANGELOG outside its MySQL part, where the
MySQL limit is already said); `p1a_22` red (the line has no thread name); the four dropped-call tests
with `never_used_again` requiring Unknown green (the in-flight mark gives Unknown already);
`p1a_18` red ("the ring records the read that panicked as Nothing"). `seal_tests.rs` and
`log_line_tests.rs`, declared for a check and taken out again: they do not compile, and every error
names a missing seam (`engine::marker_seal`, `marker::has_seal_column`, `marker::UNSEALED`,
`apply::{judge_marker, Judged, MarkerRow}`, `Attempt::marker_sealed`, `util::log_line`).

The proof's own tests (`node --test tools/prove-refactor.test.ts`, `engines/T12/proof-tool-red.log`): 35,
28 pass, 7 fail: PROOF-P2-02, -06, -07, -09, -10, -12, -13 (the tool reads no `statements`, `records` or
`changedFiles` yet, and AFTER_BASELINE does not name the four new files). PROOF-P2-01, -03 to -05 pass
(the existing kinds cover the init and serve items); -08 and -11 pass as guards. PROOF-P13-01 and
PROOF-B6-01 changed to look for their own ruling's entry among the others.

### Addendum 1 of the P2 rulings (A1 to A5; written by T12 before the build)

What the builder builds to: `engines/T12/RULINGS-T12.md`, "Addendum 1". Assumptions A-R14-13 to -18.

| Case | File | What it proves | Ruling |
|---|---|---|---|
| PG-PA1-01 (new) | seal-upgrade | An installation the build served without `init --replace` can still be served by 0.3.0, which reads its records and applies a change | A1 |
| PG-PA1-02 (new) | seal-upgrade | After `init --replace` under the build, 0.3.0 refuses the database with the measured words (exit 1, standard error only); the column stays | A1 |
| PG-P22-U1 (changed) | seal-upgrade | Also: on 0.3.0's table, never sealed, a row written for a pending change is never proof (unknown, UNSEALED_NO_ATTEMPT, nothing written), and serve does not mark the configuration sealed | A2, A3 |
| PG-P22-U2 (changed) | seal-upgrade | Also: after `--replace` the configuration says `"markerSealed": true` | A3 |
| PG-P22-01 (changed) | sealed-marker | Also: a new installation's configuration says `"markerSealed": true`, last | A3 |
| PG-P22-03, -04, -09 (changed) | sealed-marker | The row's words are "does not carry Chopmark's seal" (true also where a seal was taken away) | A3 |
| PG-P22-07 (changed) | sealed-marker | A row written before the approval for a change with no attempt (no seal, wrong digits, a seal copied from another change, another digest): unknown with UNSEALED_NO_ATTEMPT or DIFFERENT_NO_ATTEMPT, from the apply and after two recovery rounds; nothing written; the row left as it is; the page not saying "Nothing was written" (was: not applied) | A2, A5 |
| PG-P22-09 (changed) | sealed-marker | The column dropped from a sealed installation: LOST_ROW for a change with a row, from recovery and after a restart; serve says COLUMN_LOST once and the Database page; an approval applies nothing (APPLY_LOST); a row for a pending change makes it unknown (LOST_ROW); `--replace` puts the column back and changes nothing else; then the change is unknown with UNSEALED_WITH_ATTEMPT and a new row is sealed | A3 |
| PG-PA4-01 (new) | value-limit | Eight loads of the worst page (320 rows of the 1,600-column table) at once: all 200, in turns (the first answer before half the time of the last), serve up by at most 384 MiB and under 1.5 GiB; a light page and the health check within 2 s | A4 |
| unit `seal_tests::a2_*`, `a3_*` (4), `a5_*`; the others changed | src/engine/postgres/seal_tests.rs | The new truth table (one verdict for the apply and recovery, `SealState`), the configuration's field and a 0.3.0 configuration, the seal state, the three new sentences, the A5 states with their sentences | A2, A3, A5 |
| unit `p2_addendum_tests::a4_*` (3) | src/p2_addendum_tests.rs (declared by the builder) | The ruled numbers; eight heavy renders through the permit, at most two at once, all answered; the change page uses it | A4 |
| unit `p2_docs_tests::a1_*`, `a4_*`, `a5_*` | src/p2_docs_tests.rs | CHANGELOG ("Upgrading from 0.3.0") and NOTES on going back; NOTES states the page's numbers and the states unknown on Postgres | A1, A4, A5 |
| PROOF-PA1-01 to -05, PROOF-PA3-01 to -04 | tools/prove-refactor.test.ts | REF-9's named result (0.3.0's refusal) and the configuration's field: required, a wrong word fails, anything else fails | A1, A3 |

Runs on `chopmark-fix8-default`, under the lock, each file alone: sealed-marker 9 tests, 0 pass (all red:
fix8 has no column; -07 "applied", "Applied by an earlier attempt ..."; -09 the configuration not sealed);
seal-upgrade 6 tests, 1 pass (PG-PA1-01 green, as it must be: fix8 changes nothing 0.3.0 cannot read; -PA1-02
red: 0.3.0 starts, there is no column); value-limit 11 tests, 6 pass (PG-PA4-01 red: the eight answers came
together, 2,052 to 2,210 ms, and serve went from 428 to 1,048 MiB; the light page answered within 80 ms).
Unit: `p2_docs_tests` 8 of 8 red; the undeclared modules fail to compile only on the missing seams. The proof's
tests: 44, 30 pass, 14 fail; besides the seven named before, PROOF-PA1-02, -03, PROOF-PA3-02, -03, and
PROOF-P13-02, PROOF-B6-02, PROOF-P2-03 (which now also take REF-9's new result) fail until the tool reads
`downgrade` and `configs`.

### Addendum 3 of the P2 rulings (D-1 to D-5, C1; written by T12 after the build `chopmark-fix9`)

- D-1: SEALED_NO_ATTEMPT now says "(another copy of Chopmark, or this one before its records were restored
  from a copy, may have written it)" in seal_tests, sealed-marker, marker-first and once; the guards stand.
- D-2: once.test.ts's third test expects the copy "unknown" with that sentence, the row written once; in the
  proof's `changedFiles`; doc test `p2_docs_tests::d2_*` for the CHANGELOG's sentence.
- D-3: old-record.test.ts's third test: release 0.2 makes its own installation and record (database
  `earlier`); this build reads it after `init --replace`, approves and applies it; in `changedFiles`.
- D-4: the proof's count of sessions names the init whose COMMIT never returned (PROOF-PD4-01).
- D-5: the seal named by its place, and the port rule (PROOF-PD5-01, -02, on the normaliser's functions).
- C1: PG-P23-01 requires the one-argument `pg_terminate_backend`.

Runs on `chopmark-fix9-default`, each file alone, under the lock: old-record 3 of 3 pass; once 2 of 3,
sealed-marker 8 of 9, marker-first 2 of 3 (each red only on the old sentence, D-1); replace-sessions 2 of 3
(red: `pg_terminate_backend(a.pid, 5000)`, C1). Unit: `seal_tests` 21 of 22 (a2 red on the old sentence),
`p2_docs_tests::d2_*` red. Proof tool tests: 47, 42 pass; PROOF-P2-06, -12, PD4-01 red (slowcommit's count),
PD5-01 red (`withSealNamed` still needs the secrets), PD5-02 red ("a54321b" rewritten). Postgres here: 16.15
(the suite's), 17.12, 18.7; no 13 or 14.

### Addendum 4 of the P2 rulings (E1 to E8, after the audit; written by T12 before the build)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| `witness_tests::e1_*` (8) | src/engine/postgres/witness_tests.rs (the builder declares it) | `tx_status` reads `pg_xact_status`'s answer as four kinds; `verdict` gives applied only with a committed transaction and the right row; not applied ("The database rolled this attempt back") when every attempt rolled back and no row; settling while in progress; cannot decide for the rest, with the sentence; the marker rules when the status is not available; several attempts; B1 and A2 kept | E1 |
| PG-E1-01 to -09 | conformance/test/two-witnesses.test.ts | the table live: applied, and recovery asks `pg_xact_status` with the attempt's id; not applied after a COMMIT dropped before the server; the audit's live case (seal read from the server's log, row inserted by the writer role): cannot decide, never applied; a forged row; a removed row; a row without the right seal; a transaction in progress (settling, then decided); a status the server refuses (the marker rules); no COMMIT when the attempt cannot be saved | E1, E2 |
| PG-E4-01 | conformance/test/two-witnesses.test.ts | init --replace stops after its COMMIT with the column lost before: `markerLostAt` on record, and no "Nothing was written"; the column lost, committed, no row: unknown (B1) | E4, F1 |
| PG-P22-09 (changed), `witness_tests::e1_not_applied_*`, `e1_the_seal_lost_*` | sealed-marker.test.ts, witness_tests.rs | rolled back and no row: "not applied" in every seal state, also with the column lost or put back; B1's unknown only for committed or not available | F1 (Addendum 5) |
| PG-P22-03 to -09 (changed) | conformance/test/sealed-marker.test.ts | committed cases take E1's sentences; every unknown says "Chopmark cannot decide this from the database", the agent's next step is the cannot-decide one, and the page says none of the lost-reply words ("sent the commit" only where one was sent) | E1, E2 |
| PG-PA4-02 | conformance/test/value-limit.test.ts | eight loads of the Inbox, then of History, with the worst change the one they draw: turns, at most 384 MiB more, a light page within 2 s | E5 |
| PROOF-E1-01 to -03, PROOF-E6-01 to -04 | tools/prove-refactor.test.ts | the status query in recovery rounds and the rolled-back words; `changedFiles` names its cases and parts, and anything else in those files still fails; `configs` names the field and its value | E1, E6 |
| `p2_docs_tests::e1_*`, `e3_*`, `e7_*` | src/p2_docs_tests.rs | NOTES and DESIGN: the seal is a secret in logs, the settings named, what the two witnesses do and do not protect, the limit; no two-argument `pg_terminate_backend`; the upgrade section names new passwords, a new agent token, and what to update | E1, E3, E7 |
| `p2_e8_tests::p2a_9_*` (2) | src/p2_e8_tests.rs | a time with a non-ASCII character does not panic; one change's panic in recovery does not end the round (FakeEngine seams `recover_panics_for`, `recover_applies`) | E8 (P2A-9) |
| PG-P22-07 (added check), PG-PA1-01 (added check) | sealed-marker, seal-upgrade | the Database page says "when last checked" with the time | E8 (P2A-10) |
| PG-P23-02 (extended) | replace-sessions.test.ts | three more `--replace` runs with no session open: no session reported | E8 (P2A-11) |
| `seal_tests` (sentences) | src/engine/postgres/seal_tests.rs | "does not carry the seal this installation makes now" | E8 (P2A-12) |

Runs on `chopmark-fix9-default`, each file alone, under the lock: two-witnesses 10 tests, 2 pass (PG-E1-08 and
-09 green, as they must be on fix9; the rest red: no `pg_xact_status` asked, 0.3.0's "Nothing was written",
the audit's live case "applied", a committed attempt's removed row "not applied", an open transaction
"applied", `markerLostAt` not on record after the interrupted init); sealed-marker 9, 3 pass (the six red on
the E1 sentences, D-1 and the cannot-decide words); seal-upgrade 6, 5 pass (U1 red on P2A-12's words; P2A-10
is checked last); replace-sessions 3, 2 pass (C1 still red); value-limit 12, 11 pass (PG-PA4-02 red: the
Inbox's eight answers came together at 1,784 to 1,872 ms and serve went from 512 to 1,670 MiB). Unit:
`p2_docs_tests` E1, E3, E7 red; `p2_e8_tests` both red (a slice inside '€'; the other change left unknown);
`seal_tests` 3 red on P2A-12 and D-1; `witness_tests`, declared for a check, fails to compile only on
`TxStatus`, `tx_status`, `verdict` and `Judged::Settling`. Proof tool tests: 54, 34 pass; the 20 red fail
first because the tool does not know the kind "after-in-rounds" (PD5-01 and -02 as before).

### Addendum 6 of the P2 rulings (G1 to G5, after the re-check on fix10; written by T12 before the build)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| `witness_tests` (14) | src/engine/postgres/witness_tests.rs | an error is CouldNotAsk (no verdict), 22023 is Future (cannot decide), only NULL is NotAvailable; `own_row` compares xmin with the xid8's low 32 bits; applied needs committed (or NotAvailable), the attempt's own row and the right seal; a row of another transaction is cannot decide; every status, state and row walked: never applied on the seal alone | G1, G2, G3 |
| PG-E1-01 (added check), PG-E1-06, PG-E1-08 (changed) | two-witnesses.test.ts | the read takes xmin; an UPDATE makes the row another transaction's; an id not given out yet is cannot decide | G1, G2 |
| PG-G1-01 | two-witnesses.test.ts | the status statement refused (EXECUTE revoked): never applied, still settling with "could not ask", nothing saved; decided once it can ask | G1 |
| PG-G1-02 | two-witnesses.test.ts | the audit's live case: the writer cancels the status question for 20 s beside a replayed seal: never applied | G1 (P2A-17) |
| PG-G2-01 | two-witnesses.test.ts | the audit's crash case: the attempt's id in the future after a crash, given out again and committed, a row with the logged seal by the writer: cannot decide, naming the writer's transaction | G2 (P2A-18) |
| PG-P22-03 to -05, -09 (changed) | sealed-marker.test.ts | UPDATEd rows are another transaction's; the row after the column came back is still the attempt's own | G2 |
| G5 checks | sealed-marker.test.ts | where nothing was written the timeline never says "began writing it"; the apply's case says "Chopmark began the attempt" | G5 |
| `p2_docs_tests::g4_*`, `e1_*` (changed) | src/p2_docs_tests.rs | NOTES states what remains and how xmin reads (frozen, dump and restore, 13 to 18); Addendum 4's limit is gone | G3, G4 |

Runs on `chopmark-fix10-default`, each file alone, under the lock: two-witnesses 13 tests, 7 pass (red:
PG-E1-01 no xmin read, -06 the old sentence, -08 "applied", PG-G1-01 "applied" while it could not ask,
PG-G1-02 "applied" during the cancels, PG-G2-01 "applied" after the crash); sealed-marker 9, 3 pass (-03 to
-05 the old sentence, -06, -07, -09 "began writing it"). Unit: with witness_tests set aside and seal_tests
without `xmin` (for a check), p2_docs E1 (Addendum 4's limit still in NOTES) and G4 red, the rest green;
witness_tests and seal_tests fail to compile only on the missing `xmin`, `own_row`,
`tx_status_after_error`, `TxStatus::Future`, `TxStatus::CouldNotAsk` and `Judged::CouldNotAsk`. Proof tool
tests: 54, 53 pass (PROOF-E1-02: the tool fails REF-1 without naming P2-E1).

### Addendum 9 of the P2 rulings (the memory bound of the page test; written by T14 on fix13)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| PG-PA4-01, PG-PA4-02 (changed) | conformance/test/value-limit.test.ts | eight loads grow serve by at most two heavy renders and a quarter: 709 MiB, from one render measured at 315 MiB (A-R14-27); the message says how far the bound was passed; PG-PA4-02 also under 1.5 GiB; the turns check as before | Addendum 9 |

Runs on `chopmark-fix13-default`, PostgreSQL 16.15, under the lock: value-limit alone ten times, 9 pass;
the most growth seen was 320 MiB. The third run was red on PG-PA4-02's turns check, not on memory: the Inbox's eight answers came in four clean pairs, but the first pair only at 950 ms (last at
1,713 ms), so the first was not before half the last. The cause of that late first pair is not found: 12
rounds of a probe of the same start had the first pair at 248 to 376 ms; the machine's swap was 7.1 of 8 GB
in use. The full Postgres suite with this change: 595 tests, 593 pass, 1 skipped, 1 red (AUDIT-H3-01, a
head over hyper's buffer answered 200 or cut with EPIPE; not this change); value-limit green inside it.

The suite on PostgreSQL 17.12 and 18.7 (first runs there): 595 tests each; 592 pass on 17 (1 skipped),
593 on 18 (the A8 virtual-column case runs and passes). Red on both, every time, alone too: PG-P23-02 and
PG-E1-01, which expect the server log's `DETAIL:  parameters:`; 17 and later write `Parameters:`.

### Addendum 10 of the P2 rulings (J1 to J4, test hygiene after the first runs on 17 and 18; written by T14)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| `p2_docs_tests::a4_notes_states_the_numbers_of_the_pages_permit` (changed) | src/p2_docs_tests.rs | NOTES states one render's cost (315 MiB), eight loads in turns (625 MiB), that the turn bounds how many renders run at once and not what eight loads cost, the guards (turns, 709 MiB, 1.5 GiB), and no longer 384 MiB | J1 |
| PG-P23-02, PG-E1-01 (changed) | replace-sessions.test.ts, two-witnesses.test.ts | the log's detail line in either wording (`parameters:` on 16, `Parameters:` on 17 and later); every later assertion runs on every version | J2 |
| review-pages, "Rows inserted" and "Rows deleted" (changed) | review-pages.test.ts | autovacuum off for the table, and the table without an estimate checked before the case, so the facts never depend on when autovacuum analyses it (about 80 s after the start) | J3 |
| AUDIT-H3-01 (changed) | stdio-bridge-audit.test.ts | the bridge's own refusals as before; over HTTP, a head of 4 MiB is refused with 431 or a cut connection, never taken (a head of 420 to 500 KiB was taken about half the time) | J4 |
| AUDIT-H3-03 (new) | stdio-bridge-audit.test.ts | a scripted peer gives 408, 400 or 431 as soon as the head arrives and drops the connection (closed, or reset) while the bridge is still sending almost 4 MiB: the bridge gives the same true sentence with the status | J4 |

## Fifteenth round (0.4.0, the stdio bridge `chopmark mcp`: `S1-rulings-stdio-bridge.md`, S1-1 to S1-11; written by T13 before the build)

Input: rulings S1-1 to S1-11. The bridge is engine-blind, so its cases are Postgres files with one MySQL
twin; they are listed here so that the rounds read in one place. Assumptions: ASSUMPTIONS.md, "Fifteenth
round" (A-R15-1 to A-R15-12). What the builder builds to (the command line, the token and address rules,
every sentence, the request and what is passed on, the bounds, the seam for the unit tests, the help
lines): `engines/T13/RULINGS-T13.md`. Every file talks to `chopmark mcp` only over its standard input and
output, as a child process (`conformance/test/helpers/bridge.ts`), and compares with serve over HTTP.

| Case | File | What it proves | Ruling |
| --- | --- | --- | --- |
| STDIO-01 | stdio-bridge (Postgres) | A notification reaches serve (the Agent page hears from the agent) and nothing is written | S1-4 |
| STDIO-02 | stdio-bridge | initialize in 2025-06-18, 2025-11-25, 2024-11-05 and an unknown version, server/discover, ping in both eras: serve's bytes | S1-4 |
| STDIO-03 | stdio-bridge | tools/list in both eras: serve's bytes, the five tools and no other | S1-4 |
| STDIO-04 | stdio-bridge | describe, read, propose, status, propose_undo (2025), describe and status (2026, headers mirrored): serve's bytes; the two that make a change with ids and digests as placeholders | S1-4 |
| STDIO-05 | stdio-bridge | A refused read and propose, no such change, an unknown tool (a name that is not ASCII in 2026, through the base64 Mcp-Name), invalid JSON, a batch, a bad id, params not an object, an unknown method in both eras, an unsupported version, an answer sent as a request: serve's bytes | S1-4 |
| STDIO-06 | stdio-bridge | Standard output: protocol messages only, one per line; standard error filtered, no token; exit 0 at the end of input | S1-6 |
| TOKEN-01 to -04 | stdio-bridge-token | The bridge works with `./.chopmark` and `CHOPMARK_DIR` unreadable; named pipes there show it opens no `config.json` or `serve.lock`; on macOS a sandbox denies it the real data directory while both point there; lsof shows no file of Chopmark and no connection but to serve | S1-1 |
| TOKEN-05 | stdio-bridge-token | The token from the file (white space at both ends removed) and from the variable | S1-2 |
| TOKEN-06 | stdio-bridge-token | `--token`, `--agent-token`, a positional token, anything but `--url`: exit 2, the ruled words, the argument never repeated, nothing sent | S1-2 |
| TOKEN-07, -08 | stdio-bridge-token | No token, both variables, a file missing, unreadable, or with an escape character in its path: the bridge starts, answers each request with its sentence, writes nothing for a notification, sends nothing | S1-2, S1-6 |
| TOKEN-09 | stdio-bridge-token | A value that is not a token (a header in it, a space, 513 characters, two lines, an empty or a 5000-byte file) is never sent; 512 characters is sent | S1-2 |
| TOKEN-10 | stdio-bridge-token | The token is in no argument of the bridge, and it starts no process | S1-2 |
| TOKEN-11 | stdio-bridge-token | A wrong token: the token's sentence, never "not running" | S1-11 |
| ADDRESS-01 | stdio-bridge-address | 26 addresses that are not http on localhost, 127.0.0.1 or [::1] with the path /mcp: exit 1 before input, the ruled sentence with its reason, the address never repeated, no connection on 127.0.0.1 or ::1 | S1-3 |
| ADDRESS-02 | stdio-bridge-address | The three hosts (and LOCALHOST) reach serve; --url wins over CHOPMARK_MCP_URL | S1-3 |
| ADDRESS-03 | stdio-bridge-address | serve not running: the sentence with `chopmark serve --port <n>` (and `npx chopmark`); no process started, nothing on the port; once serve runs the same bridge is answered; stopped and started again, the same | S1-5 |
| ADDRESS-04 | stdio-bridge-address | Another HTTP server, a 401 or 503 that is not serve's, a peer that is not HTTP: the sentence for an answer that is not serve's, never "not running" or the token's | S1-11 |
| ADDRESS-05 | stdio-bridge-address | serve at its connection limit (64 idle connections): the busy sentence, then served | S1-11 |
| BOUNDS-01 | stdio-bridge-bounds | Exactly 4 MiB is sent whole; 4 MiB + 1 is refused for that request with its id, never sent; the bridge goes on; serve's own limit is the same | S1-7 |
| BOUNDS-02 | stdio-bridge-bounds | A 256 MiB line: the bridge stays under 64 MiB resident; an id after the cut is null; the bridge goes on | S1-7 |
| BOUNDS-03 | stdio-bridge-bounds | Malformed lines and bytes that are not UTF-8 get serve's protocol errors; blank lines nothing; CR LF ends a line | S1-7 |
| BOUNDS-04 | stdio-bridge-bounds | A slow read and 20 quick requests: each answered once, with its own id, the quick ones first, each serve's | S1-7 |
| BOUNDS-05 | stdio-bridge-bounds | Input ends with a read in flight: it is answered, then exit 0; a last line without a line end is a line | S1-7 |
| MY-STDIO-01, -02 | mysql/stdio-bridge | On MySQL: the connect words (MySQL's own), tools/list, describe, read and a refused read through the bridge are serve's bytes | S1-9 |
| unit `bridge_tests::*` (25) | src/bridge_tests.rs (declared by the builder) | Against scripted peers: the request's exact head and body, the 2026 headers and base64 Mcp-Name; an answer in pieces, a slow one, none, a head or body that stops or trickles, a cut, a close on accept, wrong and missing lengths, not HTTP, chunked, an event stream, a head over 64 KiB, a length over the bound (refused at once), bodies that are not one JSON object on one line, serve's JSON errors of any status, a 202, serve's 401 and 503 and another 401; nothing listening; a token problem sends nothing; the address rules and localhost's resolution | S1-8, S1-3, S1-5, S1-2, S1-11 |
| unit `s1_docs_tests::*` (4) | src/s1_docs_tests.rs | The help holds the proof list's three S1-10 lines and the R9 line; INTERFACE.md (command list, option and variable rows, the stdio section with the exact settings and the sentence on HTTP) and README.md (the stdio section) | S1-10 |
| PROOF-S1-01 to -07 | tools/prove-refactor.test.ts (outside the suite) | The help's three entries: required, a wrong word fails, R9's line still required, anything unnamed fails, the row in another place fails | S1-10 |

### Runs (fifteenth round, before the build)

20 December 2026, on the tree at `794b2e6` with these tests, each file alone, under the lock
(`engines/T13/run-conformance.sh`), against `engines/B3/bin/chopmark-fix11-default` (`chopmark-fix11` for
MySQL):

```
stdio-bridge.test.ts           # tests 6, pass 0, fail 6
stdio-bridge-token.test.ts     # tests 11, pass 0, fail 11
stdio-bridge-address.test.ts   # tests 5, pass 0, fail 5
stdio-bridge-bounds.test.ts    # tests 5, pass 0, fail 5
mysql/stdio-bridge.test.ts     # tests 2, pass 0, fail 2
```

Red, every case for one reason: there is no command `mcp` (the bridge exits 2 with
`chopmark: Unknown command "mcp".` before it answers). A stand-in written only to check the tests (a Node
script that follows RULINGS-T13.md, run for `mcp` beside the real build; not in the repository) passes
all of them but BOUNDS-02, where Node's own resident size (91 MiB) is over the bound meant for the build.

Unit (`engines/T13/unit-*.log`): `s1_docs_tests` 4 of 4 red (the help has no `mcp` lines; INTERFACE.md and
the README have no stdio section). `bridge_tests`, declared for a check and taken out again, fails to
compile only on `unresolved import crate::bridge`; against a stub of the seam it compiles. `cli::tests`
still pass.

The proof's own tests (`engines/T13/proof-tool-red.log`): 61, 55 pass, 6 fail: PROOF-S1-02 and -05, and
PROOF-P13-02, PROOF-B6-02, PROOF-P2-03 and PROOF-P2-06, which pass before these entries and now run REF-7
with the help as a build with the command prints it. All six fail because the tool compares an item that
a ruled change lists without plan R9's edit of the same item (ruling not enough, A-R15-12).

### Fifteenth round, Addendum 2 of the S1 rulings (H1 to H3 and the docs notes, after the audit `S1-audit.md`; written by T13 before the fix)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| AUDIT-H1-01 | stdio-bridge-audit (Postgres) | Under `ulimit -n` 5 to 16, eight requests: each is passed on or answered "could not open a connection ... (Too many open files ...), so this request was not sent"; never a cut or "not running"; the peer got exactly the passed ones | H1 (S1A-1) |
| AUDIT-H2-01 | stdio-bridge-audit | `mcp` with an argument that is not valid UTF-8 (`--token=<token>\xFF` and others): the generic refusal, exit 2, no panic, no byte of it printed, nothing sent | H2 (S1A-2) |
| AUDIT-H2-02 | stdio-bridge-audit | A token option before `mcp` or with any command: the token words; a usage error on a command line naming `mcp`, or an argument that is not text: one sentence that repeats nothing; `serve stray` unchanged | H2 (S1A-10) |
| AUDIT-H3-01 | stdio-bridge-audit | A 2026 tool name of 16,384 bytes is sent (serve's answer, as over HTTP); 16,385 bytes, 500 KiB, a long method: refused by the bridge naming the part; over HTTP serve answers a 500 KiB name with 431 | H3 (S1A-3) |
| AUDIT-H3-02 | stdio-bridge-audit | serve's 408 and 400 in plain text and hyper's 431: "refused this request with HTTP status <n> before its MCP endpoint saw it", never "not one that chopmark serve's MCP endpoint gives" | H3 |
| unit `bridge_tests::s1a_*` (9) | src/bridge_tests.rs | A connect that fails on this machine (broadcast; macOS: AddrNotAvailable); refused everywhere stays S-DOWN; refused and unreachable is S-DOWN, refused and failed is not; serve's 400, 408, 413 and hyper's 431 get S-REFUSED, other bodies S-NOTSERVE; header values over 16 KiB as sent (base64 counted) refused naming the part, in order, with no connection; 16 KiB and a 2025 line sent | H1, H3 |
| unit `s1_docs_tests::s1a_docs_*` (2) | src/s1_docs_tests.rs | INTERFACE's stdio section says D1 to D4 exactly (standard error, a signal, the port while serve is stopped, the token file); the README's says D3 | docs notes |

Runs on `chopmark-fix12-default` (source `a922978`), under the lock: stdio-bridge-audit 5 tests, 0 pass (H1-01: S-CUT at `ulimit -n 9`; H2-01: the
panic prints `--token=<token>\xFF`; H2-02: `Unexpected argument "<token>"`; H3-01: a 16,385-byte name is sent and serve answers "Tool ... not
found"; H3-02: S-NOTSERVE for serve's 408). Live check of the 431 (fix12, Postgres): a 2026 name of 300 KiB is answered 200, 500 KiB is 431
with `content-length: 0`.
Unit on the `a922978` source (`engines/T13/unit-a2-red2.log`): 11 `s1a` tests, 7 red (H1: S-CUT for a connect that fails on this machine
and beside a refusal, S-DOWN with `--port 0` for AddrNotAvailable; H3: S-NOTSERVE for serve's 400, a 16,385-byte name sent; D1 to D4 not in
the docs), 4 green as guards (refused everywhere and refused with unreachable stay S-DOWN; other bodies stay S-NOTSERVE; 16 KiB and a 2025
line are sent). The 61 proof tool tests are untouched.

### Test fixes after CI, and a pending 0.3.0 change across the upgrade (written by T15 on fix13)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| PG-P22-09 (changed) | sealed-marker.test.ts | after `init --replace`, the two recovery rounds are counted from the record as serve left it, read while no serve runs, not from `still`; the words as before (A-R15-18) | none (test hygiene) |
| startServer (changed) | helpers/chopmark.ts | without a port, the helper picks one and picks again, at most five times, only when serve exits 1 saying that very port is already in use and the data directory is unchanged; any other failure as before (A-R15-19) | none (test hygiene) |
| PG-P22-06, two init cases, two init-replace-order cases (changed) | sealed-marker, init, init-replace-order | serve started without a port, on the one the helper picked (the red run at `d9d854a` was one of the init cases) | none (test hygiene) |
| PG-P22-U5 (new) | seal-upgrade.test.ts | a change 0.3.0 proposed, pending when `init --replace` adds the column: the record is kept as it was; approved under the build, it applies (the row written), the attempt says it was sealed, and the marker row holds 0.3.0's digest and the right seal. Approved before `init --replace`, the same kind of change applies by the released rule (PG-P22-U1) (A-R15-20) | P2-2 |

Runs on `chopmark-fix13-default`, PostgreSQL 16.15, under the lock, each file alone, three times each:
seal-upgrade 7 of 7, sealed-marker 9 of 9, init 13 of 13, init-replace-order 5 of 5, every time. The
helper's new branch was also checked alone with a stand-in serve (a taken port once: started on the second
pick; a given port: not retried; another error, a port taken five times, the data directory changed: each
reported as before).

### Page states (rulings U4 to U8 of `audit/U1-rulings-page-states.md`, 20 December 2026; written by T24 before the build)

The rulings on what the review page shows in the MySQL states captured on 20 December. The Postgres
side (U1 to U4: the state in which serve refuses its sessions, "not reachable", a socket directory) is
in `../page-states.test.ts`; U5's neutral "Checking" and U8's "Not applied" heading on Postgres are in
`../review-pages.test.ts`. The stylesheet and the page script are read as text
(`../helpers/page-states.ts`), not drawn or run.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-U4-01 | page-states.test.ts | A long socket path (the fault proxy's): the Database page's value breaks inside its box at 390 and 1440 px (overflow-wrap:anywhere or word-break reaches it); the sidebar card names MySQL and "socket", not the path | U4 |
| MY-U5-01 | page-states.test.ts | "Cannot decide" (lost reply to COMMIT, row changed after, recovery many rounds): the status chip is the warning chip, its words are in the banner's lead, and the Inbox and History items, both titles, the Timeline and the decision bar without its desktop-only part carry them; never "Checking" | U5 |
| MY-U5-02 | page-states.test.ts | Its banner: at most 400 characters outside the message box, says not to ask the agent to propose it again, and what recovery found ("holds neither ...") is in a message box with Copy | U5 |
| MY-U5-03 | page-states.test.ts | A change Chopmark is still settling (lost reply, recovery every 10 minutes): "Checking" on the page and in the Inbox, shown neutral (no warning chip) | U5 |
| MY-U6-01 | page-states.test.ts | An applied insert's receipt (Inbox and History): no "Undo Chopmark change", no Copy for an undo request; a sentence says an insert on MySQL cannot be undone through Chopmark. An applied update's receipt still offers its undo request with Copy | U6 |
| MY-U7-01 | page-states.test.ts | The note "MySQL sets updated_at ..." and the elements around it in the pane: no hidden attribute, and no rule of the stylesheet gives them display:none at 390 or 1440 px | U7 |
| MY-U7-02 | page-states.test.ts | The note on the table owner's expressions (it names the virtual column label) has a heading, and each of its sentences starts with a capital letter | U7 |
| MY-U7-03 | page-states.test.ts | `Region` is shown as Region, without backticks, in the subtitle, the column chips, the table's header, the phone cards and their titles | U7 |
| MY-U8-01 | page-states.test.ts | The Agent page's refused propose_undo: the tool name and "Refused" are separate elements; the row shows the reason (deleting rows); the tool name breaks, or its grid column is sized to its content, at 390 and 1440 px | U8 |
| MY-U8-02 | page-states.test.ts | History: an applied MySQL change's note has no bare "tx" and no empty value | U8 |
| MY-U8-03 | page-states.test.ts | "Not applied" (a marker row Chopmark did not seal; a COMMIT that never reached the server): the heading names the cause after "Not applied."; the message for the agent, naming the change, is in the box with Copy; no message box without Copy | U8 |
| MY-U8-04 | page-states.test.ts | The Database page: "cannot see which other tables refer" stands once; no table's limits repeat it; a simple table's limits are at most 80 characters | U8 |
| MY-PAGE-02 (changed) | pages.test.ts | The customers row says it takes no delete in a short line and does not repeat the long sentence, which stands once on the page (it asserted the sentence in the row) | U8 |

Runs on the MySQL build of HEAD `ff7032c`, MySQL 26.10.0, under the lock: page-states 12 tests, 0 pass, each
for the reason its ruling names (the long sidebar path and no wrap rule; "Checking" with the warning chip
on the "cannot decide" change and in its title, Timeline and items; a 1,365-character banner with the reason
in plain text; the undo request on the insert's receipt; `.colnote{display:none}` above 760 px; no heading
and "label is computed ..."; backticks; a 72 px column and "the agent's answer said why"; "tx" and an empty
value; "Not applied." alone and Chopmark's reason in a box without Copy; the deletes sentence three times).
pages 7 tests, 6 pass; MY-PAGE-02 fails because the row repeats the long sentence.

### The owner's decisions (rulings R1 to R6 of `audit/R1-rulings-owner-decisions.md`, 21 December 2026; written by T29 before the build)

A person closes a change Chopmark cannot decide (R1); columns MySQL sets itself are not flagged values
(R3); MySQL's limits on screen (R4); what the second look left (R6). The Postgres side is in
`../close-unknown.test.ts` (R1), `../page-states.test.ts` and `../page-decide.test.ts` (R2, R5, R6) and
`../review-pages.test.ts` (R6's "Checking"). The R1 cases of both engines read the pages, the record and the
agent's answers through `../helpers/closing.ts`, which fixes the three actions by their words and accepts
any way to their passphrase step that works without the page script.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R1-01 | close-unknown.test.ts | "It was written", "It was not written" and "Dismiss" on a change Chopmark cannot decide; none on a pending or an applied change | R1 |
| MY-R1-02 | close-unknown.test.ts | Each refused without the anti-forgery token or the passphrase with a decision's status; a wrong passphrase leaves one try fewer than a wrong approval just before; the record unchanged | R1 |
| MY-R1-03 to 05 | close-unknown.test.ts | After each: out of Needs a look (and its count); the page (both views) and History's item say Chopmark could not decide and what the person recorded, with a date; status "unknown", reason still "cannot decide", no execution, no receipt; History's Applied and Not applied counts unchanged and neither lists it; the record gains the act and its time and nothing that says applied; the agent's status says a person recorded it, and what the agent may do (propose again only after "not written", only if the person asks); propose_undo refused, the reason naming no proof that it was written | R1 |
| MY-R1-06 | close-unknown.test.ts | Before each passphrase: it cannot be reopened; before "It was not written": written twice if it was written after all and the agent proposes it again | R1 |
| MY-R1-07 | close-unknown.test.ts | A second close from another tab: refused (4xx), the record unchanged, no actions left, the first close still said | R1 |
| MY-R1-08 | close-unknown.test.ts | serve started again (a new process reads every unknown change at once): its first rounds read the change left open, and send no statement for a closed one (its id, or its lock name taken from the earlier log) | R1 |
| MY-R3-01 | page-states.test.ts | Update with ON UPDATE: updated_at in no flag row, no flagged cell, not in "Columns that change", not in the subtitle; every "N flagged values" equals the listed flags; one plain line names it, says the database sets it and that the agent did not ask | R3 |
| MY-R3-02 | page-states.test.ts | The same for the stored generated column total | R3 |
| MY-R3-03 | page-states.test.ts | Insert: "Filled in by the database" still has the id chip; the time MySQL fills is not a flagged value | R3 |
| MY-R4-01 | page-states.test.ts | Database page: one sentence that this build takes no deletes on MySQL; one that an insert cannot be undone through Chopmark | R4 |
| MY-R4-02 | page-states.test.ts | A waiting insert, and its approval before the passphrase field, say it cannot be undone through Chopmark | R4 |
| MY-R4-03 | page-states.test.ts | The applied insert's receipt says so; no undo arrow (the update receipt's icon), no undo request | R4 |
| MY-R6-01 | page-states.test.ts | "Checking" not in Needs a look nor its counts; its decision bar not warn; none of R1's three actions on it | R6, R1 |
| MY-R6-02 | page-states.test.ts | "Cannot decide": row id 1 named outside the box; row 1 marked apart from row 2 in the table; no "Checking", no looking again, no "not known yet"; the box's label is for the person | R6 |
| MY-R6-03 | page-states.test.ts | The two "Not applied" headings differ and each holds more than the result | R6 |
| MY-R6-04 | page-states.test.ts | The computed-columns note's first two sentences: at most 25 words each | R6 |
| MY-R6-05 | page-states.test.ts | The Database page's delete note says "this build", not "this one", not "release" | R6 |
| update (R3) (changed) | inserts.test.ts | The generated column's cell is the database's and not flagged; no flag row; one plain line (it asserted the flag "Changed by the database. Not asked: changed by the database.") | R3 |
| MY-S-10 (changed) | support.test.ts | The page says the database set the time when proposed and that approving stores that same text; made is not a flagged value (it asserted the flag's exact sentence) | R3 |

### The owner's decisions, Addendum 2 (rulings R12 to R14 of `audit/R1-rulings-owner-decisions.md`, after audit M7; written by T31 before the build)

On MySQL a marker row is no proof after a COMMIT whose answer was an error, was lost, or was never
recorded (R12): with one there the change is "cannot decide", and what Chopmark found says three
sentences, fixed in `helpers/no-witness.ts` (the marker row is there with the right seal, which is what
a committed write leaves; on MySQL this build cannot prove who wrote that row; the rows to look at).
With none, "not applied", as before. A COMMIT that got the server's OK is "applied", as before. R13 pins
the docs' sentences (`src/m7_docs_tests.rs`, and init's printed text here); R14 refuses statement-format
binary logging by name. Postgres is unchanged.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R12-01 | recovery-witness.test.ts | The audit's forgery (run C): RELOAD makes COMMIT fail, a session with no privilege holds the change's lock, a forger copies the marker INSERT and writes the after value: "cannot decide", never applied; no receipt; the page and the agent say what was found; propose_undo refused | R12 |
| MY-R12-02 | recovery-witness.test.ts | Run C4: the same window, the same change proposed again and applied by Chopmark, then only the copied marker row: the first "cannot decide", the second "applied" from its commit reply; one write in the binary log | R12 |
| MY-R12-03 | recovery-witness.test.ts | Run C0, the control: the same window, no forgery: "not applied", nothing written | R12 |
| MY-R12-04 | recovery-witness.test.ts | serve killed after COMMIT's OK reached it and before it could record the outcome (changes folder read-only): after the restart, "cannot decide" | R12 |
| MY-R12-05 | recovery-witness.test.ts | serve killed after it sent COMMIT; MySQL then commits: after the restart, "cannot decide" | R12 |
| MY-R12-06 | recovery-witness.test.ts | A lost reply, two rows: the rows to look at name both | R12 |
| MY-R12-07 | recovery-witness.test.ts | The server's OK received: "applied" from the commit reply, the receipt says one transaction | R12 |
| MY-R13-01 | recovery-witness.test.ts | init's closing text holds R13's sentences, and not that a lost reply is needed | R13 |
| MY-R14-01, -02 | binlog-format.test.ts | Binary log on, binlog_format STATEMENT: init stops and changes nothing; serve does not start; both say why and what to set, word for word | R14 |
| MY-R14-03 to -05 | binlog-format.test.ts | MIXED, ROW, and the binary log off with STATEMENT: init goes on and serve starts; under MIXED and with the log off a change applies | R14 |
| MY-REC-01, MY-REC-03 (round 1), MY-REC-05 (changed) | lost-answer.test.ts | "Cannot decide" with what R12 says was found (they asserted "applied", learned from recovery) | R12 |
| commit reply: ten cases (changed) | commit-reply.test.ts | "Cannot decide"; the two `either` cases may still be "applied" from the plain OK (they asserted "applied", from recovery or the OK) | R12 |
| M2-2 (a) to (c), M2-7 (changed) | audit-write-marker-table.test.ts | Once the table is as it was, "cannot decide" naming the sealed marker row (they asserted "applied") | R12 |
| trigger case, MY-REC-07 (changed) | marker-crash.test.ts | The same (they asserted "applied" once the table was as init made it) | R12 |
| MY-REC-06 (changed) | identity.test.ts | The same, once read_only is off | R12 |
| MY-SEAL-01 (changed) | marker-seal.test.ts | "Cannot decide"; a second approval still writes nothing | R12 |
| MY-R4-ISO-01, MY-R4-RACE-02, MY-R4-RACE-03 (changed) | round4-recovery-isolation, round4-lost-reply-race | The committed world is "cannot decide" (it was "applied") | R12 |
| MY-R5-F2-01, -05, -07, -11 (changed) | round5-cells.test.ts | "Cannot decide", and still no claim on the whole row, nor that its cells do not hold the after values | R12 |
| MY-R5-WORDS-02, MY-R5-E2-01 (changed) | round5-recovery.test.ts | "Cannot decide" (they asserted "applied") | R12 |
| MY-R4-LOCK-01, -02, -03 (changed) | round4-recovery-lock.test.ts | The copy whose COMMIT was dropped never says "applied" from the original's marker row; LOCK-03: "cannot decide" | R12 |
| MY-R3-COPY-04 (changed) | round3-copies.test.ts | The original: "cannot decide" (it asserted "applied") | R12 |
| MY-R4-SESSION-06 (changed) | round4-lost-commit-session.test.ts | "Cannot decide" (it asserted "applied") | R12 |
| MY-R5-H1-02, -03, -13 (changed) | round5-write-generated.test.ts | H1-02, H1-13: "cannot decide"; H1-03: the undo of H1-02's change is refused, and a change applied from its commit reply is undone instead | R12 |
| MY-R6-K2-01, -03, -05, -06, -07 (changed) | round6-audit-rows.test.ts | The committed world is "cannot decide", with no sentence that the change sets every value to what it was | R12 |
| M2-3 (init), MY-R3-WORDS-05 (changed) | audit-write-forged-marker, round3-words | init's text holds R13's sentences; the M5-80 limit ("Chopmark then says the change was applied") is gone | R13 |

### The owner's decisions, Addendum 1 (rulings R9 and R10, the suite on Linux; written by T31 after the first Linux run)

MySQL on Linux keeps table names as written (`lower_case_table_names` 0); on macOS it is 2. Each case
that states the value reads it from the server and states the one for it (R9). The cases for 0 that are
about names differing only by capitals are in `capitals-kept.test.ts`; on a server with 2 each skips,
naming the value, because the cases for 2 stand beside them. They were written before any Linux run and
are unverified until the CI job runs them. The runner prints each test as it ends (R10).

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| FACT-19 (changed) | engine-facts.test.ts | The value is 0 or 2. With 2, a name in other capitals is the same table and a second such table cannot be made (1050). With 0, the data directory's file system tells capitals apart, a name in other capitals is no table (1146), and two such tables are two (it asserted 2 only) | R9 |
| MY-R3-CAPS-01 (changed) | round3-capitals.test.ts | SHOW GRANTS prints the names in lower case with 2, as written with 0 (it asserted 2 only) | R9 |
| MY-R4-LIT-W03 (changed) | round4-read-shape.test.ts | With 1 or 2, as before; with 0, `T`, `APP.T` and `App.U` are refused before any connection, saying they are not one of the tables (it asserted that the server folds names) | R9 |
| MY-CAPS-KEPT-01 | capitals-kept.test.ts | describe shows app.Pair, app.pair and app.Lone, each with its own columns, and not app.lone | R9 |
| MY-CAPS-KEPT-02 | capitals-kept.test.ts | read returns the rows of the table named; app.lone and app.PAIR are refused before any connection | R9 |
| MY-CAPS-KEPT-03, -04 | capitals-kept.test.ts | An update of app.Pair (preview, page, write) touches app.Pair only; one of app.pair, app.pair only | R9 |
| MY-CAPS-KEPT-05 | capitals-kept.test.ts | An insert into app.Lone goes to app.Lone, not to app.lone | R9 |
| MY-CAPS-KEPT-06 | capitals-kept.test.ts | propose with app.lone or app.PAIR: refused, the table was not given; nothing written | R9 |
| (runner) | run-mysql.mjs | Each test printed on stderr as it ends, tests running over a minute named, what still runs said when the run is stopped (`../../run-log.mjs`, as `../../run.mjs`) | R10 |

### The owner's decisions: R2 on MySQL (`audit/R1-rulings-owner-decisions.md`, Addendum 3; written by T33 after the build of R1 to R6)

The builder of R1 to R6 reported that the MySQL build has a state in which deciding is off, "not
reachable" (the writer's own health check gets no answer; there is no "refused" state on MySQL), and
that Reject works there by the same code as on Postgres. Addendum 3 asked for a test if it has one.
The state is made by stopping the fault proxy that serve reaches the server through (its socket goes
away), and ended by starting it again; the server itself keeps running, so the test's root session
can read the rows and `chopmark.applied` throughout. The Postgres side is PG-U2-01 to PG-U2-04.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R2-01 | deciding-off.test.ts | Not reachable: ?decide=approve shows the off bar, no passphrase field and no decision form, Approve greyed with its reason (not reachable), Reject live (a link to ?decide=reject); ?decide=reject shows the rejection's form with its passphrase, digest and message fields and no approval form; the bar across the app and the decision bar's sentence (each at most 160 characters, the bar's whole text) say the person can read and reject and that approving waits, never that deciding or rejecting waits; the bar carries no socket path (nor its directory) and names the database as the sidebar does, the engine and the word "socket" (the path stands on the Database page) | R2, R26 |
| MY-R2-02 | deciding-off.test.ts | Not reachable: an approval posted anyway (its form opened before the state) is not a redirect and says "nothing was decided", why (not reachable) and that nothing was written, with no passphrase field; the change stays pending: no approval, no attempt, no execution, nothing decided in its history; a rejection posted then is answered 303, recorded exactly as one made while deciding is on (status, reason, message, history; no approval, attempt or execution) and listed by History's Rejected filter | R2, R6 |
| MY-R2-03 | deciding-off.test.ts | Back again: before any decision, neither row of the state was written and `chopmark.applied` holds no row for either change; the rejection, record and agent's status, is the one made while deciding is on; the approval that waited applies as usual and writes its row; a change proposed after the state is approved and written; the rejected change stays rejected, its row unwritten, no marker row | R2 |

Run on the build of R1 to R6 (B18's `chopmark-my`): MY-R2-01 failed on its first form, because the bar
across the app names the full socket path (76 characters here) and so holds 216 characters. The test
author then bounded only the rest of the bar, and all 3 passed. Ruling R26 (Addendum 7, 22 December
2026) ruled that against the build: the bar carries no socket path and its whole text keeps the
160-character bound. MY-R2-01 pins that again, and fails on B18's build until it is built; MY-R2-02
and MY-R2-03 passed.

### The owner's decisions: R8, MySQL as a preview in the download (written by T33)

The words are in `../helpers/build.ts`: init on MySQL says, before it asks for apply, "MySQL support in
this release is a preview." and "Its limits are written in docs/NOTES.md and at
https://chopmark.dev/docs/mysql/." (one paragraph, in this order); the help text ends with "Databases
this build supports: PostgreSQL, MySQL (preview)." on a build with MySQL support and "Databases this
build supports: PostgreSQL." on one without. The Postgres half is `../preview-notice.test.ts` (PG-R8-01:
the help line agrees with what the build does, on either kind of build; PG-R8-02: init on Postgres never
says the notice). The docs, the listing files, the release build and CI: `src/r8_docs_tests.rs`.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R8-01 | preview-notice.test.ts | init on MySQL without --apply: the two sentences once, together, on standard output, before the SQL and before it asks for apply; told no, no account is made | R8 |
| MY-R8-02 | preview-notice.test.ts | init on MySQL with --apply, a first setup: the two sentences once, before the SQL; not on standard error | R8 |
| MY-R8-03 | preview-notice.test.ts | The build under test (with MySQL support, as its init shows) ends its help with "Databases this build supports: PostgreSQL, MySQL (preview)." | R8 |
| MY-R8-04 | preview-notice.test.ts | The build without MySQL support (CHOPMARK_TEST_POSTGRES_ONLY_COMMAND) ends its help with "Databases this build supports: PostgreSQL."; skipped as MY-INIT-06 is when the variable is not set | R8 |

### The owner's decisions, Addendum 8 (R27 to R30, after audit A16 of the close and reject paths; written by T33)

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R27-01 | close-outage.test.ts | Recovery rounds into an outage (the proxy sent to a socket that closes every connection; at least 6 s and three tries): a change Chopmark cannot decide keeps its reason byte for byte, stays under Needs a look, offers the three closing actions; a close posted then is answered 303 and recorded, Chopmark's status and reason unchanged | R27 |
| MY-R27-02 | close-outage.test.ts | In the outage, a close of a change still "Checking" is refused (4xx), records nothing, and does not say that Chopmark is still finding out | R27 |
| MY-R27-03 | close-outage.test.ts | The database back: the change closed in the outage stays closed, its reason as it was | R27 |
| MY-R28-01 | close-words.test.ts | After a close (marker row taken away; chopmark.applied emptied), neither the agent's status_reason nor the page says "Chopmark will try again" or "putting back its rows as they were just before that lets Chopmark decide"; both say "Recovery no longer reads this change." | R28 |
| MY-R29-01 | close-words.test.ts | A change still "Checking" whose reason quotes a key holding "Chopmark cannot decide this from the database": no closing action, not under Needs a look, a posted close refused and not recorded; the same as its control with a plain key | R29 |
| MY-R29-02 | close-words.test.ts | Keys holding "keeps looking", "less and less often" and "looks again": once the change cannot be decided, the record's sentence that quotes the key stands whole in the box of what Chopmark found, and the pace's own sentence does not | R29 |
| MY-R30-01 | close-unknown.test.ts | The submit buttons of "It was written" and "It was not written" read "Record: it was written" and "Record: it was not written" | R30 |

The Postgres side: `../close-outage.test.ts` (PG-R27-01 to 03) and PG-R30-01 in `../close-unknown.test.ts`.
Unit pins of R28 to R30 on the drawing functions and the view: `src/page_states_tests.rs` (`r28_…`,
`r29_…`, `r30_…`).

### The owner's decisions, Addendum 9 (R33 and R34, after audit A17 of R12's build; written by T35 before the build)

R33: holding a change's lock does not take "cannot decide" away. A recovery round that could not read
a change whose record already says Chopmark cannot decide it gives no verdict and saves no reason; the
change stays under Needs a look and can be closed. The lock is taken as the audit's P1 takes it: a
session of an account with no privilege calls GET_LOCK with the change's lock name (SHA-256 of the
mark's token and the change id; R13 states the token can be read). Rounds are counted at the fault
proxy (each round sends `SELECT GET_LOCK('<name>', 0)` first). R34: while a change is still being
checked, neither the agent's status (reason, next step) nor the page promises what R12 took away. The
words MySQL says instead are fixed in `checking-words.test.ts`:

- in the reason, after what happened: "If chopmark.applied holds no marker row for this change and its
  rows are as they were before it, Chopmark marks it not applied. If it holds one, a person must look."
- the next step: "Do not propose this change again. Tell the person what status_reason says. Chopmark
  keeps reading the database. If chopmark.applied holds no marker row for this change and its rows are
  as they were before it, status will say not applied. If it holds one, a person must look."
- the page holds both sentences of the reason (in any capitals, so that it may name the status "Not
  applied"), and never "marks this change Applied".

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R33-01 | close-lock-held.test.ts | A change "cannot decide" under R12 (lost reply, COMMIT committed); an account with no privilege holds its lock through at least two recovery rounds: the saved reason byte for byte as it was; under Needs a look; the three closing actions offered; the agent's status says cannot decide and its next step not that status shows the outcome once Chopmark can tell; a close posted while the lock is held is answered 303 and recorded, Chopmark's status and reason unchanged | R33 |
| MY-R33-02 | close-lock-held.test.ts | The control: a change still being checked (lost reply; the lock held from before recovery's first round, so it never reaches "cannot decide"): no closing action, not under Needs a look, a posted close refused (4xx) and not recorded | R33 |
| MY-R33-03 | close-lock-held.test.ts | Once the lock is let go, the change closed while it was held stays closed, its reason as it was, and recovery does not ask for its lock again | R33 |
| MY-R34-01 | checking-words.test.ts | A lost reply to COMMIT (`commit_unknown`): the reason, the next step and the page say none of "will find out whether it committed", "will find out from the marker table", "once it can tell", "marks this change Applied"; they say R34's sentences | R34 |
| MY-R34-02 | checking-words.test.ts | An ERR packet in reply to COMMIT (the server committed): the same | R34 |
| MY-R34-03 | checking-words.test.ts | chopmark.applied could not be read before anything was written (`unreadable`: the connection lost at the apply's `SELECT 1 FROM chopmark.applied WHERE FALSE`): the same | R34 |
| MY-R34-04 | checking-words.test.ts | serve stopped while applying (`mark_interrupted`: serve killed while its COMMIT was held at the proxy, MySQL rolled back, serve started again), read while recovery's first round waits at the proxy before its GET_LOCK: the same | R34 |

The Postgres side: `../close-lock-held.test.ts` (PG-R33-01 to 03: a role with no privilege reads the
change's advisory key in pg_locks, which every role can read, while a round of recovery holds it, and
holds it with pg_advisory_lock; recovery's round then says "The original transaction may still be open:
its lock is held. Chopmark will try again.", which B19 saves over "cannot decide"), and PG-R34-01 in
`../close-outage.test.ts` (Postgres keeps its own sentence after a lost reply to COMMIT: "Chopmark will
find out whether it committed once it can take this change's lock.").

### The owner's decisions, Addendum 10 (R39 to R42, R44, R45 and R34 on the Timeline, after the capture of the final build; written by T35 before the build)

Layout rulings R36, R37, R38 and R43 are checked on images, not here. Shared helpers in
`../helpers/closing.ts`: `needsALookOrderProblems` (R39), `closedInHistoryProblems` (R40),
`beingCheckedProblems` (R41), `historyNoteProblems` (R42); `closeAndCheck` now also returns serve's
answer to the close and where its form was posted.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R39-01 | inbox-order.test.ts | Four changes under Needs a look, proposed at different times and brought there in another order (two stale, two "cannot decide" under R12): on five reloads one order, by proposal time then id (newest or oldest first) | R39 |
| MY-R40-01 | close-unknown.test.ts | After each of the three closes: a 303 whose page shows History's list with the change selected; no closed change in the Inbox list (`/`, `/?pane=list`); the change's Inbox address (`/changes/<id>`, one redirect followed) shows it in History | R40 |
| MY-R6-01 (changed) | page-states.test.ts | The change still being checked sits in a group headed "Being checked" with its count, between "Needs a look" and "Waiting for you"; "Waiting for you" holds the three changes a person can decide, and its count equals the header's "N waiting" and the sidebar's badge (it asserted only that the change was somewhere in the Inbox) | R41 |
| MY-R42-01 | close-unknown.test.ts | History's note for a closed change reads exactly "Recorded: written", "Recorded: not written" or "Dismissed", without the long sentences; the change's own page keeps "a person recorded that it was written." (and the other two) | R42 |
| MY-R44-01 | page-states.test.ts | The Database page holds "MySQL support in this release is a preview." once, in the paragraph that says this build takes no deletes on MySQL | R44 |
| MY-R45-01 | page-states.test.ts | An update of qty (order 1001) and status (order 1002) of app.orders, where MySQL computes total: Checked says "No hidden characters or look-alike letters in 2 changed cells" | R45 |
| MY-R34-05 | page-states.test.ts | The Timeline of a change still being checked and of one Chopmark cannot decide, after an unsure COMMIT: an entry reads "Chopmark did not learn whether it was written", and none says "to find out" | R34 |

The Postgres side: PG-R39-01 in `../inbox-order.test.ts`; PG-R40-01 and PG-R42-01 in
`../close-unknown.test.ts`; R41 in `../review-pages.test.ts` ("every change page …", changed: it read
"Waiting for you" without the change Chopmark is still settling and asserted only that the change was
in the Inbox; now `beingCheckedProblems` and "Waiting for you" holds the four that wait, no other);
PG-R44-01 in `../setup-pages.test.ts` (the Postgres Database page never says "preview").

### Runs (Addenda 9 and 10, before the build, on the build of R12 `chopmark-ship`)

- MySQL: MY-R33-01 and MY-R33-03 fail as audit A17-2 shows (the reason becomes "Unknown. Recovery cannot
  read this change yet: a session of another account ... Before this round, Chopmark could not decide
  ..."; out of Needs a look; no close offered; the close answered 409 "... Chopmark is still finding
  out whether it was written."; the next step "status shows the outcome once it can tell"). MY-R33-02,
  the control, passes. MY-R34-01 to -04 fail on the four sentences and the page's "marks this change
  Applied or Not applied". MY-R39-01 fails: the two "cannot decide" changes swap places between reloads.
  MY-R40-01: the close leads to the Inbox view, and the Inbox address shows the Inbox list. MY-R42-01:
  the notes are the long ones. MY-R6-01 (R41): no "Being checked"; "Waiting for you" says 4, the header
  and the badge 3. MY-R44-01: the sentence is not on the page. MY-R45-01: "in 3 changed cells".
  MY-R34-05: "Chopmark did not learn whether it was written; it reads app to find out".
- Postgres: PG-R33-01 and PG-R33-03 fail (the reason becomes "Unknown. The original transaction may
  still be open: its lock is held. Chopmark will try again."; out of Needs a look; the close answered
  409); PG-R33-02, the control, passes. PG-R39-01, PG-R40-01, PG-R42-01 and review-pages' "every change
  page …" (R41) fail as on MySQL. PG-R34-01 and PG-R44-01 pass (they keep Postgres as it is).

### The owner's decisions, Addendum 11 (R46 to R55, after four reviews of the new screens; written by T36 before the build)

Look rulings R53, R56 and R57 are checked on images, not here. New shared helpers in
`../helpers/closing.ts`: `closedPageProblems` (R47), `dismissProblems` (R48), `cannotBarProblems`
(R49), `headerProblems` and `headerParts` (R50), `closingFormWorkingProblems` (R52),
`submitClassProblems` (R54), `closedChipProblems` (R55), `historyItems` and `historyOrderProblems`
(R46); in `../helpers/page-states.ts`: `tablesRegionProblems` and `lookRowProblems` (R52).
`beingCheckedProblems` (R41) now also asks that the Inbox header end with "· N being checked" (R50),
and `PAGE_SENTENCE` (R42) is now the banner's lead of R47. `close-unknown.test.ts` gains a sixth change
Chopmark cannot decide (`ids.recent`, payout 6), dismissed in MY-R48-01; MY-R50-01 starts serve again
with recovery every 10 minutes and loses the reply to the COMMIT of payout 7, which stays "Checking".

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| MY-R47-01 | close-unknown.test.ts | For each act, History's view of the closed change: the banner's sentences, before what Chopmark found, start with "A person recorded that it was written on <date>." ("... that it was not written on <date>.", "A person dismissed it without recording whether it was written on <date>."), then "Chopmark could not decide this from the database, so it has no receipt and counts as neither applied nor not applied.", then "The agent is told that it was written and not to propose it again." ("The agent is told that it was not written, and to propose it again only if you ask.", "The agent is told not to propose it again and to ask you what you want."), with no other sentence of what the agent is told; the agent's `next_step` holds what that sentence says; the Timeline's last entry reads the lead (no "You recorded", "You closed"); the title's first part ends ", closed: recorded as written" (", closed: recorded as not written", ", closed: dismissed"), and the main element's data-say holds the same, neither with "cannot decide" | R47 |
| MY-R49-01 | close-unknown.test.ts | The "cannot decide" bar: #decInfo reads "Cannot decide. Look at the rows, then record what you found." with `<b>Cannot decide.</b>`, and the bar does not say "Chopmark cannot decide this from the database."; the banner keeps that title, holds "Do not ask the agent to propose it again, or the change may be made twice." in a `<p>` with no class (not `p.b-sm`), and holds no "Reload" link | R49 |
| MY-R52-05 | close-unknown.test.ts | The three closing forms carry `data-writing="Recording…"` and `data-say-writing="Recording."`, as the approve form carries its own | R52 |
| MY-R54-01 | close-unknown.test.ts | The submit of "Record: it was not written" has the class of Reject's submit (read live: "btn lg danger"), "Record: it was written" "btn lg primary", "Dismiss" "btn lg" | R54 |
| MY-R55-01 | close-unknown.test.ts | A closed change's chip, in History's item and in its page's status line, is `class="chip"` (as "Checking") and reads "Cannot decide" | R55 |
| MY-R48-01 | close-unknown.test.ts | On `ids.recent`: the bar's third action reads "Dismiss"; its step's submit reads "Dismiss" (not "Close it"); before the field the step says "Dismissing closes it without recording whether it was written.", "The agent is told not to propose it again and to ask you what you want." and "Passphrase to dismiss it"; no "Close it" on the change's page, the step or History; after the dismissal (303) the page's data-say starts "Dismissed." (not "Closed without an outcome"), and says no "Close it" | R48 |
| MY-R50-01 | close-unknown.test.ts | The Inbox header's span.sub parts read exactly ["1 waiting", "· 1 needs a look"] with none being checked, and ["1 waiting", "· 1 needs a look", "· 1 being checked"] with one; the badge says 1 | R50 |
| MY-R46-01 | close-unknown.test.ts | While payout 7 is being checked: five loads of History 0.4 s apart show one order, which never puts an item with a later time in its i-time title below one with an earlier time (newest first; within one shown second any order, the same on every load: the order is by the exact time behind it, then id, and the page shows seconds); the change dismissed a moment ago is where its time puts it on every load | R46 |
| MY-R51-01 | page-states.test.ts | The Database page's Server fact reads "MySQL <version> Preview", the "Preview" a `span class="chip"`; "MySQL support in this release is a preview." stays | R51 |
| MY-R52-03 | page-states.test.ts | The element that holds the table "Tables the agent may change" has `role="region"`, `tabindex="0"` and `aria-label="Tables the agent may change, scrolls sideways"` | R52 |
| MY-R52-04 | page-states.test.ts | Each row the "cannot decide" banner links to (`#row-N`) has `tabindex="-1"` and a `span.vh` holding "to look at" in its `th scope="row"`; a row not named says no "to look at" | R52 |
| MY-R6-01 (changed) | page-states.test.ts | Through `beingCheckedProblems`: the Inbox header also ends with "· 1 being checked" (it read only "N waiting" and the badge) | R50 |
| MY-R42-01 (changed) | close-unknown.test.ts | The change's own page keeps the banner's lead of R47 ("A person recorded that it was written", ...) (it was "a person recorded that it was written." and the two others) | R47 |

The Postgres side: PG-R47-01, PG-R49-01, PG-R52-05, PG-R54-01, PG-R55-01, PG-R48-01, PG-R50-01 and
PG-R46-01 in `../close-unknown.test.ts` (the change being checked: a lost reply to COMMIT whose
recovery look is held at the fault proxy); PG-R52-01 and PG-R52-02 in `../page-decide.test.ts` (the
"Nothing was decided" banner's data-say; the reader banner's command block as a region); PG-R52-03 in
`../setup-pages.test.ts`; PG-R52-06 in `../app-script.test.ts` (the script holds "Still not
reachable."); review-pages' "every change page …" and PG-R42-01 changed as MY-R6-01 and MY-R42-01.
R51 on Postgres: PG-R44-01 (the Postgres Database page never says "preview") already holds it.

## The third audit's leads (Postgres only; written before the fix)

A source-only audit left three leads about code of another database role that runs with Chopmark's
authority on Postgres. These cases settle them by observation and stay as regression tests. The
wanted behaviour is the owner's: init refuses, naming the object or the grant, and a planted trigger
never runs; a table whose CHECK reaches a user's function is not supported, and the function never
runs as the writer. The files are in `..`: `marker-gap.test.ts`, `json-code.test.ts` and
`json-operator-class.test.ts`. New helpers: `startCli` in `../helpers/chopmark.ts` (a command whose
standard input stays open) and `../helpers/unseen-update.ts`.

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L1-01, -02 | marker-gap.test.ts | Another role makes the schema `chopmark`, `installation` and a BEFORE INSERT trigger while init waits at "Type apply to run" (init run by the database owner; by a superuser): the trigger never runs, and init refuses, naming the schema's owner | 1 |
| PG-L1-03 | marker-gap.test.ts | A role holds USAGE on the schema and TRIGGER on `installation` before `init --replace`: init refuses, naming the grant of TRIGGER; a trigger the role adds at the prompt never runs | 1 |
| PG-L1-04 | marker-gap.test.ts | The grants and the trigger both arrive at the prompt: refused, naming the trigger, which never runs | 1 |
| PG-L1-05 | marker-gap.test.ts | A trigger uncommitted when init's SQL starts, committed while init waits for the table: it never runs (a check without a lock before it is not enough) | 1 |
| PG-L1-06 | marker-gap.test.ts | Control: a trigger there before `init --replace` starts is refused by name | 1 |
| PG-L1-07 | marker-gap.test.ts | USAGE or CREATE on the schema, SELECT or INSERT on `applied`, TRIGGER on `installation`, each held by another role: `init --replace` refuses, naming it, and leaves config.json as it was; with none left, init runs | 1 |
| PG-L1-08 | marker-gap.test.ts | The same for a grant on one column of a marker table | 1 |
| PG-L1-09 | marker-gap.test.ts | The operator's default privileges give another role TRIGGER on new tables: a first init refuses, naming the grant, and rolls back | 1 |
| PG-L2-01, -02 | json-code.test.ts | A CHECK with JSON_OBJECT, or JSON_ARRAY, over an enum with a user's cast to json (Postgres 16 and later): not supported, and the cast function does not run | 2 |
| PG-L2-03, -04 | json-code.test.ts | A CHECK with JSON_VALUE, or JSON_QUERY, returning a user domain whose CHECK calls a user's function (Postgres 17 and later): the same | 2 |
| PG-L2-05 | json-code.test.ts | Control: to_json over the same enum is refused | 2 |
| PG-L3-01 | json-operator-class.test.ts | Control: array_position over json[] fails without a default operator class for json, and runs the class's function with one | 3 |
| PG-L3-02 | json-operator-class.test.ts | A CHECK that compares json through such a class: not supported, and the class's function does not run | 3 |
| PG-L3-03 | json-operator-class.test.ts | An insert that leaves out a column whose default compares json through such a class is refused, and the function does not run | 3 |

### Runs (the third audit's leads, before the fix, on release 0.4.0)

- Postgres 16: PG-L1-01 to -05 fail: the trigger ran as the role running init, and init then rolled
  back. PG-L1-07 to -09 fail: init ended with 0 and named no grant. PG-L2-01, PG-L2-02, PG-L3-02 and
  PG-L3-03 fail: the function ran as `chopmark_writer`, in the preview and, for the CHECKs, again in
  the apply that committed. PG-L2-03 and -04 skip. The controls pass.
- Postgres 17 and 18 (leads 2 and 3 only): the same, and PG-L2-03 and -04 fail in the same way.

### Second round (after an independent review of the fixes; written before their second build)

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L1-10 | marker-gap.test.ts | Default privileges that give another role only SELECT: init refuses, and beside the `ALTER DEFAULT PRIVILEGES ... REVOKE` it offers, a sentence says that other tables are affected too | 1 |
| PG-L2-06 | operator-class-reach.test.ts | A CHECK that calls satisfies_hash_partition on a table partitioned with an operator class that is not built in: not supported, and the class's hash function does not run | 2 |
| PG-L2-07 | operator-class-reach.test.ts | An insert that leaves out a column whose default makes that call is refused, and the function does not run | 2 |
| PG-L3-04 | json-operator-class.test.ts | PG-L3-02 where json appears only inside the CHECK, in no column | 3 |
| PG-L3-05 | operator-class-reach.test.ts | A default class of a type that json is cast to without a function (binary coercible), reached by array_position over json: not supported, and the class's function does not run | 3 |
| PG-L3-06 | operator-class-reach.test.ts | A default hash class for json, reached by hash_array over an array made inside the CHECK: the same | 3 |

Runs before the second build, on the branch's first fixes: on Postgres 16, 17 and 18, PG-L2-06 and
PG-L3-05 fail (supported; the function ran as `chopmark_writer` in the preview and in the apply), and
so does PG-L2-07 (the function ran in the preview). PG-L3-04 and PG-L3-06 pass: the first fixes cover
them, and they stay as regression tests. PG-L1-10 fails on Postgres 16, the one version it ran on. A
second installation under another `--role-prefix` is held by PG-P13-03 and -04 in
`../init-closing.test.ts`, which pass with the new check of grants.

### Third round (`IS JSON` is allowed, by the owner's decision; written before that build)

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L2-08 | json-code.test.ts | `CHECK (doc IS JSON)` on a text column (Postgres 16 and later, as all of this round): supported with no reason, and an update of another column is applied as reviewed | 2 |
| PG-L2-09 | json-code.test.ts | The same for IS JSON OBJECT, ARRAY, SCALAR, WITH UNIQUE KEYS, and IS NOT JSON | 2 |
| PG-L2-10 | json-code.test.ts | The same for IS JSON OBJECT on a json and on a jsonb column | 2 |
| PG-L2-11 | json-code.test.ts | IS JSON over a call of another role's function: not supported, and the function does not run as the writer | 2 |
| PG-L2-12 | json-code.test.ts | IS JSON over a cast to a user domain whose CHECK calls a user's function: the same | 2 |
| PG-L2-13 | json-code.test.ts | IS JSON over JSON_OBJECT of an enum with a user's cast to json: the same | 2 |
| PG-L2-14 | json-code.test.ts | IS JSON in one constraint, that JSON_OBJECT in a second: not supported, naming the second | 2 |

Runs before that build, on Postgres 16, 17 and 18: PG-L2-08 to -10 fail in every form, as every SQL/JSON
expression is refused ("holds a SQL/JSON expression"). PG-L2-11 to -14 pass, and must keep passing:
each first shows that the function runs when the table's owner updates the row.

### Fourth round (after a second review of the fixes; written before their next build)

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L1-11 | marker-gap.test.ts | Default privileges on schemas and, in the schema chopmark, on tables: beside the two statements it offers, the refusal says what each also changes | 1 |
| PG-L1-12 | marker-gap.test.ts | A right held with grant option and granted on: beside `REVOKE ... CASCADE`, the refusal says that it also takes away what that role granted to others | 1 |
| PG-L2-15 | operator-class-reach.test.ts | satisfies_hash_partition through VARIADIC, on a table named at run time, in a domain's CHECK, in a stored generated column, in an index predicate: each not supported | 2 |
| PG-L2-16 | json-code.test.ts | IS JSON on a bytea column stays not supported | 2 |
| PG-L2-17 | json-code.test.ts | An insert that leaves out a column whose default is IS JSON over a constant is previewed and applied | 2 |
| PG-L3-07 | operator-class-reach.test.ts | A CHECK that compares rows through a user's class that is not a default one: not supported, and its function does not run | 3 |
| PG-L3-08 | operator-class-reach.test.ts | The same for IN over ten constants in a virtual generated column, through a hash class that is not a default one (Postgres 18) | 3 |
| PG-L3-09 | operator-class-reach.test.ts | An insert that leaves out a column whose default compares rows of pg_namespace, whose aclitem column has a user's default class: refused, and its function does not run | 3 |
| PG-L3-10 | operator-class-reach.test.ts | A CHECK that compares rows of integers stays supported, and an update is applied | 3 |

Runs before that build: PG-L3-07 and PG-L3-09 fail on Postgres 16, 17 and 18 and PG-L3-08 on 18 (it
skips before): the function ran as `chopmark_writer`. PG-L1-11 and -12 fail on 16, the one version they
ran on: the sentence is missing. PG-L2-15 to -17 and PG-L3-10 pass on 16, 17 and 18, and must keep passing.

### Fifth round (a foreign key's implicit cast, after a third review; written before the build)

Lead 4 is this round's own: a role that is not a superuser owns an enum, a function and an implicit cast
from the enum. On Postgres 16 and 17 the cast is to text. Postgres 18 refuses that key ("key columns
are not both collatable"), so there the cast is to an integer. The reverse, a text column that
references an enum key, has no case: Postgres 16, 17 and 18 refuse to make such a key.

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L4-01 | foreign-key-cast.test.ts | A table whose foreign key needs a user's implicit cast: not supported, and the cast's function does not run for an update of another column | 4 |
| PG-L4-02 | foreign-key-cast.test.ts | The same where the column is of a domain over the enum | 4 |
| PG-L4-03 | foreign-key-cast.test.ts | An insert into that table is refused, and the function does not run, as any role | 4 |
| PG-L4-04 | foreign-key-cast.test.ts | A delete from the referenced table is refused, and the function does not run, as any role | 4 |
| PG-L4-05 | foreign-key-cast.test.ts | A key from an integer to a bigint column stays supported: an update, an insert and a delete from the referenced table apply | 4 |
| PG-L4-06 | foreign-key-cast.test.ts | A column of that enum in no foreign key stays supported, and the function does not run | 4 |
| PG-L4-07 | foreign-key-cast.test.ts | A key between two columns of one enum type, whose cast to text is for assignment only, stays supported, and the function does not run | 4 |

Runs before the build, on Postgres 16, 17 and 18: PG-L4-01 and -02 fail (the function ran as
`chopmark_writer`, in the preview and in the apply), PG-L4-03 and -04 fail (it ran as the tables' owner, in
both), and PG-L4-05 to -07 pass and must keep passing.

### Sixth round (a primary key's implicit cast; written after the build that fixed it)

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L4-08 | primary-key-cast.test.ts | A primary key of an enum with a user's implicit cast to text, which "key = $1" with no type on the parameter reaches: not supported, and the cast's function does not run | 4 |
| PG-L4-09 | primary-key-cast.test.ts | The same for a domain over that enum | 4 |
| PG-L4-10 | primary-key-cast.test.ts | The same for an array of an enum, where the cast is from the array | 4 |
| PG-L4-11 | primary-key-cast.test.ts | An integer key where a user's implicit cast from integer to an enum exists: supported, an update applies, and nothing runs | 4 |
| PG-L4-12 | primary-key-cast.test.ts | An enum key with no cast, and one whose cast to text is for assignment only: the same | 4 |

Runs on Postgres 16, 17 and 18: on the build before the fix (78e33f7) PG-L4-08 to -10 fail (the function ran
as `chopmark_writer`, in the preview and in the apply that committed) and PG-L4-11 and -12 pass; on the
fixed build all pass.

### Seventh round (a key's cast by a built-in polymorphic function, after a fourth review; written before the build)

The key's implicit cast is made with quote_literal(anyelement) or to_jsonb(anyelement), which finds the
type's cast to text or to json, a user's function, when it runs. Postgres 18 refuses a key between a
column with a collation and one without, so there PG-L4-14 and PG-L4-17 use a jsonb key and PG-L4-13
skips. An enum key whose cast to text is by a built-in IMMUTABLE function has no case: Postgres 16, 17
and 18 have no such function that takes an enum and returns text.

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| PG-L4-13 | cast-through-built-in.test.ts | An insert into a table whose foreign key casts by quote_literal: refused, the table not supported, and the user's cast to text does not run | 4 |
| PG-L4-14 | cast-through-built-in.test.ts | A delete of an unused row from the table such a key references: refused, and the user's cast does not run | 4 |
| PG-L4-15 | cast-through-built-in.test.ts | PG-L4-13 for a key that casts by to_jsonb, which finds the cast to json | 4 |
| PG-L4-16 | cast-through-built-in.test.ts | A primary key with an implicit cast by quote_literal: not supported, and the user's cast does not run in the lookup | 4 |
| PG-L4-17 | cast-through-built-in.test.ts | The type's owner adds the cast that the built-in function finds after the proposal: it does not run at apply | 4 |
| PG-L4-18 | cast-through-built-in.test.ts | Keys that need only a built-in cast (integer to numeric, varchar to text) stay supported: an insert and a delete from the referenced table apply | 4 |

Runs before the build, on Postgres 16, 17 and 18: PG-L4-13 to -15 fail (the function ran as the tables'
owner, in the preview and in the apply), PG-L4-16 fails (it ran as `chopmark_writer`, and the proposal was
then refused for want of the row), PG-L4-17 fails (it ran as the tables' owner in the apply), and PG-L4-18
passes and must keep passing.

## The third audit's leads 4 and 6 (written before the fix)

Lead 6: init in a cloned repository followed a link named `.chopmark/serve.lock` and wrote its process
id over the file the link points to. Lead 4: MySQL init, given a socket and no `socket-peer-uid`, took
the expected user from whoever listens there and then sent that listener the owner's login. (PG-L4 above is
another lead, of the fixes' own review.) The wanted behaviour is the owner's. DD-L6-01 to -18 are in
`../data-dir-links.test.ts` (Postgres), DD-L6-19 to -21 in `data-dir-links.test.ts` and MY-L4 in
`socket-first-contact.test.ts`. New helpers: `../helpers/links.ts` and `helpers/other-user.ts`.

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| DD-L6-01 | ../data-dir-links.test.ts | init in a git clone whose `.chopmark/serve.lock` is a link, with nothing listening at the address: refused, naming `serve.lock` as a link; the target keeps its content, mode and modification time | 6 |
| DD-L6-02 | ../data-dir-links.test.ts | The same with a database that answers: nothing is made in the directory or the database | 6 |
| DD-L6-03 | ../data-dir-links.test.ts | A link to a file that does not exist: refused, and the file is not made | 6 |
| DD-L6-04 | ../data-dir-links.test.ts | A `serve.lock` with a second hard link: refused, and the file keeps its content | 6 |
| DD-L6-05, -06 | ../data-dir-links.test.ts | A `serve.lock` that is a folder, or a named pipe: refused as not a plain file | 6 |
| DD-L6-07 | ../data-dir-links.test.ts | `init --replace` with a linked `serve.lock`: refused; the directory and the roles' passwords stay | 6 |
| DD-L6-08 | ../data-dir-links.test.ts | serve with a linked `serve.lock`: refused | 6 |
| DD-L6-09 | ../data-dir-links.test.ts | `config.json.next` as a link, when `init --replace` moves records aside: refused, naming it; nothing is written through it, and the directory and the roles' passwords stay | 6 |
| DD-L6-10, -11 | ../data-dir-links.test.ts | The same for a folder, and for a named pipe | 6 |
| DD-L6-12 | ../data-dir-links.test.ts | `moving-aside.json` as a link to a file that does not exist: the same, and the file is not made | 6 |
| DD-L6-13 | ../data-dir-links.test.ts | `moving-aside.json` as a named pipe: refused, naming it, with no wait on it | 6 |
| DD-L6-14 | ../data-dir-links.test.ts | A plain `config.json.next` left by an interrupted run: `init --replace` goes on, and the left file is replaced, not written into | 6 |
| DD-L6-15 | ../data-dir-links.test.ts | Control: a plain `moving-aside.json` left by an interrupted run still stops `init --replace` | 6 |
| DD-L6-16 | ../data-dir-links.test.ts | No `--dir` and no `CHOPMARK_DIR`, and `.chopmark` is a link (to a folder; to nothing): refused, saying to pass `--dir`; nothing is written | 6 |
| DD-L6-17 | ../data-dir-links.test.ts | Control: `--dir` or `CHOPMARK_DIR` that names a link to a folder works | 6 |
| DD-L6-18 | ../data-dir-links.test.ts | Control: a first init, an init after a failed one that left a plain `serve.lock`, `init --replace` and serve | 6 |
| DD-L6-19 | data-dir-links.test.ts | DD-L6-01 for the MySQL init over a socket; no login is sent | 6 |
| DD-L6-20 | data-dir-links.test.ts | The same over TLS to a port where nothing listens | 6 |
| DD-L6-21 | data-dir-links.test.ts | The same for a socket that does not exist and no `socket-peer-uid`: the link is what init names | 6 |
| MY-L4-01 | socket-first-contact.test.ts | A socket served by init's own user, no `socket-peer-uid`: init goes on to the login and names the user and the uid | 4 |
| MY-L4-02 | socket-first-contact.test.ts | The same with a real server: set up, the uid recorded, the user named | 4 |
| MY-L4-03 | socket-first-contact.test.ts | A socket served by another user and no terminal (also with "yes" waiting in a pipe): no login bytes, not 0, and `socket-peer-uid=<uid>` named | 4 |
| MY-L4-04 | socket-first-contact.test.ts | The same in a terminal: init asks before it sends anything, showing the socket, the user and the uid; "no" or an empty answer sends nothing | 4 |
| MY-L4-05 | socket-first-contact.test.ts | The same, confirmed: init goes on to the login | 4 |
| MY-L4-06 | socket-first-contact.test.ts | `init --replace`, no `socket-peer-uid`, another uid recorded: refused, naming the recorded uid; no login bytes; config.json stays | 4 |
| MY-L4-07 | socket-first-contact.test.ts | Control: the same with an explicit `socket-peer-uid`: goes on | 4 |
| MY-L4-08 | socket-first-contact.test.ts | Control: `init --replace` where the recorded uid is the socket's user | 4 |
| MY-L4-09, -10 | socket-first-contact.test.ts | Controls: the right `socket-peer-uid` sets Chopmark up; a wrong one is refused with no login bytes | 4 |

MY-L4-03 to -05 run the listener as `nobody` through `sudo -n`, and skip where that does not work.

### Runs (leads 4 and 6, before the fix, on macOS with Postgres 17 and MySQL 26.10)

- DD-L6-01, -02, -04, -07, -08, -19 and -20 fail: the file outside held only a process id. DD-L6-03 fails:
  the link's target was made.
- DD-L6-05 and -06 fail on the message alone: init refused already, with the system's error ("Is a
  directory", "Operation not supported"). DD-L6-21 fails on the message alone: init names the socket, as it
  looks at the socket before it takes the lock, and the file outside is not touched.
- DD-L6-09 fails: the new configuration, with both roles' passwords, was in the file outside. DD-L6-10
  fails: init ran its SQL, gave the roles new passwords, and only then failed, without naming the entry.
  DD-L6-11 fails: after its SQL, init waited on the pipe until the test ended it. DD-L6-12 fails: the
  link's target was made. DD-L6-13 fails: init waited on the pipe. DD-L6-14 fails: init wrote into the left
  file. DD-L6-16 fails: init ended with 0 and set Chopmark up through the link.
- MY-L4-01 and -02 fail: init went on and named no user. MY-L4-06 fails: the listener got the password.
- MY-L4-03 to -05 skip on this machine, so they were not observed with a real second user. In a simulation
  outside the repository (init was told that the listener is `nobody`), all three fail: the listener got the
  password, and nothing was asked. Against a stand-in that asks as wanted, they pass.
- The controls pass: DD-L6-15, -17 and -18, MY-L4-07 to -10.

## The third audit's lead 5 (written before the fix)

The Claude plugin, the Cursor plugin and the Gemini extension start the server with npx, in a folder the
host chooses. When that is the open project, the project's files choose what runs. The wanted behaviour is
the owner's: npm's working folder is never the open project. These are not conformance tests: they need no
build and no database, so they live in `tools/plugin-launch.test.mjs`, and `AFTER_BASELINE` does not name them.

```sh
node --test tools/plugin-launch.test.mjs
```

PL-L5-11 to -18 start the real package from the public npm registry, once for each of the three and once for the
README's entry for any client, with an empty
home and npm cache, and with `version` in the place of `mcp`. They skip when the registry cannot be reached or
the version in `Cargo.toml` is not published yet. `CHOPMARK_TEST_NPM=reachable` makes the first a failure,
`CHOPMARK_TEST_NPM=required` both. The other cases need no network.

| Case | Where | What it pins |
| --- | --- | --- |
| PL-L5-01, -02, -03 | tools/plugin-launch.test.mjs | Claude, Cursor, Gemini: the launch line, started with a project open, starts npx in a folder outside that project (a stand-in for npx writes its folder down) |
| PL-L5-04 | tools/plugin-launch.test.mjs | Claude, with no `CLAUDE_PLUGIN_ROOT`: the same |
| PL-L5-05 | tools/plugin-launch.test.mjs | Control: each launch line gives npx the version in `Cargo.toml` once, and ends with `mcp` |
| PL-L5-06, -07 | tools/plugin-launch.test.mjs | The Claude and the Cursor README say that npx starts outside the project, that your own npm settings still apply, and that `npx chopmark init` or `serve` typed in a project reads its `.npmrc` and `node_modules`, so only in a project you trust |
| PL-L5-08 | tools/plugin-launch.test.mjs | The Claude README does not say that nothing is installed from `package-lock.json` |
| PL-L5-09 | tools/plugin-launch.test.mjs | `README.md` or `docs/NOTES.md` says the limit of `npx chopmark init` and `serve` typed in a project |
| PL-L5-10 | tools/plugin-launch.test.mjs | Control: each manifest has one server, chopmark, with a command and arguments |
| PL-L5-11 | tools/plugin-launch.test.mjs | Control: from an empty project, the real package runs |
| PL-L5-12 | tools/plugin-launch.test.mjs | Case A, the project has its own `node_modules/chopmark` of this version: the real package runs, not that one |
| PL-L5-13 | tools/plugin-launch.test.mjs | Case A2, a file `node_modules/.bin/chopmark@<version>`: the same |
| PL-L5-14 | tools/plugin-launch.test.mjs | Case B, `.npmrc` names another registry: npm does not ask it, and the real package runs |
| PL-L5-15, -16 | tools/plugin-launch.test.mjs | Cases C and D, `.npmrc` sets `script-shell` or `node-options`: the project's program does not run, the real package does |
| PL-L5-17, -18 | tools/plugin-launch.test.mjs | Cases E and F, `node_modules/.bin/sh` or `node_modules/.bin/node`: the same |
| PL-R-01 | tools/plugin-launch.test.mjs | `README.md` has its seven entries (five written out, two links decoded), each `/bin/sh -c 'cd / && exec npx -y chopmark@<version> mcp'` with the version in `Cargo.toml` |
| PL-R-02 | tools/plugin-launch.test.mjs | Each of the seven, started with a project open, starts npx outside that project (the stand-in of PL-L5-01) |
| PL-R-03 | tools/plugin-launch.test.mjs | Each install link decodes to the entry of the same client |
| PL-R-04 | tools/plugin-launch.test.mjs | In the command for Claude Code, the name is not read as one more variable of `--env` |
| PL-R-05 | tools/plugin-launch.test.mjs | The npm entry of `docs/INTERFACE.md` has the same form |
| PL-R-06, -07 | tools/plugin-launch.test.mjs | `tools/listing-versions.mjs` passes on the documents as they are, and fails on another version, plain npx or an old link in one |
| PL-R-08 | tools/plugin-launch.test.mjs | The line `npx -y chopmark demo`, alone in a shell block, is allowed; `mcp` in its place, an option or a version after it, and the same words in a client entry are reported |

`tools/listing-versions.mjs`, which CI runs, compares the version in each launch line with `Cargo.toml`. It now
also finds the version inside a command line given to a shell.

### Runs (lead 5, before the fix, on macOS with Node 22.23.3 and npm 10.9.9)

- PL-L5-01 to -04 fail: npx started in the project's folder.
- PL-L5-06, -07 and -09 fail: the sentences are not there. PL-L5-08 fails: the README says that the plugin
  installs nothing from the lock file.
- PL-L5-12, -13, -15, -16, -17 and -18 fail for all three: the project's file ran. In PL-L5-16 the real package
  ran too. PL-L5-14 fails for all three: npm asked the project's registry, where nothing listens, and ended with 1.
- The controls pass: PL-L5-05, -10 and -11.
- On a copy with the launch lines and sentences as wanted, all pass.

PL-R-01 to -07 were written later, before the README's entries changed, and all seven failed on the entries as they were.

Runs after the fix of the plugins, before PL-R was written (same machine, with `CHOPMARK_TEST_NPM=reachable`): 34 checks, 34 pass, none skipped, in 22 to 27 s (two runs).

## The third audit's leads 4 and 6, second round (after an independent review; written before the build)

The review found more of the same class. A repository could still bring a link at the project's `.gitignore`
and `.mcp.json` or at `.chopmark/changes`, a `.chopmark/.gitignore` that ignores nothing, a
`moving-aside.json` that names a folder elsewhere, and a `config.json` whose recorded user id answered init's
question for the person. The question also took an answer typed before it was shown. And MySQL init said
"Nothing was changed" after its SQL had run. The wanted behaviour is the owner's.

| Case | Where | What it pins | Lead |
| --- | --- | --- | --- |
| DD-L6-22 | ../data-dir-links.test.ts | A first init with `.chopmark/changes` a link to a folder outside: refused, naming it, before any SQL; the folder stays as it was | 6 |
| DD-L6-23 | ../data-dir-links.test.ts | The same for a link to nothing: no roles are made, and the folder is not made | 6 |
| DD-L6-24, -25 | ../data-dir-links.test.ts | The same for a link to a file, and for a plain file | 6 |
| DD-L6-26 | ../data-dir-links.test.ts | `init --replace` with a linked `changes`: refused; the configuration and the roles' passwords stay | 6 |
| DD-L6-27 | ../data-dir-links.test.ts | serve with a `changes` that is a link to a folder, a link to nothing or a plain file: refused, and no old record outside is removed | 6 |
| DD-L6-28 | ../data-dir-links.test.ts | Control: an ordinary `changes` folder with init, `init --replace` and serve | 6 |
| DD-L6-29 | ../data-dir-links.test.ts | A planted `.chopmark/.gitignore` with `!*`: replaced, not written into, and init says so; `git add -A` stages neither the configuration nor the lock file | 6 |
| DD-L6-30 | ../data-dir-links.test.ts | A `.chopmark/.gitignore` that is a link to a file, a link to nothing or a folder: init and `init --replace` refuse, naming it, before any SQL | 6 |
| DD-L6-31 | ../data-dir-links.test.ts | git tracks `.chopmark/config.json`: `init --replace` warns, and says that it holds the roles' passwords | 6 |
| DD-L6-32 | ../data-dir-links.test.ts | Control: git ignores it: no warning, and Chopmark's own `.gitignore` is left alone | 6 |
| DD-L6-33 | ../data-dir-links.test.ts | A `moving-aside.json` whose folder is not one Chopmark makes (`..`, a separator, a whole path elsewhere, another name, empty): init refuses, says that Chopmark did not write it, and prints no command for it | 6 |
| DD-L6-34 | ../data-dir-links.test.ts | Control: the folder as Chopmark writes it, a whole path in the data directory: the commands are given as before | 6 |
| DD-L6-35 | ../data-dir-links.test.ts | No `--dir` and no `CHOPMARK_DIR`, and `.chopmark` is a link: serve refuses, saying to pass `--dir` | 6 |
| DD-L6-36 | ../data-dir-links.test.ts | Control: serve with `--dir` or `CHOPMARK_DIR` that names a link to a folder | 6 |
| DD-L6-37, -38 | ../project-files.test.ts | The project's `.gitignore` is a link to a file outside, or to nothing: the link and the target stay (the missing one is not made), init gives the line to add, writes `.mcp.json` and exits 0 | 6 |
| DD-L6-39 | ../project-files.test.ts | `.mcp.json` is a link to a JSON file outside: the link and the file stay, nothing of the file is copied or shown, init gives the address and the token to add and exits 0 | 6 |
| DD-L6-40 | ../project-files.test.ts | The same for a link to nothing: the file is not made | 6 |
| DD-L6-41 | ../project-files.test.ts | Links to a named pipe and to a file that is not JSON: the targets are not opened | 6 |
| DD-L6-42, -43 | ../project-files.test.ts | `.gitignore` or `.mcp.json` is itself a folder, or a named pipe: left as it is, init says what to add and exits 0 | 6 |
| DD-L6-44 | ../project-files.test.ts | Plain files are replaced, not written into; their other content and the mode of `.gitignore` stay | 6 |
| DD-L6-45 | ../project-files.test.ts | Control: neither file is there: both are written, and `init --replace` adds no second line | 6 |
| DD-L6-46 | data-dir-links.test.ts | MySQL init and `init --replace` with a linked `changes`: refused, and no login is sent | 6 |
| DD-L6-47 | data-dir-links.test.ts | DD-L6-37 and -39 together for MySQL init | 6 |
| DD-L6-48 | data-dir-links.test.ts | DD-L6-29 and -31 for MySQL init | 6 |
| DD-L6-49 | data-dir-links.test.ts | Control: MySQL init with ordinary files in a git repository | 6 |
| MY-L4-11 | socket-first-contact.test.ts | `init --replace`, no terminal, and `config.json` records the other user who serves the socket: refused, naming `socket-peer-uid=<uid>` and that it is the recorded one; no login bytes | 4 |
| MY-L4-12 | socket-first-contact.test.ts | The same in a terminal: init asks first and says that it is the recorded one; "no" sends nothing, a yes goes on | 4 |
| MY-L4-13, -14 | socket-first-contact.test.ts | "yes", or "no", typed before the question is shown is thrown away; the answer after it counts | 4 |
| MY-L4-15 | socket-first-contact.test.ts | Standard output in a file: the question is on the terminal, not in the file, and is answered there | 4 |
| MY-L4-16 | socket-first-contact.test.ts | Standard input is a terminal but not the controlling one: refused as without a terminal | 4 |
| MY-L4-17 | socket-first-contact.test.ts | Control: "yes" in a pipe while the person's terminal is there is no answer | 4 |
| MY-MSG-01 to -06 | init-after-sql.test.ts | init's connection is lost after its last GRANT, at six different checks: init does not say "Nothing was changed", says that the accounts or grants are there, and says to run init again | |
| MY-MSG-07 | init-after-sql.test.ts | Control: the connection is lost before the SQL: "Nothing was changed.", and no account is made | |

MY-L4-11 to -17 need the listener of another user, as MY-L4-03 to -05 do, and skip without it. MY-L4-03 now runs
init without a controlling terminal, so that it means the same on a person's machine as in CI. On every machine,
the unit test `who_may_be_sent_the_owners_login` in `src/engine/mysql/peer.rs` pins the decision: its row for a
recorded user that is not init's own said "go on" in round one, and now says "ask", or "refuse" with no terminal.

### Runs (second round, before the fix, on macOS with Postgres 17 and MySQL 26.10)

- DD-L6-22 to -25 fail: init made the roles (and in -23 then failed after its COMMIT). DD-L6-26 fails: the roles
  got new passwords. DD-L6-27 fails: serve removed the old record in the folder outside. DD-L6-46 fails: init
  went on to the login.
- DD-L6-29 fails: `git add -A` staged `config.json` and `serve.lock`. DD-L6-30 fails: init went on. DD-L6-31
  fails: no warning. DD-L6-48 fails: the planted file stayed. DD-L6-33 fails: init printed `rm` and `rmdir` for
  the folder outside. DD-L6-35 fails: serve started.
- DD-L6-37 and -47 fail: init wrote the ignore line into the file outside. DD-L6-38 fails: init made the file
  outside. DD-L6-39 fails: the JSON of the file outside was in the new `.mcp.json`. DD-L6-40 fails: the link was
  replaced. DD-L6-41 and -43 fail: init waited on the pipe until the test ended it. DD-L6-42 fails: init ended
  with 1 after its SQL. DD-L6-44 fails: `.gitignore` was written into.
- MY-MSG-01 to -06 fail: "Nothing was changed.", with both accounts there. The unit test in `peer.rs` fails.
- MY-L4-11 to -17 skip on this machine, so they were not observed with a real second user. In a simulation
  outside the repository (init was told that the listener is `nobody`): -11, -12, -13 and -16 fail, as the
  listener got the password; -14 fails, as init took the early "no"; -15 fails, as the question was in the file;
  -17 passes. Against a stand-in that asks as wanted, all seven pass, and so do MY-L4-03 to -05.
- The other controls pass: DD-L6-28, -32, -34, -36, -45 and -49, and MY-MSG-07. So do all cases of round one
  that ran.

Runs after the fix, on the same machine: DD-L6-22 to -49 and MY-MSG-01 to -07 pass, with round one's cases. MY-L4-03
to -05 and -11 to -17 skip here, and pass in the simulation. The simulation first failed -16: its wrapper ran
`/bin/sh`, which takes the terminal it is given as its controlling one. With a wrapper that does not, -16 passes.

## The third audit's leads 4 and 6, third round (after a second independent review; written before the build)

The second review found that the protections of the writes and of the login hold. But the warning that git could
record a secret could be avoided, text of a planted `moving-aside.json` reached the terminal, and a failure after
init's SQL did not say that the passwords were changed. The rulings are the owner's: R6-10 (init warns unless git
clearly says that the file is ignored and not tracked), R6-11 (a project file init cannot use does not hide the
outcome), R6-12 (the data directory always has Chopmark's own `.gitignore`), R6-13 (nothing of a
`moving-aside.json` is printed unchecked) and R-MSG-2 (a failure after the SQL says what was changed).

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| DD-L6-50, -51 | ../data-dir-links.test.ts | git tracks `.chopmark/CONFIG.JSON`, or `.Chopmark/config.json`, on a disk that does not tell letter case apart: `init --replace` warns, and the command it gives works when pasted | R6-10 |
| DD-L6-52 | ../data-dir-links.test.ts | init in a subfolder that looks like a bare repository, where the outer repository tracks the configuration: init warns, does not say "no git repository", and git runs no program the folder names | R6-10 |
| DD-L6-53 | ../data-dir-links.test.ts | Records are moved aside and the data directory had no `.gitignore`: it has Chopmark's own afterwards, and `git add --all` stages nothing of the directory | R6-12 |
| DD-L6-54 | ../data-dir-links.test.ts | A `moving-aside.json` that does not parse, in six ways: init and serve each give one fixed message that names the file, with no text of it and no parse error | R6-13 |
| DD-L6-55 | ../data-dir-links.test.ts | `from` and `to` hold sentences, or names of the usual form that are not this directory's: neither init nor serve prints them | R6-13 |
| DD-L6-56 | ../data-dir-links.test.ts | Format 2, a `startedAt` that is no time, or a field more: no commands, and nothing of the file is printed | R6-13 |
| DD-L6-57 | ../data-dir-links.test.ts | Control: a move that truly stopped half-way gets the commands that finish and undo it, from init and serve | R6-13 |
| DD-L6-58, -59, -60 | ../data-dir-links.test.ts | After init's COMMIT the configuration cannot be saved, the directory's `.gitignore` cannot be written, or the records cannot be moved: init says that the roles' passwords were already changed, that the data directory does not hold them, and to run `init --replace` again | R-MSG-2 |
| DD-L6-61 | ../project-files.test.ts | git tracks `.MCP.JSON` on a disk that does not tell letter case apart: as DD-L6-50 | R6-10 |
| DD-L6-62 | ../project-files.test.ts | As DD-L6-52, for `.mcp.json` | R6-10 |
| DD-L6-63 | ../project-files.test.ts | The same folder with no repository around it: not "no git repository"; the cautious warning for both files, with what each holds and how to check | R6-10 |
| DD-L6-64 | ../project-files.test.ts | The repository's `.gitignore` is a link, and the one in the subfolder lists `.mcp.json` and undoes that: init warns | R6-10 |
| DD-L6-65 | ../project-files.test.ts | git cannot be run in a repository, or `.git` leads nowhere: the cautious warning for both files | R6-10 |
| DD-L6-66 | ../project-files.test.ts | Control: init and `init --replace` in a fresh repository, in a folder of one, and outside any: no warning; "no git repository" only outside | R6-10 |
| DD-L6-67 | ../project-files.test.ts | git tracks the configuration and `.mcp.json` holds `[]`: the file stays, init gives the entry, its closing lines and the warning, and exits 0 | R6-11 |
| DD-L6-68 | ../project-files.test.ts | `.mcp.json` is not JSON, not UTF-8, has an `mcpServers` that is no object, or cannot be read: the same, and its content is not shown | R6-11 |
| DD-L6-69 | ../project-files.test.ts | A Latin-1 `.gitignore` in an ordinary repository: it stays, init gives the line, warns about `.mcp.json` with the token, and exits 0 | R6-11 |
| DD-L6-70 | ../project-files.test.ts | The same where git tracks the configuration: both warnings | R6-11 |
| DD-L6-71 | ../project-files.test.ts | A `.gitignore` that cannot be read: as DD-L6-69 | R6-11 |
| DD-L6-72 | ../project-files.test.ts | The project folder cannot be written: neither file is made, init gives both by hand and exits 0 | R6-11 |
| DD-L6-73 | data-dir-links.test.ts | DD-L6-52 and -62 together for MySQL init | R6-10 |
| DD-L6-74 | data-dir-links.test.ts | DD-L6-67 and -70 together for MySQL init | R6-11 |
| DD-L6-75 | data-dir-links.test.ts | DD-L6-53 for MySQL init | R6-12 |
| MY-MSG-08, -09, -10 | init-after-sql.test.ts | DD-L6-58 to -60 for MySQL init: the accounts' passwords | R-MSG-2 |

DD-L6-50, -51 and -61 skip where the temporary folder tells letter case apart, as on Linux. DD-L6-71, -72 and one
part of -68 need a user other than root. The cautious warning is looked for in the ruling's words, "could not
confirm that `<file>` is kept out of git". Where a case accepts either form, a clear answer that git tracks the
file, or does not ignore it, is as good.

No case reaches two failures of a move that come after the new configuration is in place: the flush of the folder,
and removing the marker. The data directory does hold the new passwords then, so the words of R-MSG-2 would not be
true there. The unit tests in `src/replace.rs` cover those steps.

### Runs (third round, before the fix, on macOS with Postgres 17 and MySQL 26.10)

- DD-L6-50 and -61 fail: no warning. DD-L6-51 fails: "pathspec '.chopmark/config.json' did not match any files".
- DD-L6-52 fails: no warning about the configuration. DD-L6-62, -63 and -73 fail: "no git repository". DD-L6-64 and
  -65 fail: no warning.
- DD-L6-53 and -75 fail: no `.gitignore` in the data directory.
- DD-L6-54 fails: the planted sentence is in the parse error. DD-L6-55 fails: the sentences in `from` and `to` are
  printed. DD-L6-56 fails: the file is taken for Chopmark's own, and commands are given.
- DD-L6-58 to -60 and MY-MSG-08 to -10 fail: the error names the file or the folder, and says nothing of the
  passwords, which were changed.
- DD-L6-67 to -72 and -74 fail: init exits 1 and names only the file it could not use.
- The controls DD-L6-57 and -66 pass, and so do all cases of the first two rounds in these files.

Runs after the fix, on the same machine: DD-L6-50 to -75 and MY-MSG-08 to -10 pass, with the cases of the first two
rounds in these files. The cases of `socket-first-contact.test.ts` that need a listener of another user skip here.

## The third audit's leads 4 and 6, fourth round (after a final check; written before the build)

The final check found that the third round closes what it was for, and four things around it. Commands in the cautious
warning ran a program that a cloned folder names, when a person pasted them. Only one of two tracked names of a file
was named. The token could be written under a name that the ignore line does not match. Text of a planted
`config.json` read as a sentence of Chopmark's own. The rulings are the owner's: R6-14 (the cautious warning gives no
command), R6-15 (every tracked name is named), R6-16 (no secret is written under a name the disk treats as another
entry's) and R6-17 (a value from `config.json` is shown as a value, and a command names exactly the path).

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| DD-L6-63, -65 | ../project-files.test.ts | Changed from the third round: the cautious warning had to say how to check; now init gives no git command and no setting for git's environment | R6-14 |
| DD-L6-76 | ../data-dir-links.test.ts | git tracks `.chopmark/CONFIG.JSON` and `.chopmark/config.json`, one file on this disk: `init --replace` names both, each with its command; after both, `git add -u` and `git add -A` stage nothing secret | R6-15 |
| DD-L6-77 | ../data-dir-links.test.ts | An entry that the disk takes for `config.json`, `changes`, `serve.lock` or `.gitignore` (letter case, a ligature, a long s): init refuses before any SQL, naming it, and changes nothing | R6-16 |
| DD-L6-78 | ../data-dir-links.test.ts | `.Chopmark` under the default path: init, `init --replace` and serve refuse, naming it | R6-16 |
| DD-L6-79 | ../data-dir-links.test.ts | serve refuses the entries of DD-L6-77 | R6-16 |
| DD-L6-80 | ../data-dir-links.test.ts | Control: on a disk that keeps the names apart, all of them are other files; init, `init --replace` and serve work and leave them alone | R6-16 |
| DD-L6-81 | ../data-dir-links.test.ts | Control: `--dir` that names `.Chopmark` as the disk holds it works | R6-16 |
| DD-L6-82 | ../data-dir-links.test.ts | serve's error for an engine it does not know: the planted name is in double quotes, with U+2800 as a token | R6-17 |
| DD-L6-83 | ../data-dir-links.test.ts | serve's error for settings of an earlier version: the same for trigger, column and table names | R6-17 |
| DD-L6-84 | ../data-dir-links.test.ts | "Earlier records" of `init --replace`: the same for the old database name, label and server identifier | R6-17 |
| DD-L6-85 | ../data-dir-links.test.ts | "it was set up for ..." after a move that stopped, from init and serve: a planted label is in double quotes, a blank character as its token; an ordinary label reads as before | R6-17 |
| DD-L6-86 | ../data-dir-links.test.ts | serve that starts writes U+2800 in the label as a token. Whether the label there is in double quotes is not pinned | R6-17 |
| DD-L6-87 | ../project-files.test.ts | A cloned subfolder looks like a bare repository and names a pager program: init says what it saw (`HEAD`, `objects`, `refs`), that git there would use the folder's own configuration, and what to do first; no command | R6-14 |
| DD-L6-88 | ../project-files.test.ts | As DD-L6-76 for `.mcp.json` with `.MCP.JSON`, and with a name that has a long s | R6-15 |
| DD-L6-89 | ../project-files.test.ts | An entry `.MCP.JSON`, or one with a long s, tracked or not: init leaves it, writes no token there, names it, gives the entry to add and exits 0 | R6-16 |
| DD-L6-90 | ../project-files.test.ts | Control: on a disk that keeps the names apart, init writes `.mcp.json` and leaves `.MCP.JSON` | R6-16 |
| DD-L6-91 | ../project-files.test.ts | Control: a folder name with quotes, spaces and shell syntax, or a dash first: each command, pasted, names exactly the file | R6-17 |
| DD-L6-92 | ../project-files.test.ts | A folder name with a line break or a control character: no command, and init says to do it by hand | R6-17 |
| DD-L6-93 | ../project-files.test.ts | A folder name with U+2800, U+00A0 or U+202E: a command that is given works; without one, init says to do it by hand | R6-17 |
| DD-L6-94 | data-dir-links.test.ts | DD-L6-63 for MySQL init | R6-14 |
| DD-L6-95 | data-dir-links.test.ts | MySQL init refuses `.chopmark/CONFIG.JSON` and `.Chopmark`, and sends no login | R6-16 |
| DD-L6-96 | data-dir-links.test.ts | DD-L6-84 for MySQL init, for the database name | R6-17 |
| DD-L6-97 | data-dir-links.test.ts | DD-L6-89 for MySQL init, for `.MCP.JSON` | R6-16 |

A unit test in `src/term.rs` pins the characters that are written as tokens. DD-L6-76 to -79, -88, -89, -95 and -97
skip, or leave out a name, where the disk takes the names for different files. DD-L6-80 and -90 run only there.

DD-L6-50 and -51 of the third round still expect a warning and exit 0 where the disk itself holds `CONFIG.JSON` or
`.Chopmark`. R6-16 says that init refuses there, so those two have to change with the fix. So do the expectations in
`init.test.ts`, `init-replace-order.test.ts`, `identity.test.ts` and `mysql/identity-review.test.ts` that hold a name or
a label without double quotes.

### Runs (fourth round, before the fix, on macOS with Postgres 17 and MySQL 26.10)

- DD-L6-63, -65, -87 and -94 fail: init prints `git ls-files` and `git check-ignore` to paste, in a folder that looks
  like a repository with `GIT_CONFIG_COUNT=1 ...` before them.
- DD-L6-76 and -88 fail: only one of the two names is in the warning, with one command.
- DD-L6-77, -78 and -79 fail in every part: init ends with 0, and serve starts. DD-L6-95 fails: init goes on to the
  login. DD-L6-89 and -97 fail: the token is in `.MCP.JSON`, or in the name with a long s.
- DD-L6-82 fails for U+2800 only: ordinary spaces are in double quotes already. DD-L6-83, -84, -85 and -96 fail: the
  values have no double quotes, and U+2800 is printed as it is. DD-L6-86 fails: so it is in serve's first lines.
- DD-L6-92 fails: the command holds `<U+000A>`, `<U+001B>` or `<U+0007>`. DD-L6-93 fails for U+202E only, for the same
  reason; its other two parts pass, and a command that shows the new tokens would break them.
- The unit test in `src/term.rs` fails for each character that is new in the list. It was compiled and run apart from
  the crate, with the functions it calls.
- The controls DD-L6-81 and -91 pass, and so do all other cases in these files. DD-L6-80 and -90 were skipped: they
  have not run yet, and need a disk that tells the names apart.
- One of the two whole runs of `data-dir-links.test.ts` was ended by the runner's limit of 180 seconds, after the last
  case. The other took 65 seconds.

Runs after the fix, on the same machine: DD-L6-63, -65, -76 to -79, -81 to -84, -86 to -89 and -91 to -97 pass, with the
cases of the rounds before. DD-L6-80 and -90 skip here. DD-L6-50 and -51 were changed as said above: git still tracks the
other name, and the disk now holds the exact one. DD-L6-85 was written before R6-17 was narrowed to
leave ordinary values as they were; its ordinary half was then changed to expect the label unquoted, as
`init-replace-order.test.ts` also expects, and it passes. The older tests named above therefore did not have to change.

## Reads of tables with row-level security (written before the fix)

Chopmark's reader does not bypass row-level security, so a read can leave rows out, and nothing told the agent.
The wanted behaviour is in rulings R-RLS-13a to R-RLS-13e. Postgres only. A "secured" table below is one with row-level
security enabled. `describe` says it in a new field, `note`, of the table's entry. `read` says it in the `note` it has,
after today's sentence. The broader note names every secured table the reader can select from, and says that Chopmark
could not tell which the statement used.

| Case | Where | What it pins | Ruling |
| --- | --- | --- | --- |
| PG-RLS-01 | ../rls-reads.test.ts | A table with row-level security and no policy: no rows, and the read's note names the table and says rows may be hidden | 13b, 13c |
| PG-RLS-02 | ../rls-reads.test.ts | The same for a count, which is 0 | 13b, 13c |
| PG-RLS-03 | ../rls-reads.test.ts | A policy that shows the reader every row: the note is there too | 13c |
| PG-RLS-04 | ../rls-reads.test.ts | A policy that shows the reader some rows | 13c |
| PG-RLS-05 | ../rls-reads.test.ts | A table with `FORCE ROW LEVEL SECURITY` as well as `ENABLE` | 13b |
| PG-RLS-06 | ../rls-reads.test.ts | The table reached through a view that reads as its owner: the note names the table under the view | 13b |
| PG-RLS-07 | ../rls-reads.test.ts | The same view with `security_invoker` (Postgres 15 and later) | 13b |
| PG-RLS-08 | ../rls-reads.test.ts | A join with a plain table: only the secured table is named | 13b |
| PG-RLS-09 | ../rls-reads.test.ts | A subquery | 13b |
| PG-RLS-10 | ../rls-reads.test.ts | A CTE | 13b |
| PG-RLS-11 | ../rls-reads.test.ts | A quoted name in mixed case, written as `describe` shows it | 13b |
| PG-RLS-12 | ../rls-reads.test.ts | A table of another schema, where `public` has a plain table of the same name | 13b |
| PG-RLS-13 | ../rls-reads.test.ts | Two secured tables in one statement: both are named | 13b |
| PG-RLS-14 | ../rls-reads.test.ts | A condition that is never true, so the plan leaves the table out: it is still named | 13b |
| PG-RLS-15 | ../rls-reads.test.ts | A function that reads the table: the note names it, or is the broader note | 13b |
| PG-RLS-16 | ../rls-reads.test.ts | A read cut at the row limit: the sentence on the limit comes first, as today, and the note follows | 13b |
| PG-RLS-17 | ../rls-reads.test.ts | Row-level security turned on and off while serve runs: `read` and `describe` follow, without a restart | 13a, 13b |
| PG-RLS-18 | ../rls-reads.test.ts | `describe` says it in `note` for each secured table; `reasons` stay as they are | 13a |
| PG-RLS-19 | ../rls-reads.test.ts | Control: `describe` of a plain table has the fields it has today | 13d |
| PG-RLS-20 | ../rls-reads.test.ts | Control: reads that use no secured table answer as today, also when its name is in a string, a comment, an alias or a CTE | 13d |
| PG-RLS-21 | ../rls-reads.test.ts | Control: a read of plain rows cut at the row limit has today's note | 13d |
| PG-RLS-22 | ../rls-reads.test.ts | Control: `FORCE` without `ENABLE` hides nothing, so the read has no such note | 13d |
| PG-RLS-23 | ../rls-reads.test.ts | Control: a refused read, a failed one and one past the time limit say what they say today | 13d, 13e |
| PG-RLS-24 | ../rls-reads.test.ts | Control: `propose` refuses a secured table with today's words | 13d |
| PG-RLS-25 | ../rls-reads.test.ts | Control: after its statement a read asks at most one question more than today's two | 13e |
| PG-RLS-26 | ../rls-reads.test.ts | `pg_locks` cannot be read: the rows are returned, with a note (the broader one, if the tables are found that way) | 13e |

### Runs (before the fix, on macOS with Postgres 15, 17 and 18)

- PG-RLS-01 to -17 and -26 fail: the rows are right, and the note is today's sentence alone.
- PG-RLS-18 fails: the entry has no `note`.
- The controls PG-RLS-19 to -25 pass.
- The three versions gave the same results. `compatibility.test.ts` passes on 17 and was not changed: it compares the
  rows of the read, not its note.

Runs after the fix, on the same machine: all 26 cases pass on Postgres 15, 17 and 18. PG-RLS-15 names the table. PG-RLS-26
gives the broader note. In PG-RLS-25 a read asks three questions after its statement, one more than before.

## The fixes after 0.4.1 (written before the fixes)

Five items: the MySQL lock race that MY-LOCK-04 met in CI, and four findings of a review of 0.4.1. Both engines. The
wanted behaviour is in rulings R-LOCK, R-UNDO, R-NAME, R-COUNT, R-EMIT and R-ACL. A row marked "control" passes before
the fixes and must still pass after them.

### Who holds the lock (R-LOCK)

Chopmark asks who holds a change's lock in one statement: the holder's id, then its user in the process list. The holder
can leave between the two, and Chopmark then called it "a session of another account". The proxy forces that moment: it
lets the first look through and holds the next command of the connection while the test changes who holds the lock.

| Case | Where | What it pins | Ruling |
|---|---|---|---|
| MY-LOCK-10 | lock-second-look | the holder leaves between the two looks: the approval says the lock was held a moment ago, is not held now, and to try again; never "another account"; approved again, the change is applied once | R-LOCK-1 |
| MY-LOCK-11 | lock-second-look | a session of Chopmark's own account takes the lock between the two looks: it is named, with its id | R-LOCK-1 |
| MY-LOCK-12 | lock-second-look | MY-LOCK-10 in a recovery round; no verdict in that round, a true one in a later round | R-LOCK-2 |
| MY-LOCK-13 | lock-second-look | the lock is free before the first look (control) | R-LOCK-1 |
| MY-LOCK-04 | once | changed: the process that did not get the lock says one of the two true sentences, never "another account" | R-LOCK-1 |
| unit | src/engine/mysql/apply.rs | `r_lock_1_...`: every pair of looks, and that the sentence says to try again | R-LOCK-1 |

### An undo the value limit would refuse (R-UNDO)

One change names at most 20,000 values, and so does its undo. The undo of a delete inserts every column of every deleted
row that the database does not compute, so a delete of 500 rows of 41 columns could be applied, promised an undo, and
then not be undone.

| Case | Where | What it pins | Ruling |
|---|---|---|---|
| UNDO-L10-01 | ../undo-limit.test.ts | 500 rows x 41 columns: propose's answer, status and the change's JSON say Chopmark cannot undo it, with 20,500 and 20,000 in one sentence | R-UNDO-1 |
| UNDO-L10-02 | ../undo-limit.test.ts | its page before approval says it where it says how rows come back, and in the bar; no undo is promised | R-UNDO-1 |
| UNDO-L10-03 | ../undo-limit.test.ts | its receipt and status after the apply say it; `propose_undo` is refused with the same numbers | R-UNDO-1 |
| UNDO-L10-04 | ../undo-limit.test.ts | nulls count, as `propose_undo` counts them | R-UNDO-1 |
| UNDO-L10-05 | ../undo-limit.test.ts | exactly 20,000: the undo is promised and puts every row back (control) | R-UNDO-2 |
| UNDO-L10-06 | ../undo-limit.test.ts | 500 x 40 and a generated column, which does not count: promised, and works (control) | R-UNDO-1 |
| UNDO-L10-07 | ../undo-limit.test.ts | 19,967 values: the page's words as before (control) | R-UNDO-1 |
| UNDO-L10-08 | ../undo-limit.test.ts | 500 x 41 and a generated column: the number said is 20,500, not 21,000 | R-UNDO-1 |
| UNDO-L10-09 | ../undo-limit.test.ts | an insert, with `maxRows` raised to 1,001 and a key of 20 columns: 1,001 rows cannot be undone, and it says so with 20,020 and 20,000; 1,000 rows, exactly the limit, can (added with the fix) | R-UNDO-1, R-UNDO-2 |
| UNDO-L10-20 | undo-limit | MySQL: an update of exactly 20,000 values, and its undo, which names as many (control) | R-UNDO-3 |
| UNDO-L10-21 | undo-limit | MySQL: a delete is refused, so none is promised an undo (control) | R-UNDO-3 |

### Line breaks in names, in the SQL init shows (R-NAME, R-COUNT)

MySQL init printed a name with a line break as it is, in four places, so the rest of the name began a line of its own
above the question. Postgres init writes such a name as `U&"...\000A..."`, which is also what it runs.

| Case | Where | What it pins | Ruling |
|---|---|---|---|
| NAME-L9-01 | init-names | ordinary names: the SQL shown is what 0.4.1 showed, line for line (control) | R-NAME-3 |
| NAME-L9-02 | init-names | a column's name, above the question: on one line with `<U+000A>`; a line below the SQL says what a token is and that the SQL that runs uses the real name | R-NAME-1, R-NAME-2 |
| NAME-L9-03 | init-names | a table's name; a carriage return and an escape in a column's | R-NAME-1, R-NAME-2 |
| NAME-L9-04 | init-names | with `--apply` the grants are on the real names | R-NAME-3 |
| NAME-L9-05 | init-names | "Accounts init replaces" | R-NAME-1 |
| NAME-L9-06 | init-names | "Already done", after a statement of init failed | R-NAME-1 |
| NAME-L9-07 | init-names | "Who else can write chopmark.applied": an account's name | R-NAME-1 |
| NAME-L9-08 | init-names | the section's number of statements and the question's agree, or the text says what the extra one is | R-COUNT-1 |
| NAME-L9-20 | ../init-names.test.ts | Postgres: a table's and a column's name, above the question (control) | R-NAME-4 |
| NAME-L9-21 | ../init-names.test.ts | Postgres: with `--apply` the grants are on the real names (control) | R-NAME-4 |

### A read that sends a message (R-EMIT)

Postgres's `pg_logical_emit_message(false, ...)` sends a message to the programs that read the database's change stream,
also from a read-only transaction that is rolled back, and everyone may call it by default. The cases read the stream
from a replication slot with Postgres's own `test_decoding` plugin, on a cluster with `wal_level = logical`. Postgres only.
Before the build, the call inside `query_to_xml` and the name written with Unicode escapes sent their messages through
`read` too.

| Case | Where | What it pins | Ruling |
|---|---|---|---|
| EMIT-L8-01 | ../logical-message.test.ts | `read` refuses the call by name, however the name is written, with the reason; no message in the stream | R-EMIT-1 |
| EMIT-L8-02 | ../logical-message.test.ts | the name in a string or a comment, an ordinary read, the advisory locks' refusal: as before (control) | R-EMIT-1 |
| EMIT-L8-03 | ../logical-message.test.ts | the transactional form leaves nothing (control) | R-EMIT-1 |
| EMIT-L8-04 | ../logical-message.test.ts | init finishes, and reports the right, what it allows, and the SQL that takes it from everyone | R-EMIT-2 |
| EMIT-L8-05 | ../logical-message.test.ts | serve's start says the same | R-EMIT-2 |
| EMIT-L8-06 | ../logical-message.test.ts | `describe` says the same, for the two routes the first check does not see | R-EMIT-2, R-EMIT-3 |
| EMIT-L8-07 | ../logical-message.test.ts | a function of this name with another signature is reported, with its own statement | R-EMIT-2 |
| EMIT-L8-08 | ../logical-message.test.ts | the SQL that `describe` gives takes every one of them from the reader | R-EMIT-2 |
| EMIT-L8-09 | ../logical-message.test.ts | with the right taken away, none of the three routes sends a message, and nothing is reported (control) | R-EMIT-3 |
| unit | src/message_docs_tests.rs | SECURITY, NOTES and INTERFACE say that a read can send such a message, and SECURITY no longer says the role "can only read" | R-EMIT-4 |

### Inherited access-control lists on macOS (R-ACL)

A folder on macOS can carry an entry that every file made in it inherits. Chopmark's private files have mode 0600, but an
inherited "allow read" entry lets another user read them all the same. The cases give a folder of their own such an entry
for `nobody` with `chmod +a` and read the lists with `ls -le`. They never become another user. All but ACL-L7-10 skip off
macOS, with the reason.

| Case | Where | What it pins | Ruling |
|---|---|---|---|
| ACL-L7-01 | ../file-access-lists.test.ts | init: the data directory, `changes`, `config.json` and `.mcp.json` carry no entry | R-ACL-1 |
| ACL-L7-02 | ../file-access-lists.test.ts | the lists of the folder above, the project and a file of the person's stay the same (control) | R-ACL-2 |
| ACL-L7-03 | ../file-access-lists.test.ts | init says in one line that it left inherited entries out | R-ACL-4 |
| ACL-L7-04 | ../file-access-lists.test.ts | `serve.lock`, and a change's record while pending and once applied | R-ACL-1 |
| ACL-L7-05 | ../file-access-lists.test.ts | a record's temporary file is never seen with content and an entry | R-ACL-1 |
| ACL-L7-06 | ../file-access-lists.test.ts | `init --replace` onto another database: the moved-aside folder and what is in it, the new `config.json`; `config.json.next` while init runs | R-ACL-1 |
| ACL-L7-07 | ../file-access-lists.test.ts | a `.mcp.json` that is there is replaced: no entry, the person's other servers kept | R-ACL-1 |
| ACL-L7-08 | ../file-access-lists.test.ts | a data directory an older version made: serve takes the entry off the directory, as it puts its mode right, and says so with the command that shows the list; a new record carries none | R-ACL-3 |
| ACL-L7-09 | ../file-access-lists.test.ts | the same with `init --replace` | R-ACL-3 |
| ACL-L7-10 | ../file-access-lists.test.ts | nothing inherited: nothing said, modes 0700 and 0600 (control, on every system) | R-ACL-4 |
| unit | src/acl_tests.rs, src/replace.rs | `r_acl_1_...`: each file and folder as it is made, and each temporary file before its rename | R-ACL-1 |

### Runs (before the fixes, on macOS with Postgres 16 and MySQL 26.10)

- `lock-second-look` and `once`: MY-LOCK-10, -11 and -12 fail with "another account"; MY-LOCK-13 and the changed
  MY-LOCK-04 pass. MY-LOCK-04 depends on timing: it failed once in 40 runs before.
- `undo-limit`: UNDO-L10-01 to -04 and -08 fail, the controls pass, on both engines.
- `init-names`: on MySQL NAME-L9-02 to -08 fail and -01 passes; on Postgres both pass.
- `logical-message`: EMIT-L8-01 and -04 to -08 fail, the three controls pass; the same on Postgres 15, 17 and 18.
- `file-access-lists`: ACL-L7-01 and -03 to -09 fail, the two controls pass.

### Runs (after the fixes, on the same machine)

- Every case above passes: the four Postgres files on Postgres 16, `logical-message` also on 15, 17 and 18, and the
  MySQL files.
- `lock-second-look`, `once` and `round4-recovery-lock`, twenty times in a row: 17 of 17 each time.
- One full run on Postgres 16: no failure.
- No case was changed for the fixes. UNDO-L10-09 was added.

## Round six of the fixes after 0.4.1: what a review of round five found

Written before the fixes. A row marked "control" passes before them. The Postgres files are named with `../`.

### The name check of `read` (R6-NAME-CHECK)

The check looks at the whole text, with nothing blanked. It stays a first check: READ-R6-06 pins what it cannot see.

| Id | File | What it checks | Ruling |
|---|---|---|---|
| READ-R6-01 | ../read-name-check.test.ts | `pg_logical_emit_message` after an E-string, a nested comment, two dollar-quoted strings and two quoted names: refused, and no message in the write-ahead log | R6-NAME-CHECK-1 |
| READ-R6-02 | ../read-name-check.test.ts | the name only in a string or a comment, in any letter case: refused | R6-NAME-CHECK-1 |
| READ-R6-03 | ../read-name-check.test.ts | the name as `U&"..."` with escapes, with and without `UESCAPE` | R6-NAME-CHECK-2 |
| READ-R6-04 | ../read-name-check.test.ts | the advisory locks in the forms of -01 | R6-NAME-CHECK-1, -3 |
| READ-R6-05 | ../read-name-check.test.ts | `pg_terminate_backend` and `pg_cancel_backend`: refused, and another session of the role lives | R6-NAME-CHECK-3 |
| READ-R6-06 | ../read-name-check.test.ts | a name joined inside `query_to_xml` passes the check, and its message is sent; with the right taken away Postgres refuses it (control, a known limit) | R6-NAME-CHECK-4 |
| READ-R6-07 | ../read-name-check.test.ts | ordinary reads in all of these forms (control) | R6-NAME-CHECK-1 |

### The right to send a message (R6-UPGRADE, R6-DESCRIBE, R6-DOC)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| UPG-R6-01 | ../message-right.test.ts | Postgres 16 and earlier: init, serve and `describe` say what to do before an upgrade to 17; no upgrade is run | R6-UPGRADE-1 |
| UPG-R6-02 | ../message-right.test.ts | Postgres 17 and later: nothing is said of an upgrade (control) | R6-UPGRADE-1 |
| DESC-R6-01 | ../message-right.test.ts | `describe` right after the `REVOKE`, and right after the right is given back | R6-DESCRIBE-1 |
| DESC-R6-02 | ../message-right.test.ts | a grant to the reader itself: `describe`'s statement names it, and takes the right away | R6-DESCRIBE-2 |
| DESC-R6-03 | ../message-right.test.ts | a role the reader is a member of: the same | R6-DESCRIBE-2 |
| DESC-R6-04 | ../message-right.test.ts | in both, serve's start names the right one (control) | R6-DESCRIBE-2 |
| DESC-R6-05 | ../message-right.test.ts | in both, so does `init --replace` (control) | R6-DESCRIBE-2 |
| unit | src/message_docs_tests.rs | `r6_upgrade_2_...` and `r6_doc_...`: the words of SECURITY.md, docs/NOTES.md and docs/INTERFACE.md | R6-UPGRADE-2, R6-DOC-1 to -3 |

Two cases expect the agent's new first words, "You have no tool that changes a table." (R6-DOC-3): the one on every status
in `../decide-forms.test.ts`, and STDIO-02.

### A record's digest (R6-DIGEST)

The edits are in `../helpers/edited-record.ts`. The digest has no key: whoever computes it again after an edit is not caught.

| Id | File | What it checks | Ruling |
|---|---|---|---|
| DIGEST-R6-01, -21 | ../record-digest.test.ts, record-digest | nine edits of a waiting update: a before value, an after value, the new value everywhere, an operation more, the table, the shape, the reason, the time, the digest. The page and `status` say it, it cannot be approved, nothing is written | R6-DIGEST-1, -3 |
| DIGEST-R6-02 | ../record-digest.test.ts | a delete's undo note and summary taken out | R6-DIGEST-3 |
| DIGEST-R6-03, -23 | ../record-digest.test.ts, record-digest | the Inbox, after serve starts again | R6-DIGEST-1 |
| DIGEST-R6-04, -24 | ../record-digest.test.ts, record-digest | an applied change that was edited: no undo is proposed; `status` says it, and not that nothing was written | R6-DIGEST-1 |
| DIGEST-R6-05, -25 | ../record-digest.test.ts, record-digest | an edit while the apply waits for a row lock: what was approved is written (control) | R6-DIGEST-3 |
| DIGEST-R6-06, -26 | ../record-digest.test.ts, record-digest | the keys in another order: the content is the same, and it is applied (control) | R6-DIGEST-3 |
| DIGEST-R6-07 | ../record-digest.test.ts | the agent's name and the estimate of the table's rows, which the digest leaves out: approved (control) | R6-DIGEST-1 |
| DIGEST-R6-08, -28 | ../record-digest.test.ts, record-digest | changes made by the release `CHOPMARK_TEST_RELEASE_COMMAND` names are approved and applied (control) | R6-DIGEST-2 |
| unit | src/record_digest_tests.rs | four records of release 0.4.0 give the digest they were stored with (control) | R6-DIGEST-2 |

### Names in what init prints (R6-PROSE, R6-INVISIBLE)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| PROSE-R6-01 | init-prose | "It was:", after a statement of init failed | R6-PROSE-1 |
| PROSE-R6-02 | init-prose | "Not supported: column ..." | R6-PROSE-1 |
| PROSE-R6-03 | init-prose | the table a foreign key points to | R6-PROSE-1 |
| PROSE-R6-04 | init-prose | a table that was not found | R6-PROSE-1 |
| PROSE-R6-05 | init-prose | "Tables with expressions of their owner" | R6-PROSE-1 |
| PROSE-R6-06 | init-prose | "Connected as", and the number of statements | R6-PROSE-1 |
| PROSE-R6-07 | init-prose | "Earlier records" | R6-PROSE-1 |
| PROSE-R6-08 | init-prose | "Could not connect to", and MySQL's own message | R6-PROSE-1 |
| PROSE-R6-21 | ../init-prose.test.ts | a refusal's user and database | R6-PROSE-1 |
| PROSE-R6-22 | ../init-prose.test.ts | "Connected as", and the number of statements | R6-PROSE-1 |
| PROSE-R6-23 | ../init-prose.test.ts | the notes on tables, whose names are in double quotes (control) | R6-PROSE-1 |
| PROSE-R6-24 | ../init-prose.test.ts | "Earlier records" (control) | R6-PROSE-1 |
| PROSE-R6-25 | ../init-prose.test.ts | Postgres 14 and 15: the other roles that can change Chopmark's | R6-PROSE-1 |
| PROSE-R6-26 | ../init-prose.test.ts | a role that cannot log in: "Already done", and the line for `pg_hba.conf` | R6-PROSE-1 |
| PROSE-R6-27 | ../init-prose.test.ts | "Could not connect to" | R6-PROSE-1 |
| NAME-R6-01 | init-names | eight characters that cannot be seen or look like a space, in the SQL: tokens, and the line below it | R6-INVISIBLE-1 |
| NAME-R6-02 | init-names | the same in "Already done" | R6-INVISIBLE-1 |
| NAME-R6-03 | init-names | with `--apply` the grants are on the real names (control) | R6-INVISIBLE-1 |
| NAME-R6-04 | init-names | another script, and a plain space: as they are (control) | R6-INVISIBLE-1 |
| NAME-R6-21 | ../init-names.test.ts | Postgres: the same characters are escapes in the SQL | R6-INVISIBLE-1 |
| NAME-R6-22 | ../init-names.test.ts | Postgres: with `--apply` the grants are on the real names (control) | R6-INVISIBLE-1 |
| NAME-R6-23 | ../init-names.test.ts | Postgres: accents, another script and a plain space: as they are (control) | R6-INVISIBLE-1 |

### Access-control list entries that only deny (R6-ACL)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| ACL-R6-01 | ../file-access-lists.test.ts | a `.gitignore` that cannot be replaced: no temporary file stays | R6-ACL-1 |
| ACL-R6-02 | ../file-access-lists.test.ts | a data directory whose entries all deny: not "can let other users in" | R6-ACL-2 |
| ACL-R6-03 | ../file-access-lists.test.ts | the sentence on inherited entries, when they only deny | R6-ACL-2 |
| ACL-R6-04 | ../file-access-lists.test.ts | one entry that denies and one that allows: it is still said (control) | R6-ACL-2 |
| ACL-R6-05 | ../file-access-lists.test.ts | an inherited entry that denies reading stops init after its SQL: what init says (control) | R6-ACL-2 |

### Runs of round six (before the fixes, on macOS with Postgres 16 and MySQL 26.10)

- Every case fails for its ruling's reason, and every control passes.
- `read-name-check` and `message-right` gave the same on Postgres 15, 17 and 18, but for UPG-R6-01 and -02, of which one
  is skipped on each. PROSE-R6-25 fails on Postgres 15.
- DIGEST-R6-08 and -28 pass with release 0.4.0, and with 0.4.1 before the fixes.

## Round seven of the fixes after 0.4.1 (rulings R7), written before the fixes

A second reviewer tried to get past the fixes of round six. "Control" marks a case that passed before the fixes. The
Postgres files are named with `../`; the others are in this folder.

### What an undo rests on (R7-UNDO, R7-EARLIER, R7-RECEIPT, R7-LISTS)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| UNDO-R7-01 | ../record-undo.test.ts | a delete, one value of `appliedRows` edited: no undo is proposed, for the record | R7-UNDO-1 |
| UNDO-R7-02, -22 | ../record-undo.test.ts, record-undo | an update, the row changed since, `appliedRows` set to what it is now: the later work stays | R7-UNDO-1 |
| UNDO-R7-03 | ../record-undo.test.ts | an insert, the same | R7-UNDO-1 |
| UNDO-R7-23 | record-undo | an insert, the same: MySQL has no undo of an insert (control) | R7-UNDO-1 |
| UNDO-R7-04 | ../record-undo.test.ts | `attempt.readBack` edited while the outcome is unknown, then recovery: a delete, an update, an insert | R7-UNDO-2 |
| UNDO-R7-24 | record-undo | the same for an update: recovery never calls a change applied on MySQL (control) | R7-UNDO-2 |
| UNDO-R7-05, -25 | ../record-undo.test.ts, record-undo | nothing edited: undone, values the database made included (control) | R7-UNDO-1 |
| UNDO-R7-06 | ../record-undo.test.ts | nothing edited, the outcome learned by recovery: undone (control) | R7-UNDO-2 |
| UNDO-R7-07, -27 | ../record-undo.test.ts, record-undo | changes applied by the release `CHOPMARK_TEST_RELEASE_COMMAND` names: undone (control) | R7-UNDO-1 |
| UNDO-R7-08 | ../record-undo.test.ts | `appliedRows` taken out: refused (control) | R7-UNDO-1 |
| EARLIER-R7-01, -21 | ../record-undo.test.ts, record-undo | an applied change with each of the three marks of the earlier rules, with a before value edited and without: no undo, for those rules | R7-EARLIER-1 |
| EARLIER-R7-02, -22 | ../record-undo.test.ts, record-undo | a waiting change, edited, with each mark: the page and `status` say why it is refused; it is never written | R7-EARLIER-1 |
| EARLIER-R7-03 | ../record-undo.test.ts | the marks there and empty: the record is called changed (control) | R7-EARLIER-1 |
| RECEIPT-R7-01, -21 | ../record-undo.test.ts, record-undo | the receipt of an edited change does not offer the undo | R7-RECEIPT-1 |
| RECEIPT-R7-02 | ../record-undo.test.ts | nor after an edit of `appliedRows`, or with a mark of the earlier rules | R7-RECEIPT-1 |
| LISTS-R7-01, -21 | ../record-undo.test.ts, record-undo | the Inbox marks an edited change while serve runs, unopened | R7-LISTS-1 |
| LISTS-R7-02, -21 | ../record-undo.test.ts, record-undo | History marks one too; on Postgres also after serve starts again | R7-LISTS-1 |

### The names `read` refuses, and the right to send a message (R7-UESCAPE, R7-WORDS, R7-REVOKE, R7-UPGRADE)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| READ-R7-01 | ../read-name-check.test.ts | a `U&"..."` name escaped with a control character: refused, and no message in the write-ahead log | R7-UESCAPE-1 |
| READ-R7-02 | ../read-name-check.test.ts | every one-byte escape character the server takes | R7-UESCAPE-1 |
| READ-R7-03 | ../read-name-check.test.ts | one of more than one byte: Postgres refuses it (control) | R7-UESCAPE-1 |
| READ-R7-04 | ../read-name-check.test.ts | a name spelled with escapes in a string, or in adjacent strings, that `query_to_xml` runs: a known limit, closed by taking the right away (control) | R7-UESCAPE-2 |
| READ-R7-05 | ../read-name-check.test.ts | the refusal says that the statement names the function, not that it calls it | R7-WORDS-1 |
| REVOKE-R7-01 | ../message-right.test.ts | everyone has the right from a role that is not the owner: what `describe` gives takes it away | R7-REVOKE-1 |
| REVOKE-R7-02 | ../message-right.test.ts | the reader has it from such a role | R7-REVOKE-1 |
| REVOKE-R7-03 | ../message-right.test.ts | several grants at once, one role with an odd name | R7-REVOKE-1 |
| REVOKE-R7-04 | ../message-right.test.ts | serve's start and `init` give the same statements | R7-REVOKE-1 |
| REVOKE-R7-05 | ../message-right.test.ts | the owner's own grants; another role keeps its grant (control) | R7-REVOKE-1 |
| REVOKE-R7-06 | ../message-right.test.ts | the reader gave the right on: the order, and `CASCADE` (added with the fix) | R7-REVOKE-1 |
| UPG-R7-01 | ../message-right.test.ts | Postgres 16 and earlier: before an upgrade, the right back to everyone, and every separate grant gone; no upgrade is run | R7-UPGRADE-1 |

`REVOKE ... GRANTED BY <another role>` fails on Postgres 15 to 18, for a superuser too: "grantor must be current user".
The `REVOKE` run after `SET ROLE <that role>` works. The cases do not pin the form, only what running it does.

### Names in what serve and init print (R7-PROSE, R7-TOKEN)

| Id | File | What it checks | Ruling |
|---|---|---|---|
| PROSE-R7-01 to -03 | privilege-prose | a table and a column, a database and a routine, a role: whole and in backquotes (control) | R7-PROSE-1 |
| PROSE-R7-21 | ../privilege-prose.test.ts | a role the reader is a member of | R7-PROSE-1 |
| PROSE-R7-22 | ../privilege-prose.test.ts | a table, and a column of another | R7-PROSE-1 |
| PROSE-R7-23 | ../privilege-prose.test.ts | a schema, and a function | R7-PROSE-1 |
| PROSE-R7-24 | ../privilege-prose.test.ts | what the reader owns | R7-PROSE-1 |
| PROSE-R7-25 | ../privilege-prose.test.ts | a type with a grant to the reader (control) | R7-PROSE-1 |
| PROSE-R7-26 | ../privilege-prose.test.ts | a table that inherits from a chosen one | R7-PROSE-1 |
| PROSE-R7-27 | ../privilege-prose.test.ts | a role that is a member of the reader (control) | R7-PROSE-1 |
| PROSE-R7-28 | ../privilege-prose.test.ts | the first of these from `init --replace` | R7-PROSE-1 |
| PROSE-R7-29 | ../privilege-prose.test.ts | an ordinary name (control) | R7-PROSE-1 |
| PROSE-R7-30 | ../privilege-prose.test.ts | what everyone may reach: tables, a column, a function (added with the fix) | R7-PROSE-1 |
| NAME-R7-01 | init-names | a line break in one column's name and the text `<U+000A>` in another's: shown as two names | R7-TOKEN-1 |
| NAME-R7-02 | init-names | the text alone is not shown as a line break is | R7-TOKEN-1 |
| NAME-R7-03 | init-names | with `--apply` the grants are on both names (control) | R7-TOKEN-1 |
| NAME-R7-21 | ../init-names.test.ts | Postgres: two such tables in "Tables for the agent" | R7-TOKEN-1 |
| NAME-R7-22 | ../init-names.test.ts | Postgres: the SQL, and the grants with `--apply` (control) | R7-TOKEN-1 |
| unit | src/r7_docs_tests.rs | the sentences of SECURITY.md, CHANGELOG.md, docs/NOTES.md, docs/INTERFACE.md and docs/DESIGN.md that were false or left something out | all |

### Runs of round seven (before the fixes, on macOS with Postgres 15 to 18 and MySQL 26.10)

- Every case fails for its ruling's reason, and every control passes.
- `read-name-check` and `message-right` gave the same on Postgres 15 to 18, but for UPG-R7-01, which is skipped on 17 and
  18. Postgres 17 and 18 do not take 0x0b as an escape character; 15 and 16 do.
- UNDO-R7-07 and -27 pass with release 0.4.0.

## Round eight of the fixes after 0.4.1 (rulings R8), written before the fixes

What was left, or new, when the second reviewer looked at round seven's fixes. "Control" marks a case that passed before
the fixes. The Postgres files are named with `../`; the others are in this folder.

| Id | File | What it checks | Ruling |
|---|---|---|---|
| LISTS-R8-01 | ../record-files.test.ts | a named pipe in place of a waiting change's record: the Inbox and the page of another change answer | R8-LIST-1 |
| LISTS-R8-02 | ../record-files.test.ts | one in place of a decided change's record: the same for History | R8-LIST-1 |
| LISTS-R8-03 | ../record-files.test.ts | a link to a named pipe is not followed | R8-LIST-1 |
| LISTS-R8-04 | ../record-files.test.ts | a link to a large file: the file is not read | R8-LIST-1 |
| LISTS-R8-05 | ../record-files.test.ts | a folder, a socket, a file that is no record: both lists answer and name the change (control) | R8-LIST-1 |
| LISTS-R8-06 | ../record-files.test.ts | with a folder in place of one record, an edit of another is still marked (control) | R8-LIST-1 |
| LISTS-R8-07 | ../record-files.test.ts | serve starts with a named pipe, or a link to one, in place of a record, and lists the other changes (added with the fix) | R8-LIST-1 |
| unit | src/store.rs | a record that does not parse is read once, and again only when its file changes | R8-LIST-1 |
| MARK-R8-01, -21 | ../record-undo.test.ts, record-undo | a decided change, edited, with each mark of the earlier rules, applied, rejected, stale, unknown and closed: the page, History and `status` call the record changed | R8-MARK-1 |
| MARK-R8-02, -22 | ../record-undo.test.ts, record-undo | the mark alone: nothing is said of an edit (control) | R8-MARK-1 |
| STATUS-R8-01 | ../record-undo.test.ts | a waiting change whose status was set to applied: not called changed, and its undo writes only covered values (control, a known limit) | documents |
| REVOKE-R8-01 | ../message-right.test.ts | everyone has the right from a role that is a superuser now: Chopmark says so, and what it gives works, or it gives no statement | R8-GRANTOR-1 |
| REVOKE-R8-02 | ../message-right.test.ts | the reader has it from such a role | R8-GRANTOR-1 |
| REVOKE-R8-03 | ../message-right.test.ts | run by that role itself, what is given leaves it a superuser | R8-GRANTOR-1 |
| REVOKE-R8-04 | ../message-right.test.ts | serve's start and `init` say it too, with the same statements | R8-GRANTOR-1 |
| REVOKE-R8-05 | ../message-right.test.ts | the role that gave the right has lost its grant option: Chopmark names it and gives no statement; with the option back, or as a member of the function's owner too, what is given works (added with the fix) | R8-GRANTOR-1 |
| unit | src/engine/postgres/privileges.rs | the printed transaction, and the sentence without SQL | R8-GRANTOR-1 |
| unit | src/model.rs | a record made before release 0.1 is told from a later one that was given its marks | R8-MARK-1 |
| unit | src/record_docs_tests.rs | what the documents leave out of these limits, and the Agent page's short reasons for a refused read | documents |

On Postgres 15 to 18 these take back a grant of a role that is a superuser now: the `REVOKE` as that role while it is no
superuser (`ALTER ROLE ... NOSUPERUSER`, and `SUPERUSER` after); the `REVOKE` as a new role that is a member of it, which
is dropped again; and giving the function to that role and back. These do not: a plain `REVOKE` of a superuser,
`SET ROLE <that role>` first, `GRANTED BY`, also run as that role, and a `REVOKE ... CASCADE` from that role. Run by that
role itself, the first way leaves it no superuser, and in a transaction it fails; the second works.

### Runs of round eight (before the fixes, on macOS with Postgres 15 to 18 and MySQL 26.10)

- Every case fails for its ruling's reason, and every control passes.
- `message-right` gave the same for these cases on Postgres 15 to 18.

## The one-command trial, `chopmark demo` (rulings R-DEMO-1 to R-DEMO-14), written before the command

The command starts a throwaway Postgres on a Unix socket, runs the real `init` and `serve`, sends one sample change, and
removes everything when it ends. The files are Postgres files, named with `../`. The cases need `python3`, which gives the
demo a terminal (`../helpers/demo.ts`). Only `demo-ports` uses the ports 7421 to 7430, and its cases skip when another
program has one of them.

| Id | File | What it checks | Ruling |
|---|---|---|---|
| DEMO-01 | ../demo.test.ts | the screen: a trial on a throwaway database that uses none of the person's databases, projects or agent settings | R-DEMO-8 |
| DEMO-02 | ../demo.test.ts | the version found, the Unix socket only, both tables, and that init ran | R-DEMO-8 |
| DEMO-03 | ../demo.test.ts | a sample change waits, the demo sent it and not an agent, nothing is written until the person approves | R-DEMO-8 |
| DEMO-04 | ../demo.test.ts | the address and the passphrase alone on their lines; the passphrase unlocks and approves | R-DEMO-8 |
| DEMO-05 | ../demo.test.ts | how to stop, and that everything is then removed | R-DEMO-8 |
| DEMO-06 | ../demo.test.ts | the line for an agent, as a shell reads it: a token file, the safe launch form with this version, `--env` before `--transport` | R-DEMO-8 |
| DEMO-07 | ../demo.test.ts | `chopmark mcp` with that file and address reaches the demo; its agent sees both tables | R-DEMO-8 |
| DEMO-08 | ../demo.test.ts | the token is not on the screen; the passphrase is in no file, the token in no log, neither in a command line | R-DEMO-8 |
| DEMO-09 | ../demo.test.ts | one folder of mode 0700 holds everything; the current and the home folder stay empty | R-DEMO-3 |
| DEMO-10 | ../demo.test.ts | no TCP listener but the review port, on loopback; Postgres has no listen address | R-DEMO-4 |
| DEMO-11 | ../demo.test.ts | init and serve are seen as child processes of the demo, of the same program | R-DEMO-5 |
| DEMO-12 | ../demo.test.ts | init's whole output is in a log in the folder | R-DEMO-5 |
| DEMO-13 | ../demo.test.ts | the owner of the database and its tables is no superuser, and is the role init connected as | R-DEMO-5 |
| DEMO-14 | ../demo.test.ts | the sample change's record: its client name, table, values and reason; nothing is written yet | R-DEMO-6 |
| DEMO-15 | ../demo.test.ts | `u` before the approval proposes nothing | R-DEMO-9 |
| DEMO-16 | ../demo.test.ts | approved on the page: applied, 1 row, the undo is offered | R-DEMO-9 |
| DEMO-17 | ../demo.test.ts | `u` and Enter: an undo that waits, and its address | R-DEMO-9 |
| DEMO-18 | ../demo.test.ts | the undo is approved, and the row is as it was | R-DEMO-9 |
| DEMO-19 | ../demo.test.ts | the sample is rejected: the demo says so and goes on | R-DEMO-9 |
| DEMO-20 | ../demo.test.ts | serve started by hand on the demo's data directory accepts it | R-DEMO-5 |
| DEMO-21 | ../demo-environment.test.ts | 21 hostile variables: the same screen, no connection to the canary Postgres or listener, no canary file touched, no child given a canary's value | R-DEMO-2 |
| DEMO-22 | ../demo-environment.test.ts | a git repository with `.chopmark`, `.gitignore` and `.mcp.json` as the current folder: nothing changes | R-DEMO-3 |
| DEMO-23 | ../demo-environment.test.ts | programs planted in `./node_modules/.bin`, first on `PATH`, never run | R-DEMO-13 |
| DEMO-24 | ../demo-environment.test.ts | a temporary folder with a space and a quote in its path | R-DEMO-3, R-DEMO-8 |
| DEMO-25 | ../demo-environment.test.ts | one whose path is too long for a socket: a private folder under `/tmp`, removed at the end | R-DEMO-3 |
| DEMO-26 | ../demo-environment.test.ts | macOS: an inherited access-control list entry is on nothing the demo makes | R-DEMO-3 |
| DEMO-31 | ../demo-ports.test.ts | all ten ports free: 7421 | R-DEMO-7 |
| DEMO-32 | ../demo-ports.test.ts | 7421 busy, and 7422 busy on `::1` alone: 7423 | R-DEMO-7 |
| DEMO-33 | ../demo-ports.test.ts | 7421 to 7429 busy: 7430 | R-DEMO-7 |
| DEMO-34 | ../demo-ports.test.ts | all ten busy: a refusal that offers `--port` | R-DEMO-7, R-DEMO-12 |
| DEMO-35 | ../demo-ports.test.ts | `--port` with all ten busy | R-DEMO-7 |
| DEMO-36 | ../demo-ports.test.ts | `--port` with a busy port: a refusal, and no other port is taken | R-DEMO-7 |
| DEMO-41 | ../demo-ending.test.ts | SIGINT: serve ends before Postgres, the folder goes last; exit 0, nothing left, the last lines | R-DEMO-10 |
| DEMO-42 | ../demo-ending.test.ts | SIGTERM | R-DEMO-10 |
| DEMO-43 | ../demo-ending.test.ts | SIGHUP | R-DEMO-10 |
| DEMO-44 | ../demo-ending.test.ts | Ctrl+C typed in the terminal, which reaches the children too | R-DEMO-10 |
| DEMO-45 | ../demo-ending.test.ts | more signals during the cleanup | R-DEMO-10 |
| DEMO-46 | ../demo-ending-early.test.ts | SIGINT as soon as the folder is there | R-DEMO-10 |
| DEMO-47 | ../demo-ending-early.test.ts | SIGINT while the cluster is made | R-DEMO-10 |
| DEMO-48 | ../demo-ending-early.test.ts | SIGINT as Postgres starts | R-DEMO-10 |
| DEMO-49 | ../demo-ending-early.test.ts | the terminal is closed | R-DEMO-10 |
| DEMO-51 | ../demo-leftovers.test.ts | a true leftover is removed, and nothing through a link in it | R-DEMO-11 |
| DEMO-52 | ../demo-leftovers.test.ts | its Postgres is stopped | R-DEMO-11 |
| DEMO-53 | ../demo-leftovers.test.ts | its serve, still running too, is stopped | R-DEMO-11 |
| DEMO-54 | ../demo-leftovers.test.ts | a link of the right name to a true leftover: both left, and named | R-DEMO-11 |
| DEMO-55 | ../demo-leftovers.test.ts | the right name without the marker: left and named; the marker under another name: left | R-DEMO-11 |
| DEMO-56 | ../demo-leftovers-live.test.ts | two demos side by side, each with its own folder and port | R-DEMO-11 |
| DEMO-57 | ../demo-leftovers-live.test.ts | a leftover's postmaster.pid with the process id of another Postgres: that one is not stopped | R-DEMO-11 |
| DEMO-58 | ../demo-leftovers-live.test.ts | the other Postgres's whole postmaster.pid in the leftover: the same | R-DEMO-11 |
| DEMO-61 | ../demo-refusals.test.ts | every other option, and a connection string: a usage error that names it | R-DEMO-1 |
| DEMO-62 | ../demo-refusals.test.ts | the help lists the command and its two options | R-DEMO-1 |
| DEMO-63 | ../demo-refusals.test.ts | no terminal, or standard input or output elsewhere | R-DEMO-12 |
| DEMO-64 | ../demo-refusals.test.ts | a temporary folder in a git repository | R-DEMO-12 |
| DEMO-65 | ../demo-refusals.test.ts | `--pg-bin` with an empty folder, an incomplete one, or none | R-DEMO-12 |
| DEMO-66 | ../demo-refusals.test.ts | `--pg-bin` with Postgres 13, which is never used | R-DEMO-12 |
| DEMO-67 | ../demo-refusals.test.ts | an option without a value, given twice, or with a port that is none | R-DEMO-1 |
| DEMO-68 | ../demo-refusals.test.ts | init and serve take neither `--pg-bin` nor a demo option | R-DEMO-1, R-DEMO-5 |
| unit demo_u1 | src/demo.rs | root is refused, nobody else is | R-DEMO-12 |
| unit demo_u2 | src/demo.rs | which variables a child is not given | R-DEMO-2 |
| unit demo_u3 | src/demo.rs | the usual places, below a root of the test's | R-DEMO-13 |
| unit demo_u4, _u5 | src/demo.rs | PATH without relative entries and `node_modules`, also through a link or `..` | R-DEMO-13 |
| unit demo_u6, _u7, _u8 | src/demo.rs | the newest of 14 to 18, read from each package's words, and only from a folder with all three programs | R-DEMO-13 |
| unit demo_u9, _u10 | src/demo.rs | the refusals without Postgres, and with only an older one | R-DEMO-12 |
| unit demo_d1 to _d8 | src/demo_docs_tests.rs | README's "Try it", INTERFACE, NOTES and the CHANGELOG | R-DEMO-14 |

DEMO-19, -53, -57 and -58 go a little further than the rulings' words: a rejected sample, a serve that outlives a killed
demo, and a leftover that names a process that is not its own. A folder of another user is not tested: it needs one.

### Runs (before the command, on macOS with Postgres 16)

- All 57 cases fail because the command and its options do not exist (`Unknown option --pg-bin.`, `Unknown command "demo".`);
  the 18 unit tests fail because the functions answer nothing and the documents do not name the command.
- Against a stand-in for the command, which is not in the repository, all 57 pass, in 25 s, and no file takes over 25 s. Eight faults put into it one at a time
  were each found by the case meant for it: variables passed on (-21), a TCP port (-10), an inherited entry (-26), Postgres
  stopped first (-41), `node_modules` searched (-23), a leftover stopped by its postmaster.pid alone (-57 and -58), a link
  followed (-54), and no marker asked for (-55).

### Round two: what a review of the command found (rulings R2), written before the fixes

"Before" says whether the case failed on the command as it was, or passed (control). A planted folder has the top files of a
leftover that a killed demo made (`../helpers/demo-planted.ts`).

| Id | File | What it checks | Ruling | Before |
|---|---|---|---|---|
| DEMO-71 | ../demo-planted.test.ts | a planted `cluster` that is a link to a running Postgres's data directory: that Postgres gets no signal, and answers | R2-LEFT-1 | fails |
| DEMO-72 | ../demo-planted.test.ts | that folder is named and left as it is | R2-LEFT-1 | fails |
| DEMO-73 | ../demo-planted.test.ts | `cluster` as a link to an empty folder: named and left | R2-LEFT-1 | fails |
| DEMO-74 | ../demo-planted.test.ts | the data directory as a link: named and left, and a serve that runs on it gets no signal | R2-LEFT-1, R2-LEFT-2 | fails |
| DEMO-75 | ../demo-planted.test.ts | a link one level deeper, `postmaster.pid` in a real `cluster`: named and left | R2-LEFT-1, R2-READ-1 | fails |
| DEMO-76 | ../demo-planted.test.ts | a `postgres` that only works in the leftover's cluster folder gets no signal | R2-LEFT-2 | fails |
| DEMO-77 | ../demo-planted.test.ts | a `postmaster.pid` of 4 MB, and one that is a link to 200 MB: not read, named and left | R2-READ-1 | fails |
| DEMO-78 | ../demo-planted.test.ts | a named pipe as the marker: named and left | R2-READ-1 | control |
| DEMO-79 | ../demo-planted.test.ts | a named pipe as the lock: named and left | R2-READ-1 | control |
| DEMO-80 | ../demo-planted.test.ts | a plain leftover is removed; one with links to a person's files too, and the files stay | R2-REMOVE-1 | control |
| DEMO-81 | ../demo-planted.test.ts | an empty folder with a demo's name is removed | R2-EMPTY-1 | fails |
| DEMO-82 | ../demo-planted.test.ts | one with content and no marker is named and left | R2-EMPTY-1 | control |
| DEMO-83 | ../demo-planted.test.ts | a named pipe as `postmaster.pid`: the demo does not wait on it | R2-READ-1 | fails |
| DEMO-84 | ../demo-planted.test.ts | SIGTERM and SIGINT in that moment: exit 0 | R2-SIGNAL-1 | fails |
| DEMO-85 | ../demo-swap.test.ts | the leftover is swapped for a link to a person's folder while the demo waits: nothing is removed, and it is said | R2-REMOVE-1 | fails |
| DEMO-86 | ../demo-swap.test.ts | swapped for another real folder with a marker and a lock: the same | R2-REMOVE-1 | fails |
| DEMO-87 | ../demo-swap.test.ts | SIGTERM while the demo waits for a leftover's program: exit 0 at once | R2-SIGNAL-1 | control |
| DEMO-88 | ../demo-children.test.ts | 14 planted programs in a `node_modules/.bin` and another folder, first on `PATH`: none runs | R2-PATH-1 | fails |
| DEMO-89 | ../demo-children.test.ts | the `PATH` of the version probe, initdb, postgres, pg_ctl, init and serve | R2-PATH-1 | fails |
| DEMO-90 | ../demo-children.test.ts | `--pg-bin` with a `postgres` that never says its version: stopped, and a refusal within seconds | R2-PROBE-1 | fails |
| DEMO-91 | ../demo-children.test.ts | the same on `PATH`: stopped, named and passed over | R2-PROBE-1 | fails |
| DEMO-92 | ../demo-children.test.ts | SIGTERM while the demo waits for it, from `--pg-bin` | R2-SIGNAL-1 | fails |
| DEMO-93 | ../demo-children.test.ts | SIGINT while the demo waits for it, from `PATH` | R2-SIGNAL-1 | fails |
| DEMO-94 | ../demo-children.test.ts | the case's own way of seeing such a program works | R2-PROBE-1 | control |
| DEMO-95 | ../demo-memory.test.ts | Ctrl+C in eight moments of initdb, in three of them with its Postgres held still: no segment is left | R2-SHM-1 | fails |
| DEMO-96 | ../demo-memory.test.ts | the terminal closed in the same moments | R2-SHM-1 | fails |
| DEMO-97 | ../demo-memory.test.ts | a demo that ran and is stopped leaves none; the key names the segment | R2-SHM-1 | control |
| DEMO-98 | ../demo-memory.test.ts | the demo's Postgres is killed outright: the demo removes its segment | R2-SHM-2 | fails |
| DEMO-99 | ../demo-memory.test.ts | the demo and its Postgres are killed outright: the next demo removes folder and segment | R2-SHM-2 | fails |
| DEMO-100 | ../demo-memory.test.ts | a planted `postmaster.pid` names a segment that is attached: left, and said | R2-SHM-2 | fails |
| DEMO-101 | ../demo-memory.test.ts | one that nothing is attached to, whose maker still runs: left, and said | R2-SHM-2 | fails |
| unit demo_d9 to _d14 | src/demo_docs_tests.rs | links, limits, empty folders, how a process is known, how a folder is removed, `PATH`, shared memory, a silent `postgres` | documents | fails |

Round three (rulings R3), after the reviewer looked again:

| Id | File | What it checks | Ruling | Before |
|---|---|---|---|---|
| DEMO-102 | ../demo-children.test.ts | a version manager's shims on `PATH`: passed over with a sentence that says what to do | R3-SHIM | fails |
| DEMO-103 | ../demo-children.test.ts | the shims with `--pg-bin`: a refusal that says the same | R3-SHIM | fails |
| DEMO-104 | ../demo-planted.test.ts | a marked folder with a top-level folder a demo never makes: named and left, its file untouched | R3-NAMES | fails |
| DEMO-105 | ../demo-planted.test.ts | a true leftover with every name a demo makes is removed | R3-NAMES | control |
| DEMO-106 | ../demo-children.test.ts | an initdb that ignores SIGTERM for five seconds: the line that the demo is still stopping, exit 0 | R3-STOP | fails |
| unit demo_d9, _d11, _d15 | src/demo_docs_tests.rs | before which entries a removal looks, which links and names leave a folder, shims | documents | fails |

The links of DEMO-80 and the one of DEMO-51 stand in the cluster since this round. Directly in the folder they are names a demo does not make.

Runs on macOS with Postgres 16. In DEMO-95 and -96 three of the eight tries hold initdb's Postgres still (SIGSTOP) before the
demo is ended; without a fix those always leave a segment, and of the other five some do, by chance. In DEMO-100 and -101
the segment itself was left before the fix as well; what is missing is that the demo says so.

## Whose name a change carries (rulings R-CN-1 to R-CN-4), written before the fix

Several clients can share serve and its one token. A request that gave no name got the last name serve heard from any
client, so a change could be recorded and shown under another client's name. The name is chosen in `src/mcp.rs`, for every
engine, so most cases run on Postgres and four on MySQL.

- **R-CN-1.** A change carries the name in its own request's `_meta`, or else the one its client gave on the `initialize` of the same MCP session.
- **R-CN-2.** When Chopmark cannot tie a name to the request, the change has none, and the page says "the agent".
- **R-CN-3.** The Agent page goes on showing the client heard last, and that name reaches no other client's change.
- **R-CN-4.** What a request may do does not change: the token alone gives access.

Where a client gave its name only on connecting, a case takes that name or none, and never another's. When serve gave the
client a session id (`Mcp-Session-Id`), the client sends it back, and the case takes only its name. The controls with one
client (-14, -18, -19, -31) hold the name itself. "Before" says whether the case failed before the fix, or passed (control).

| Id | File | What it checks | Ruling | Before |
|---|---|---|---|---|
| NAME-CN-01 | ../client-name.test.ts | A connects, B connects, A proposes without its name in the request: not recorded or shown as B's | R-CN-1 | fails |
| NAME-CN-02 | ../client-name.test.ts | the same, and B proposes: not A's | R-CN-1 | control |
| NAME-CN-03 | ../client-name.test.ts | A and B propose in turn, and B connects again between them | R-CN-1 | fails |
| NAME-CN-04 | ../client-name.test.ts | four clients connect at the same moment, then propose at the same moment | R-CN-1 | fails |
| NAME-CN-05 | ../client-name.test.ts | A names itself in each request (2026-07-28), B connected last: A's change is A's | R-CN-1 | control |
| NAME-CN-06 | ../client-name.test.ts | B connected, A names itself in a request, B proposes: not A's | R-CN-1 | fails |
| NAME-CN-07 | ../client-name.test.ts | the name in the request comes before the one given on connecting | R-CN-1 | control |
| NAME-CN-08 | ../client-name.test.ts | a client that connects without a name, between A and B: no name on the record, "the agent" on the page | R-CN-2 | fails |
| NAME-CN-09 | ../client-name.test.ts | a request with no session and no name, after A connected: the same | R-CN-2, R-CN-4 | fails |
| NAME-CN-10 | ../client-name.test.ts | a request of the 2026-07-28 revision without a name, after A named itself in one: the same | R-CN-2 | fails |
| NAME-CN-11 | ../client-name.test.ts | a session id serve never gave: the request is answered, and its change has no name | R-CN-2, R-CN-4 | fails |
| NAME-CN-12 | ../client-name.test.ts | A connected before serve was started again, B after: A is answered, and its change is not B's | R-CN-1, R-CN-4 | fails |
| NAME-CN-13 | ../client-name.test.ts | two bridges (`chopmark mcp`), two names, in turn | R-CN-1 | fails |
| NAME-CN-14 | ../client-name.test.ts | one bridge, one client: its name is recorded | R-CN-1 | control |
| NAME-CN-15 | ../client-name.test.ts | A proposes the undo of B's change: the undo is not B's, and the change is not A's | R-CN-1 | fails |
| NAME-CN-16 | ../client-name.test.ts | the Agent page and the sidebar show the client heard last; a request without a name does not change it | R-CN-3 | control |
| NAME-CN-17 | ../client-name.test.ts | they show B while the change A proposed after that is not B's | R-CN-3 | fails |
| NAME-CN-18 | ../client-name.test.ts | the MCP SDK's client alone, in both eras: its name is recorded and shown | R-CN-1 | control |
| NAME-CN-19 | ../client-name.test.ts | one client whose name is long, or holds line ends and letters outside ASCII: the first 100 characters, as given | R-CN-1 | control |
| NAME-CN-20 | ../client-name.test.ts | the only client gives no name: no name on the record, "the agent" on the page | R-CN-2 | control |
| NAME-CN-21 | ../client-name.test.ts | a client with no session and no name gets the answers a named one gets; a wrong token is refused whatever name or session comes with it | R-CN-4 | control |
| NAME-CN-22 | ../client-name.test.ts | after `chopmark demo` proposed its sample, the change of a client with no name is not the demo's | R-CN-2 | fails |
| NAME-CN-31 | client-name.test.ts | on MySQL, one client: its name is recorded and shown | R-CN-1 | control |
| NAME-CN-32 | client-name.test.ts | on MySQL, A and B in turn | R-CN-1 | fails |
| NAME-CN-33 | client-name.test.ts | on MySQL, no session and no name, after A connected: no name | R-CN-2 | fails |
| NAME-CN-34 | client-name.test.ts | on MySQL, A proposes the undo of B's change | R-CN-1 | fails |

### Runs (before the fix, on macOS with Postgres 16 and MySQL 26.10)

- Postgres: 22 cases, 13 fail, 9 controls pass. MySQL: 4 cases, 3 fail, 1 control passes. Each failure is another client's
  name on the record.
- Against a stand-in for the fix, which is not in the repository, all 26 pass. In it, serve gives a session id on
  `initialize`, and `chopmark mcp` sends one with its later requests.

### Runs (after the fix, on the same machine)

- Postgres: all 22 cases pass. MySQL: all 4 pass.
- With the bridge's files, `setup-pages` and all the demo files: 156 cases on Postgres and 6 on MySQL, none fails, none is
  skipped.
- The full runs were made just before the session id got its random part: Postgres 16, 1126 cases, 1113 pass, 13 skipped;
  MySQL, 1439 cases, 1395 pass, 44 skipped. None fails.
- `setup-pages.test.ts`: its raw client now sends back the session id it was given, as a client does. What it expects is
  unchanged.
