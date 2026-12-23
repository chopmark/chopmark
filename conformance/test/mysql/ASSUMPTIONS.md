# What the MySQL tests assume

The engines plan (`Chopmark engines refactor 2026-12-18/PLAN.md`, sections 2, 3, 6 and 8) says
what the MySQL adapter must do. It does not always say how it looks from outside: the exact form
of a connection string, a flag, the words of a refusal, the shape of a reply. Where it does not,
the tests assume what is written here. The builder matches each assumption, or comes back to the
test author (T2) with the reason. A test is never changed silently to fit the build.

Each assumption has a number. Test files name the numbers they lean on in comments.

Where an assumption is about words, the tests match the facts the words must carry (the object,
the column, the reason, the way out), not every character, unless the plan gives the sentence
itself; then they match it exactly.

## Connection strings and channels (plan 3.3, 6.4)

- **A1. Scheme.** A MySQL connection string is a URL: `mysql://user:password@host[:port]/database?parameters`.
  User, password and database are percent-encoded as in a Postgres string.
- **A2. Socket.** `mysql://user:password@localhost/database?socket=<absolute path, percent-encoded>`.
  The host is `localhost`; there is no port. This is the scenario's default channel.
- **A3. TLS to this machine.** `mysql://user:password@127.0.0.1:<port>/database?ssl-mode=VERIFY_CA&ssl-ca=<absolute path of the server's ca.pem, percent-encoded>`.
  The parameter names and values are MySQL's own client option names (`ssl-mode`, `ssl-ca`), the
  mode in upper case.
- **A4. Another machine.** Only `ssl-mode=VERIFY_IDENTITY` (with `ssl-ca`) is accepted for a host
  that is not this machine. `localhost` without `socket` means 127.0.0.1 and nothing else, as on
  Postgres.
- **A5. Refused before connecting**, each with exit code 1, a message on standard error that starts
  `chopmark: `, and no connection made (a fake server listening there counts none):
  - plain TCP (a host and no `ssl-mode`, or `ssl-mode=DISABLED`): the message names `ssl-mode` and
    `socket` as the two ways that are accepted, and says Chopmark made no connection
    (`/made no connection/`);
  - `ssl-mode=PREFERRED` and `ssl-mode=REQUIRED`: the message names the mode as given
    (`ssl-mode=PREFERRED`) and says why it is refused (`/does not check|checks no certificate/`);
  - `ssl-mode=VERIFY_CA` to a host that is not this machine: the message names `VERIFY_CA` and
    `VERIFY_IDENTITY`.
  init refuses before printing its `Database` section's server line; serve refuses before it binds.
- **A6. No connection string, password or other secret** appears in any message, page, terminal
  line or record, as on Postgres.

## init and the configuration (plan 3.1, 3.3, 6.5)

- **A7. init's command line** is Postgres's: `--dir`, `--tables` (names as `database.table`, for
  example `app.customers`), `--role-prefix`, `--port`, `--approver`, `--client claude`,
  `--client-config`, `--actions`, `--apply`, `--replace`; the environment variables
  `CHOPMARK_DATABASE_URL` and `CHOPMARK_PASSPHRASE`. init's output keeps its sections (`Database`,
  `Tables for the agent`, `SQL`, `Files`, `Agent`, `Next`) and `reportOf` reads the table report as
  on Postgres.
- **A8. Accounts.** init makes `<prefix>_reader` and `<prefix>_writer` (default prefix `chopmark`)
  at the host init itself was seen as (the host part of `USER()`): `localhost` over the socket,
  `127.0.0.1` over TCP. Their grants are exactly plan 6.5's.
- **A9. config.json** has `version: 2` and `engine: "mysql"`; `readerUrl` and `writerUrl` in the
  form of A2 or A3 with the account's name and password; `roles: { reader, writer }` with the
  account names; `database` with `database: "app"`, `databaseOid: ""`,
  `systemIdentifier: <@@server_uuid>`, `serverVersion: <@@version>`,
  `installationId: <chopmark.installation.id>`; `tables: [{ schema: "app", name, actions, sequences: [] }]`.
- **A10. The socket's owner.** init records the user id of the socket's peer, a whole number equal to
  the id the test runs as (the server runs as the same user). The tests do not assume the field's
  name: they look for that number in `config.json` under a key, or in a connection string's
  parameter, whose name contains `uid`, `peer` or `owner`, require at least one, and change every
  one they find.
- **A11. Marker tables** are exactly plan 6.5's `chopmark.applied (change_id, digest, approver, applied_at)`
  and `chopmark.installation (only_row, id, created_at)`, InnoDB.

## What the agent and the person see (plan 3.2, 6.12)

- **A12. Names.** A table is shown as `database.table` (`app.customers`). A database, table or column
  name that is not a plain lower-case identifier (a lower-case letter or `_`, then lower-case
  letters, digits and `_`) is shown in backticks, inner backticks doubled: ``app.`Odd Name` ``.
  (On Postgres: double quotes.) `propose` takes a table and a column as `describe` shows them, or by
  the exact name, as on Postgres.
- **A13. Column types** in `describe`, in a cell view and in the record are
  `information_schema.COLUMNS.COLUMN_TYPE` as MySQL writes it: `int`, `bigint unsigned`,
  `varchar(20)`, `decimal(10,2)`, `timestamp(6)`, `enum('a','b')`, `json`.
- **A14. The change view and status** carry `"engine": "mysql"`; `database_identity` is
  `{ database: "app", database_oid: "", system_identifier: <@@server_uuid>, server_version: <@@version> }`.
- **A15. The receipt.** `execution.transaction_id` is `""`; `execution.transaction_time` is the
  marker row's `applied_at` as MySQL's text gives it (`YYYY-MM-DD HH:MM:SS.ffffff`, UTC);
  `learned_from` is one of Postgres's three values. Row digests are computed as on Postgres, over
  the cells as read back. The page shows no "Transaction" row in the receipt.
- **A16. Statuses, histories, `next_step`, the `message` of `propose`, the cell kinds and notes**
  of the neutral core are as on Postgres (`asked`, `stored as asked`; `asked-differs`,
  `asked, but the database stored a different text`; `unchanged`; `database`, ...), except where
  this file says otherwise.
- **A17. Lock waits.** A change that waited past `lockTimeoutMs` ends `not applied` with a reason
  that starts with `store::LOCKED_REASON`: `The rows or this change were locked by another session (`.

## Refusals the plan names (plan 6.1, 6.2, 6.8, 6.12)

- **A18. Deletes tonight.** `describe` gives `actions.delete.possible: false` with the reason
  `Deletes are not possible on MySQL in this release: Chopmark cannot see which other tables refer to this one.`
  (plan 6.12, exactly). `propose` of a delete is refused with a text that contains that sentence.
  An undo of an applied insert (which is a delete) is refused the same way.
- **A19. Indexed columns tonight.** A column that is part of any index (primary, unique or plain) has
  `changeable: false` and `note: "not changeable: part of an index"` in `describe`; `propose` that
  sets it is refused with `/^Operation 1: column "<c>" cannot be changed: .*part of an index/`.
- **A20. Storage engines.** A table not stored by InnoDB is read only, with the reason
  `it is stored by <ENGINE>, which does not roll back` (plan 8.2 MY-S-01), `<ENGINE>` as
  `information_schema.TABLES.ENGINE` writes it (`MyISAM`, `MEMORY`, `ARCHIVE`).
- **A21. Types.** A column of a type outside plan 6.8 makes its table read only with the reason
  `column <c>: type <t> is not one whose text form Chopmark has checked on MySQL; not supported in this release`
  (plan 6.8, exactly; `<t>` as in A13).
- **A22. Partitioned tables, views, tables without a primary key, system databases**: read only or
  not offered, with a reason that names what the table is (`/partitioned/`, `/view/`,
  `/primary key/`); a table in `mysql`, `sys`, `performance_schema` or `information_schema` cannot
  be given to init (`/system database|cannot be given/`).
- **A23. Triggers.** A table with a trigger on an action's event is refused for that action, as on
  Postgres, with the trigger's name and event:
  `/trigger "<name>" runs on <action>/`. A trigger whose `DEFINER` is one of Chopmark's accounts
  refuses every action and names the definer (`/definer|DEFINER/` and the account name).
- **A24. AUTO_INCREMENT.** Where Postgres says "sequence", MySQL's words say `AUTO_INCREMENT`:
  the column's `insert` note in `describe` and the refusal when the agent gives it name
  `AUTO_INCREMENT`; `propose`'s `message` for such an insert says numbers were taken
  (`/AUTO_INCREMENT/`). The record and the cell view keep the neutral `filled: "sequence"`.
  `maxSequenceValuesPerHour` (`CHOPMARK_LIMIT_MAX_SEQUENCE_VALUES_PER_HOUR`) counts these numbers.
- **A25. The column MySQL updates by itself** (`ON UPDATE CURRENT_TIMESTAMP`): in an update's
  preview it is a cell of kind `database` whose `note` says `set by MySQL`; apply writes it the
  previewed text (plan 6.2 row 16; the live server confirms MySQL stores it: FACT-AUTO-02).
- **A26. Durability and read-only servers.** A server with `innodb_flush_log_at_trx_commit` other
  than 1, or `read_only` or `super_read_only` on, is refused by `propose` and `apply` with a reason
  that names the variable and its value (`/innodb_flush_log_at_trx_commit/`, `/read_only/`).
- **A27. Reach.** A grant Chopmark did not make is refused with the `REVOKE` that removes it, written
  as MySQL prints accounts and names: ``REVOKE DELETE ON `app`.`t` FROM `chopmark_writer`@`localhost`;``.
- **A28. Server errors in a preview** are given as on Postgres: `The database refused the change in the preview: <MySQL's message>`.

## The read tool (plan 6.6)

- **A29.** Input `{ sql }`, output as on Postgres (`columns`, `rows`, `rowCount`, `truncated`, `note`).
  Cells are MySQL's text; a column of character set `binary` has cells `\x` and lower-case hex, and
  its `type` ends with `, shown as hex`.
- **A30.** The courtesy check refuses before anything reaches the server, with a reason that starts
  `Chopmark refused the read: ` and names what it found (`FOR UPDATE`, `FOR SHARE`,
  `LOCK IN SHARE MODE`, `INTO`, `GET_LOCK`, `SLEEP`, `BENCHMARK`, `LOAD_FILE`, `;`, an
  executable comment or hint). A statement the server refuses: `/^The database refused the query: /`
  with the server's message.
