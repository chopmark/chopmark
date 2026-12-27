# A map of the code

For a reader new to Chopmark. The contract is [INTERFACE.md](INTERFACE.md); the reasons are in [DESIGN.md](DESIGN.md). This page says where things are.

The code is a neutral core and one adapter per database engine (design section 27). Postgres is the engine every build has; its files are in `src/engine/postgres/`. MySQL is a preview behind the cargo feature `mysql`, which the released program is built with; its files are in `src/engine/mysql/` and are listed under [The MySQL engine](#the-mysql-engine). The core reaches an engine only through `src/engine/mod.rs`. Elsewhere on this page a Postgres file is named without its folder (`catalog.rs` is `src/engine/postgres/catalog.rs`).

## The files

| File | What it owns |
|---|---|
| `src/main.rs` | The program's entry: parses the command line, works out how the person started the program (`CHOPMARK_INVOKED_AS`, `PATH`, the current folder), and runs the command. |
| `src/cli.rs` | The command line: options, the help text, usage errors, and the options removed in release 0.1, refused by name. |
| `src/term.rs` | The terminal (design section 25): whether each stream is styled and how wide it is, the one function every printed text passes through (control characters become `<U+XXXX>`), headings, rows of two columns, wrapping, the done mark, the form of an error and of `To fix`, and the program's name in printed commands. |
| `src/init_common.rs` | The parts of `chopmark init` every engine shares: the options, the run and its errors, how a path and the next commands are said, the terminal's notes, the MCP client file and git. |
| `src/engine/postgres/init.rs` | `chopmark init` on Postgres: checks what the user can do, reports which actions each table supports, prints and runs the SQL (with each action and sequence granted only where supported and named by `--actions`), sets the passphrase, writes the configuration with what was granted. |
| `src/access_list.rs` | macOS's access-control lists: takes inherited entries off the private files and folders Chopmark makes and off the data directory. The one place that calls the system's functions for them. Does nothing elsewhere. |
| `src/replace.rs` | `init --replace` onto another database: moves the old records aside, step by step, so a crash can be undone or finished. |
| `src/prompt.rs` | Questions in the terminal for init, including hidden input. |
| `src/config.rs` | The data directory and `config.json`: durable writes, limits, and the refusal of a configuration that holds removed settings. |
| `src/serve.rs` | `chopmark serve`: start-up checks, the lock on the data directory, and the background work (recovery, retention). |
| `src/web.rs` | The HTTP server on the loopback address: the review app's routes (Inbox, History, a change beside its list, Lock, the typefaces, the script), the Content-Security-Policy, sessions, unlock, approve and reject with the message to the agent, a person's close of a change Chopmark cannot decide, connection limits. |
| `src/mcp.rs` | The agent's endpoint: the MCP protocol and its five tools. None of them writes. It also makes and reads the session id, which carries a client's name to the changes it proposes (design section 38). |
| `src/bridge.rs` | `chopmark mcp`, the stdio bridge: reads MCP messages from standard input, sends each to the running serve over a small loopback HTTP client of its own, and writes serve's answers to standard output. It checks the address and reads the agent token; serve decides everything else. |
| `src/demo.rs` | `chopmark demo` (design section 37): finds the Postgres programs, makes the throwaway cluster and folder, runs init and serve as child processes, proposes the sample over MCP with the bridge's client, waits, and stops and removes all of it. |
| `src/processes.rs` | This user's processes as macOS and Linux give them (the words each was started with), for what a killed demo left. The one place that sends signals. |
| `src/held_folder.rs` | A folder held open, for the demo: reads and removes what is in it relative to the open folder, never through a link. |
| `src/shared_memory.rs` | The shared memory a killed Postgres leaves: which segment is a cluster's own, and its removal. |
| `src/service.rs` | The change lifecycle: describe, read, propose, approve, reject, apply, recover, undo, and a person's close of a change Chopmark cannot decide (kept beside its status; recovery leaves it). It ties the other modules together, and asks the database for everything through the engine. |
| `src/engine/mod.rs` | The boundary between the core and the engines: the trait `Engine`, the facade `AnyEngine` the core holds, the neutral types that cross (`ProposalInput`, `PreviewOptions`, `Work`, `Described`, `StartReport`, `ApplyOutcome`, `RecoveryOutcome`), and which engine a configuration, a record or a connection string names. |
| `src/engine/words.rs` | The words that differ by engine, for the pages, the terminal and the agent's tool texts: one table per engine, always compiled, so a record of any engine can be drawn. |
| `src/engine/rows.rs` | The rows family's input: the agent's propose arguments checked for shape (one action, at most maxRows operations, a reason), before any database work. |
| `src/refusal.rs` | What Chopmark says when it refuses the agent, and the reason's own checks. |
| `src/engine/postgres/mod.rs`, `engine.rs` | The Postgres engine: today's Postgres code behind the trait, with its connection targets, lock secret, expected grants and last reach report. |
| `src/engine/postgres/describe.rs` | `describe` on Postgres: what the agent is told about each table, and the Database page's summary. |
| `src/engine/postgres/read.rs` | The `read` tool: one query, read only, as the reader role, with time and size limits; the time limit set again before every FETCH, and a cancel when Chopmark stops waiting. |
| `src/engine/postgres/preview.rs` | Propose: checks the input (one action per change), runs the update, insert or delete in a transaction that is rolled back, and records the before and after images. |
| `src/engine/postgres/apply.rs` | Apply and recovery: the one transaction that writes an approved update, insert or delete, and the decision after a lost reply. |
| `src/engine/postgres/rows.rs` | The SQL that reads, updates, inserts and deletes target rows by primary key, and reads where a sequence stands. |
| `src/engine/postgres/catalog.rs` | Reads the catalogs: a table's columns and their effective defaults, keys, triggers, code that runs when a row is written, its shape; decides, per action, whether it can be changed. |
| `src/engine/postgres/defaults.rs` | Which defaults may run in an insert's preview and which sequences may feed one, judged from the stored expression tree and the catalogs (design section 23). Pure logic. |
| `src/engine/postgres/privileges.rs` | What the two roles can actually reach, read from Postgres's own records; refuses any grant Chopmark did not make. |
| `src/engine/postgres/marker.rs` | Checks that `chopmark.applied` and `chopmark.installation` are exactly as init made them. |
| `src/model.rs` | The change record (its action, operations and row images, its engine and its shape as JSON the core never reads), its digest, the cell kinds and the allowed status transitions. |
| `src/store.rs` | The change records on disk, one file each, read by their format (1: rows; 2: documents; a newer one is listed and never read), and the index: their statuses, the fields the Inbox and History show, and the records in order of their last update, so that listing reads no record. |
| `src/view.rs` | What a change looks like to the person and to the agent (one shape for both); `status`'s `person_message` and `next_step`. |
| `src/page.rs` | What every page writes values with: escaping, the token for what cannot be seen, the notes for characters that do not show and for words that mix alphabets, names, statuses and times (design sections 24.3 and 26). |
| `src/app.rs` | The review app's shell (the sidebar, the list pane, the detail pane, the shortcuts panel), Unlock, the not-found page, and the Inbox and History lists (design section 26). |
| `src/setup.rs` | The review app's Setup pages: Database (each table with the actions the agent may propose and every reason it may not), Agent (presence, tools, recent calls, how to connect one), and the Inbox's first run (design section 26.13). |
| `src/agent.rs` | The agent as the review app sees it, in memory only: the name its client gives, when it was last heard from, and a ring of its last 50 calls with no value or reason in them (design section 26.13). |
| `src/detail.rs` | A change beside its list: the status chip, the title and summary, the outcome or the receipt, the reason, the facts, the flagged values, the rows table, the Timeline, Technical details, and the decision bar with one form at a time (design section 26). |
| `assets/app.css`, `assets/app.js` | The one stylesheet (the token sheet of design section 26.2) and the one script (design section 26.9), embedded in the binary. |
| `src/flags.rs` | The flags of a change, for the sheet and for the Inbox's count. Pure logic. |
| `src/style.rs` | The stylesheet, its hash for the policy, the embedded typefaces and the script with their hashed paths, and the tests of the token sheet, contrast, white space and the script's limits. |
| `src/unicode_tables.rs` | Generated by `tools/unicode-tables.py` from Unicode's own data (its first line names the version): what does not show, letters and marks, and the Latin, Cyrillic and Greek letters. Not edited by hand. |
| `src/passphrase.rs` | The approval passphrase: a slow salted hash, and the limit on wrong attempts. |
| `src/engine/postgres/pg.rs` | Chopmark's own Postgres client: connection strings, which address a host means, the encryption rules, the login rules, the wire protocol, the fixed session settings, and the cancel request. |
| `src/tls.rs` | Encrypted connections: which roots are trusted for which mode, and how certificate errors are said. Neutral: an engine maps its own setting onto `TlsMode` and names its settings for the sentences in `TlsWords`. |
| `src/engine/postgres/sql.rs` | Quoting of names and of the one literal Chopmark writes; how a name is shown to a person or the agent (`shown_name`); names in SQL a person is shown, written `U&"..."` when they hold a control character (`quote_visible`). |
| `src/canonical.rs` | Canonical JSON, the text every digest is taken over. |
| `src/util.rs` | Small helpers: random bytes, ids, hashes, times (and local times, from the system's zone rules), shell quoting. |
| `assets/fonts/` | The two typefaces the pages use (Hanken Grotesk, Commit Mono; Latin), embedded in the binary, and their licence texts (SIL Open Font License 1.1). |

## The MySQL engine

A preview (`docs/NOTES.md` says what that means). The adapter adds no crate: the client is Chopmark's own.

| File | What it owns |
|---|---|
| `src/engine/mysql/mod.rs`, `engine.rs` | The MySQL engine behind the boundary. Built once at serve start from the configuration; it connects to nothing until asked. |
| `src/engine/mysql/url.rs` | Which MySQL addresses are accepted, and why every other form is refused before any connection is made. |
| `src/engine/mysql/auth.rs` | The login: the handshake, the request for encryption, and `caching_sha2_password` as a strict state machine. |
| `src/engine/mysql/wire.rs` | Chopmark's MySQL client: the wire protocol, only the part Chopmark needs, and a refusal for everything else. |
| `src/engine/mysql/tls.rs` | Encryption for MySQL connections: the client builds its own configuration and takes none from elsewhere. |
| `src/engine/mysql/conn.rs` | Opening a connection as one of Chopmark's accounts. Every connection the adapter uses is new and goes through `open`. |
| `src/engine/mysql/settings.rs` | The session settings Chopmark fixes on every connection, and reads back. |
| `src/engine/mysql/sql.rs` | How Chopmark writes MySQL SQL: names come only from the catalog or the configuration. |
| `src/engine/mysql/catalog.rs` | What Chopmark reads of a table from `information_schema`, as the writer, and what it decides from it. |
| `src/engine/mysql/describe.rs` | `describe` on MySQL: what the agent is told about each chosen table. |
| `src/engine/mysql/narrow.rs` | The narrow read: which SELECT the `read` tool takes, and the rules that bound what one read may cost. |
| `src/engine/mysql/read.rs` | The `read` tool: one narrow read as the reader, with its time and size limits. |
| `src/engine/mysql/preview.rs` | Propose: the preview, on a new writer connection with the settings fixed and checked. |
| `src/engine/mysql/apply.rs` | Apply and recovery: the write of an approved change, and what is decided after a lost reply. |
| `src/engine/mysql/marker.rs` | The marker tables: whether a change was applied is read from `chopmark.applied`. |
| `src/engine/mysql/grants.rs` | What Chopmark's two accounts may reach. Neither can read the other's grants, so each checks itself. |
| `src/engine/mysql/peer.rs` | init's first contact with a MySQL socket: which user serves it, and whether to go on, ask or refuse before a login is sent. |
| `src/engine/mysql/init.rs` | `chopmark init` on MySQL. MySQL commits each account, grant and table at once and none can be rolled back, so every check that can refuse comes before the first statement that changes anything. |

`src/engine/documents/` and `src/engine/mongodb/` hold parts written ahead for a MongoDB engine: the change model, the value forms and the login's arithmetic, with their tests. No module names them, so no build compiles them, and no release has them.

## The path of a change

1. **Propose.** The agent calls `propose` (`mcp.rs`). `service.rs` checks the pending limits and takes a work permit, then `preview.rs` connects as the writer. In one REPEATABLE READ transaction it fixes the settings (`pg.rs`), checks the database is the one init saw (`catalog.rs`), checks what the roles can reach (`privileges.rs`), reads the table and decides support (`catalog.rs`), locks and reads the rows, updates them, reads them back, and reads the table's shape again. It rolls back, reads the shape once more on a fresh snapshot, and returns a change. A preview that is stopped (the request dropped, the connection lost) cancels its statement before its permit is given back. `service.rs` gives it a digest (`model.rs`) and saves it (`store.rs`). Nothing is written to the database.
2. **Review.** The person unlocks the review page with the passphrase (`web.rs`, `passphrase.rs`) and sees the change (`view.rs`, `flags.rs`, `detail.rs`) under a private path; the Inbox and History (`app.rs`) list the changes from the store's index (`store.rs`).
3. **Approve.** The form posts to `web.rs`, which checks the origin, the anti-forgery token, the session and the passphrase. `service.rs` checks that the change is pending and that the digest is the one the page showed, then moves it to approved and saves that first.
4. **Apply.** `apply.rs` refuses a record an earlier version previewed under removed rules. Otherwise, in one READ COMMITTED transaction: settings, database identity (a standby refuses), the marker row (present: applied by an earlier attempt; unreadable: unknown), reach, the change's advisory lock, a lock on the table, the shape and support again, the marker tables (`marker.rs`), the marker row, the rows locked and compared byte for byte with the review, the update, the read back, the shape once more, then COMMIT. The reply decides applied, not applied or unknown.
5. **Recovery.** `serve.rs` runs `service.rs`'s recovery every few seconds. For an unknown change, `apply.rs` takes the same lock on a new connection, checks the database (a standby keeps the change unknown) and the marker tables, and reads the marker row: present is applied, absent is not applied. It never writes the change.

An insert and a delete go the same way (design section 23). The insert's preview judges every column first (`defaults.rs`: which defaults may run, which sequences may feed it, which key columns must be null), counts the sequence numbers it will take (`service.rs`, `maxSequenceValuesPerHour`), inserts each row in the order given and reads it back; its apply runs no default, but inserts every column that is not generated with the reviewed text, after checking that no row has the key and that each sequence stands at or past its value. The delete's preview reads the rows, deletes the whole key set in one statement that returns them, and confirms they are gone; its apply compares the rows, deletes them in one statement whose returned rows must be the reviewed ones, and confirms they are gone.

Undo (`propose_undo`) is a new proposal of the opposite action: it sets an update's asked cells back, deletes an insert's rows, or inserts a delete's rows whole; it goes the same way.

## Where each check lives

| Check | Where | When |
|---|---|---|
| A table can be changed: plain table, logged, primary key, no inheritance, no row security, no rules, validated types, no code that is not built in; per action, no trigger that runs on it | `catalog.rs`, `compatibility` | init, serve start (listed), propose, apply |
| The action was granted at init (recorded in the configuration; release 0.2's records grant updates only) | `catalog.rs` (`not_granted`, `action_state`) | describe, propose, apply |
| A delete: every key that points at the table comes from it or a chosen table without row security, and does nothing on delete; not validated keys and partitions' copies count | `catalog.rs` (`compatibility`) | init, describe, propose, apply |
| An insert: each column of a key out of reach is proven null; no generated or identity column in such a key | `catalog.rs` (`compatibility`, `null_columns`), `preview.rs`, `apply.rs` | init, describe, propose, apply |
| An insert: which defaults may run in the preview (the functions and every type they name; casts to a time type around a time function), which sequences may feed it, which columns the agent may give | `defaults.rs` (`judge`), `catalog.rs` (`DEFAULTS_QUERY`), `preview.rs` | describe, propose |
| An undo of a delete: a number goes back only to a sequence that passes the preview's rule and caches one number; the rows go back in one statement, found by the deleted keys | `defaults.rs` (`undo_may_give`), `preview.rs`, `apply.rs`, `rows.rs` (`insert_rows`) | undo, apply |
| A delete says before approval when Chopmark could not undo it | `preview.rs` (`undo_blocker`), `view.rs`, `detail.rs` | propose |
| An insert: a value of a column fed by a sequence is at or behind where the sequence stands; no row has the key | `rows.rs` (`sequence_stands_past`), `apply.rs`, `preview.rs` (undo of a delete) | apply, undo of a delete |
| Sequence numbers taken by insert previews, per hour | `service.rs` (`take_from_window`) | propose, undo |
| The table has not changed since the review (columns, keys, triggers, foreign keys, code and its function digests, inheritance, persistence, extended statistics in records from release 0.3 on) | `catalog.rs`, `table_shape` and `shape_difference` | preview (twice), apply (before and after the write) |
| An insert's defaults did not change while its preview ran (a domain's default included) | `preview.rs` (`defaults_difference`) | propose |
| Names are shown so that two different ones never look the same, and propose takes them as shown | `sql.rs` (`shown_name`), `catalog.rs` (`table_label`), `preview.rs` (`resolve_table`, `resolve_column`), `page.rs` (`shown_markup`), `detail.rs` (the flagged values) | describe, propose, the page |
| Dates and times without a zone filled in UTC are said to be, with the zone the database's sessions start in | `defaults.rs` (`time_without_zone`), `catalog.rs` (`ordinary_time_zone`), `view.rs`, `detail.rs`, `service.rs` | describe, propose, the page |
| A column referenced with ON UPDATE CASCADE, SET NULL or SET DEFAULT is not changed | `catalog.rs` (`locked_columns`), `preview.rs`, `apply.rs` | propose, preview, apply |
| A column in a foreign key whose other end is not a chosen table, or is a chosen table with row security, is not changed | `catalog.rs` (`compatibility`, `key_reach`, `KeyReach::reaches_only_readable`) | describe, propose, preview, apply |
| The server is not a standby | `catalog.rs` (`read_identity`), `serve.rs`, `init.rs`, `preview.rs`, `apply.rs` | init, serve start, preview, apply, recovery |
| Only the operator is a member of the roles; the marker schema and tables are the operator's | `privileges.rs` (`granted`, `marker owner`); `config.rs` (`operator`) | init, serve start, preview, apply, reads at most once a minute |
| The roles reach nothing Chopmark did not grant, the actions and sequences recorded at init included | `privileges.rs` | init (in its transaction), serve start, every preview and apply, reads at most once a minute |
| The database is the one init saw | `catalog.rs`, `identity_difference` | serve start, preview, apply, recovery |
| The marker tables are as init made them | `marker.rs` | init, serve start, apply, recovery |
| Fixed session settings, set and checked | `pg.rs` (`fix_settings_for_transaction`, `settings_changed`) | every connection; before each image read and update, after the last statement and the last read |
| Rows unchanged since the review, compared byte for byte | `apply.rs`, `prepare` | apply, under row locks |
| A change is applied once | `apply.rs` (advisory lock, marker row) | apply, recovery |
| Encryption: another machine only with `verify-full`; trusted roots per mode | `pg.rs` (`ConnInfo::parse`), `tls.rs` | init (the developer's string and the roles'), serve start |
| Login: SCRAM only for the roles; no password to an unproven server; at least 4096 SCRAM iterations | `pg.rs` (`login_allowed`, `scram_iterations_allowed`) | every connection |
| `localhost` is 127.0.0.1 only; a literal address as written | `pg.rs` (`fixed_address`) | every TCP connection |
| A read's one deadline, its limit set before every FETCH, a cancel when Chopmark stops waiting | `read.rs`, `pg.rs` (`CancelKey`, `CancelGuard`) | every read; previews too for the cancel |
| Removed options refused by name | `cli.rs` (`REMOVED_OPTIONS`) | every command |
| A configuration holding removed settings is refused | `config.rs` (`earlier_settings`) | serve start |
| A record previewed under removed rules is never applied | `model.rs` (`earlier_rules`), `apply.rs` | apply |
| Review page: host, origin, anti-forgery token, session, passphrase, rate limit, connection slots | `web.rs`, `passphrase.rs` | every request |
| An approve carries no message; a reject's message is one line of at most 500 characters | `web.rs` (`decide`), `service.rs` (`one_line_message`) | approve, reject |
| Agent token and MCP header rules | `web.rs`, `mcp.rs` | every agent request |
| Limits on sizes, rows and pending changes | `config.rs` (limits), `pg.rs` (budgets), `service.rs` | every read, preview, apply and catalog answer |

## Build and test

```sh
cargo build --release                   # the program, in target/release/chopmark
cargo test                              # the unit tests: pure logic, no database
cd conformance && npm ci && cd ..       # once, for the conformance suite
node conformance/run.mjs                # every conformance file, against target/release/chopmark
node conformance/run.mjs trigger tls    # only files whose names contain these words
CHOPMARK_TEST_COMMAND=/path/to/chopmark node conformance/run.mjs   # against another build
CHOPMARK_TEST_ENGINE=mysql node conformance/run.mjs   # another engine's files (postgres, the default; mysql; mongodb; all)
```

The conformance suite drives the program only from outside. It starts throwaway Postgres clusters (it needs `initdb` and `pg_ctl`; `CHOPMARK_TEST_PG_BIN` says where they are), makes throwaway certificates with `openssl`, and checks that nothing is left behind. `tools/build-release.sh` builds without this machine's paths in the binary; `tools/audit.sh` checks the dependencies against published advisories; `tools/unicode-tables.py` writes `src/unicode_tables.rs` from ICU's export of Unicode's data.

`.github/workflows/ci.yml` runs the unit tests, a release build, the conformance suite and the npm launcher test on Linux for every push and pull request, the conformance suite with that release build against PostgreSQL 14, 15, 17 and 18 as well as 16, and on PostgreSQL 13 only the case that init refuses a server older than 14 (`tools/ci-earlier-releases.sh` fetches releases 0.2.0 and 0.3.0 for its upgrade cases), and `tools/listing-versions.mjs`, which checks that the listing files, and the client entries in `README.md` and `docs/INTERFACE.md`, name the version in `Cargo.toml`. The listing files are `server.json` (the official MCP Registry), `glama.json`, `gemini-extension.json`, the plugins in `plugins/claude/` and `plugins/cursor/`, and `.claude-plugin/marketplace.json` (Chopmark's own marketplace, which names `plugins/claude`); [RELEASING.md](RELEASING.md) says how to publish them. `.github/workflows/release.yml` builds and tests every release target; [RELEASING.md](RELEASING.md) says how, with `tools/release-target.sh`, `tools/release-linux.sh`, `tools/npm-pack.mjs` (the npm packages, from `npm/`) and `tools/npm-test.mjs` (the launcher test), `tools/npm-stage.sh` (stages the npm packages for a maintainer to approve) and `tools/npm-placeholder.mjs` (the one-time placeholders).

[NOTES.md](NOTES.md) holds the things to know when running Chopmark and the status of this build; [TESTING.md](TESTING.md) holds the unit tests and the conformance suite. Both were part of the README.
