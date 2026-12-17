# Tests

These sections were part of the README. They are moved here word for word.

Unit tests cover the pure logic (digests and canonical JSON, quoting, text handling, status transitions, HTML escaping, the review page, the command line, the MCP header rules, connection strings, encryption modes and the login rules, the privilege check's sorting, identities, durable writes, the status index, the retries of an outcome save, the lock keys, the steps of moving records aside and what serve says when they stopped half-way, including a failed flush after the configuration was replaced, the judgement of a reply to COMMIT, the code that runs when a row is updated and the inheritance tree in the support rules and the stored shape, the marker tables, that no refusal shows any part of a password, the options and settings removed in this release, refused by name, and the terminal output: when it is styled, that a pipe gets no escape code, the tokens control characters become, wrapping to the terminal's width with no word alone on a last line, the form of an error, the done mark's fallback, the short line said before a question is asked again, and the program's name in printed commands):

```sh
cargo test
```

One unit test makes a throwaway certificate authority with the `openssl` program, so `openssl` must be on the `PATH`. It is tested with OpenSSL 3 and later. On macOS, `/usr/bin/openssl` is LibreSSL; put Homebrew's first, for example `PATH=/opt/homebrew/bin:$PATH cargo test`.

The conformance suite in `conformance/` drives a `chopmark` binary only from outside: it runs `chopmark init` and `chopmark serve` as separate processes, talks to the MCP endpoint with a real MCP client in both protocol eras, approves through the review page's HTTP endpoints as a browser would, and checks the database with its own connection. It starts its own throwaway Postgres clusters (in temporary directories, on random ports bound to 127.0.0.1) and removes them afterwards. It needs Node 22.18 or later (which runs the TypeScript test files directly), the Postgres binaries `initdb` and `pg_ctl` (by default it looks in `/opt/homebrew/opt/postgresql@16/bin`, and `CHOPMARK_TEST_PG_BIN` points it elsewhere) with the contrib extensions (one test installs `pgcrypto`), and `openssl` 3.4 or later on the path, which the encryption tests use to make throwaway certificate authorities and server certificates (one of them expired).

```sh
tools/build-release.sh
cd conformance && npm ci && cd ..
node conformance/run.mjs                   # every file, against target/release/chopmark
node conformance/run.mjs stale lost        # only files whose names contain these words
CHOPMARK_TEST_COMMAND="node prototype/dist/cli.js" node conformance/run.mjs   # against another build
```

The lost-reply tests put a small TCP proxy between Chopmark and Postgres and cut the connection at chosen protocol messages, or change the reply to COMMIT (a message added, a reply cut short or garbled); they run unencrypted on loopback. One test crashes its throwaway cluster (an immediate stop, which Postgres treats as a crash) and starts it again on the same port. One test file runs SQL as the cluster's superuser to make an operator class and an access method. The login tests use a small fake server that misbehaves on purpose (it can also present a chosen certificate, and records what Chopmark sent). After the run, the runner fails if any throwaway cluster, temporary directory, or Postgres or Chopmark process started for the tests was left behind.

`node tools/review-page-snapshots.ts` writes the three review page samples in `docs/` (pending, applied, stale) from a real run.

The review app (design section 24) has three files of its own: `decide-forms.test.ts` (the Decide block's modes and the message to the agent), `review-sheet.test.ts` (flags, patterns, cards, table and paging) and `review-pages.test.ts` (the shell, the typefaces, Unlock, Inbox, History, Lock, and the accessibility rules over every page kind and every status). After an outside review of slice 1 (design section 24.12) five more: `value-fidelity.test.ts` (white space and carriage returns inside values, flags of the before side, a flag on a key value), `locked-shell.test.ts` (the locked pages name no database), `history-inbox.test.ts` (every History entry once, an undo of an undo included; Needs attention capped at 50; listing from the index) `write-deadline.test.ts` (a response nobody reads closes its connection; it takes about a minute) and `referrer-policy.test.ts` (the `strict-origin` policy on every response and page; a `null` Origin still refused). They read markup; what needs a browser (layout, focus, contrast as drawn, forced colours) is not in the suite. The unit tests in `style.rs` check the stylesheet's scale and contrast.

`python3 tools/unicode-tables.py <path to icuexportdata> > src/unicode_tables.rs` writes the tables the review page uses to name characters that do not show and to find words that mix alphabets. It reads Unicode's own data, offline, through ICU's `icuexportdata` (from ICU 78 or later), and the file's first line names the Unicode version.

The standby tests make a real physical standby with `pg_basebackup`, which they find beside `initdb`.

`old-record.test.ts` checks that a pending change made by release 0.2.0 stays approvable (design section 23). It always rewrites a record into release 0.2's form; with `CHOPMARK_TEST_EARLIER_COMMAND` naming a release 0.2.0 binary, it also has that binary make the record itself. The test of virtual generated columns in `defaults.test.ts` runs only against Postgres 18 or later.