- **A31.** The time limit: `The read did not finish within its time limit of <readTimeoutMs> ms (readTimeoutMs). Chopmark cancelled it and closed the connection.`
  (Postgres's sentence), or the server's own MAX_EXECUTION_TIME error passed on as in A30.

## What the tests match in Chopmark's own SQL (for the proxy and the logs)

- **A32.** Chopmark sends `COMMIT` as exactly that text (the proxy arms on it). The first statement
  of a preview or apply transaction after `START TRANSACTION` is the touch, matched by
  `/\bWHERE\s+FALSE\b/i` (plan 6.2 row 28). The marker insert matches
  `/INSERT\s+INTO\s+`?chopmark`?\.`?applied`?/i`. Recovery's marker read matches
  `/FROM\s+`?chopmark`?\.`?applied`?.*FOR\s+SHARE/i`. A cancel is `KILL QUERY <id>` or
  `KILL <id>`.
- **A33.** Chopmark's connections are told apart by account (`chopmark_reader`, `chopmark_writer`),
  not by a session name; MySQL has none.

## Run-time names the tests use

- **A34.** The limits keep their names and variables (`CHOPMARK_LIMIT_LOCK_TIMEOUT_MS`,
  `CHOPMARK_LIMIT_READ_TIMEOUT_MS`, `CHOPMARK_LIMIT_RECOVERY_INTERVAL_MS`,
  `CHOPMARK_LIMIT_RECOVERY_LOCK_TIMEOUT_MS`, ...), plan 2.6.
- **A35.** A build without MySQL support, given a `mysql://` string, says
  `This build of Chopmark was made without MySQL support. Nothing was changed.` (plan 4, exactly).

## Assumptions added by each group of cases

Numbered by group (A-A1 is group A's first). Where one repeats or narrows A1 to A35, the narrower one holds.

### Group A (flow twins): e2e, once, outcome-save, undo, undo-actions, limits, flood, sizes, memory

- **A-A1.** The marker row's `approver` is the approver label given to init (`--approver`, here `test reviewer`), as the receipt's `authorisation.approver`.
- **A-A2.** `propose` takes a bare table name (`customers`) when it is unique among the tables given, and its output's `table` is the shown name (`app.customers`), as on Postgres.
- **A-A3.** In the general log, an apply's statements run between `START TRANSACTION` (or `BEGIN`) and `COMMIT`, a preview's between `START TRANSACTION` and `ROLLBACK` (plan 6.9); the asked value appears in the UPDATE as itself or as the hex of its UTF-8 bytes (plan 6.2 row 2), and the marker insert carries the change id the same way, in the same transaction as the UPDATE. `once.test.ts` proves "written once" from this.
- **A-A4.** After an apply on MySQL the page's live-region sentence is `data-say="Applied. 1 row written."` (no transaction named, MySQL gives none) and the receipt has no `<dt>Transaction</dt>` row.
- **A-A5.** A key in a refusal is written as a JSON array, as on Postgres (`["01"]`, `["1","X"]`). A key text MySQL would compare as the same number or the same string under the collation, or read as 0, gives `No row of <table> has exactly the primary key text [...]`, not a database error.
- **A-A6.** Chopmark's MySQL client refuses a packet whose header claims more than its per-message budget before reading it (the budget assumed no more than Postgres's 8 MiB, INTERFACE section 9), and the refusal mentions bytes. (Overlaps MY-LOGIN-09.)
- **A-A7.** A read waiting on a metadata lock is ended neither by `readTimeoutMs` nor by `lock_wait_timeout` (`ceil(lockTimeoutMs/1000)`, plan 6.7) when both are raised to 30 s; `flood.test.ts` raises both.
- **A-A8.** A unique-key violation met by an insert's apply (another session took the value for another row) ends `not applied` with MySQL's message (`Duplicate entry 'z' for key 'slots.slots_code_unique'`), not `stale`.
- **A-A9.** The undo of an applied insert is refused tonight before any staleness check, with the deletes sentence of A18; init grants the writer no DELETE on MySQL tonight (plan 6.5 lists none).
- **A-A10.** A read's server error is `The database refused the query: <MySQL's message>` with MySQL's message whole, at the start of the text (A30).

### Group B: faults, recovery, marker tables, identity, locks

- **A-B1. Lost before COMMIT.** When the connection is lost before COMMIT is sent, apply's reason
  contains `lost before COMMIT was sent` (Postgres's engine: `The connection was lost before COMMIT
  was sent (<error>). The transaction cannot have committed. Nothing was written.`).
- **A-B2. Recovery waiting.** While the original apply still holds its transaction (the marker row's
  lock), recovery stays unknown with `recovery.last_result: "unknown"` and a `status_reason` that
  contains `lock` (any case). The apply of a one-row update modifies exactly two rows in its
  transaction (the marker and the row: INNODB_TRX `trx_rows_modified = 2`); an apply waiting on a
  row lock has modified exactly one (the marker): plan 6.9's order, marker before rows.
- **A-B3. Marker table words.** MySQL's marker check uses the Postgres engine's sentences:
  `chopmark.applied has triggers (<names>)`, `chopmark.applied has a column Chopmark did not make:
  <name>`, `column <c> of chopmark.applied is ` (then what it is and should be), the constraints or
  indexes `of <table>` for a key or CHECK, and, for the storage engine, `<table> is stored by
  <ENGINE>` (A20's words). The same reason appears in init --replace's refusal, serve's refusal,
  apply's "not applied" and recovery's "unknown". A dropped table is named (`chopmark.applied`).
- **A-B4. Marker read.** A marker read that fails: unknown, `could not read chopmark.applied`. A
  marker of another digest: not applied, `chopmark.applied holds a different record for this change id`.
- **A-B5. init --replace over marker tables it did not make** refuses before running anything:
  `init will not run anything on it` and `Nothing was changed`; no statement that writes, creates,
  alters or grants reaches the server from init's account (the general log), and `config.json` is
  byte-identical.
- **A-B6. Identity words.** A preview that reaches another database is refused with
  `not the database Chopmark was set up for`; apply's not applied says `another database` or
  `different database`. The difference is named as on Postgres for the schema
  (`database name is <now>, expected <stored>`); for the server uuid and the installation id the
  tests require both values to appear in the text, not the words around them. Recovery that reaches
  another server names the uuid it reached.
- **A-B7. Read-only and durability.** Refusals name `read_only` (also when `super_read_only` is on,
  which turns `read_only` on) and `innodb_flush_log_at_trx_commit` with its value. Recovery against
  a read-only server stays unknown, naming `read_only`, even when the marker is there (plan 6.9).
- **A-B8. Deadlock.** A deadlock inside apply: not applied (history without unknown: nothing could
  commit), the reason carries MySQL's words (`/[Dd]eadlock/`) and `Nothing was written`.
- **A-B9. Preview lock wait.** A MySQL preview locks the rows it reads (plan 6.9, `FOR UPDATE`), so it
  waits on another session's row lock; past lockTimeoutMs it is refused with
  `locked by another session` (Postgres's preview: `The target rows are locked by another session.
  Try again shortly.`), and holds no metadata or row lock afterwards.
- **A-B10. Apply's lock-wait reason** ends `Nothing was written.` (with A17's start).
- **A-B11. The binary log** stays on (MySQL 26.10's default: `log_bin = 1`, row format). Two files
  read committed writes from it with `mysqlbinlog -v --base64-output=DECODE-ROWS` to prove "written
  once, in the marker's transaction" (Postgres's twins read `xmin`).

### Group C (values, support, the self-updating column, settings)

- **A-C1. The core's neutral sentences stay Postgres's on MySQL.** `No row of <table> has exactly the primary key text ["<key>"]` (one-text-form, MY-V-03); stale reasons `column "<c>" was "<a>" and is now "<b>"`; cell kinds and notes (`asked`/`stored as asked`, `asked-differs`/`asked, but the database stored a different text`, `database`/`not asked: changed by the database`); `column "<c>" is generated by the database and cannot be set`; describe's `changeable: false, note: "generated by the database"`; the page's `Asked for <x>. The database stores <y>.` and `Not asked: the database set it when the change was proposed. Approving stores this same text, not the time of approval.`
- **A-C2. MY-V-02.** Where MySQL refuses the quoted literal, the proposal is refused with the server's own error after A28's prefix (`The database refused the change in the preview: `), not by a check of Chopmark's own. Where it takes it, the cell's `after` is what the literal stored, and its kind is `asked` exactly when that equals the asked text.
- **A-C3. The receipt on MySQL** has `transaction_id: ""` (A15), checked in one-text-form.
- **A-C4. An unsupported table's update refusal** contains `Table <shown name> is not supported` and the reason, as on Postgres.
- **A-C5. `--tables`** takes `database.table` with the table's exact name after the first dot (`app.odd name`, ``app.we`ird``, `app.Upper`, `app.сustomers`). A name holding a dot cannot be given by flag (as on Postgres); MY-V-04 adds such a table to config.json as init records tables, copying another table's entry, with the same grant lines init made for that table.
- **A-C6. Shown names in describe and cells.** `describe`'s `columns[].name` and a cell's `column` are the shown name of A12 (`` `col``tick` ``, `` `uрper` ``); `propose` takes shown names as the keys of `set`. Chopmark's SQL in the general log quotes each odd name in backticks with inner backticks doubled (plan 6.2 row 3); the test looks for that quoted name inside the writer's statements.
- **A-C7. Defaults (MY-S-10).** A column whose default may not run in a preview has `describe` `insert` note `must be given: <why>`, and leaving it out is refused `Operation 1: column "<c>" cannot be left to the database: <why>. Give it a value.` (Postgres's form). A `CURRENT_TIMESTAMP(n)` default: `insert` note starts `left out, the database sets the time when the change is proposed`; the cell is kind `database`, `filled: "time"`, in UTC. A constant: `filled: "default"`. Nullable with no default: `filled: "null"`. A NOT NULL column with no default left out is refused naming the column, with words matching `/must be given|cannot be left to the database|doesn't have a default value|cannot be null/` (the plan gives none).
- **A-C8. A session that starts inside a transaction** (an `init_connect` that runs `START TRANSACTION`) is refused: `propose` and `read` answer `isError` with `/transaction/i` in the text; nothing is proposed, written or left open. (Plan 6.2 row 29: the client refuses to send START TRANSACTION while the server's status says one is open.)
- **A-C9. init and the system databases.** A table of `mysql`, `sys`, `performance_schema` or `information_schema` given to init: exit 1, the message names the table and matches A22's `/system database|cannot be given/`, no account is made. A view is accepted by `--tables` and reported `nothing (it can read the table)` with `/\bview\b/`.
- **A-C10. The self-updating column.** In a preview it is among the row's `cells` after the asked ones, kind `database`, no `asked`, `note` matching `/set by MySQL/`; its `after` is the time MySQL set, UTC, with the column's fraction digits. The page carries plan 6.12's sentence exactly: `MySQL sets this whenever the row changes. The time shown is when the change was proposed, and Chopmark writes that same time.` The fallback's words, if ever needed: `MySQL sets this when Chopmark writes`.
- **A-C11. Lock waits with hostile globals.** With `lockTimeoutMs` 2000, an apply waiting on a row lock ends `not applied` with `LOCKED_REASON` (A17), and a preview waiting on `LOCK TABLES ... WRITE` is refused with `/lock/i` in the text, each within 15 seconds.
- **A-C12. A latin1 column** makes its table read only with a reason matching `/^column c: .*latin1.*not supported in this release$/` (the plan's sentence of 6.8 names types, not character sets).
- **A-C13. The settings a read reports** (`@@session.*` inside a read): `time_zone +00:00`; `sql_mode` read back in MySQL's own flag order, `NO_AUTO_VALUE_ON_ZERO,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION`; `character_set_client/connection/results` `utf8mb4`; `collation_connection` `utf8mb4_0900_bin`; `foreign_key_checks` and `unique_checks` 1; `sql_select_limit` and `max_join_size` `18446744073709551615`; `sql_auto_is_null` 0; `explicit_defaults_for_timestamp` 1; `div_precision_increment` 4; `lc_time_names` `en_US`; `group_concat_max_len` 1024.
- **A-C14. Limits used:** `CHOPMARK_LIMIT_MAX_PENDING_CHANGES` (MY-V-02 leaves about 200 changes pending).

### Group D (accounts and reach, foreign keys, deletes, init)

- **A-D1.** config.json records the accounts' host as `roles.host` (`"localhost"` over the socket): `roles: { reader, writer, host }`. MY-ACC-01 checks it; MY-ACC-04 changes it to `'%'` to stand for an init that was seen at '%'.
- **A-D2.** A reach refusal (serve start, read, propose, apply) quotes each SHOW GRANTS line Chopmark did not expect exactly as the server printed it, beside the REVOKE (A27). MY-ACC-02 compares it with `SHOW GRANTS FOR` read live.
- **A-D3.** When CURRENT_USER() is not the account Chopmark logged in as, the refusal names `CURRENT_USER`, the account MySQL matched (`@localhost` for the anonymous one) and Chopmark's account.
- **A-D4.** MySQL has no PUBLIC: init prints no "Grants to everyone" section, and describe has no `granted_to_everyone` key.
- **A-D5.** init refuses an existing account that holds grants it did not make (a role, a column grant), naming each with its REVOKE in MySQL's form (``REVOKE `readers_club`@`%` FROM `leftover_reader`@`localhost`;``, ``REVOKE SELECT (`visible`) ON `app`.`col_granted` FROM `leftover_reader`@`localhost`;``), says "Nothing was changed", and runs no statement that changes anything (checked in the general log: no CREATE, ALTER, DROP, GRANT, REVOKE, RENAME, INSERT, UPDATE, DELETE, REPLACE, SET PASSWORD from the owner's connections).
- **A-D6.** init refuses an existing account that another account holds as a role, naming ``REVOKE `taken_reader`@`localhost` FROM `squatter`@`localhost`;``. init runs as an owner who can read `mysql.role_edges`; serve cannot (see the plan issue below).
- **A-D7.** A delete record (tonight) approved ends `stale`, its `status_reason` containing the A18 sentence, with no DELETE sent.
- **A-D8.** A `chopmark` database that is not as init makes it is refused naming `chopmark.applied`, with "Nothing was changed", before any statement that changes something.
- **A-D9.** propose's refusal of a delete starts `Rows cannot be deleted from app.plain: ` and contains the A18 sentence; the same text for a key that exists and one that does not.
- **A-D10.** A record changing an indexed column, approved, ends `stale`, its reason naming the column (`"ix"`) and `part of an index`; no UPDATE is sent.
- **A-D11.** A refusal for mandatory_roles names `mandatory_roles` and the role.
- **A-D12.** For keys, Postgres's words with MySQL's names: the insert note `must be null in an inserted row ...`; the refusal `Operation 1: column "secret_code" must be null in an inserted row: it is part of the foreign key "orders_secret_fk", which points to app.secrets, a table the agent was not given`. The skipped twins use Postgres's sentences with `app.` names, `MySQL` for "Postgres" ("Give keys as the text MySQL shows for them."), MySQL's own error text for a refused preview, and Postgres's column note for an ON UPDATE action (`not changeable: referenced by app.kids (constraint "kids_code_fk") with ON UPDATE CASCADE; changing it would write to that table`).
- **A-D13.** A record's digest is interface section 10's with `engine` and `documents` in the list (as `model.rs`'s DIGESTED has them in the working copy). deletes.test.ts recomputes it to write records by hand, and first checks that its computation gives the digest of a record Chopmark wrote.
- **A-D14.** init's output and serve's output name the server as `MySQL 26.10.0`.
- **A-D15.** init's printed SQL holds ``CREATE USER `chopmark_reader`@`localhost` IDENTIFIED WITH caching_sha2_password BY `` (backticks or single quotes) with a placeholder, never the password.
- **A-D16.** When init --replace cannot move records aside, it runs no statement that changes the server (MySQL's account statements commit at once, so the check must come first) and says "Nothing was changed".
- **A-D17.** `CHOPMARK_LIMIT_PRIVILEGE_CHECK_INTERVAL_MS` sets `privilegeCheckIntervalMs` (A34).

#### Engine facts group D found on MySQL 26.10

- With the binary log on and `log_bin_trust_function_creators=0` (both the defaults), an account holding TRIGGER on a table but not SUPER cannot create a trigger: error 1419. With the variable at 1 it can, and the trigger's DEFINER is that account.
- An account granted Chopmark's writer as a role (``GRANT 'w'@'localhost' TO 'spy'@'localhost'``) is invisible to the writer: its SHOW GRANTS does not change, `mysql.role_edges` is denied to it, `information_schema.APPLICABLE_ROLES` is empty.
- mandatory_roles: the role shows in every account's SHOW GRANTS (``GRANT `readers_club`@`%` TO `w`@`localhost` ``), and `SET ROLE` reaches the role's tables. With a default role active, SHOW GRANTS for the current user folds the role's privileges in.
- After `RENAME USER`, MySQL keeps its in-memory order of accounts until `FLUSH PRIVILEGES` or a restart: an anonymous ''@'localhost' with the same password wins the match only after that. Which account a login gets can change at the next restart with no grant changed.
- An anonymous ''@'localhost' without a password makes a socket login with a password, as any user name, fail with 1045.
- SHOW GRANTS forms: a global static privilege takes the place of USAGE on the `*.*` line (`GRANT PROCESS ON *.* TO ...`); a dynamic privilege has a line of its own beside USAGE (`GRANT SYSTEM_VARIABLES_ADMIN ON *.* TO ...`); database level ``GRANT SELECT ON `app`.* ``; column ``GRANT SELECT (`v`) ON `app`.`other` ``; a grant option is appended to the table's line (`... WITH GRANT OPTION`); routine ``GRANT EXECUTE ON PROCEDURE `app`.`p` ``; privileges in the server's order (SELECT, INSERT, UPDATE, DELETE, ..., TRIGGER), table lines in no fixed order.
- caching_sha2_password hashes on 26.10 begin `$A$00A$`.
- The slow log (file and table) rewrites passwords as `<secret>`, like the general log; the binary log holds `AS '<hash>'`.
- `information_schema.CHECK_CONSTRAINTS.CHECK_CLAUSE` for plan 6.5's installation table is ``(`only_row` = 1)``.
- `ALTER TABLE ... DROP FOREIGN KEY k, DROP INDEX k` drops a key and the index InnoDB made for it in one statement.

#### Plan rules group D believes need a change

1. **6.5, the standing check, misses an account that holds Chopmark's account as a role.** Each account checks only itself, and an account granted ``'chopmark_writer'@'localhost'`` as a role is invisible to the writer (fact above). That account can `SET ROLE` and act with the writer's privileges, including INSERT on `chopmark.applied`: a marker row with a change's digest (which `propose` gives the agent) makes recovery say "applied". Postgres refuses such a member (design 22.2). init, running as the owner, can read `mysql.role_edges`; serve cannot. The plan should say which account checks this, and when (for example: init refuses it, and NOTES says serve cannot see one granted later; or the writer is granted SELECT on `mysql.role_edges` only). Not tested at serve time, since the plan gives no mechanism.
2. **6.5, init on MySQL cannot roll back.** CREATE DATABASE, CREATE TABLE, CREATE USER and GRANT commit at once. Postgres's init runs its SQL in one transaction and checks the marker tables and reach inside it, rolling back on refusal. On MySQL every check that can refuse must come before the first statement, and a statement that fails halfway leaves accounts or tables behind. The plan does not say this, or what init prints then ("Already done"). MY-INIT-02 and MY-INIT-03 (c) test the checks-first part.
3. **6.3, decision 1's stated cost is smaller on a default 26.10**: TRIGGER alone does not let the writer create a trigger while the binary log is on and `log_bin_trust_function_creators` is 0. It does once an administrator sets that variable to 1, so the definer check stays needed. NOTES could say both.

### Group E (read tool, probes, pages)

- **A-E1. The read's statement.** Chopmark sends the agent's text verbatim inside its derived table
  (plan 6.6 step 3), on a new reader connection that it closes after the read. So a marker in the
  agent's text can be found in `performance_schema.events_statements_history_long`, in the
  general log and by the proxy; and each read has its own `CONNECTION_ID()` (MY-P-S).
- **A-E2. A server refusal through read** is `The database refused the query: ` followed by
  MySQL's own message verbatim, for example `SELECT command denied to user 'chopmark_reader'@'localhost' for table 'user'`,
  `execute command denied to user 'chopmark_reader'@'localhost' for routine 'app.peek_secret'`.
- **A-E3. Cancel.** When Chopmark stops waiting for a read (its deadline, a dropped request), it
  sends `KILL QUERY <id>` or `KILL <id>` for the read's connection from another reader connection
  (plan 6.6 step 5), seen as a Query of `chopmark_reader` in the general log; a dropped request's
  statement ends in the server with error 1317 within 5 seconds. The Database page's catalog reads
  run as the writer (plan 6.3, decision 2), touch `information_schema` (the proxy holds the first
  statement matching `/information_schema/i`), and the page keeps Postgres's words
  `the catalogs did not answer within 5 seconds.`
- **A-E4. A key that matches no row**: `No row of app.invoices has exactly the primary key text <key>...`
  (Postgres's sentence, with MySQL's words after it).
- **A-E5. Two result columns of one name**: the refusal carries the server's `Duplicate column name 'id'`
  and Chopmark's advice containing `different names` (plan 6.6 step 4).
- **A-E6. Cancelling a propose.** A `notifications/cancelled` for a propose whose preview waits on a
  lock stops it: the writer's statement and transaction end, no change is made then or after the
  lock is let go, the permit is given back (plan 8.6 MY-P-L). How the build does it is its own;
  the test asserts only those outcomes (with `lockTimeoutMs` 20000, so a preview that ignored the
  cancel would complete and make a change).
- **A-E7. The column MySQL sets by itself on the page**: its header is `<span class="ty"><COLUMN_TYPE> · set by MySQL</span>`;
  its cells have `data-kind="database"`; the page holds plan 6.12's sentences exactly:
  `MySQL sets this whenever the row changes. The time shown is when the change was proposed, and Chopmark writes that same time.`
  and `MySQL sets updated_at on all 3 rows`.
- **A-E8. AUTO_INCREMENT on the page**: the key column's header `<span class="ty">int · from AUTO_INCREMENT</span>`,
  the new key `<span class="pv">from AUTO_INCREMENT</span>`, no visible word "sequence"; propose's
  `message` names AUTO_INCREMENT and not "sequence".
- **A-E9. MySQL on the pages**: a MySQL change page's and the Database page's visible text say
  `MySQL 26.10.0`, give `@@server_uuid` (Technical details), and never say "Postgres". The
  Database page row of a table is `<tr[ class="ro"] data-table="<shown name>">`; a view given to
  init is listed there, read only (MY-S-03).
- **A-E10. Which refusals are the courtesy check's.** A text with a word plan 6.6 step 1 names (a
  `;` that is not last, INTO, FOR UPDATE, FOR SHARE, LOCK IN SHARE MODE, GET_LOCK, RELEASE_LOCK,
  RELEASE_ALL_LOCKS, IS_USED_LOCK, IS_FREE_LOCK, SLEEP, BENCHMARK, LOAD_FILE) is refused by
  Chopmark, `Chopmark refused the read: `, in every spelling MySQL's lexer reads as code:
  backtick-quoted names, a comment or white space between tokens, `--` with no space after it
  (not a comment), text after a `#` comment's line break, after a double-quoted string, after a
  backslash-escaped quote, inside `/*! ... */` with or without a version. Any other statement
  that is not a query may be refused by Chopmark or by the server (the derived table makes it a
  syntax error); the tests accept either and record which. R26's FOR UPDATE is the courtesy
  check's (plan 6.6 step 1), though plan 8.6 expects the server's refusal.
- **A-E11. MY-READ-09 pins the server's defaults** (the ten performance_schema tables the reader
  sees, three databases): a change in MySQL's defaults fails it on purpose, so the list in NOTES
  is updated with it.

### Group F (login, actions, inserts)

- **A-F1.** Every refused `ssl-mode` is named in the refusal as given (`ssl-mode=DISABLED`); for
  DISABLED the message also names `socket`, the other accepted way (A5's plain-TCP wording).
- **A-F2.** A certificate that does not chain to `ssl-ca` is refused with Postgres's words:
  `... was not issued by a certificate authority Chopmark trusts ...`. The client sends its SSL
  request and nothing after it: no handshake response, so no scramble and no password.
- **A-F3.** A trigger created after the review makes apply end stale with a reason that starts
  `The table changed since the review: ` and names triggers (`/trigger/`), as on Postgres.
- **A-F4.** serve, when the writer lacks TRIGGER on a chosen table, refuses naming `TRIGGER`, the
  table (`app.narrow`), and that the writer needs it to see the table's triggers (`/see/`, `/triggers/`).
- **A-F5.** A trigger's definer is written as `information_schema.TRIGGERS.DEFINER` gives it
  (`chopmark_writer@localhost`) in the reason, with the word "definer"; it is a reason under every
  action in `describe`, and `propose` of an update or an insert is refused with it.
- **A-F6.** An expression default (UUID(), RAND(), CURRENT_USER()) gives the describe note
  `must be given: ...` and the refusal `column "<c>" cannot be left to the database...` (Postgres's
  words for A2). A NOT NULL column without a default left out is refused either by Chopmark
  (`column "<c>" must be given`) or by MySQL in the preview (`Field '<c>' doesn't have a default value`).
- **A-F7.** The hourly count of numbers taken by previews is kept by serve in memory (as on
  Postgres, `service.rs` `sequence_window`): a restart of serve starts it at zero. The refusal keeps
  Postgres's form: `Insert previews have taken <n> numbers ... in the last hour, and this one would
  take <m> more, past the limit of <l> (maxSequenceValuesPerHour)... Nothing was proposed.`
- **A-F8.** Chopmark's MySQL client keeps the 8 MiB budget for one message (INTERFACE section 9)
  and names it when a packet header claims more: `... more than the 8388608 bytes Chopmark accepts ...`.
  Other wire refusals name what they met: `mysql_clear_password` / `mysql_native_password` for a
  switch or a default plugin, `LOCAL INFILE` (or "local file") for an infile request, and
  `before TLS` / "before the encrypted connection" for bytes before the upgrade.
- **A-F9.** On the socket, a peer whose user id is not the recorded one: nothing at all is sent
  (not even a handshake response), and serve's refusal names the socket path, the peer's user id
  and the recorded one, as numbers.
- **A-F10.** Over TLS to 127.0.0.1 the account's general-log Connect entry reads
  `<account>@127.0.0.1 on [app] using SSL/TLS`: every connection Chopmark makes there is encrypted.
- **A-F11.** The writer's grants on chosen tables include TRIGGER and only the supported actions;
  init's SQL shows them in plan 6.5's template order (`GRANT SELECT, TRIGGER, UPDATE, INSERT ON
  \`app\`.\`t\` TO 'chopmark_writer'@'localhost'`); the server's own `SHOW GRANTS` prints its order.

Engine facts found (MySQL 26.10, live, no Chopmark):
- `performance_schema.session_status` is readable by an account with only SELECT on one table,
  directly and through a derived table: `Ssl_version` is `TLSv1.3` over TLS (so `read` can show
  the channel is encrypted, as Postgres's `pg_stat_ssl`).
- After `ALTER TABLE t AUTO_INCREMENT = 1` the counter is max(id)+1; an explicit insert of a
  higher id moves it to that id + 1 (plan 6.2 row 15 holds).
- Expression defaults show `COLUMN_DEFAULT` as `uuid()`, `rand()`, `current_user()` with `EXTRA`
  `DEFAULT_GENERATED`; `CURRENT_TIMESTAMP(3)` shows `DEFAULT_GENERATED` too.
- NOT NULL without default, left out under strict mode: error 1364 `Field 'c' doesn't have a default value`.
- A missing parent: error 1452 at the INSERT itself.
- mysql.general_log's `user_host` for a `Connect` entry is `[name] @ host [ip]` (no name before the
  bracket), unlike every later entry (`name[name] @ ...`). The shared helper `generalLogOf` (filtering
  on the text before `[`) therefore never returns Connect entries; H-08's check of them is vacuous.
  login.test.ts reads Connect entries directly. (Parent: fix `inspect.ts`.)

## The deciding tests, and what MySQL 26.10 did

Plan 10.3 lists the MySQL facts the plan could not confirm from a manual; plan 8.2 gives each a
deciding test. The deciding tests need the adapter, and branch on the fact they measure, each
branch asserting, so they report the engine's behaviour whichever way it goes. The facts
themselves need no adapter, so they were settled on the live server on 18 December 2026 with a
plain client and are pinned in `engine-facts.test.ts` (FACT-*), which fails if a later server
behaves otherwise.

