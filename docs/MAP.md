# A map of the code

For a reader new to Chopmark. The contract is [INTERFACE.md](INTERFACE.md); the reasons are in [DESIGN.md](DESIGN.md). This page says where things are.

## The files

| File | What it owns |
|---|---|
| `src/main.rs` | The program's entry: parses the command line and runs init or serve. |
| `src/cli.rs` | The command line: options, the help text, usage errors, and the options removed in release 0.1, refused by name. |
| `src/init.rs` | `chopmark init`: checks what the user can do, reports which tables are supported, prints and runs the SQL, sets the passphrase, writes the configuration. |
| `src/replace.rs` | `init --replace` onto another database: moves the old records aside, step by step, so a crash can be undone or finished. |
| `src/prompt.rs` | Questions in the terminal for init, including hidden input. |
| `src/config.rs` | The data directory and `config.json`: durable writes, limits, and the refusal of a configuration that holds removed settings. |
| `src/serve.rs` | `chopmark serve`: start-up checks, the lock on the data directory, and the background work (recovery, retention). |
| `src/web.rs` | The HTTP server on the loopback address: the review page routes, sessions, unlock, approve and reject, connection limits. |
| `src/mcp.rs` | The agent's endpoint: the MCP protocol and its five tools. None of them writes. |
| `src/service.rs` | The change lifecycle: describe, read, propose, approve, reject, apply, recover, undo. It ties the other modules together. |
| `src/read.rs` | The `read` tool: one query, read only, as the reader role, with time and size limits. |
| `src/preview.rs` | Propose: checks the input, runs the update in a transaction that is rolled back, and records the before and after images. |
| `src/apply.rs` | Apply and recovery: the one transaction that writes an approved change, and the decision after a lost reply. |
| `src/rows.rs` | The SQL that reads and updates target rows by primary key. |
| `src/catalog.rs` | Reads the catalogs: a table's columns, keys, triggers, code that runs on update, its shape; decides whether it can be changed. |
| `src/privileges.rs` | What the two roles can actually reach, read from Postgres's own records; refuses any grant Chopmark did not make. |
| `src/marker.rs` | Checks that `chopmark.applied` and `chopmark.installation` are exactly as init made them. |
| `src/model.rs` | The change record, its digest, the cell kinds and the allowed status transitions. |
| `src/store.rs` | The change records on disk, one file each, and the index of their statuses. |
| `src/view.rs` | What a change looks like to the person and to the agent (one shape for both). |
| `src/page.rs` | The review page's HTML and CSS: no script, every value escaped. |
| `src/passphrase.rs` | The approval passphrase: a slow salted hash, and the limit on wrong attempts. |
| `src/pg.rs` | Chopmark's own Postgres client: connection strings, the encryption rules, the login rules, the wire protocol, the fixed session settings. |
| `src/tls.rs` | Encrypted connections: which roots are trusted for which mode, and how certificate errors are said. |
| `src/sql.rs` | Quoting of names and of the one literal Chopmark writes. |
| `src/canonical.rs` | Canonical JSON, the text every digest is taken over. |
| `src/util.rs` | Small helpers: random bytes, ids, hashes, times, shell quoting. |

## The path of a change

1. **Propose.** The agent calls `propose` (`mcp.rs`). `service.rs` checks the pending limits and takes a work permit, then `preview.rs` connects as the writer. In one REPEATABLE READ transaction it fixes the settings (`pg.rs`), checks the database is the one init saw (`catalog.rs`), checks what the roles can reach (`privileges.rs`), reads the table and decides support (`catalog.rs`), locks and reads the rows, updates them, reads them back, and reads the table's shape again. It rolls back, reads the shape once more on a fresh snapshot, and returns a change. `service.rs` gives it a digest (`model.rs`) and saves it (`store.rs`). Nothing is written to the database.
2. **Review.** The person unlocks the review page with the passphrase (`web.rs`, `passphrase.rs`) and sees the change (`view.rs`, `page.rs`) under a private path.
3. **Approve.** The form posts to `web.rs`, which checks the origin, the anti-forgery token, the session and the passphrase. `service.rs` checks that the change is pending and that the digest is the one the page showed, then moves it to approved and saves that first.
4. **Apply.** `apply.rs` refuses a record an earlier version previewed under removed rules. Otherwise, in one READ COMMITTED transaction: settings, database identity, reach, the change's advisory lock, a lock on the table, the shape and support again, the marker tables (`marker.rs`), the marker row, the rows locked and compared byte for byte with the review, the update, the read back, the shape once more, then COMMIT. The reply decides applied, not applied or unknown.
5. **Recovery.** `serve.rs` runs `service.rs`'s recovery every few seconds. For an unknown change, `apply.rs` takes the same lock on a new connection, checks the database and the marker tables, and reads the marker row: present is applied, absent is not applied. It never writes the change.

Undo (`propose_undo`) is a new proposal that sets the asked cells back; it goes the same way.

## Where each check lives

| Check | Where | When |
|---|---|---|
| A table can be changed: plain table, logged, primary key, no inheritance, no row security, no rules, no trigger that runs on update, validated types, no code that is not built in | `catalog.rs`, `compatibility` | init, serve start (listed), propose, apply |
| The table has not changed since the review (columns, keys, triggers, foreign keys, code and its function digests, inheritance, persistence) | `catalog.rs`, `table_shape` and `shape_difference` | preview (twice), apply (before and after the write) |
| A column referenced with ON UPDATE CASCADE, SET NULL or SET DEFAULT is not changed | `catalog.rs` (`locked_columns`), `preview.rs`, `apply.rs` | propose, preview, apply |
| The roles reach nothing Chopmark did not grant | `privileges.rs` | init (in its transaction), serve start, every preview and apply, reads at most once a minute |
| The database is the one init saw | `catalog.rs`, `identity_difference` | serve start, preview, apply, recovery |
| The marker tables are as init made them | `marker.rs` | init, serve start, apply, recovery |
| Fixed session settings, set and checked | `pg.rs` (`fix_settings_for_transaction`, `settings_changed`) | every connection; before each image read and update, after the last statement and the last read |
| Rows unchanged since the review, compared byte for byte | `apply.rs`, `prepare` | apply, under row locks |
| A change is applied once | `apply.rs` (advisory lock, marker row) | apply, recovery |
| Encryption: another machine only with `verify-full`; trusted roots per mode | `pg.rs` (`ConnInfo::parse`), `tls.rs` | init (the developer's string and the roles'), serve start |
| Login: SCRAM only for the roles; no password to an unproven server | `pg.rs` (`login_allowed`) | every connection |
| Removed options refused by name | `cli.rs` (`REMOVED_OPTIONS`) | every command |
| A configuration holding removed settings is refused | `config.rs` (`earlier_settings`) | serve start |
| A record previewed under removed rules is never applied | `model.rs` (`earlier_rules`), `apply.rs` | apply |
| Review page: host, origin, anti-forgery token, session, passphrase, rate limit, connection slots | `web.rs`, `passphrase.rs` | every request |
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
```

The conformance suite drives the program only from outside. It starts throwaway Postgres clusters (it needs `initdb` and `pg_ctl`; `CHOPMARK_TEST_PG_BIN` says where they are), makes throwaway certificates with `openssl`, and checks that nothing is left behind. `tools/build-release.sh` builds without this machine's paths in the binary; `tools/audit.sh` checks the dependencies against published advisories.