| Fact (plan) | Deciding test | What 26.10 does | Pinned in |
|---|---|---|---|
| A foreign key declared on a table an account has no privilege on is hidden from it (6.3) | MY-VIS-02 | Hidden, in `REFERENTIAL_CONSTRAINTS` and `KEY_COLUMN_USAGE`; `INNODB_FOREIGN` needs PROCESS. Tonight's narrow scope (no deletes, no indexed-column updates) is needed. | FACT-01 |
| An explicit value for an `ON UPDATE CURRENT_TIMESTAMP` column is stored as given (6.2 row 16) | MY-AUTO-02 | Stored as given, TIMESTAMP and DATETIME; a same-value update leaves the column. The build stores the previewed time; the fallback is not needed. | FACT-05 |
| A locking read waits on another transaction's uncommitted insert of the same key (6.2 row 30) | MY-REC-03 | `FOR SHARE` waits (1205 at the timeout). A plain read sees no row at once, so a recovery that read without the lock would say "not applied" while the apply may still commit. | FACT-03 |
| A READ ONLY transaction refuses `FOR SHARE` (6.6) | MY-READ-05 | It does not. With SELECT alone: `FOR SHARE`, `LOCK IN SHARE MODE`, inside the derived table, through `/*!80000 ... */`, `FOR/**/SHARE`, after `id--1`, `"it's"`, `'a\\'` or a `#` comment, all take an S record lock that blocks the writer's `FOR UPDATE`. `FOR UPDATE` itself is refused (1142). | FACT-04; advisory-lock.test.ts |
| `CONVERT(X'..' USING utf8mb4)` converts into every validated type as a quoted literal does (6.2 row 2) | MY-V-02 | Yes: 1012 of 1012 type and text pairs give the same text and warnings, or the same error. (The introducer form `_utf8mb4 X'31'` is also a string in a numeric context on 26.10.) | FACT-06 |
| `SELECT 1 FROM t WHERE FALSE` takes the table's metadata lock (6.2 row 28) | MY-LOCK-01 | SHARED_READ for the transaction; `ALTER TABLE` and `CREATE TRIGGER` wait; later readers queue behind a waiting `ALTER` (6.2 row 40). | FACT-07 |
| InnoDB has no deferred foreign key checks (6.2 row 11) | MY-S-07 | None: 1452 at the statement. | FACT-08 |
| Any account may set the session variables of 6.7 | MY-SET-01 | Yes, every one, to any value. | FACT-13 |
| Global variables are open to every account (6.5) | MY-READ-09 | Yes (`@@datadir`, `@@hostname`, `@@secure_file_priv` resolved); plus ten performance_schema tables and the account's own threads. | FACT-12; read.test.ts |
| Passwords are rewritten in the logs (6.5) | MY-ACC-09 | General and slow logs write `<secret>`; the binary log keeps only the hash. | FACT-10; init.test.ts |
| `innodb_flush_log_at_trx_commit` (6.2 row 33) | MY-S-15 | 1 by default, settable to 2 at run time. | FACT-17 |
| A replica has its own `@@server_uuid` (6.2 row 32) | MY-REC-08 | Not tested with a replica (none tonight); a data directory without `auto.cnf` gets a new uuid at start, which is how the tests make "another server". | H-06 |
| FLOAT and DOUBLE text; zero dates (6.2 rows 20, 22) | MY-V-10, MY-V-11 | `0.1`, `3.4e38`, `1e-300`, `-0`; zero dates stay readable and are kept by an update of another column, and cannot be inserted in strict mode (1292). | FACT-16 |
| `restrict_fk_on_non_standard_key` (6.3) | MY-VIS-02 | ON by default. Whether older keys to plain indexes survive an upgrade: not tested. | FACT-01 |
| What a client sees at COMMIT after a binlog or semi-sync failure (6.2 row 31) | MY-REC-04 | Not tested (no such fault can be made on one server tonight); the commit-reply cases inject an ERR, an OK that says a transaction is open, two packets, a cut reply and garbage instead. | commit-reply.test.ts |
| Loadable functions are open to every account (6.5) | none | Not tested. | |

## Plan rules the live server contradicts, or leaves open

Found while writing the tests, on MySQL 26.10. Each is a question for the plan's author and the
owner, not something the tests decide silently.

1. **The read tool's boundary (6.6).** "A READ ONLY transaction cannot lock tables" does not hold
   for row locks, and the derived table does not stop them (a `)` in the agent's text even ends
   it). On MySQL the courtesy check is the only thing between the agent and a shared row lock, a
   named lock (`GET_LOCK`, also as `` `GET_LOCK` ``, `GET_LOCK (`, `/*!80000 GET_LOCK */(`), or
   `SLEEP`. Either the check is treated as a boundary, with a lexer that reads text exactly as
   MySQL does (backticks, `--` only before a space, `#`, `"..."` as strings, backslash escapes,
   `/*!` and `/*+` as code, comments between tokens), or the stated limit grows: "a read can hold
   rows locked for its time limit, and an apply then ends not applied". The tests require the first,
   and that any delay of an apply stays within `lockTimeoutMs`.
2. **The standing check of reach (6.5)** cannot see another account that holds Chopmark's writer
   (or reader) as a role: the writer's own `SHOW GRANTS` does not change, and `mysql.role_edges` is
   closed to it. Such an account can `SET ROLE`, write the chosen tables, or insert a marker row
   with a change's digest (which the agent knows from `propose`) so that recovery says "applied".
   Only an account that can read `mysql.role_edges` (init's) sees it. The plan needs a mechanism;
   no serve-time test is written for it, because the plan gives none to test.
3. **init cannot roll back on MySQL (6.5).** `CREATE USER`, `GRANT`, `CREATE DATABASE` and
   `CREATE TABLE` commit at once, so every refusal must come before the first statement, and what
   init does after a failure half way is not said.
4. **Grants outlive the table.** MySQL keeps table privileges after `DROP TABLE`: a dropped and
   recreated `chopmark.applied` gets the writer's grants back silently. Only the marker tables'
   shape check protects against a table recreated differently.
5. **Defaults (6.2 row 14).** `EXTRA` says `DEFAULT_GENERATED` for `CURRENT_TIMESTAMP(3)` as for
   `UUID()`, `RAND()` and `CURRENT_USER()`; the adapter must read `COLUMN_DEFAULT` to tell them
   apart.
6. **Text that is stored differently (6.2 rows 18, 19, 23).** VARCHAR, not only CHAR, cuts trailing
   spaces past its length, with a Note even in strict mode (`'ab   '` into VARCHAR(3) stores `'ab '`).
   JSON rewrites numbers (`1.10` to `1.1`, `1e3` to `1000.0`) and escapes, not only keys and spaces.
7. **Session settings (6.7).** `init_connect` runs for Chopmark's accounts (they lack
   CONNECTION_ADMIN) before Chopmark's own settings, and can leave the session inside a
   transaction (`SET TRANSACTION ISOLATION LEVEL` then fails with 1568, and a later
   `START TRANSACTION` commits it). `sql_mode` reads back in MySQL's own order, and a client's
   login flags can add to it (`IGNORE_SPACE`), so the check must compare the set, not the text as
   sent. MY-SET-03 covers this; the plan does not mention it.
8. **Deadlocks (MY-LOCK-05).** InnoDB rolls back the transaction that changed fewer rows. "Not
   applied" holds only when the apply is the one chosen; the test makes the other session heavier.
9. **The TRIGGER grant (6.3 decision 1).** With the binary log on and
   `log_bin_trust_function_creators=0` (both defaults), TRIGGER alone cannot create a trigger
   (1419); with the flag set to 1 it can, and the definer check is needed.
10. **Anonymous accounts (6.2 row 38).** One with no password makes socket logins with a password
    fail (1045); one with Chopmark's password is matched first. After `RENAME USER`, the match
    changes only after `FLUSH PRIVILEGES` or a restart: which account a login gets can change with
    no grant changing.
11. **The kit twins (8.2 (a)).** limits, sizes and memory differ by more than their fixtures:
    InnoDB defers no constraint, MySQL cuts its own error messages to about 512 bytes, and MySQL
    has no parameter messages (memory's first case became a packet-chain flood).
12. **MY-READ-04 against 6.6 step 1.** 6.6 makes executable comments code, so no spelling of
    `INTO OUTFILE` or `LOAD_FILE` should "pass the check". Without FILE, `LOAD_FILE` returns NULL
    (no error) and `INTO OUTFILE` fails with 1227, not 1045. The test requires the plain spellings
    to be refused by the check, and for every spelling that no file appears and no byte is returned.
13. **Running MySQL for the tests (8.5).** A Unix socket path is at most 104 bytes on macOS, so the
    scratch directory must be short. The default redo log makes each data directory about 190 MB;
    `--innodb-redo-log-capacity=16M` makes it about 110 MB. `mysql.general_log.event_time` is
    written in each session's own time zone, so entries are read in the table's order, not sorted
    by time. `INFORMATION_SCHEMA.INNODB_TRX` is a cache refreshed at most every 0.1 s.
14. **The socket at init (6.4).** There is no recorded user id to compare at init; the tests assume
    init accepts the socket and records the peer user id it sees (A10).

## What the built adapter settled (18 December 2026, `engines/B3/bin/chopmark-final`)

The adapter was built against these tests (design 28, `docs/NOTES.md`, MySQL). Where it departs
from the plan, or settles an assumption above, the tests now say so. Fifteen disputes of the
builder were checked on the live server and accepted (TESTCASES.md, "Against the built adapter").

- **A10, the socket's owner:** recorded as `socket-peer-uid` in the accounts' connection strings.
- **A30, the read check:** it refuses anything but one plain query, a call of a name qualified by a
  database included (`app.f()`, always a stored function; MySQL's own are never qualified), with
  `Chopmark refused the read: it calls a stored function (a name with a database before it). ...`
  An unqualified stored function cannot be told from one of MySQL's own; it reaches the server,
  which refuses it (no EXECUTE, 1370). Every probe of plan 8.6 is now refused by the check.
- **A32, the touch:** for an update, `SELECT 1 FROM t WHERE FALSE FOR UPDATE` (SHARED_WRITE); for
  an insert, the plan's `SELECT 1 FROM t WHERE FALSE` (SHARED_READ), since the writer may hold no
  UPDATE and FOR UPDATE needs it (1142). Both still match `/\bWHERE\s+FALSE\b/i`.
- **A-F8, the packet budget:** `MySQL sent a packet of more than the <n> bytes Chopmark accepts here.
  Chopmark closed the connection without reading it.` The first statement after the login
  (`SELECT CONNECTION_ID()`) is read with a budget of 4096 bytes; later replies with 8388608.
- **A16, the page data:** `untouched` lists the key too, as on Postgres (the neutral core's view).
- **The lock-wait words:** a preview that waits past its lock timeout says `The target rows are
  locked by another session. Try again shortly.`; recovery while the apply's transaction may be
  open says `The original transaction may still be open: its marker row in chopmark.applied is
  locked. Chopmark will try again.`
- **A deadlock before COMMIT** (design 28 (3)): settled at once by recovery's own reading of the
  marker after ending the apply's session with KILL; after COMMIT is sent, only the client's
  "committed" is applied. A preview ended by a deadlock says `The target rows changed while the
  preview ran (MySQL ended a deadlock). Try again.`

## Plan rules the built adapter had to depart from

Each was found on the live server while the adapter was built, and is now pinned by a test.

15. **The touch (6.2 row 28).** `SELECT 1 FROM t WHERE FALSE` takes SHARED_READ, as the plan
    expected (FACT-07); but the transaction's own later write needs SHARED_WRITE, which MySQL does
    not grant while an exclusive request waits, and the exclusive request waits for the
    SHARED_READ: a waiting ALTER deadlocks the preview or apply (1213, FACT-21). The adapter
    touches an update's table with `... WHERE FALSE FOR UPDATE` (SHARED_WRITE, no upgrade ever
    asked for), so the ALTER waits and the change goes on (MY-LOCK-01, MY-LOCK-06, MY-LOCK-07,
    MY-S-05). An insert keeps SHARED_READ: an ALTER waiting at that moment ends the insert's
    preview (refused) or apply (not applied), with nothing written (MY-LOCK-08, MY-LOCK-09).
16. **What the server keeps of a stopped statement (8.6, "statements that reached the server").**
    26.10 does not keep a statement ended by KILL QUERY or MAX_EXECUTION_TIME in
    `events_statements_history_long` (FACT-22). Tests prove a stop by the statement seen running,
    then gone from the process list, and the KILL in the general log.
17. **The reply to COMMIT (6.2 row 31).** A second packet written after the OK may reach the client
    after it has read the OK and finished; it then says applied from a plain OK, which is true.
    Only bytes that are there with the OK make it unknown. The plan's rule holds for what the
    client can see; a test writes both packets at once to see it every time.
18. **A cancelled propose (8.6, L01).** The neutral core acts on `notifications/cancelled` for no
    engine: a cancelled preview goes on until its lock wait ends (at most `lockTimeoutMs`), and
    writes nothing. Stopping it at once is a core change for both engines, for the owner.

## After the security audits (third round, `engines/B3/bin/chopmark-fix1`)

- **A11, the marker table:** five columns, the fifth `mac CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL`,
  a keyed seal. init puts one mark row in it per install (`change_id` `mark-` and 31 hex digits,
  a 64-hex `digest` and `mac`, `approver` `chopmark init`). A table made again holds no mark, and
  an install refuses it until its own `init --replace` marks it again.
- **What proves "applied":** a marker row whose seal is right, whose digest is the change's, and an
  attempt on this install's own record saved before COMMIT. A sealed marker with no attempt on
  record (a copied or restored data directory, a second process) gives `unknown`: `chopmark.applied
  holds a row for this change that carries Chopmark's seal, but this record shows no attempt to
  apply it ... Chopmark wrote nothing and left that row as it is.` An unsealed or wrongly sealed
  row before any attempt gives `not applied` (`... does not carry Chopmark's seal ...`); during
  recovery, `unknown` (`A person must look`). The receipt of such a change has no execution.
- **A30, the read check:** an allow list of MySQL's own functions. Any other call, qualified or not,
  is refused before the server: `Chopmark refused the read: it calls <NAME>. Read may call only the
  MySQL built-in functions on Chopmark's list.` (qualified calls keep `it calls a stored function`).
- **init and accounts:** init never adopts an existing account of its own names (audit M2-4); with
  `--replace` it drops and makes them again.
- **Plan 6.2 row 30, as built:** "the marker row decides" became "the sealed marker and this
  install's own attempt decide"; a copy of the data directory can no longer learn an earlier
  attempt's outcome from the marker, which is the price of a marker that another account with
  INSERT on the table cannot forge.

## Fourth round (`engines/B3/bin/chopmark-fix2`)

- **A-T4, column-level UPDATE grants (ruling on M2-9):** init grants the writer `UPDATE (<cols>)`,
  where cols are the table's columns in no index and not generated (a column MySQL sets itself on
  update is included when it is in no index). SHOW GRANTS prints it inside the line:
  `GRANT SELECT, INSERT, UPDATE (`v`), TRIGGER ON `app`.`t` TO `chopmark_writer`@`localhost``;
  init prints `GRANT SELECT, TRIGGER, UPDATE (`v`), INSERT ON ...`. As the writer, an UPDATE of
  any other column is refused by the server with 1143, `UPDATE command denied to user
  'chopmark_writer'@'localhost' for column '<c>' in table '<t>'` (a generated column too, before
  its own rule). A table-wide UPDATE is now a grant init did not make: refused with
  `REVOKE UPDATE ON <t> FROM <w>; GRANT UPDATE (<cols>) ON <t> TO <w>;` (the REVOKE also removes the
  column grant). With `lower_case_table_names` 2 (macOS), SHOW GRANTS prints the table name in
  lower case (`app`.`upper` for `Upper`); see PD-1 in TESTCASES.md.
- **The read allow list, cut (M4-8, M4-9, section D):** no LIKE, REGEXP, POSITION, LOCATE, INSTR,
  MATCH, JSON builders, aggregates, paths, `->` and `->>`, JSON_TABLE, spatial functions,
  compression, encryption, XPath, REPEAT, LPAD and the other amplifiers. Kept, among others: CAST,
  CONVERT, BINARY, REPLACE, CHAR, CONCAT, the JSON readers (JSON_VALID, JSON_TYPE, JSON_DEPTH,
  JSON_LENGTH, JSON_KEYS, JSON_QUOTE, JSON_UNQUOTE). A long value is still made from a short text
  with `REPLACE(CONVERT(CAST('' AS BINARY(n)) USING utf8mb4), CHAR(0), 'x')`, bounded by
  max_allowed_packet. A read past its limit is ended with KILL CONNECTION: the client then sees
  the connection lost (mysql2 `PROTOCOL_CONNECTION_LOST`), never 1317, which only KILL QUERY gives
  (checked live on 26.10).
- **A-T1, the truth rules as built (M4-1, M4-4):** a marker row is evidence, and so is a missing
  one. Recovery reads the rows with the marker. A sealed marker with the attempt on record, but
  rows not holding the after image, is unknown:
  `Unknown. chopmark.applied holds this change's marker row, sealed by Chopmark, but the change's rows do not hold the after values saved with its attempt (the row with primary key ["1"] holds neither). The rows may have been changed since, or the write may not have happened and someone else wrote that row. Chopmark wrote nothing and left that row as it is. A person must look: if the change's rows hold its after values, it was applied.`
- **A-T2:** no marker, an attempt on record, and the rows holding the after image (the marker row
  deleted after the commit, or someone else wrote the after values) is unknown:
  `Unknown. Recovery cannot decide: the change's rows hold its after values, but chopmark.applied holds no marker row for it: the change looks written, and its marker row is gone (deleted, or the table emptied and its mark put back), or someone else wrote the same values. A person must look: if the change's rows hold its after values, it was applied. Chopmark will try again.`
  With no marker, the rows holding the before image and the mark sealed: not applied:
  `Not applied. The reply was lost; recovery waited for any transaction holding the marker row and found no marker row of Chopmark's. The transaction did not commit: chopmark.applied holds no marker row for this change, and its rows still hold their before values (if someone wrote the change and then put those values back, Chopmark cannot see it).`
- **A-T3, a change whose after image is its before image:** unknown, whatever the marker says (design
  28: "anything else, a change whose after image is its before image, or a table whose shape
  changed, is unknown"):
  `Unknown. chopmark.applied holds this change's marker row, sealed by Chopmark, but the change sets every value to what it already was, so its rows cannot confirm that it was written, and a marker row alone is not proof. Chopmark wrote nothing and left that row as it is. A person must look: if the change's rows hold its after values, it was applied.`
  MySQL writes no row event for such an UPDATE: the binary log holds the marker insert only.
- In each of these, recovery writes nothing, leaves the marker table and the mark as they were, and
  keeps trying (three rounds and more seen); the receipt has no execution.


## Fifth round (fix round 3: `M5-rulings.md`, tests written by T5 before the build)

The rulings R3-1 to R3-6 are the specification. Where a ruling does not fix how a behaviour looks
from outside, the tests assume what is written here. A test that disagrees with a ruling goes to
the DISPUTES file and is ruled on; it is never bent to pass.

- **A-R3-1. Comments.** The ruling's "no comments carried over" is read as: the narrow read accepts
  no comment of any kind (`--`, `#`, `/* */`, `/*! */`, `/*+ */`). A read holding one is refused
  before any connection (MY-R3-READ-R051 to R055). If the builder strips plain comments instead, it
  disputes those cases; an executable comment and a hint must stay refused either way.
- **A-R3-2. The refusal's start.** A refusal of text outside the shape still starts
  `Chopmark refused the read: ` (A30), and never `The database refused` (nothing reached it).
- **A-R3-3. The sentence that says what the read accepts** is one fixed text carried by every
  refusal of text outside the shape (found as the longest text common to all of them, at least 60
  characters). It names the clauses of the shape (`SELECT`, `JOIN`, `WHERE`, `GROUP BY`,
  `ORDER BY`, `LIMIT`), says that the agent can fetch rows and compute on them itself (`rows`, and
  `compute`, `calculate` or `work out`), and holds one example statement, `SELECT ... FROM ...`,
  over a table this installation chose, that `read` accepts as written (MY-R3-READ-WORDS-01b). A
  refusal may add its own reason; when it names a limit with a number, the number is the limit's.
- **A-R3-4. Chopmark's statement** reaches the server by the text protocol (a `Query` in the
  general log) or as a prepared statement's execution (`Execute`), and a literal is written as its
  text or as the hex of its UTF-8 bytes. Every name is in backticks. `*` is expanded into the
  table's columns. A LIMIT is always sent, at most readMaxRows (readMaxRows + 1 is accepted, to
  tell a cut answer), and the agent's own smaller LIMIT is kept.
- **A-R3-5. Names.** A chosen table is reached by its bare name, by `app.<name>`, with or without
  backticks. A name in another case is not tested (lower_case_table_names differs between
  servers). A table of the same database not given to init (`secrets`), another database's table
  with a chosen table's name, `information_schema`, `performance_schema`, `mysql`, `sys` and
  `chopmark` are all outside the shape.
- **A-R3-6. Meaning.** The rows of an accepted read are MySQL's answer to the agent's text, under
  Chopmark's session settings (A-C13: `div_precision_increment` 4, so `AVG(qty)` is `2.3333`). The
  canonical-text case (MY-R3-READ-CANON-01) varies only spacing, keyword case and backticks on
  names; `<>` and `!=`, `ASC` written or not, and qualified or bare columns are not varied.
  `ORDER BY a, b DESC` (mixed directions under SQL's reading) is not tested either way.
- **A-R3-7. The proof duty, measured.** A read's time limit is 300 ms in round3-read-proof; the
  agent's reply starts `The read did not finish within its time limit of 300 ms (readTimeoutMs)`
  (A31); "gone" means no reader thread whose statement names the proof's tables is in the process
  list; memory is the sum of the reader threads' high-water marks in
  `performance_schema.memory_summary_by_thread_by_event_name`, polled every 25 ms, under 128 MiB.
  A read of the 20 MB value may finish inside the limit; it must then simply be gone. For the two
  shapes reported to cut (MY-R3-PROOF-15, -16), the ruling's own rule is tested: refused before
  any connection, or gone within the margin. The margin is 3 s; for the reads of the 20 MB values it
  is 3 s on the machine it was set on, in proportion on a slower one (A-R7-10).
- **A-R3-8. Permits and connections.** The read permits are `maxConcurrentDatabaseWork`; init runs
  with the default (4) and gives the reader `MAX_USER_CONNECTIONS` 6. The review page's health
  check is `GET <prefix>/health`, answering `{"reachable": ...}`, at most once every 5 s. A read is
  kept on the server past its deadline by the fault proxy holding its statement (`pause`), or by
  the new `keep` fault, which also keeps the server side open when Chopmark closes its side (as a
  thread busy with a long statement does not notice its client leave), so only a KILL ends it
  (helpers/proxy.ts, additive). A metadata lock cannot do this: on 26.10 MAX_EXECUTION_TIME ends a
  read waiting on one (seen in the first run: the reads ended at about 1 s with 3024).
- **A-R3-9. The copy that does not get the lock.** "The change stays as it was": in that copy the
  change is still `pending`, its history unchanged; the person is told, in the approve response or
  on the change's page, that another Chopmark process is applying this change now (the words
  `another Chopmark process` and `applying this change`).
- **A-R3-10. The named lock** is visible in the writer's general log as a statement holding
  `GET_LOCK(<name>, 0)`, the name argument written the same way by every process for one change;
  in `performance_schema.metadata_locks` as one `USER LEVEL LOCK` held by the writer.
- **A-R3-11. Recovery's shape read** goes to `information_schema` and names the table; the touch
  matches `WHERE FALSE` (A32), after `START TRANSACTION` on the same connection.
- **A-R3-12. Recovery rounds** each read the change's marker row with `FOR SHARE` once (A32), the
  change id as text or hex; rounds are counted from those statements' `event_time` (Chopmark's
  sessions fix their time zone first). On 26.10 a statement's `LOCK_TIME` in
  `events_statements_history_long` counts InnoDB row-lock waits (checked live: a 700 ms wait shows
  700.9 ms), so "never waits more than 50 ms on Chopmark" is measured with it, not with wall time.
- **A-R3-13. Fixed words.** "Chopmark cannot decide this from the database" (R3-5) appears in the
  agent's status (anywhere in the status JSON) and on the change's page. The replaced advice
  (marker.rs:304) uses the ruling's verb: rows do not `prove` it either way.
- **A-R3-14. serve's refusals** are what serve printed when it exited at start.
- **A-R3-15. Accounts.** A refusal for a connection matched to another account names
  `CURRENT_USER` and the account found (the anonymous one as `''@localhost`, ``` ``@`localhost` ```
  or `@localhost`). An administrator holding everything through its default role may be refused only
  with a sentence that says the privileges come through a role; one named `ops@corp` with every
  privilege, and one without CONNECTION_ADMIN or SUPER when no session has to be ended, must pass
  init (exit 0).

### Engine facts found while writing the fifth round (MySQL 26.10, live, T5)

- MAX_EXECUTION_TIME ends a SELECT that waits on a metadata lock (LOCK TABLES ... WRITE held by
  another session): error 3024 at the limit, also with `lock_wait_timeout` at 30 s.
- `utf8mb4_0900_ai_ci` ignores NUL and other control characters: `'a\0b' = 'ab'` and a 20,000,001-
  character value of NULs then `x` equals `'x'`. Every comparison with such a value reads all of it.
- On a 2,000,000-row table (100-character rows), DISTINCT, COUNT(DISTINCT), GROUP BY on a column
  with no index (2,000,000 groups, then ORDER BY), a JOIN on a primary key (nested loop and the
  reverse), the JOIN with GROUP BY or DISTINCT, LIKE in its three forms, ORDER BY on an index with
  nothing matching, plain aggregates with no GROUP BY, and 50 ORed comparisons all stop at
  MAX_EXECUTION_TIME, including with the limit set at 80 to 98 % of their full time (their last
  phase). A thread held at most 32 MiB.
- LIKE with a leading `%` and a 100-character pattern against one 20 MB value of `a`: one row costs
  about 5.7 s, and MySQL checks neither its time limit nor KILL inside it (2.7 s past KILL on 20 MB,
  13.9 s on 60 MB). The cost grows with the pattern: a 10-character pattern takes 0.9 s on 20 MB, a
  30-character one 1.9 s. "Starts with" takes 56 ms.
- 50 ORed equality comparisons against one value of 20 MB of ignorable characters take about 2 s
  (1.1 s past a 1 s limit); against 60 MB, 3.5 s past KILL. IN (100 literals) is a sorted search
  (0.3 s on 20 MB, 0.8 s on 60 MB).
- MIN/MAX of a long text column holds about 10 to 12 times the value (210 MiB for 20 MB values,
  744 MiB for one 60 MB value); COUNT(DISTINCT) of it 173 MiB (20 MB) and 516 MiB (60 MB).

## Seventh round (fix round 4: `M6-rulings.md` with its Addendum B1 to B7, tests written by T7 before the build)

The rulings R4-1 to R4-8 and B1 to B7 are the specification. Where a ruling does not fix how a
behaviour looks from outside, the tests assume what is written here. A test that disagrees with a
ruling goes to the DISPUTES file and is ruled on; it is never bent to pass. The read path (T7):

- **A-R7-1. Written items.** The limit of 32 counts items as the agent wrote them: `*` is one
  (`SELECT *` of a 40-column table is accepted, MY-R4-SHAPE-A05).
- **A-R7-2. "Twice".** Two items are the same when they name the same column of the same table
  reference, whatever the case, the quoting, the alias or the qualifier (`a`, `A`, `` `a` ``,
  `t.a`, `a AS x`); the same for an aggregate and its column. `COUNT(x)` and `COUNT(DISTINCT x)`
  differ. The same column through the two sides of a self-join (`x.a, y.a`) is not tested either
  way: the ruling's words do not decide it (it doubles the cost: see TESTCASES.md, N4).
- **A-R7-3. What a refusal must say.** Only facts: a refusal that rests on a limit names the
  limit's number (32 items, 32 deep, 65 digits); the refusal of a comparison on a JSON column names
  the column and IS [NOT] NULL; the refusal of `= NULL` names IS [NOT] NULL (B5); a refusal names no
  call or operator the text does not hold (`namesOnlyWhatItHolds`). No other wording is pinned.
- **A-R7-4. Depth.** Every open bracket and every NOT around a comparison counts one level
  (`(NOT (NOT x))` is four deep). The brackets of an IN list do not count. Brackets side by side do
  not add up.
- **A-R7-5. Aliases.** An alias is compared with the column names of both tables of the read
  without case. An alias equal to its own column's name is accepted in any case (`a AS A`). An
  alias of one table's column that equals a same-named column of the other table (`u.s AS s`, with
  `t.s`) is not tested: the ruling's two sentences read differently on it.
- **A-R7-6. Type family (B4).** Whole numbers are one family (INT with BIGINT is accepted). A
  number with a VARCHAR or a DATE is refused. Two strings need the same collation (so the same
  character set); their lengths may differ.
- **A-R7-7. Numbers (B5).** "65 digits in all" counts the digits before and after the `.`, not the
  sign.
- **A-R7-8. PD-6.** A lone `-` between two numbers (`2-1`) is refused with a reason that says the
  read takes no operators, as `1--1` is.
- **A-R7-9. Names in another case (B5)** are tested on this server (`lower_case_table_names` 2):
  the table and the database in capitals are read, and the statement in the general log holds the
  configuration's spelling.
- **A-R7-10. The cost of a read, measured.** Memory is the highest sum, over the reader's threads,
  of each thread's high-water marks of all memory events
  (`performance_schema.memory_summary_by_thread_by_event_name`), polled every 25 ms. It is an upper
  bound of what the thread held at one moment. Since a thread that ends between two polls takes
  its marks with it, the server-wide rise of every memory event to its high-water mark after a
  TRUNCATE (performance_schema's own tables left out) is read too, and the larger number counts.
  "Gone" is: no thread of the reader runs a statement
  that names the proof's tables. Time is counted from the moment the test sent the read. The bound
  is the time limit plus 3 s. For a read that compares or selects a 20 MB value, the 3 s holds on
  the machine it was set on, whose MySQL makes the reference comparison in 1.1 s; the test file
  measures this machine's time for it and scales the 3 s by the two times' ratio, never below 3 s
  (helpers/cost.ts).
- **A-R7-11. The maximum of a dimension is what the 4,000-character text can hold.** "IN lists of
  100 literals of 1,000 characters, 50 times" cannot be written: the text holds about 3,900
  characters of literals in all. The cases use the largest forms that fit (three 1,000-character
  literals; 50 lists of 10; 9 lists of 100).
- **A-R7-12. The server's own settings.** The cost files start mysqld with `tmp_table_size` and
  `max_heap_table_size` of 1 GiB, as an operator may: the ruling's session setting must hold
  against them. Every other server setting is MySQL's default (see TESTCASES.md for
  `sort_buffer_size`).
- **A-R7-13.** A read that selects a 20 MB value may be answered with Chopmark's own "too large"
  sentence; MY-R4-COST-TEXT-14 asks only for the two bounds.
- **A-R7-14. A KILL that never arrived** is built with the proxy's `drop-before` (the connection is
  dropped before MySQL sees the statement). "Reported as not sent" is asserted only as: the reply
  does not say Chopmark ended the connection. That it is sent again is read from MySQL's log.
- **A-R7-15.** In MY-R4-WATCH-01 the collision is checked in MySQL's log: if Chopmark connects as
  the reader within 5 s of the restart, that connection must have the watched id, or the case fails
  as not built. If it does not connect at all, only the slots are checked.
- **A-R7-16.** In MY-R4-WATCH-03 the cancel is "under way" when the first statement after the read's
  own (held) statement reaches the proxy: it is the control connection's. The request is dropped
  then. The slot is "still in use" when, of as many reads at once as there are permits, one is told
  that Chopmark is already doing that many things.
- **A-R7-17. "Chopmark's last look".** A refusal that rests on the cached shape holds the words
  "last look" (or "last looked", "last read", "last saw"). B3's refusal also holds "chang" (changed).
- **A-R7-18.** After a refusal from the cache, Chopmark may take up to 6 s to have looked again; a
  build that looks before it refuses, and so never gives the stale refusal, passes too.
- **A-R7-19. The reader's connection limit (M6-56).** "A difference is a refusal" is tested only
  where the limit is smaller than the permits plus 2 (8 permits against 6; a limit lowered to 3).
  A limit larger than that (an installation made by fix2 holds 16), and permits lowered by
  `CHOPMARK_LIMIT_MAX_CONCURRENT_DATABASE_WORK` after init (round3-read-proof, round3-read-slots,
  audit2-read-stop and read-cancel start serve with 1 permit against the limit of 6), are not
  tested: read to the letter, the ruling makes serve refuse to start in those files. This needs a
  ruling before the build.
- **A-R7-20. M6-53.** Init's closing text holds the words READ UNCOMMITTED for the second way to
  copy a seal, as NOTES does.
- **A-R7-21. The performance_schema refusal** names the table that was read
  (`performance_schema.events_statements_history`) and does not hold the old sentence's causes
  ("which init did not give it:", "the anonymous user", "a grant on every database can give").

Addendum 2 of `M6-rulings.md` (C1 to C6) ruled on A-R7-2 (the two sides of a self-join are two
items and two mentions), A-R7-5 (an alias equal to a column of the other table is refused), A-R7-6
(the type families) and A-R7-19 (only a limit smaller than the permits plus 2 is refused; MY-R4-FRESH-12).
Its own cases (`round4-read-kinds.test.ts`, `round4-recovery-isolation.test.ts`, MY-R4-COST-SET-02)
assume:

- **A-R7-22. The kind of a literal (C2).** The refusal of a quoted text against a numeric column
  names the column and says to write a number without quotes (`without quot`, `unquoted` or
  `a number`); of a number against another column, to write the value in quotes (`in quot` or
  `quoted`). TRUE or FALSE against a column that is not numeric: only the column's name is asked.
  LIKE on a numeric column is refused, since its pattern is a text. A list that holds numbers and
  TRUE together is not tested.
- **A-R7-23. Mentions (C3).** Every place a column of unbounded type stands in the items or in WHERE
  is one mention, IS [NOT] NULL included; the same column twice is two. The refusal of a third names
  the limit (`2` or `two`). The refusal of a `*` lists the unbounded columns by name and no other.
- **A-R7-24. Four (C4).** GROUP BY columns are counted whether they are selected or not. DISTINCT
  items are counted as written; `SELECT DISTINCT *` is not tested. The refusal names 4.
- **A-R7-25. Families (C5).** Tested: INT with BIGINT and TINYINT, FLOAT with DOUBLE, DATE with DATE
  accepted; INT with DECIMAL, INT with DOUBLE, FLOAT with DECIMAL, DATE with DATETIME, and two
  collations refused. An alias equal to its own column's name is refused when the other table has a
  column of that name too (`fb.code AS code` with `fa.code`).
- **A-R7-26. Recovery's isolation level (C6)** is read from the writer's general log: each recovery
  round holds `SET [SESSION] TRANSACTION ISOLATION LEVEL READ COMMITTED` (or
  `transaction_isolation = 'READ-COMMITTED'`) before its START TRANSACTION, and no other level. The
  server's default is SERIALIZABLE in round4-recovery-isolation and REPEATABLE READ (MySQL's own,
  now set in words) in round4-lost-reply-race.

Addendum 3 (D1 to D3):

- **A-R7-27.** "20 MB" in D3 is 20,000,000 bytes of the stored value (10,000,000 characters in
  utf16 and ucs2, 5,000,000 in utf32). The refusal of a ninth aggregate names 8. COUNT(DISTINCT col)
  is one of the 8.

### Seventh round, the write path (R4-3, R4-4, R4-8 write side, B1, B6; written by the helper of T7)

- **A-R7-W1. The Busy sentence, as facts.** Where the holder of the change's lock is a session of
  Chopmark's writer account (a copy applying, its COMMIT paused), the person's text holds
  `another Chopmark process`, `applying` or `checking`, and `another session holds` or `held by
  another session`. Where the holder is another account's session, the text around the word
  `lock` (that sentence and the three after it) holds the holder's connection id as a number of
  its own and the word `account`, and nowhere `Another Chopmark process is applying` or
  `checking`. In both: HTTP 409, the change `pending`, its history `['pending']`, no transaction,
  write, locking read or touch in the writer's general log, no `Nothing was written`, and no
  `sent nothing` that is not followed by `of`, `for` or `that belongs` (R6b-11, state 4: the
  login, the session setup and GET_LOCK were sent). The holder's connection id is made to have
  four digits (the test opens and closes connections up to id 1200), so that it cannot match
  another number of the page by chance.
- **A-R7-W2. "No verdict that round".** While another session holds the change's lock, the
  change stays `unknown` with its history unchanged, its reason does not start `Not applied` or
  `Applied`, and neither the agent nor the page is told `Chopmark cannot decide this from the
  database` (R4-8, M6-16: nothing was read). In the writer's general log, a connection of
  recovery that did not get the lock holds no FOR SHARE read of chopmark.applied carrying the
  change id, no read of the change's table other than a catalog read or the touch, and no write.
  Whether the reason is rewritten to name the lock is not asserted. A round that does decide
  holds `GET_LOCK` naming the apply's lock before its marker read, on the same connection.
- **A-R7-W3. The lock's name is taken from the wire, never computed.** The name argument is the
  one the apply's own `GET_LOCK(<name>, 0)` carries (held at the proxy, or read from the general
  log), given as written to another session's `GET_LOCK`. A build that changes how the name is
  made keeps these cases.
- **A-R7-W4. M6-17 is built from outside** by making `<data directory>/changes` read-only (mode
  0555) from the moment the apply's GET_LOCK is released until 3.2 s later: fix3's put-back makes
  five tries over 2.6 s, then saves "unknown" (five more tries over 2.6 s, the fourth after the
  folder is writable again). A build that keeps trying longer puts the change back to pending;
  the case then asserts that (409, history `['pending']`) and does not reach the M6-17 state.
  In the M6-17 state the reason and the page hold neither `still pending here` nor `before you
  approve it here`, and the reason holds `could not put`, `could not save` or `could not write`.
- **A-R7-W5. "Within 5 s" (R4-4)** is counted from Chopmark's own answer to the approval, not
  from the hold: with `keep`, Chopmark waits for the COMMIT reply until its reply deadline
  (statementTimeoutMs + 5 s, 6 s in the file), and can end the session only then. The
  application's session runs with `innodb_lock_wait_timeout = 5`, so MySQL itself fails the
  UPDATE at 5 s; the wait is also read from the statement's `LOCK_TIME` (A-R3-12).
- **A-R7-W6. The application's UPDATE writes the value the row holds** (`SET v = 'a'`, the
  before value): it needs the row lock all the same, and the row keeps its before image, so the
  true verdict of the "never delivered" world stays "not applied". An UPDATE to another value
  would make the truth "unknown" (the rows hold neither image).
- **A-R7-W7. KILL is seen in the general log** as a `Query` (or `Execute`) whose text is `KILL
  [CONNECTION | QUERY] <id>`; a KILL sent as the protocol's own COM_PROCESS_KILL would not be
  matched. The apply's session is the one connection of the writer's account with an open InnoDB
  transaction while its COMMIT is held.
- **A-R7-W8. Neighbouring connection ids.** One application session is opened just before the
  approval and one just after the apply's COMMIT is held; their ids must sit within 3 of the
  apply's (Chopmark may open a connection or two of its own in between). Each holds an
  uncommitted UPDATE of a row of its own; "intact" means the session answers `SELECT 1`, reads
  its own write, and nobody else sees it.
- **A-R7-W9. The race (B6).** One serve, one mysqld, a fresh change per iteration, recovery
  every 100 ms (recoveryLockTimeoutMs 1 s). The COMMIT is held with `hold` (Chopmark's side is
  closed at once, so the outcome is unknown at once and recovery starts), then released by one of
  four rules in turn (at once; when a round's marker read has passed the proxy, plus 0 to 3 ms;
  after 0 to 30 ms; dropped after 0 to 150 ms). The world an iteration ended in is read from the
  database (one marker row and the after value: committed; no marker row and the before value:
  never delivered), because a build that ends the apply's session after an unknown COMMIT (R4-4)
  can turn a late release into "never delivered". 100 iterations per rule are aimed for; no new
  iteration starts after 400 s; the case counts as run with at least 60 iterations in each world.
  A final verdict must come within 30 s of the approval.
- **A-R7-W10. The probe (B6)** copies recovery's statement order from fix3's general log (the
  level, START TRANSACTION READ ONLY, the two touches, a plain read of `chopmark.installation`,
  the mark row FOR SHARE, the marker row FOR SHARE, the touch of the table, the rows), on tables
  of its own in `app`, without the catalog reads between them (they only widen the gap). The
  "one packet" variant sends the FOR SHARE read and the row read as one multi-statement query.
- **A-R7-W11. M6-13.** In the state "lock wait before the marker row, settled not applied", the
  agent's next step also does not say `Nothing was written` (the reason itself says "this attempt
  committed nothing", which is what is known), and holds `propose`. The page holds `propose` and
  neither `Not applied. Nothing was written.` nor `approve ... again`.
- **A-R7-W12. M6-15.** At a 1 s base interval, 22 s of an unknown change whose reason's text
  alternates must show at most 12 rounds (connections that read the marker row FOR SHARE; a
  fixed interval gives about 22, doubling after three about 6) and the words of A-R3-13 at least
  once. After a restart of serve, every look for 6 s (the agent's status and the page, every
  100 ms, from the first moment) holds those words, and none holds `status will settle it`,
  `There is nothing to do` or `marks this change Applied or Not applied`. (MY-R3-REC-03 still
  asks that a restart starts the interval again, as R3-4 says; R4-8 lets the builder keep the
  count or recompute it on the first round. If the count is kept in the record, that case is for
  the director to rule on.)
- **A-R7-W13. M6-16.** "It says that, and that it keeps trying": the reason holds `could not
  connect`, `could not reach`, `cannot connect` or `cannot reach`, and the reason or the next
  step holds `try again`, `trying again`, `tries again` or `keeps trying`. For a held marker row
  the reason holds `lock`. In neither state, over 5 s of rounds every 300 ms, do the agent's
  status or the page hold the words of A-R3-13, or the page `asked <db> the same thing` or
  `found the same answer`.
- **A-R7-W14. B1.** "A marker row that is not Chopmark's proof" is built two ways: the row's
  `mac` overwritten with 64 zeros (the seal broken), and the row deleted and another inserted for
  the change id with another digest and no `mac`. For the page of that state: it holds `marker
  row` or `row for this change`, and `seal`; it does not hold `found no marker row` or `holds no
  marker row`; with the row at a third value it does not hold `rows as they were before`. The
  "not applied" of this state (the rows at their before image) holds `seal` and `before`, and
  neither `Nothing was written`, `never tried` nor `holds no marker row`.
- **A-R7-W15. PD-4 is read as the sixth round read it** (`helpers/words.ts`,
  `assertNoUnqualifiedWroteNothing`): the unqualified sentence "Chopmark wrote nothing and left
  that row as it is" may not stand in a state where Chopmark's own apply committed. MY-TRUTH-01
  and MY-TRUTH-04 already ask exactly that and are left as they are.
- **A-R7-W16. "GET_LOCK answering an error"** is built with the proxy's `replace-reply`: MySQL's
  answer to the GET_LOCK statement is replaced by an ERR packet (1317, "Query execution was
  interrupted"); the rest of MySQL's real reply follows it, so a client may also report a broken
  conversation. Either is "an error" for R4-3. In apply the change must stay `pending` with its
  history unchanged, the text must say the lock could not be taken (`lock` with `could not`,
  `failed`, `error` or `not taken/given/obtained` in one sentence) and must not say that another
  Chopmark process is applying the change; approved again, it applies. In recovery, the
  connection whose GET_LOCK failed holds no marker read and no row read after it, and a later
  connection decides. A GET_LOCK that answers NULL is not built (it needs a hand-made result set).

## Eighth round (after fix round 4: `M6-rulings.md`, Addendum 4; the builder's disputes `engines/B6/DISPUTES.md`; written by T8)

The rulings and Addendum 4 are the specification. Where they do not fix how a behaviour looks from
outside, the eighth round's cases assume what is written here. The rulings on the disputes are in
TESTCASES.md, "Eighth round", and case by case in `engines/T8/RULINGS-T8.md`.

- **A-R8-1. "Init refuses a view by name" (R-7).** Init ends with status 1 and a line that starts
  `chopmark: ` on standard error, as it does for a table of a system database (MY-S-13). The text
  names the view as it was given (`app.v_plain`), holds the word `view`, and says why in words of
  the ruling (`bound`, `comput...`, `which tables`, or `what it shows` / `reads`). It refuses before
  it makes anything: no account with the role prefix, no `config.json`, no row for the view in
  `mysql.tables_priv` or `mysql.columns_priv`. This holds also when tables are given beside the
  view. If the director meant that init goes on with the tables and leaves the view out, MY-S-03 and
  MY-R5-VIEW-01 need the other form (status 0, the view "refused" in the report, the same reason and
  no grant); the cases assert the first reading.
- **A-R8-2. "A read never sends a statement that names a view" (R-7).** Counted in the reader's
  general log: a statement that has the view after FROM or JOIN (backticks removed). A catalog read
  that holds the name as a text does not count. The touch (`SELECT 1 FROM <object> WHERE FALSE`,
  ruling B3) counts: it makes MySQL open the view and the tables behind it before Chopmark has read
  what the object is. So for a chosen name that became a view after Chopmark's last look, the kind
  has to be read from the catalog before the touch. (A view put in the table's place between that
  read and the touch is not built by any case.)
- **A-R8-3. E2, "retried at most 30 s apart", "judged within 35 s".** MySQL is "unreachable" when
  the fault proxy sends Chopmark's new connections to a socket nobody listens on (as MY-REC-05 and
  MY-R4-WORDS-08 do). A round is counted by the change's own `recovery.attempts` (or, if a build
  does not count rounds that reached nothing, by connections at the proxy that are more than 500 ms
  apart). The outage lasts 70 s at a base interval of 1 s: an interval that doubles after three
  rounds has then reached 64 s. The gap bound is 31.5 s (a timer is never early). "Within 35 s" is
  counted from the moment the proxy leads to MySQL again until the agent's status is final.
- **A-R8-4. E3, "anything else that promises it will settle".** On the change's page, while it holds
  "Chopmark cannot decide this from the database": none of `until this settles` (or `it`, `the
  change`; `is settled`), `will settle`, `once it settles`, `when this settles`, `status will settle
  it`, `There is nothing to do`, `marks this change Applied or Not applied`. Read at once and after a
  restart of serve.
- **A-R8-5. PD-7 and PD-8 are asserted as facts, not as words.** PD-7: in the state built, neither
  the reason nor the page holds `never tried to apply` or `so someone else wrote that row`; the
  reason holds `seal`. PD-8: after an ERR packet in reply to COMMIT, the "applied" reason and the
  page do not hold `reply was lost` or `reply to COMMIT was lost`, unless followed by `or could not
  be trusted`. No replacement wording is pinned.
- **A-R8-6. E1 from outside.** That a stepped wall clock changes nothing cannot be built from
  outside. What can: with every KILL dropped at the proxy together with its (control) connection,
  the control connection is made again at least twice with the server never restarted, and the
  read's slot must stay in use for as long as MySQL lists its thread (MY-R5-E1-01). The restart half
  is MY-R4-WATCH-01 and -02, unchanged.
- **A-R8-7. What may follow a GET_LOCK that was not obtained (W-1, W-7; ruling R4-3).** On that
  connection: at most two looks at the lock's holder, each one SELECT that calls `IS_USED_LOCK` and
  may read the process list, names no table of `app` or `chopmark`, takes no lock, holds no second
  statement and carries no change id; and `RELEASE_LOCK` / `RELEASE_ALL_LOCKS`. Anything else fails
  the case (`helpers/round4-write.ts`, `beyondTheLockLook`).
- **A-R8-8. A session left after a lost COMMIT whose KILL cannot be delivered (W-2).** Built by
  dropping every KILL of Chopmark's at the proxy, with its connection, from the turn the COMMIT is
  held. While that session lives, recovery's reason holds `lock`, does not hold "cannot decide this
  from the database", and does not say the marker row is locked (it did not read it). If the reason
  gives a connection number after the word `connection`, it must be the open session's. No other
  wording is pinned.
- **A-R8-9. Two copies, the lost-COMMIT history (MY-R3-COPY-04).** If the original's own recovery
  has already said "not applied" before the copy approves (nothing was committed then: true when it
  was made; NOTES, M6-18), the case accepts it and checks only that the order is in the table once.
  Otherwise the original must end "applied" once the copy has applied.
- **A-R8-10. The proxy's `holding()`** is true only while the held statement's server side is open
  (H-10). `release()` is unchanged.

## Ninth round (fix round 5: `M6-rulings.md`, Addendum 6, F1 to F3; written by T9 before the build)

The rulings F1 to F3, and Addendum 7 (G1, G2) that changed them after this round's first report, are
the specification. Where they do not fix how a behaviour looks from outside, the ninth round's cases
(`round5-generated`, `round5-cells`, `round5-propose-cost`) assume what is written here. Addendum 7
accepted A-R9-G1, G2, G5 to G8, W1 to W8 and P1 to P6 (W1 in its first reading); G3 and G4 fell away
with G1. The entries below are as the cases now assume them. Evidence and probes: `engines/T9/ev/`,
`engines/T9/probe/`.

Generated columns (F1, and G1 of Addendum 7: a virtual generated column is never read):

- **A-R9-G1. Stored or virtual** is what the catalog says (`EXTRA`: STORED GENERATED, VIRTUAL
  GENERATED). A stored column over TEXT is read like its type in every place: items, each kind of
  comparison, ORDER BY on its index, GROUP BY, MIN, MAX, COUNT(DISTINCT), and ON.
- **A-R9-G2. "Refused everywhere"** covers IS [NOT] NULL, COUNT(col), COUNT(DISTINCT col), MIN, MAX,
  SUM, AVG, SELECT DISTINCT, GROUP BY whether selected or not, ORDER BY on an index of the column,
  both sides of ON, and the column named qualified, in another case, in backticks, with an alias.
  Each refusal is checked before any connection with the anchor. Its reason (the part before "The
  read takes one statement") names the column (any case), holds `virtual` and a word that starts with
  `generat`, names none of the columns the virtual column is computed from (the single letter `n` is
  not looked for), and shows no call of an expression (`LEFT(`, `REPEAT(`, `->>`, ...): G1 says the
  refusal does not say what the column is computed from.
- **A-R9-G3 (fell away with G1). A literal that merely holds a column's name** (`CONCAT(n, ' \`tx\` tx')`). MySQL 26.10
  prints a generation expression with every column name in backticks (inner backticks doubled) and
  every text as `_charset'...'` with backslash escapes (measured: `engines/T9/ev/gen-expr.txt`: `left(\`TX\`,64)`, `concat(\`n\`,_utf8mb4'\`tx\` tx "tx"')`). So the expression can be
  read with certainty, and a build that reads it must not flag the literal. The ruling also lets a
  build refuse what it cannot read with certainty. The case takes either: read, with MySQL's rows; or
  refused naming the column, with a reason that does not say it reads `tx` (that would be false).
  Under G1 MY-R5-F1-LIT-01 is a refusal like every other virtual column's.
- **A-R9-G4 (fell away with G1). Hidden references** are the ones MySQL keeps in the printed expression: the name in
  another case (printed as written: `TX`), nested calls, CASE, the JSON path operator (printed as
  `json_unquote(json_extract(\`js\`, ...))`), a column named like a function (`left`, `lower`), a quote
  inside a name (`q'x`), and chains of two and three virtual columns. A virtual column over a STORED
  generated column over TEXT reads a bounded column, and is read (MY-R5-F1-A09). Under G1 every H case,
  and A05 to A10 (A09 included), is a refusal for the column's kind.
- **A-R9-G5. describe's mark** is asserted as a fact: the entry of every virtual generated column
  (of `gc`, `gs`, `gg`, `vgrow`, `vnogrow`, `vx`) differs from the entry of `gc.s_tx` (a stored
  generated column the read takes) in a field or value that holds a word starting with `read` (not
  "already"); a stored generated column does not differ from a plain column of its table that way,
  and the plain columns of `vx` do not differ from those of its twin `vt` that way. No wording is
  pinned.
- **A-R9-G6. "The reason lists those columns"** for `*`: on `gs` it names `v_ok`, `v1` and `v2` (every
  virtual column) and none of `id`, `n`, `vc`, `s_tx`, nor `tx` (what they are computed from, which G1
  does not let it say); on `vx` it names `x1` to `x16` and `s1`, and not `id` or `k`.
- **A-R9-G7. "mysqld's memory does not move"** (the audit's reads): from a flushed table cache, after
  the three refused reads and their anchors, all memory events (performance_schema's own left out)
  hold less than 8 MiB more, and `memory/sql/String::value` less than 1 MiB more. One row holds two
  20 MB LONGTEXT values; the eight `u` columns read the same one (the audit used eight values; the
  buffers are per column either way).
- **A-R9-G8. The proof bounds.** R4-1's two (helpers/cost.ts: peak under 256 MiB per read, four times
  that for four; no thread of the read left at the time limit plus 3 s; these reads touch no
  20 MB value, so the 3 s is flat), and "back to where it was":
  from a flushed table cache, after the reads (one or four at once, then twenty one by one, each on a
  new connection of Chopmark's), mysqld's memory events hold at most 16 MiB more than after the same
  reads of plain columns of the same declared types (`vplain`: the table cache keeps each table's own
  objects; 10.5 MiB measured by the probe, 2.6 to 16.3 MiB in the runs), and `memory/sql/String::value`
  (where M7-30 found the expressions' buffers kept) at most 4 MiB more than after the twin's reads
  (plain columns leave nothing there). Addendum 7 accepted these thresholds. Under G1 the ninth
  round's proof reads (MY-R5-F1-PROOF-01 to -04) are plain refusals before any connection; the
  thresholds now apply to the proof of G1 (A-R9-G9).
- **A-R9-G9. The proof of G1** (MY-R5-F1-PLAIN-01, -02). Table `vx`: 200 rows, `k` INT with an index,
  `v` VARCHAR(1000) latin1 of 1,000 characters; sixteen virtual columns
  `LEFT(REPLACE(REPLACE(REPEAT(v, 14000), 'a', 'x'), 'b', 'y'), 64)` (each would build three 14 MB
  values), `x1` indexed, and `s1` `LEFT(SPACE(60000000), 64)`. Twin `vt`: the same rows without the
  virtual columns; partner `jp` keyed on `k`. The reads name only plain columns: the items, WHERE,
  COUNT(*) with and without WHERE, ORDER BY the plain index and the key backward, the JOIN on `k` in
  both orders, GROUP BY `k` with MIN(v), DISTINCT `k`. Each, one at a time (also with MySQL's rows)
  and four at once: R4-1's two bounds, and after all of them, from a flushed table cache, at most
  16 MiB more held than after the twin's reads, and at most 4 MiB more in `String::value`. Measured
  before the cases with a plain client (`engines/T9/ev/f1e.jsonl`): MySQL 26.10 computes no virtual
  column a statement does not name, under every plan these reads get.

Recovery compares the cells (F2):

- **A-R9-W1. "The cells the change writes"** are, for an update, the columns of its `set` (here
  `label`) in each row found by its key; for an insert, the columns it gives (`id`, `label`). A
  column MySQL fills or changes by itself (a DEFAULT, `ON UPDATE CURRENT_TIMESTAMP`, a generated
  column) is never compared, in either direction (Addendum 7). MY-R5-F2-11 and -12 test it on a table
  with an `ON UPDATE CURRENT_TIMESTAMP(6)` column that MySQL moves when the application writes another
  column: committed, "applied"; never delivered, "not applied".
- **A-R9-W2. The committed world** is built with `drop-after` on COMMIT; at that moment the proxy
  sends Chopmark's new connections nowhere; the application writes over its own connection; then the
  path is back. The case fails as "not built" if the proxy forwarded a FOR SHARE read of the change's
  marker row before the application's write ended.
- **A-R9-W3. The never-delivered world with R4-4's KILL** (F2-02, F2-10): COMMIT kept at the proxy
  (`keep`), the application's UPDATE sent at once with `innodb_lock_wait_timeout` 50, so it waits on
  the row and commits the moment Chopmark's KILL ends the apply's session. If a recovery round read
  the row before that UPDATE committed, the truth would still be "not applied" (F2-02): the case can
  then only be green for the wrong reason on fix4, never red on a right build. Built so in every run
  of this round (fix4 said "cannot decide").
- **A-R9-W4. "The sentence does not claim the whole row"**: neither the reason nor the page holds
  "whole / entire / full row", "the row(s) (now) hold its / their / the (reviewed / approved) after
  values / image", or "the rows are as reviewed / approved". And the reason holds the ruling's own
  fact: a sentence that names cells or columns with wrote, writes, written, set or changed.
- **A-R9-W5. "Names what it read"** under "cannot decide": the reason holds `marker row` (where there
  is one) and the name of the cell's column (`label`); for the inserted row the application deleted,
  the row's key (102).
- **A-R9-W6. No marker row, the cells at their after values** (F2-04): the truth rules give
  "unknown" (not "applied": no sealed marker row; not "not applied": the cells do not hold their
  before values). The case watches 8 s of rounds and requires "unknown" and never "applied".
- **A-R9-W7. A forged marker row** carries the change id and the digest propose gave the agent, and
  a seal made without the secret (SHA2 of the id and the digest, as audit-write-forged-marker) or 64
  zeros. Root writes it while the apply's transaction still holds the change id; it commits when the
  held session is closed without COMMIT.
- **A-R9-W8. "Exactly one write of the change in the binary log"**: exactly one committed transaction
  inserts the change's marker row, exactly one writes the after value into the change's cell from
  another value, and they are the same transaction. "Nothing of the change": neither.

`propose` and the other tools under load (F3):

- **A-R9-P1. "Refused in well under a second (allow 2 s)"** is measured from sending the HTTP request
  to its answer, for an operation's `set`, `insert` and `key` of 200,000 names each.
- **A-R9-P2. "Delay"**: while the requests run, every 250 ms (and once at once) four probes are sent
  together: the review page's health (`<prefix>/health` of an unlocked browser, 200), an MCP ping, a
  status call for an id that does not exist, and a read (`SELECT k FROM u WHERE k = 1`; refused for
  want of a permit is an answer too). The slowest answer of each probe counts. The bound is 1 s for
  the ruling's case (F3-02) and 2 s for the findings (F3-05 to F3-09), the threshold of the brief.
- **A-R9-P3. A duplicate in a small input** reaches the duplicate check only as a column's name and
  how describe shows it (`Label` and `` `Label` ``): JSON keys that repeat are merged by the parser
  first, the last kept. The sentence pinned is fix4's, as measured: `Operation 1 names the column
  \`Label\` twice.`
- **A-R9-P4. "As many names as the table has columns"**: an insert naming every column (3) is
  accepted; four names in an insert, and four in a set, are refused for the count: the reason holds 3
  or 4 (or the words) and not "has no column" (the refusal comes before any work on the list).
- **A-R9-P5. fix4's largest accepted change** is every column of as many rows as fit in the 4 MiB body
  (450) of a table of 1,017 columns (InnoDB's most) of CHAR(1), with one- and two-character names.
  Under G2 it is F3-06's input and must be refused; F3-07 and F3-08 now ask about proof (a)'s change
  of 20,000 values (A-R9-P8).
- **A-R9-P6.** The findings' cases assert that serve answers others within 2 s while the requests run;
  how the builder meets it is not asserted.
- **A-R9-P7. The 20,000-value limit (G2).** Values are counted over all operations: key values, set
  values, inserted values. Its refusal holds `20,000` (or `20000`) and `smaller`, and neither "has no
  column" nor "is not a primary key column" (it comes before any work on the list). F3-05 (450
  operations of 1,016 unknown names) and F3-06 (450 rows of every column, fix4's largest accepted
  change) must each be refused within 2 s, four at once; an answer that every permit is in use is
  taken too (a probe read may hold one).
- **A-R9-P8. The proofs at the maximum (G2).** (a): exactly 20,000 values are 20 operations of one key
  value and 999 set values; 20,001 adds one set value to the last operation; "before any work" is
  read as: the writer's general log holds no statement on `w2` during the refused call. (b): 500 rows
  (the row budget), each its key and one set value. Each proof: four proposals at once (on other rows
  of the 2,080), then four status calls of one that was taken, then four loads of its page; in every
  phase the probes of A-R9-P2 within 2 s. A proposal refused for the pending budget, a lock or a permit
  counts as having done its work. Between cases the person rejects the changes the case made pending,
  so that the budget of pending changes (64 MiB) is free for the next one.

## Tenth round (after fix round 5: `M6-rulings.md`, Addendum 8, D-1 to D-3, H1, H2; written by T9)

Addendum 8 is the specification. Evidence and probes: `engines/T9/ev/`, `engines/T9/probe/` (h1a for
the write path, d3-variants for the proof tool).

- **A-R10-1. D-1.** `app.customer_names` stays in the pages scenario's database but is no longer
  given to init; MY-PAGE-02 no longer looks for it on the Database page. Every other row and fact of
  MY-PAGE-01 to -07 is unchanged.
- **A-R10-2. D-2.** MY-R4-FRESH-06 holds the read at its look at the table's columns (its statement
  on `information_schema.COLUMNS`, made after the touch since A-R8-2), and then again at the
  statement itself (`MAX_EXECUTION_TIME`). An ALTER TABLE made at each moment (lock_wait_timeout 1)
  must fail with 1205. So a build that reads the columns before it takes the table's metadata lock,
  or lets the lock go between its look and its statement, fails the case. (A build that read the
  columns twice, before and after the touch, would be held at the first; B3 says the lock comes
  first.)
- **A-R10-3. D-3.** The proof tool replaces `subjectAltName=IP:<IPv4 address>` in
  `work/certs/remote.ext` with `subjectAltName=IP:<machine address>` on both sides when it compares
  (tools/prove-refactor.mjs), and its clock mask leaves a time followed by `px` as it is
  (tools/normalize-capture.mjs, `displayTimes`; the mask lives there, so that one line changed there).
  Nothing else is masked. Shown on copies of a fix5-default run with one change each: a flipped byte
  in a captured page, one statement's SELECT made SELECU, another word in the certificate file, and
  `--fs-13:13px` made `--fs-13:14px` in a page are each reported; another address alone is not.
- **A-R10-4. H1, "names a virtual column".** A statement of Chopmark's writer or reader account (the
  general log) that names the table in backticks and holds a virtual column's name as a word; "uses
  `*`": `SELECT [a hint] [DISTINCT] [t.]*`. Every virtual column of the new file's tables is named
  `gen_...`, so that no other token can hold the name.
- **A-R10-5. H1, the memory.** Each phase (propose and apply; a lost COMMIT reply with recovery;
  propose_undo and its apply; an insert) starts from a flushed table cache; its peak is the rise of
  every global memory event to its high-water mark; what is kept is read once no statement of
  Chopmark's runs. The same phase on the twin table (the same plain columns and rows, no virtual
  columns) is the reference: A-R9-G8's thresholds (16 MiB over all events, 4 MiB in
  `String::value`), and a peak under 256 MiB.
- **A-R10-6. H1, the sizes and the images.** "The largest accepted size" is run where MySQL's own
  work is small: an update of a plain column `n` (read by no virtual column) in 500 rows, the row
  budget (1,000 values), on `wc` (three cheap virtual columns, one of them indexed): propose and apply,
  a lost COMMIT reply with recovery, propose_undo and its apply; and on `wa` (the audit's columns over
  two 20 MB texts): 500 rows, the one row with the 20 MB values, and an insert of 500 rows of small
  values. On the expensive tables every write already breaks a bound through MySQL's own work
  (A-R10-10), so they are written as "refused with a true sentence, or inside every bound": `wx` (the
  read proof's sixteen expensive columns, a 60 MB SPACE one, a cheap indexed one), an update of two
  rows, the same with its reply lost, its undo, and an insert of one row; `wy` (one expensive indexed
  virtual column), all 20 rows (Addendum 9: these five now prove "adds nothing", A-R10-14). The
  record's `columns` hold no virtual column and every row image has
  one cell per column listed; the page shows no value for one. "Describe or the page says such a
  column is computed by MySQL and not shown": a text that holds a word starting with `comput`, and
  `not`, `never` or `no` before a word starting with `show` in the same sentence (or `hidden`, `left
  out`). A refusal of such a change, where the case allows one, says `virtual`, `generated` or
  `computed`.
- **A-R10-7. H1, the index rule,** asserted as the existing cases pin the rule for indexed columns:
  describe (`changeable` false, a note that names the index as the reason, the word `index`; MY-S-12
  pins the whole note "part of an index" for a column that is itself in an index, and the builder's
  note for a column computed into one says so in its own words), propose (`Operation 1: column "a"
  cannot be changed: ... index`), init's grants (the writer's UPDATE column list on `wz` is `c, d`;
  MY-COLGRANT-01), and a record written by hand (stale, naming `"a"` and the index, no UPDATE sent;
  MY-S-12 (apply)).
  `a` is read by an indexed virtual column, `b` by a functional index part; `c` only by a virtual
  column no index holds, `d` by nothing: `c` and `d` change. The fallback ("an expression that cannot
  be read with certainty") is not built by any case.
- **A-R10-8. H2.** The first apply's sentence beside a marker row that does not carry Chopmark's seal,
  and the page: where it speaks of what was tried it holds `this Chopmark process` and `this attempt`;
  it says the row does not carry Chopmark's seal; it holds none of `someone else`, `another account
  wrote`, `written by someone` or `by another`, `Chopmark never tried`, or the bare sentence `Nothing
  was written.`. The sentence beside a row with another digest ("a different record for this change
  id ... so someone else wrote that row") is left as the older cases pin it: no copy of Chopmark
  writes another digest for the same change, so its inference holds; H2 names the unsealed case.
- **A-R10-9. H2, two copies (MY-R5-WORDS-03).** This process proposes; a copy of its data directory,
  made then, approves and applies; root sets the marker row's seal to 64 zeros and the row moves on
  (so that this process's apply meets neither image, the state where the first apply's own sentence
  speaks); this process approves. The case asserts no false word (A-R10-8), nothing written by this
  process, and not "applied" (the row is not Chopmark's proof); it does not assert "not applied" or
  "unknown" (two copies can hold different outcomes: NOTES, M6-18).
- **A-R10-10. What MySQL itself computes for a write** was measured with a plain client under the
  writer's settings (`engines/T9/probe/h1a.ts`, `engines/T9/ev/h1a.jsonl`), statements naming plain
  columns only: an INSERT computes every virtual column of the row (indexed or not); an UPDATE computes
  every virtual column that reads a column it writes; an UPDATE or DELETE of a row computes an
  indexed virtual column whatever it writes; an UPDATE of a column no virtual column reads, on a table
  where no virtual column is indexed, and a `SELECT ... FOR UPDATE` of plain columns compute nothing,
  with the binary log off. With the binary log on and `binlog_row_image` FULL or NOBLOB (MySQL's
  defaults are ON and FULL), every write of a row computes every virtual column of the row for the
  logged row images, whatever the statement writes; MINIMAL does not (`engines/T9/ev/h1b-binlog.jsonl`,
  `h1c.jsonl`). The test servers run MySQL's defaults (binary log on, FULL). TESTCASES.md, "Tenth round",
  gives the numbers and the stricter rule, which Addendum 9 did not take.
- **A-R10-11. D-4 (M4-13).** On `people` (full_name = CONCAT(first, ' ', last), indexed): describe
  still offers updates and names no foreign key; `note` updates and applies; `first` and `last` are
  not changeable with a note that holds `index`; the update of `first` is refused `Operation 1:
  column "first" cannot be changed: ...` with a reason that holds `index` and not `foreign key`; the
  rows are as before but for `note`.
- **A-R10-12. D-5 (MY-S-09).** The change's cells are `x` (asked) and the STORED `s` (changed by the
  database), `changed_by_database` 1; describe's note for `s` and `g` stays "generated by the
  database"; describe's entry for `g` or the change's page holds `comput...` and `not shown` (or
  `hidden`); the stored row, read by the test, holds `g` as MySQL computes it.
- **A-R10-13. H3, the limit.** The time limit for the whole of a preview or an apply is
  `writeTimeoutMs` (60 s by default), set with `CHOPMARK_LIMIT_WRITE_TIMEOUT_MS` (`LIMIT_ENV`: 30 s in
  round5-write-generated.test.ts and round5-write-cost.test.ts; 5 s in MY-R5-H3-06 and MY-R5-H4-04).
  The files first set `statementTimeoutMs` (each reply's deadline, it and 5 s); the builder kept the
  whole-operation limit apart (D-7, upheld), since other files lower `statementTimeoutMs` to test lost
  replies. No case in these two files needs the reply deadline lowered, so it stays at its default. 30 s is above what MySQL's own work for the changes of the adds-nothing cases takes (about 2 s
  for two rows of the scaled `wx`; 13.7 s before it was scaled), so a build that ends the apply at its limit can still apply them.
- **A-R10-14. H3, "adds nothing".** Each phase starts from a flushed table cache (A-R10-5). The plain
  client is root in a session of its own, on a copy of the table made the way the table was (plain
  columns filled first, the virtual columns and their index added after, so that the copy's rows were
  never computed), sending the change's writes, one statement a row as Chopmark writes them (`UPDATE
  copy SET n = .. WHERE id = ..`, `INSERT INTO copy (id, k, v, n) VALUES (..)`), in one transaction. The
  copy gets the same writes in the same order as the table, so every write changes its row (a write that
  changes nothing costs nothing). Tolerance: peak and kept memory within 16 MiB of the plain client's,
  `String::value` within 4 MiB, time within 20 % and 1.5 s (3 s more with a lost reply, for recovery's
  rounds and the end of the session). Why these: Chopmark's own statements around the writes (its
  session, the lock, the shape, the re-check and read-back of plain columns, the marker) cost under
  0.5 s and 5 MiB on the twin; the plain runs of the same write varied by under 3 %. A build that
  selects the virtual columns (fix5's re-check and read-back did, or `*`) makes MySQL compute every one
  of them again for each row (on the scaled `wx` about half a second a row each time, on top of about a second for the
  write; before scaling 3.4 s and 6.8 s), so
  it fails the time bound by far; on `wy` one statement that names `gen_01` for the 20 rows adds about
  as much as the writes themselves (0.33 s a row), so it fails too. A statement that names one cheap
  virtual column (`gen_k`) costs too little to be seen this way; the general-log check (A-R10-4)
  catches it. Memory alone does not tell such a build apart: MySQL keeps the computed values in the
  table object's buffers, which the write already filled; a second connection that computes them does
  (a second table object, about 100 MiB on the scaled `wx`, 700 MiB before).
- **A-R10-15. H3, "no agent alone"** (Addendum 10 replaced it for `wx` and `wy` by A-R10-20; MY-R5-H3-03, on
  `wa`, keeps it). "The largest accepted size": an update of `n` in every row the
  table holds, up to the row limit of 500 (`wx` 500, `wy` 20, `wa` 500 small rows), and an insert of 500
  rows; on `wa` also the row with the 20 MB values, refused for its images' size. Every proposal sets a
  value that differs from the row's (a write that changes nothing costs nothing). Four at once: four
  copies of the update (they meet on the same rows' locks, which is allowed to refuse some) and four
  inserts of different ids. R4-1's bounds: answered within the limit and 3 s; no statement of Chopmark's
  running after that (what still runs is then ended by the test); the rise of mysqld's memory under
  256 MiB for one, 1,024 MiB for four; kept memory as the twin's under the same calls (A-R9-G8). A
  refusal is allowed (it costs nothing). Nothing is approved; what was taken is rejected after each
  group. For the machine's safety (8 GB, its swap almost full): four at once are not run when one alone
  already broke the peak bound (a fault is recorded instead), and a guard ends Chopmark's statements
  when mysqld's memory has risen by 1,600 MiB (one) or 1,100 MiB (four). The test ends Chopmark's
  connections with KILL CONNECTION: a KILL QUERY sent during a one-row INSERT that computes virtual
  columns is lost (`engines/T9/ev/k1.jsonl`).
- **A-R10-16. H3, the changes to undo** are applied while the server's `binlog_row_image` is MINIMAL
  (root sets it globally, Chopmark's new connections take it; set back to FULL right after, in a
  `finally`), because an apply of 500 rows of `wx` under FULL is about an hour of MySQL's own work. The
  undo proposals then run under FULL, MySQL's default. Chopmark does not read or set
  `binlog_row_image` today.
- **A-R10-17. H3, "the reviewer is told".** The note is a sentence (text split after `.` or `;`) that
  holds a word starting with `comput`, `every` or `each` before a word with `writ` in it, a word
  starting with `cost`, and `own` or a word starting with `bound`: "MySQL computes them on every write
  to the table, at a cost that is the table's own and that Chopmark cannot bound" holds them all.
  fix5b's column notes ("computes on every read, at a cost Chopmark cannot bound") do not, as they
  speak of reads. The page must hold such a sentence and the names: every generated column of the
  table (virtual or stored), and every index on an expression by its name or by its expression
  (`wf_lv` or `lower(v)`, `wz_fb` or `lower(b)`). Describe must hold such a sentence somewhere in the
  table's entry, and the names anywhere in it. The plain table's page and entry hold no such sentence.
- **A-R10-18. H3, "the apply ends" (MY-R5-H3-06).** The limit is 5 s, below one row's cost on `wx`
  (6.8 s), for three rows. The apply's connection is the first of the writer's since the approval that
  sends `GET_LOCK('chopmark_apply_...')`; its start is that statement's time in the general log (the
  log writes each entry in its session's time zone; Chopmark's sessions are at +00:00 by then, a new
  connection's first entries are not). After the start and 5.5 s: on that connection only ROLLBACK, a
  release of its lock, or its Quit; on any of the writer's connections no INSERT, UPDATE, DELETE or
  REPLACE of `app`.`wx` and no INSERT into `chopmark`.`applied`. "Gone": the connection no longer
  listed in the process list, polled every 100 ms, by the start, 5 s, one row's cost (one such update
  from the plain client, measured in the case) and 3 s. "Rollback confirmed": when the status first
  reads "not applied", INNODB_TRX holds no transaction of the apply's connection. The final status
  must be "not applied" (any way there: directly, or "unknown" then recovery). The binary log is read
  from a FLUSH BINARY LOGS made just before the approval: committed transactions only.
- **A-R10-19. H4, which tables and the busy sentence.** In round5-write-cost.test.ts the tables with
  expressions of their owner are `wx`, `wy`, `wa`, `wc`, `wz`, `ws`, `wf`, `wk` (a CHECK constraint only)
  and `wd` (an expression default only); `wxt`, `wat`, `wct` and `wt` (a CURRENT_TIMESTAMP default only)
  have none. The lock time limit is set to 3 s (`CHOPMARK_LIMIT_LOCK_TIMEOUT_MS`). The busy sentence
  holds `another change` (or `another preview`, `another apply`) and `try again`; the row-lock sentence
  ("The target rows are locked by another session") is not it.
- **A-R10-20. H4's proof (MY-R5-H4-01 to -03).** The tables are scaled (Addendum 10): `wx` has two
  virtual columns that each build three 17 MB values (about 100 MiB and a second a row written) and a
  cheap indexed one; `wy` one of 14 MB, indexed (about 40 MiB and 0.4 s). Proposals: an update of `n` in
  5 rows, an insert of 5 rows, propose_undo of an applied update of 5 rows. (a) One proposal against one
  plain client (root, a new connection) making the same writes on the copy in one transaction that ends
  with ROLLBACK, as the preview's does: A-R10-14's tolerance. (b) Four at once, on different rows or ids
  (for the undo, four of the same change), so that only H4's rule keeps them apart. From the general
  log, each writer connection's work on tables with expressions runs from its first statement that
  names one in backticks to the end of that transaction (ROLLBACK, COMMIT or Quit); no two may overlap.
  Each is answered within the limit and 3 s, or refused with the busy sentence; the peak is no more
  than that of as many plain writers one after another, each on a new connection, as proposals took
  the turn (all but those refused busy), making those proposals' writes, and 16 MiB (D-8, upheld:
  MySQL keeps the computed values in each connection's table object, so writers one after another can
  each leave a copy; the plain clients of (c) do the same). (c) Twenty proposals of one row one after another, against
  twenty plain clients one after another, each on a new connection, each rolling back the same write:
  kept memory within 16 MiB, `String::value` within 4 MiB. (c) is run for the updates of `wx` and `wy`
  and the undo on `wx`, not for inserts, to keep the file under the runner's 600 s. Nothing is
  approved; what was taken is rejected after each group.
- **A-R10-21. H4, the note for every kind (MY-R5-H3-05).** As A-R10-17, for `wc`, `ws`, `wf`, `wz`, `wk`
  (named `wk_n` or `n >= 0`) and `wd` (named `dv`); `wt` and `wct` carry no such sentence. Init's closing
  text: its paragraphs (split at blank lines) that hold `express`, `comput` or `generat` name every
  chosen table with expressions as a word, and none of the four without.
- **A-R10-22. H4, the limits** (`writeTimeoutMs`, A-R10-13). MY-R5-H4-04: serve restarted with the limit at 5 s; an update of `n` in
  the 500 rows of `wx`. The preview's start is its first statement that names `app`.`wx` (sent after its
  session's time zone is set); after the start and 5.5 s only ROLLBACK, a release of a lock, or Quit on
  that connection, and no write of `wx` on any; gone by the start, 5 s, one row (the plain client's,
  rolled back) and 3 s; the answer within that and 2 s; the refusal holds `limit` and `time`, `second`
  or `ms`; the rows' `SUM(n * 1000 + id)` as before; no new change record. MY-R5-H3-06 now proposes under
  the usual limit (the preview runs the same writes as the apply) and applies twelve rows with the
  limit at 5 s. MY-R5-H4-05: a proposal of 500 rows of the plain `wxt` beside a slow one on `wx` takes
  at most 1.5 times its time alone and 1 s; one on `wy` beside it is refused with the busy sentence
  after the lock time limit (from 0.5 s less to 3 s more). The slow one is then ended by the test.
- **A-R10-23. J1 (MY-LOCK-01b).** The preview's connection is the one through the proxy that sent the
  touch; the proxy holds the first command it sends after its ROLLBACK (`pause-next`), whatever it is,
  until the ALTER is done, and when it sends none the case simply waits for the ALTER. "The ALTER ran
  only after the ROLLBACK": when the ALTER returned, that connection had sent its ROLLBACK. The stale
  reason must hold `"late"` and `added`. locks.test.ts is run alone with `node --test` on the file
  (the runner's word filter cannot pick it apart from round3-recovery-locks.test.ts).

## Twelfth round (fix round 6: `M6-rulings.md`, Addendum 12, K1 to K5 and the notes; written by T10 before the build)

Addendum 12 is the specification; the audit is `M8-mysql-round5-audit.md`, and its reproductions
(`engines/A8/a8-round5.test.ts`, `a8-round5b.test.ts`) are where these cases started. New files:
round6-audit.test.ts (K1, K5, M8-6) and round6-audit-rows.test.ts (K2, K3, K4). Evidence: `engines/T10/`.

- **A-R12-1. K1, the tables and the limits.** `wx` is round5-write-cost.test.ts's table (two virtual
  columns that each build three 17 MB values, a cheap indexed one), with 100 rows: one row written is
  about 100 MiB and about a second of MySQL's own work (H4's scale; binary log on, `binlog_row_image`
  FULL). `kb` and `kc` have a CHECK constraint only: tables with expressions of their owner whose writes
  cost nothing. lockTimeoutMs is 2 s; writeTimeoutMs, the whole operation's limit, is 12 s. A slow
  proposal is an update of `n` in rows 1 to 60 of `wx` to a value no row holds (about 60 s of MySQL's
  work), so it runs to its limit unless something ends it. 12 s is about three times the approval bound
  (A-R12-2, about 4 s), so a build whose approval waits for a preview's whole limit fails the bound with
  room to spare.
- **A-R12-2. K1, the approval bound:** the lock time limit, one row's cost, the approval's own usual
  time, and 1 s. One row's cost: the slower of two plain-client writes of one row of `wxc` (root, a new
  connection, `START TRANSACTION`, `UPDATE wxc SET n = n + 1 WHERE id = ..`, `ROLLBACK`), timed from the
  UPDATE to the ROLLBACK's answer, so the rollback of one row is inside it. The usual time: the slower of
  two approvals of a one-row change on `kb` with the agent quiet, timed as the person's approval is (the
  page in approve mode, then the form, until the answer; the status is read after the timing). The 1 s
  is for a machine where mysqld computes the agent's rows on another thread while the apply runs; the
  quiet approval itself measured 315 and 676 ms in two runs, which is why the slower of two in the same
  run is taken. With two approvals
  at once (MY-R6-K1-03) the usual time counts twice. Every approval must be answered 303 and end
  "applied"; an answer 409 (busy) is a fault whatever its time. The ROLLBACK of three rows of `wxc` is
  measured and reported, not judged (if it were large, the ruling's "one row" would not cover a preview
  that gives way after several rows).
- **A-R12-3. K1, the preview that gives way:** a refusal whose text holds a word that starts with
  `approv`. In MY-R6-K1-02 it must come no later than the approval bound after the approval was sent.
  The slow proposals cannot finish within their limit (60 rows, 12 s), so "it simply finishes, as it was
  nearly done" does not arise here; a slow proposal taken is a fault in MY-R6-K1-02 and harmless
  elsewhere (it is rejected).
- **A-R12-4. K1, the audit's history (MY-R6-K1-01):** two loops propose slow changes without pause (as
  A8-T3), so one proposal holds the turn and another waits for it; six approvals, one after another, 1.5 s
  apart, each of its own one-row change on `kb`, proposed before the loops start (a proposal on `kb`
  needs the turn too). "Contested": an UPDATE of `wx` was running when the approval was sent; at least
  four of the six must be, or the history was not built. Every answer the agent gets is one of: taken,
  the approval's refusal (A-R12-3), the busy refusal (A-R10-19) or the time limit's (A-R10-22); any
  other refusal, or no answer within the limit and 60 s, is a fault.
- **A-R12-5. K1, in order, and H4 unchanged.** MY-R6-K1-03 reads the general log as A-R10-20 does (each
  writer connection's work on `wx`, `kb` or `kc`, from its first statement that names one in backticks
  to the end of that transaction); no two may overlap, the slow preview's included. MY-R6-K1-04: with no
  approval waiting, a proposal on `kb` beside a slow preview is refused with the busy sentence after the
  lock time limit (0.5 s less to 3 s more, as A-R10-22), and afterwards the slow preview's connection is
  still running its UPDATE of `wx`: a proposal that waits does not end it. The test then ends the slow
  preview itself (KILL CONNECTION).
- **A-R12-6. K5.** The names: every named lock the writer holds while only a preview runs
  (`performance_schema.metadata_locks`, USER LEVEL LOCK), but a change's own lock (`chopmark_apply_...`).
  The test ends the preview, and root takes each name with GET_LOCK. The busy sentence keeps A-R10-19's
  words (`another change`, `another preview` or `another apply`, and `try again`), which
  round5-write-cost.test.ts relies on, and adds K5's facts: it does not hold "by this Chopmark process
  or another one of this installation"; it holds `held` or `holds`; and it allows for another session
  of the database: (another, other, any or some) (MySQL or database, or nothing) (session, connection,
  client or account), or (sessions, connections or accounts) of (the database or MySQL). Checked on the
  proposal's refusal and on the visible text of the approval's 409 answer. With K1 an approval may wait
  for the turn up to the whole operation's limit before it is refused, so it must be answered within the
  limit, the lock time limit and 3 s, the change still pending. Once root lets go, the same approval
  applies.
- **A-R12-7. M8-6.** The preview's thread is the writer's connection seen running its UPDATE of `wx`.
  When the refusal at the time limit arrives the test reads the process list once. If that thread is
  still listed, the refusal must not say "ended its session" (or "ended the session", "ended that
  connection's session", "ended the preview's session"). If it is gone the case passes whatever the
  words: a build that says "ended" on the KILL's OK can pass by luck when the KILL lands between two
  rows; a correct build cannot fail.
- **A-R12-8. K2, the two worlds** (A8-T1 and A8-T5): committed, the proxy forwards COMMIT and drops its
  reply (`drop-after`); never delivered, the proxy drops COMMIT before MySQL sees it and closes both
  sides, so MySQL rolls the transaction back (`drop-before`). The world is built when the change's marker
  row is there (committed) or is not (never). The final status is read within 20 s of the approval
  (recovery every half second at first). "One write": among the committed transactions in the binary log
  after the approval, exactly one inserts the change's marker row, exactly one writes the change's row
  (an UPDATE whose WHERE is that row, or the row's INSERT), and they are the same transaction; "nothing":
  none of either. The TIMESTAMP columns are read by the test in its own session, only to compare with
  the text they held before.
- **A-R12-9. K2, the false sentence:** any text that holds "every value to what it already", anywhere in
  the status (its JSON, the history included) or on the change's page, in either world.
- **A-R12-10. K2, the cases.** `mt.changed` is `TIMESTAMP(6) ... DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE
  CURRENT_TIMESTAMP(6)`. A set of `changed` alone (MY-R6-K2-01, -02); `changed` beside `label` set to
  the value the row holds (-03, -04: fix5c then compares `label` alone, the same before and after, and
  calls the row "Same"); `changed` beside `label` that changes (-05, a guard, green on fix5c); an insert
  into `md` that gives `hits` (DEFAULT 0) and `stamp` (DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE
  CURRENT_TIMESTAMP(6)) values, the time without its fraction (-06, a guard: MySQL stores it with the
  fraction, as the preview shows; a build that compares the value as given would never settle); the
  undo of a change of `changed` alone, committed (-07). Each update sets a value the row does not hold.
  Neither table has expressions of its owner (the current-time default does not count, H4).
- **A-R12-11. K3, the tables.** `kv` is the twin (`v INT AS (first * 2) VIRTUAL`, `KEY kv_v (v)`); `kp`,
  `kq`, `kr` and `ks` are the same with the virtual column named `(v)`, ``(`n`)`` (backticks, and it
  reads as the free column `n`), `('n')` (a quote) and `(v` (a leading bracket only). In each, `first`
  feeds the index and `n` feeds none.
- **A-R12-12. K3, "exactly as on the twin":** an update of `first` is refused with the twin's text once
  the table's and the index's names are made the same (A-R10-7's form, `Operation 1: column "first"
  cannot be changed: ... index`); an update of `n` is taken (then rejected); describe says `first` is not
  changeable, with a note that holds `index`, and `n` is; the writer's UPDATE column privileges on the
  table are the twin's (`n` only, MY-COLGRANT-01's reading). What fix5c does (catalog.rs reads a part
  that starts with `(` and ends with `)` as an expression): `(v)` and `('n')` read as expressions that
  name no column, so `first` is changeable; ``(`n`)`` reads as the expression `n`, so `n` is not
  changeable and `first` is; `(v` is read as a column, as it should be (the control).
- **A-R12-13. K4, the row.** Root, in a transaction of its own, inserts a row in `chopmark.applied`
  with the change's id, the digest propose gave the agent, approver `someone` and no seal (`mac` NULL),
  and commits it when the case needs. The proxy holds recovery's FOR SHARE read of the change's marker
  row (A8-T2) until root has committed, so recovery reads the committed row. In MY-R6-K4-04 root commits
  as soon as the marker INSERT was dropped; recovery's FOR SHARE read then waits for that commit or
  comes after it.
- **A-R12-14. K4, the four histories.** Time limit (lockTimeoutMs 3 s, writeTimeoutMs 2 s: the marker
  INSERT waits on root's row and the limit cuts it; A8-T2). Lock wait (lockTimeoutMs 2 s: the INSERT
  ends with 1205). Deadlock (lockTimeoutMs 5 s; root first inserts 200 rows into `app.filler`, as
  MY-LOCK-05 does, so that InnoDB picks the apply as the victim; the apply holds the mark's record in
  `chopmark.applied`, read FOR SHARE at its step 3, and waits on root's row; root then asks for the
  mark's record FOR UPDATE; InnoDB rolls the apply back and root gets the record, and commits at once:
  recovery reads the mark FOR SHARE before the marker row, so a root that kept its transaction open
  until recovery's read of the marker row was held left recovery waiting on the mark and the change
  unknown, which was the first try's "not built"). Lost (lockTimeoutMs
  1 s: the proxy drops the marker INSERT before MySQL sees it, closing both sides). Not built: root
  refused instead of the apply; the approval answered before recovery read; the row in the table after
  is not root's unsealed one.
- **A-R12-15. K4, the sentence** (the status's reason): the change ends "not applied" (this attempt
  sent no COMMIT: E7, H2); the sentence says why the apply stopped (`time limit`, `lock wait`,
  `deadlock`, `lost`); it does not hold "no marker row" (in any form: holds, found); it does not hold the
  bare "Nothing was written." (A-R10-8's form: at its start or after ". "); and it says that the row
  found does not carry Chopmark's seal (`does not carry`, `without` or `not`, then `seal`, in one
  sentence: MY-R5-WORDS-03's reading). The change's page must not say "no marker row" either.
- **A-R12-16. The notes not tested.** M8-7 needs a reply to the turn's GET_LOCK lost while MySQL keeps
  the session: the proxy's `drop-after` closes the server side too, so MySQL ends the session, and its
  locks, by itself; a new proxy mode would be needed. M8-8 needs a COMMIT whose write fails partway
  (the audit reasoned it, and the sentence's bracket already says so). M8-9 is a bound on a set inside
  the process, not seen from outside.
- **A-R12-17. round5-propose-cost.test.ts, its HTTP client** (a test fix, not a product defect;
  diagnosis in `engines/X2/`). Every request of the file opens a loopback connection of its own: `post`
  sends with no agent (it had the folder's only keep-alive agent), and the file's process replaces
  node's global agent, which keeps connections alive since node 19 and serves the shared Browser helper
  (health, page loads, rejects), with one that does not. Why: serve closes a kept-alive connection after
  10 s idle without a word; MY-R5-F3-09 builds about 25 MB of bodies synchronously before its first
  requests, a pooled socket can pass 10 s idle meanwhile, and the client then hands out the dead socket
  and the request is reset before serve sees it (X2: every reused socket idle 10 s or more was reset,
  58 of 58; no new one, 0 of 62). No case means connection reuse: each times a request or a probe, and a
  new loopback connection costs well under a millisecond. Every request sent while the probes run must
  also be answered by serve (an HTTP status from 200 to 499, a refusal being an answer; 200 for a page
  load), so a reset or a 5xx among the large requests is a fault, not a fast answer; the four status
  calls of MY-R5-F3-12 must say pending, as MY-R5-F3-07's do, and describe's answers carry the tables.
  The agent's MCP client (`s.agent`, F3-03 and F3-04) is left as it is: undici closes an idle socket
  itself after 4 s, and no case blocks the event loop near those calls.

## Thirteenth round (0.4.0 hardening: `P1-rulings-postgres-0.4.0.md`, P1-1 to P1-3; written by T11 before the build)

- **A-R13-1. The paragraph's place and words.** The ruling says the closing text gains one short
  paragraph, the same on both engines. The tests take the end of the closing text: init's standard
  output ends with one blank line and the paragraph, right after Next, in every init that succeeds
  (first, --replace, with or without --client, any data directory, and when no table takes a change).
  The words are fixed by the test author (`engines/T11/RULINGS-T11.md`) and held in one place for the
  tests, `conformance/test/helpers/separate-user.ts`; the proof tool's list holds the same lines. The
  paragraph names no path ("its configuration file"), since --dir moves the file, and says "the
  database passwords", which fits roles and accounts alike. Through a pipe init's prose wraps at 78
  columns, and init's own `term::wrap(text, 2, 2)` gives exactly these four lines (checked once).
- **A-R13-2. Why each sentence holds in every state.** "Chopmark keeps the database passwords in its
  configuration file": true on both engines and for any --dir. "An agent running as the same
  operating-system user as Chopmark can read it and reach the database directly": the file is readable
  by the user who owns it and holds both roles' passwords; the sentence does not say that the person's
  agent runs as that user, so it stays true where init ran as a separate user. "Run Chopmark as a
  separate user to prevent that": the fix the ruling names; the guide says what it does not cover.
- **A-R13-3. The list of expected differences.** `tests/fixtures/proof-expected-0.4.0.json`, apart from
  `refactor-expected.json`, because an entry there that is not seen fails nothing, while the ruling
  wants a missing paragraph to fail the proof. Its format and the tool's rules are in RULINGS-T11.md and
  in the file's own "about". The capture items that reach init's closing text are REF-7's success and
  `--replace` (the refused connection string has no closing text) and REF-9's "init by the build under
  test". REF-5's init is run by 0.3.0 and does not change.
- **A-R13-4. P1-1's faults.** Nothing in the released binary may panic on purpose (the ruling). The test
  adapter reports Postgres's engine id, so the core and the MCP layer take the install for a Postgres
  one; the MCP layer decides on that id alone (`service.engine_id()`). status reaches no engine, so its
  panic comes from the store: seam S1, under `cfg(test)` only, makes `ChangeStore::get` panic on a record
  that holds `engine::fake::PANICS_WHEN_READ`. propose_undo's panic comes from the adapter's
  `undo_proposal`, reached with release 0.3.0's applied record, which holds its rows. "No database
  connection that the panicking call was using is used again" has no unit test: the Postgres engine
  opens one connection per call and keeps none, so the connection goes with the call's future.
- **A-R13-5. P1-2 is built already.** At `d9d854a` the Postgres client has the in-flight mark
  (`Conn::in_flight`, `begin_command`, audit R1-3, with eight tests). The new tests cover what the ruling
  adds in words: the call that finds the mark sends nothing, the socket is closed, the error says so,
  and normal calls send the same bytes. The error is read for its meaning, not its text: it says the
  connection is out of step ("earlier call", "previous call" or "out of step") and that it is closed or
  not used again. Today's sentence does both.
- **A-R13-6. The docs check.** A sentence is flagged when it names the agent, says the agent never sees,
  cannot read or does not know something (the list in `src/separate_user_tests.rs`), names something the
  configuration holds (config.json, the configuration, a secret, passwords, a connection string), and
  does not say when (an operating-system user, a separate or the same user, another machine). A sentence
  ends at ". " before a capital letter, a backtick, an asterisk or a bracket. "A database password" in
  the singular is left out on purpose: the passphrase's sentence is about the passphrase, which the
  configuration does not hold. On 19 December the check flags exactly four sentences: NOTES.md line 40,
  INTERFACE.md lines 509 and 1026, DESIGN.md line 256.
- **A-R13-7. MY-R5-F3-09's describe calls, three at once (the coordinator's ruling of 19 December).**
  Each describe takes one of the agent's permits for database work, and so does the read probe, which
  runs from the same moment; health, ping and status take none. serve has four permits
  (`maxConcurrentDatabaseWork`, the default; the scenario does not change it) and refuses a call that
  finds none free, without waiting ("already doing 4 things"), which is right. Since every request opens
  its own connection (A-R12-17), four describe calls and the probe's read were five for four permits in
  flight together, and one describe was refused about one run in four, on chopmark-fix6 as on
  chopmark-fix7 (`engines/B8/propose-cost-3.log`, `fix6-propose-cost-2.log`). The block now sends the
  permits less the probes that take one: three describe calls. With the read probe that fills the four
  permits exactly, so database work is still at its most while the probes are timed, and every describe
  must still answer with the tables within 2 s. Nothing is retried and no time limit changed.

## Fix round after the audit (Addendum 2 of the P1 rulings; written by T11 before the build)

- **A-R13-8. B1's paragraph.** The ruled last sentence and the link do not fit four lines after the
  first two sentences as they were, so the limit is said in one sentence: "An agent running as the
  same operating-system user as Chopmark can read the database passwords in its configuration file and
  use them." It stays true in every state (it names an agent that runs as Chopmark's user, not the
  person's agent), and names no path. The link stands alone on the fourth line, as anything to copy
  does. `term::wrap(text, 2, 2)` gives the four lines (checked once).
- **A-R13-9. The guide's tests are word checks.** They look for the words each item of B1, B3 and B8
  needs (launchd and `UserName`, systemd and `User=`, `/usr/bin/sudo`, `-roleAccount`, the items of the
  list, "real boundary" once before step 1, both sudo defaults, `sudo -k`, a new passphrase,
  `pg_terminate_backend` with `pg_stat_activity` and `usename`, who may run it, MySQL's `--replace`). A
  guard against a missing item, not a proof that the steps work: running the guide on macOS and Linux
  is a release gate (Addendum 2).
- **A-R13-10. B4's words.** The reply is read for its parts, not its text: it names the call ("this
  <tool> call"), says "stopped" and "internal error in Chopmark", "serve's log" and "status", and none
  of "not affected", "other calls", "unaffected", "not disturbed". MySQL's read reply keeps "Nothing was
  changed" (a read writes nothing) and must drop "Other reads are not affected".
- **A-R13-11. B6's scope.** The ruling names the instructions. The propose tool's description, sent in
  tools/list at connect, still says "on a page you cannot use"; no test here requires that it change
  (it would change REF-4's two tools/list items and the B0 words pinned in
  `src/engine/refactor_proof_tests.rs`). Reported to the director. The extended claim check runs the
  P1-3 check (the configuration's secrets) over every string of the program and the CHANGELOG; it is a
  word heuristic, as before.
- **A-R13-12. B5 and B7 without knowing the builder's shapes.** B5's test makes the calls through the
  MCP layer and draws the Agent page from the ring, so it does not depend on how the ring keeps the
  third outcome. B7's test needs a seam (`serve::panic_hook(write: fn(&str))`), so its module is written
  but declared by the builder with the seam, as `refactor_proof_tests.rs` was. A test that changes the
  process's panic hook takes `engine::fake::PANIC_HOOK_TURN` (MySQL's R4-2 test too).
- **A-R13-13. B10's test runs the runner.** It gives it a filter that matches only the file it leaves
  out, so no test can start, before or after the fix, and nothing of an outer run is touched.
- **A-R13-14. Addendum 3.** C1 changes one clause of propose's description, the same on both engines,
  and the B0 words test pins that clause and nothing else. C2's reply is fixed word for word by the test
  author: three sentences, the tool named in the first, no pointer to status. C3's characters are those
  of the pages' table (`page::unseen_characters`) and the control characters; the test feeds twenty of
  them (text direction, zero-width, the byte order mark, the soft hyphen, separators, a blank symbol, a
  private-use character) and requires none in the logged line and the visible words kept.

## Fourteenth round (0.4.0, the second Postgres round: `P2-rulings-postgres-0.4.0.md`; written by T12 before the build)

- **A-R14-1. The value limit's words and place.** "The same refusal words" is read as one sentence for
  both engines, from one shared function: MySQL's sentence without "on MySQL" (no MySQL test pins those
  two words). The count is taken from the agent's arguments before anything parses them, as on MySQL,
  and again in the preview for a change made from a record. "Before any work on the list" is tested as no
  statement naming the table reaching the server.
- **A-R14-2. The widest table and the measurements.** 1,599 text columns and the key (Postgres's 1,600),
  names of one to three characters, 2,100 rows. The measurements behind every bound are in
  `engines/T12/ev/p21-fix8.jsonl` and `p21b-fix8.jsonl`. Proof (b) uses 200 rows, not MySQL's 500: on this
  table 500 rows of whole-row images are over the 4 MiB image budget (250 is about the most).
- **A-R14-3. serve's memory.** Read as the resident size of the serve process (`ps`), sampled every 250 ms
  and around each probe round. "Stays bounded" is tested as: four refusals of the largest change grow
  serve by less than 256 MiB; no phase takes it over 1.5 GiB; four rounds of page loads at the limit end
  within 128 MiB of the first. A peak between samples can be missed; the bounds leave room for that.
- **A-R14-4. The seal.** HMAC-SHA256 under lockSecret of "chopmark marker\n" + change id + "\n" + digest,
  lowercase hex, in a nullable text column `mac` added last; one function for both engines (MySQL's message
  loses the word "mysql": unreleased, and no test computes it from outside). The seal is a bind parameter,
  so the writer role, which sees its own sessions' statement text, does not see it there; a server log with
  parameters still shows it (a stated limit for NOTES).
- **A-R14-5. The rule for a change with no attempt.** The ruling's truth rule speaks of changes whose
  attempt was made with sealing on. A change with no attempt on record is judged by the table as it is now:
  with the column, MySQL's rows (R3-2, R3-3) are ported; without it, the released rule. So a copy of the
  records from before the attempt, beside a sealed row, is unknown (marker-first's first case changes
  accordingly), and a row Chopmark did not seal, found by the apply, is "not applied" for this attempt,
  with MySQL's words for what this attempt knows.
- **A-R14-6. What cannot hold on Postgres.** MySQL's "not applied" from a record with no attempt when the
  rows hold their before values needs the rows as a second witness, which Postgres's recovery does not
  read: those states are unknown on Postgres. MySQL's "this Chopmark process has not tried to apply this
  change before" needs a record of what this process proposed, which the Postgres engine does not keep.
- **A-R14-7. Recovery's "applied" words stay 0.3.0's** ("recovery took the change lock and found the marker
  row"): true of a sealed row too, and they keep every page of the suite as it is.
- **A-R14-8. The sentence of an unsealed table** is one sentence, printed where serve's note about the
  configuration goes (after the title, before Database), and shown on the Database page. Its claim is
  about the rows Chopmark writes now; a change with a sealed attempt is still judged by the sealed rule.
- **A-R14-9. "Exactly two shapes"** is tested on the catalog's own description: `mac text` (nullable, no
  default, default collation) or no `mac`; any other column named `mac`, or a seal column under another
  name, is a difference with the existing words.
- **A-R14-10. P2-3's statement and words.** The count runs in every init that committed new passwords for
  existing roles. The default operator of the suite cannot end the sessions on Postgres 16 (measured), so
  PG-P23-01 grants it pg_signal_backend and PG-P23-03 uses it as it is. Exit status 0 in both: init's work is
  done; the words say what is left. "No longer" is the test's mark of a claim that the old passwords no
  longer give access.
- **A-R14-11. P1A-17 in a second process.** Standard error belongs to the process; the test runs one test
  of the same binary as a child whose standard error is a closed pipe. A panic inside the panic hook
  aborts the process, which the parent sees as a signal.
- **A-R14-12. The proof's new kinds.** The statement and record edits are applied to the baseline before
  the comparison, so anything else still differs; the seal is normalised only where it is right for its
  own statement, before 64-digit values are numbered. marker-first.test.ts is named as changed by P2-2
  instead of being left out, because it was not written after the baseline and its other two cases still
  prove what they proved.

### Fourteenth round, Addendum 1 of the P2 rulings (A1 to A5; written by T12 before the build)

- **A-R14-13. The configuration's field.** `"markerSealed": true`, the configuration's last field, only
  when true; set by every Postgres init that adds or finds the column. A 0.3.0 configuration has none and
  reads as not sealed. 0.3.0 itself reads a configuration with the field and starts (measured); it refuses
  the column.
- **A-R14-14. One verdict for the apply and recovery.** With A2 no row is proof for a record with no
  attempt, so the apply's "not applied" of section 2 for such a row is gone; the apply and recovery give the
  same sentence, and the status stays unknown round after round.
- **A-R14-15. "Does not carry Chopmark's seal".** Two accepted sentences said "that Chopmark did not seal".
  Once A3 lets a seal be taken away (the column dropped and added back, a cell emptied by the table's owner),
  that is not true of every such row; MySQL's words are. The tests pin the new words.
- **A-R14-16. The column lost.** serve starts and says so; the apply reads the change's marker row first: a
  row gives LOST_ROW (unknown), none gives APPLY_LOST ("not applied", "This attempt wrote nothing"). A
  missing row with the column lost keeps 0.3.0's rule; the ruling names only changes with a row.
- **A-R14-17. REF-9.** The capture records 0.3.0's refusal instead of throwing; the item is what 0.3.0
  printed (standard error only, no port or path in it).
- **A-R14-18. The page's cost.** Heavy is read from the change's record size on disk (256 KiB), which tracks
  the cells a page draws (whole-row images); at most two heavy renders at once; turns are seen from outside
  as answers that do not all come together (the first before half the time of the last). A unit test of the
  permit itself counts at most two at once.

### Fourteenth round, Addendum 4 of the P2 rulings (E1 to E8; written by T12 before the build)

- **A-R14-19. The status function.** `pg_catalog.pg_xact_status(xid8)`, in Postgres 13 and later (12 and
  earlier had `txid_status(bigint)`). NULL (too old), an error (an id in the future) or any other answer is
  "not available". It is asked in recovery only, right after the marker read, with the attempt's
  `transactionId`, or NULL when the record holds none. An error must not end the round.
- **A-R14-20. The record field.** The existing `attempt.transactionId`, saved before COMMIT. Nothing new.
- **A-R14-21. B1 and the status (Addendum 5, F1).** Rolled back and no row is "not applied" in every seal
  state, also with the column lost or put back. With the column lost, or after a repair for an attempt
  made before the loss, a missing row stays unknown only where the status is committed or not available.
  In progress settles. Rolled back with a row, the column lost, keeps LOST_ROW.
- **A-R14-22. The two kinds.** "Cannot decide" is every unknown that is not settling: the reason begins
  "Unknown. Chopmark cannot decide this from the database: ", as MySQL's does, and the page and the agent
  take MySQL's words. Settling keeps today's words.
- **A-R14-23. Live faults.** The in-progress case names an open transaction of the test's own session in
  the record (the server cannot be made to keep Chopmark's own transaction open across a lost COMMIT);
  "not available" uses an id the server has not given out yet (too old cannot be made in a test's time).
  The record that cannot be saved is made so by the changes folder losing its write bit while the apply is
  held at its first lock of the marker table.

### Fourteenth round, Addendum 6 of the P2 rulings (G1 to G5; written by T12 before the build)

- **A-R14-24. Whose row.** The marker read takes `xmin::pg_catalog.text` in the same statement; the row is
  the attempt's own when xmin equals the attempt's xid8 modulo 2^32 (the status question checks the epoch).
  An UPDATE writes a new row version, so a changed row is always another transaction's.
- **A-R14-25. Could not ask.** Any error from the status statement, or a lost connection, ends the round
  with no verdict and nothing saved; the status tool and the page show the sentence from recovery's last
  round; the kind is still settling. SQLSTATE 22023 alone is "not given out yet".
- **A-R14-26. Live faults.** The refused status question is made by revoking EXECUTE on
  `pg_xact_status(xid8)` from PUBLIC (granted back after). The crash case raises `wal_writer_delay` so the
  attempt's work is lost in the crash, and checks that the id is "in the future" before it goes on.

### Fourteenth round, Addendum 9 of the P2 rulings (the memory bound of the page test; written by T14 on fix13)

- **A-R14-27. One heavy render.** Its cost is the growth of serve's resident size (`ps`, sampled every
  5 ms) during one load of the worst page alone, on a serve started afresh for each load, so that nothing
  an earlier render left behind is reused. The largest over five loads for each of the three ways to the
  page (the change's page, the Inbox, History), on `chopmark-fix13-default` and PostgreSQL 16, is 315 MiB.
  The bound for eight loads is 2.25 x 315 = 709 MiB; the test writes it as the render's cost times the
  factor, and its message says how far the bound was passed. A serve that already holds part of a render
  (a pending change it has read, an earlier render) grows less, which is why the growth seen in the suite
  varies (41 to 389 MiB). The turns check (A-R14-18) stays the proof that at most two run at once; the
  growth bound and the 1.5 GiB ceiling stand beside it, and PG-PA4-02 now has the ceiling too. The
  growth bound alone would not have failed fix8's red PG-PA4-01 run (620 MiB); its turns check did.
  `docs/NOTES.md` states these numbers (Addendum 10, J1), and
  `p2_docs_tests::a4_notes_states_the_numbers_of_the_pages_permit` requires them and no longer 384 MiB.

## Fifteenth round (0.4.0, the stdio bridge `chopmark mcp`: `S1-rulings-stdio-bridge.md`; written by T13 before the build)

The exact shapes are in `engines/T13/RULINGS-T13.md`; these are the readings behind them.

- **A-R15-1. The bridge's own answers.** Where serve gave no answer to pass on, the bridge answers a
  request with a JSON-RPC error built as serve builds its own, code -32000 for every sentence, the
  request's id when it is a string or an integer (else null). A notification never gets one. Its
  sentences say what happened and what to do; each is true in every state that can show it (S1-11).
- **A-R15-2. A token problem does not stop the bridge.** S1-2 says so for a missing token; the same is
  read for both variables set, a file that cannot be read, and a value that is not a token, so the
  agent can tell the person in every case. The token is read once, at start.
- **A-R15-3. What a token is.** White space removed at both ends, then 1 to 512 characters from the set
  serve accepts in the header (letters, digits, `- _ . ~ + / =`). Anything else could add a header to
  the request, so it is never sent. A token file is read up to 4096 bytes.
- **A-R15-4. The address, as written.** Only `localhost`, `127.0.0.1` and `[::1]`, compared as written
  (no other name is resolved, and no parser may turn `127.1` or `2130706433` into an accepted host);
  `localhost` is resolved once and only its loopback results are used; the path is `/mcp` alone. A
  refused address is never repeated in the sentence: it may hold a user, a password or the token. The
  default is `http://localhost:7420/mcp`: config.json is never read. The default is checked by a unit
  test only, because a person's own serve may listen on 7420.
- **A-R15-5. Every line goes to serve as it is.** The bridge parses a line only for its id, whether it is
  a notification, and the three 2026 headers. Malformed lines go to serve, which answers them (-32700,
  -32600), so the bridge's answer is serve's. Blank lines are skipped. A line ends at LF, a CR before it
  is dropped.
- **A-R15-6. What is passed on.** A body with `Content-Type: application/json`, a `Content-Length`, that
  is one JSON object with no line end inside: as received, whatever the status (serve answers protocol
  errors with 400 and 404). serve's 401 and 503 are told by their exact bodies; anything else is "not an
  answer of serve's MCP endpoint". Chunked and event-stream answers are not read, because serve never
  sends them (interface section 3).
- **A-R15-7. "Serve is not running" (S1-5 against S1-11).** When nothing answers at the address, the
  bridge cannot tell a stopped serve from a wrong port; the sentence says serve is not running *at that
  address* and gives both ways out. The command to start serve names the program as the person started
  it (`CHOPMARK_INVOKED_AS`) and the address's port when it is not 7420.
- **A-R15-8. Bounds.** A line over 4 MiB is cut while it is read (the first 4 MiB and one byte kept), so
  memory is bounded: measured as the bridge staying under 64 MiB resident while a 256 MiB line passes.
  At most 8 requests in flight. serve's answer: its head within 120 s (the longest call serve makes for an
  agent is MySQL's 60 s write timeout), its body within 10 s more (serve's own body bound), a head of at
  most 64 KiB, a body of at most 64 MiB. "A peer that never answers, bounded by the same limits as
  serve's" is read so (S1-8).
- **A-R15-9. Overlap.** "Requests may overlap" is read as: a fast answer is not held behind a slow one.
  Answers are written whole, in the order they complete.
- **A-R15-10. Showing the data directory is not read (S1-1).** serve and the bridge are the same user, so
  no permission makes the directory unreadable to one only. The tests make the default places unreadable,
  put named pipes in place of `config.json` and `serve.lock` (any open of them shows), deny the real
  directory with `sandbox-exec` on macOS, and list the running bridge's files and connections with lsof.
- **A-R15-11. Comparing with HTTP (S1-4).** Byte for byte, against the same bytes POSTed with the headers
  the bridge must send. propose and propose_undo make a new change each time, so their two answers are
  compared with every change id and 64-digit hex value as a placeholder.
- **A-R15-12. The help and the proof (S1-10).** Three lines and one section are added to the help, in
  three "sentences" entries of the proof list. The help item also carries plan step R9's line, which the
  proof tool keeps in `refactor-expected.json`: the tool must make the plan's edit of an item first and
  the ruled ones after (ruling not enough, RULINGS-T13.md section 9). Until it does, the proof tests that
  run REF-7 are red.

### Fifteenth round, Addendum 2 of the S1 rulings (H1 to H3; written by T13 before the fix)

- **A-R15-13. Which failed connection is "nothing there".** Refused or timed out is nothing there; an
  address unreachable from here (`AddrNotAvailable`, `NetworkUnreachable`, `HostUnreachable`) says nothing
  either way; anything else failed. "Serve is not running there" needs one address with nothing there and
  none failed, so `localhost` on a machine without IPv6 still says it. Otherwise the new sentence, with the
  system's words for the reason (they differ by system, so the tests match their place and, for too few
  file descriptors, "too many open files").
- **A-R15-14. Too few file descriptors, live.** The limit is lowered with `ulimit -n` from 5 to 16: too low
  and the program cannot start (allowed, with no token on standard error); the case is reached where some
  of eight requests cannot open a connection (on fix12, from 9).
- **A-R15-15. Arguments as bytes.** An argument that is not valid UTF-8 is refused before any other check,
  with `mcp`'s generic words, or, for any other command line, one sentence that repeats nothing. A token
  option anywhere outside `mcp` gets the bridge's token words before the general parser runs; a usage error
  on a command line that names `mcp` repeats nothing. Elsewhere the parser's messages are unchanged.
- **A-R15-16. serve's HTTP layer.** Told by status and exact body: serve's three plain-text refusals of a
  body (400, 408, 413) and hyper's 431 with an empty body (checked live on fix12). Other bodies with those
  statuses stay "not serve's".
- **A-R15-17. Headers too long.** 16 KiB per mirrored value as sent keeps a head far under hyper's 417,792
  bytes; the first too long, in the order the headers go out, is named.

### Test fixes after CI, and a pending 0.3.0 change across the upgrade (written by T15 on fix13)

- **A-R15-18. PG-P22-09's wait after `init --replace`.** Recovery saves a change's round count and its
  sentence in one save (`service.rs`, `resolve`), and reads whether the seal column is there in every
  round, under its lock (`apply.rs`, `recover_in`). So the sentence saved with a count is that round's.
  The red run on CI at `0506935` (LOST_ROW where the test wanted the committed-and-unsealed words) was the
  test's: it waited for the count of `still` plus two, and serve went on making rounds with the column
  lost after `still` (two approvals, a forged row) until it was stopped for `init --replace`. Those rounds
  could make up the count, and the test then read their sentence before the restarted serve had judged
  the change. The test now counts from the record as serve left it, read while no serve runs. The product
  keeps no stale sentence: the first round that sees the column saves the ruled one.
- **A-R15-19. A port picked for serve can be taken before serve listens.** `freePort` binds port 0 and
  closes it; serve binds the number later. In between, the system can give the port to any program:
  another test file's `freePort`, proxy or serve (CI runs six files at once). The red run at `d9d854a`
  ("Port 41703 on 127.0.0.1 is already in use", init.test.ts) was this. `startServer` without a port now
  picks the port itself, at most five times. It picks again only when serve exits 1 saying that very port
  is already in use and the data directory is as it was (serve marks interrupted changes, saves a missing
  lock secret and sweeps old records before it binds; a start from another state is not retried). Any
  other failure is reported as before, naming the ports picked before. A start with a port given keeps the
  old behavior: there the port is in the agent's settings (the scenario, a restart, init's `--port`), and
  the gap remains.
- **A-R15-20. A change proposed under 0.3.0 and still pending at the upgrade.** Before `init --replace` it
  is approved and applies by the released rule: no seal in the row, no `markerSealed` in the attempt
  (PG-P22-U1, `pending030`). After it, the record is as 0.3.0 wrote it, and approved under the build the
  change applies with a sealed attempt and a sealed row that holds the digest 0.3.0 gave it (PG-P22-U5).
