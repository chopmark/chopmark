# Chopmark: design 0.2

Status: **confirmed for building the first slice.** Draft 0.1 was reviewed by a Postgres and security engineer and by a developer-tools reviewer. Both said: build, with changes. Those changes are in this version. Where they disagreed, the decision and the reason are in section 12.

## 1. What it is

A small server that lets a coding agent change rows in a real Postgres database without being able to do it alone. The agent reads and proposes. A person sees the exact cells, before and after, and approves. Chopmark writes only if the rows are still as the person saw them, tells the agent the truth about what happened, and can take the change back.

One line: **review and approve an agent's exact Postgres row changes, with stale checks and an honest outcome.**

First user: one developer with a coding agent and a database they care about, doing an occasional data repair that matters. Version 1 does **updates to existing rows** only. Inserts and deletes come next.

Other tools already offer approval of agent changes and undo. What Chopmark claims beyond them is narrow and must be shown by test, not asserted: exact values end to end; the approved cells enforced at commit; a definite answer after a lost reply.

## 2. The promises

1. **Exact values.** Every value travels as Postgres's own text: database to agent, to the review page, into the write. Cells are strings or null everywhere, including primary keys. Nothing is parsed, not even JSON for display.
2. **What you approve is what is written.** The review shows the after-values Postgres produced. After writing and before committing, Chopmark re-reads the changed rows and commits only if they equal what was approved.
3. **Only if unchanged.** The write happens only if every column of every target row still has the text the reviewer saw, and the table's columns and types are as they were.
4. **Never twice, never a guess.** A change is applied at most once. After a lost reply the status is "unknown" until Chopmark can be certain, then "applied" or "not applied".
5. **No silent approval.** Approving needs an act by a person that a script cannot perform.
6. **Undo, when still true.** A reversal is offered only where the rows still hold what the change wrote, and is itself a reviewed change.
7. **It says no clearly.** A table or column Chopmark cannot handle exactly is reported as unsupported, with the reason. Nothing is silently skipped.

Not promised: that the change is wise; that effects outside the changed rows are seen or undone; safety against a hostile process running as the same user (section 7).

## 3. Shape

`chopmark serve`, started by the developer, holds the database connection string. The agent's MCP client connects over HTTP on the loopback address with a bearer token that allows reading and proposing only.

**Agent tools (MCP):**
- `describe`: the tables Chopmark was given, columns, types, primary keys, and for each table whether it is supported and why not.
- `read`: one `SELECT`, in a read-only transaction, as the reader role, with a time limit and a size limit. Returns cells as text with each column's type; null is distinct from empty text.
- `propose`: one table; up to 500 rows; each operation is "row with this primary key: set these cells to these texts"; plus one sentence of reason. Rejects two operations on the same row. Returns a change id, the preview, and the review address. Where the client supports MCP elicitation, the review address is also surfaced to the person through it; elicitation never approves anything.
- `status`: pending, approved, applied, rejected, stale, not applied, unknown.
- `propose_undo`: for an applied change.

There is no tool that writes.

**Person:** a page at `http://localhost:<port>` (the name, not the number: passkeys need it). Pending changes; for each, the database and table, the reason, counts, and per row the changed cells before and after as exact text. Cells the database changed by itself are marked. Untouched cells are available, folded away.

**Records:**
- In the user's database, one small table, `chopmark.applied`: change id, digest, time, approver label, transaction id. The writer role may `INSERT` and `SELECT` there, nothing else. It must be in the database so it commits with the rows.
- Everything else (proposals, before and after images, approvals, receipts) in a local data directory owned by the developer, with a stated retention period. Row images are not copied into the user's database.

## 4. Which tables are supported

Decided per table by reading the catalogs, shown by `init` and `describe`:

- **Supported:** an ordinary table with a primary key (one column or several), no row-level security, no rules, whose columns all have validated types: integers, `numeric`, text types, `boolean`, `date`, `time`, `timestamp`, `timestamptz`, `interval`, `uuid`, `bytea`, `json`, `jsonb`, enums, arrays and domains over these.
- **Automatic columns.** A column that the database fills by itself on every write (the usual `updated_at`) is declared as automatic at `init`. It is part of the before-check. Its after-value is not compared; the review says "set by the database at write time".
- **Triggers.** Row triggers on the same table are allowed once the developer has acknowledged each by name at `init`; the preview shows what they did, and apply verifies they did the same, except in automatic columns. A table with triggers not acknowledged is unsupported. Statement-level and constraint triggers, and anything known to write to other tables, make the table unsupported unless the developer sets "accept unseen effects" for it, which is then printed on every review of that table.
- **Foreign keys.** An update that touches a column referenced by another table with an `ON UPDATE` action is refused.
- **Unsupported, with the reason given:** foreign tables, views, tables without a primary key, row-level security, other types.

## 5. How a change is made true

Every connection Chopmark opens fixes its session settings first: time zone UTC, ISO dates, ISO interval style, hex `bytea`, full float digits, `C` monetary locale, UTF-8. Values are compared as `column::text` against stored text. Typed equality is not used, because some types have none and others call different texts equal.

Identifiers (schema, table, column) come only from the catalog lookup, quoted by Chopmark. Nothing the agent sends is ever placed in SQL as text; values are always parameters.

**Propose (preview):**
1. One transaction, `REPEATABLE READ`, with a short lock timeout and statement timeout.
2. Read the target rows by primary key, whole rows as text: the before-images. A missing row rejects the proposal.
3. Apply the updates. Run `SET CONSTRAINTS ALL IMMEDIATE`. Read the same rows again: the after-images.
4. Roll back.
5. Record, per cell: asked and stored as asked; asked but stored differently (the review shows both); not asked but changed by the database.
6. Store operations, both images, the table's column-and-type list, and one digest over all of it. Refuse changes whose images exceed a size limit.

The preview takes row locks briefly and runs the table's acknowledged triggers; the README says so. No transaction is ever held open while waiting for a person.

**Approve:** bound to the digest. See section 6.

**Apply:**
1. One transaction, same timeouts. Take a transaction-level advisory lock derived from the change id.
2. Check the table's column-and-type list against the stored one. Different: stale.
3. Insert the marker row into `chopmark.applied`. Already present: stop, it was applied.
4. Lock the target rows in primary-key order. For each: update only the asked columns, where the primary key matches and every column's `::text` is not distinct from its before-text. Exactly one row must be affected.
5. `SET CONSTRAINTS ALL IMMEDIATE`. Re-read the rows. Every cell must equal the stored after-image, except automatic columns.
6. Any mismatch at any step: roll back, mark stale or not applied with the reason, write nothing.
7. Commit.

**If the commit's answer is lost:** the status is unknown. Recovery opens a new connection and takes the same advisory lock, which it can only get once the original transaction has finished either way. Then it reads the marker: present means applied, absent means not applied. Until the lock is obtained the status stays unknown. Limits stated in the README: a failover to a replica that lacks the commit, or a restore from backup, can make "applied" untrue afterwards.

**Undo:** a new proposal whose before-images are the first change's after-images and whose asked cells are the first change's before-values. It goes through the same preview, approval and apply.

## 6. Approval

- **Passkey** (Touch ID, Windows Hello, a security key) through WebAuthn on `http://localhost`, with user verification required. Registered at `init`. The challenge for each approval is derived from the change digest, the database identity and an expiry. The stored record keeps the authenticator data, the client data, the credential id and the signature, so the approval can be re-verified later.
- **Passphrase**, typed into the page, stored only as a slow salted hash, rate-limited. The weaker mode, said to be weaker. It exists for machines without a passkey and for automated tests.
- The page checks `Origin` and `Host` against an exact allow-list (this also blocks DNS rebinding), uses a per-session anti-forgery token, and escapes every database value it prints. The MCP endpoint requires the bearer token and checks `Origin`.

A receipt has two separate parts: **authorisation** (who approved which digest, how) and **execution** (transaction id, time, the row digests read back). An approval alone proves neither that the change committed nor who the person is.

## 7. What this stops and what it does not

Printed in the README, in these words:

- **Stops:** a write the developer did not see cell by cell; a write to rows that changed since the review; the same change applied twice; a script approving silently.
- **Does not stop, in the quick local setup:** a process running as you can read Chopmark's configuration and memory, replace its page, or find the database password elsewhere. The quick setup protects against mistakes, not against a hostile agent.
- **The separate setup** (Chopmark under another operating-system user or on another machine, holding the only copy of the connection string) is what gives a real boundary. A container the agent can control is not separation.
- **Does not stop:** a compromised Chopmark. Database grants limit it to the given tables; inside those, nothing outside Chopmark checks the approval. Verifying the approval inside Postgres is a later step and is not claimed.

## 8. Database roles

`chopmark init` reads the catalogs, shows the compatibility report, prints the SQL it wants to run, and runs it only when the developer types `apply`. It first checks that the connecting user can create what is needed and says so before anything else is asked.
- reader: `SELECT` on the chosen tables only (not on `chopmark.applied`);
- writer: `SELECT, UPDATE` on the chosen tables; `INSERT, SELECT` on `chopmark.applied`.
Chopmark never runs as a superuser or as the tables' owner. The README lists what to exclude in common migration tools so the `chopmark` schema does not appear as drift.

## 9. The first five minutes

```
npx chopmark init --client claude     # hidden prompt for the connection string; pick tables; see the report; type "apply"; register a passkey; client configured
npx chopmark serve                    # "Connected: app / public.customers", the review address
```
Then, in the agent: "use Chopmark to change customer 42's plan from free to pro". The agent shows a link. The page shows `plan: free → pro`, one row. Approve, touch the sensor, "Applied". The agent's `status` says the same.

No hand-edited JSON, no copied tokens, no second password prompt.

## 10. Build choices

- TypeScript on Node 22, run with `npx chopmark`. Every type parser of the database driver is replaced by the identity function, and a test fails the build if any value arrives as anything but a string or null. Few dependencies, exact versions, a lock file; the README is honest that a tool holding a database password has a supply chain.
- MCP over streamable HTTP on loopback. A stdio bridge for clients that need one; it carries the bearer token and nothing else.
- Apache-2.0. No telemetry.

## 11. Slices

**Slice 1 (now):** `init` (compatibility report, role SQL, passphrase, client configuration for Claude Code), `serve`, `describe`, `read`, `propose`, the review page with passphrase approval and the web protections in section 6, apply and recovery exactly as in section 5, `status`, `propose_undo`, the unsigned two-part receipt, and tests against a real throwaway Postgres for every rule in sections 4 and 5, including a cut after commit.

**Slice 2:** passkey approval and re-verifiable receipts; the adapter that runs Chopmark through the independent audit rig; client configuration for Cursor and Codex.

**Slice 3:** inserts and deletes (sequence and cascade handling), a container image with the separate setup documented, and a compatibility survey of real schemas.

## 12. Where the reviewers disagreed

- **Language.** One said Rust if the security boundary matters most; the other said TypeScript for install and contributors. Decision: TypeScript, with the driver rule and test in section 10. Revisit if the supply-chain objection comes up from real users.
- **Passkey in the first release.** One said defer it: against a same-user agent with a shell it adds little. The other said ship it: it is what prevents silent approval. Decision: in the first public release, built in slice 2, because the automated tests and the audit rig need the passphrase path first. Claims are limited to "no silent approval", as section 7 says.
- **Receipts.** One said cut signing from the first slice. Done: slice 1 has the plain two-part record; signing arrives with the passkey.
- **Inserts and deletes.** One wanted them immediately, the other cut from the first release. Decision: first release is updates only, so that sequences and cascades cannot make ordinary changes fail or hide effects.

## 13. Decision, 2026-12-12: the implementation is Rust

The owner decided, after the first slice had started in TypeScript: **Chopmark ships as one implementation, in Rust.** This replaces the language choice in section 10 and the first bullet of section 12. Everything else in this document stands.

Reasons, in order: one binary with a small set of dependencies beside a database password; the separate setup of section 7 is far simpler when the other user needs only one file; and there will not be two copies of the safety logic that could disagree. Speed is not a reason: the tool waits on the database and on a person.

- The TypeScript first slice is finished as a **prototype**: it proves the design against a real Postgres and fixes the list of behaviours and tests. It is not released and is removed once the Rust build passes the same behaviours.
- **Rust build:** a single `chopmark` binary. Values are fetched as text (every selected column cast to `text`, or the simple query protocol) and sent as text parameters cast by Postgres; no driver type conversion anywhere, with a test that proves it. The review page is plain HTML, CSS and script embedded in the binary. Few dependencies, exact versions, a lock file, and a dependency audit in the build.
- **Install stays one line.** `npx chopmark` fetches the right ready-made binary through per-platform npm packages; also release archives with checksums, `cargo install`, and later a container image and a Homebrew tap. Platforms: macOS (Apple and Intel), Linux (x86-64 and ARM64, statically linked), Windows (x86-64).
- **One conformance suite, outside the implementation.** Tests start the binary and a throwaway Postgres and drive only the command line, the HTTP review endpoints, the MCP endpoint and the database. The prototype's tests that already work this way are carried over; the ones that reach into internals are rewritten as outside tests or as Rust unit tests.

Slices are renumbered: slice 1 is the TypeScript prototype (in progress); **slice 2 is the Rust build of the same scope, passing the conformance suite**; slice 3 adds passkey approval, re-verifiable receipts and the audit-rig adapter; slice 4 adds inserts and deletes, the release pipeline and the container image.

## 14. Amendments after the prototype (2026-12-12)

The TypeScript prototype is built and passes 81 tests against a real Postgres. Building it showed these points, which now replace the earlier wording:

- **One text form, everywhere.** The prototype found that Postgres has two text forms for some types: a boolean is `t` on the wire and `true` under `::text`; `char(n)` keeps its padding on the wire and loses it under `::text`. Chopmark's single form is the type's own output text: what Postgres sends in text format and what `COPY` writes. `read`, previews, stale checks, the after-check, the review page and receipts all use it. Nothing is compared with `::text`.
- **The stale check is done under row locks, in Chopmark, on that text.** Apply locks the target rows in primary-key order (`SELECT ... FOR UPDATE`), reads each whole row in the one text form, and compares it byte for byte with the before-image. Then it updates only the asked columns by primary key, re-reads, and compares with the after-image. While the rows are locked this gives the same guarantee as a condition in the `UPDATE`, without depending on any type's equality or cast. This replaces step 4 of "Apply" in section 5.
- **Apply runs at READ COMMITTED** and takes `LOCK TABLE ... IN ROW EXCLUSIVE MODE` before checking the column list, so a concurrent `ALTER TABLE` cannot slip between the check and the write. (REPEATABLE READ would fix its snapshot before waiting on the advisory lock.)
- **A connection lost before the commit was sent** means "not applied" at once; it cannot have committed. Only a loss after the commit was sent is "unknown".
- **Undo compares against the rows as they were actually written**, read back at apply time, not against the preview's after-images, because automatic columns differ.
- **Elicitation is not in the first release.** The review address is returned in `propose`'s result. The protocol's newer form of asking the person mid-call would make the client call `propose` twice.
- **Roles.** `init` creates the reader and writer as login roles with generated passwords, sending Postgres only a password verifier. `serve` holds those two connection strings; the developer's own connection string is never stored.
- Kept from the prototype: primary keys must match Postgres's text exactly; only triggers that fire on `UPDATE` need acknowledging; partitioned tables are unsupported for now; a deferred constraint fails at the `SET CONSTRAINTS` step, before commit.

Rough edges the prototype's first user would hit, to fix in the Rust build: `init` finishing with an unsupported table and no next step printed; the agent token written into the project without a `.gitignore` entry; a raw error when the port is taken; the review page readable by any local process without the passphrase.

## 15. Slice 3: the outside code review, and encrypted connections (2026-12-12)

The Rust build passed every test and was then read, cold, by an outside reviewer who had not seen it written. The review listed thirteen defects, nine of them serious. Passing our own tests proved less than it looked. Rule for this slice: **each finding is first reproduced by a failing test, then fixed; a finding that cannot be reproduced is answered with the evidence, not waved away.**

### 15.1 Findings and the decided fix

1. **A proposal can be applied to a different database** after `init --replace` points the same data directory elsewhere. Fix: every proposal stores the database identity it was previewed against (system identifier, database oid, and an installation id that `init` writes into the `chopmark` schema). Apply and recovery check all three on the connection they are about to use and refuse on any difference. `init --replace` onto a different database moves the old records aside into a dated folder and says so. Stated limit: a byte-for-byte clone of a whole cluster carries the same three values; Chopmark cannot tell such a clone from the original and the README says so.
2. **A foreign key added after the preview can cascade into rows nobody saw.** Fix: the saved table shape includes the incoming and outgoing foreign keys with their actions; apply re-reads them under the table lock and refuses if any asked column is now referenced with an action, or if the list changed at all.
3. **A trigger can change session settings between preview and apply**, so the same text can mean two different values. Fix: the fixed settings are checked inside each transaction immediately before every image read and again after the last statement that can run a trigger; any difference refuses the change. Settings are also re-applied at the start of each transaction, not only at connection time.
4. **The reader may be able to read more than the chosen tables**, through role memberships, column grants, or grants to everyone. Fix: `init` and every `serve` start compute what the reader and writer can actually do across the whole database. Memberships and leftover column grants are refused. What is readable because it is granted to everyone cannot be revoked by Chopmark: it is listed at `init`, and `describe` tells the agent's operator about it in plain words. The README states that functions executable by everyone, including ones that run with their owner's rights, are reachable from `read`.
5. **Password login can be completed without the server proving itself.** Fix: a strict login state machine; the server's final proof must be verified before the connection is used; a change of method mid-exchange ends the connection; a connection string that demands something unsupported (such as channel binding) is refused, not ignored.
6. **Another program serving pages on the same machine can receive the review page's cookie** and read pending changes, since cookies are not separated by port. Fix: reading anything requires both the cookie and an unguessable path segment tied to that session, which the browser never sends to another port; no referrer is sent. Approval still also needs the passphrase.
7. **A record written just before commit may not survive a machine crash**, because the folder entry is not flushed. Fix: flush the folder after each rename; create and flush folders before any commit is allowed.
8. **On Windows two servers can share one data directory** and misreport an outcome. Fix: `serve` refuses to start on Windows until a real exclusive lock exists there. Windows is listed as not yet supported.
9. **A huge reply from the database can exhaust memory** (an oversized error message; a large preview). Fix: frame lengths are checked against limits before any allocation; the preview's size limit is enforced while rows arrive.
10. **If saving the outcome fails after a commit, the change stays "approved" until restart.** Fix: outcome saves are retried, and recovery also examines approved records once no apply holds their lock.
11. **An owner's password given as a query parameter can end up in the stored role connection strings.** Fix: all credential parameters are stripped when the role strings are built; a test greps the data directory for the owner's password after `init`.
12. **An automatic column can be shown as untouched and then change at write time.** Fix: automatic columns are classified before any comparison and always carry the "set by the database at write time" note. The interface document is corrected.
13. **An agent can flood proposals and connections.** Fix: limits on pending proposals (count and bytes), on concurrent database work, and an index of statuses so recovery does not load every record.

### 15.2 Encrypted connections to Postgres

- TLS through `rustls`. For a host that is not the local machine the default is full verification (certificate chain and host name) against the system's trusted roots; `sslrootcert` supplies a private root. `sslmode=disable` is accepted only for loopback and Unix-socket hosts unless the developer passes an explicit flag whose name says what it does.
- The modes `require`, `verify-ca` and `verify-full` behave as Postgres documents; anything unknown is refused.
- The audit rig's relay declines encryption, so tests of lost replies keep running unencrypted on loopback; a separate test stands up a throwaway server with a generated certificate and proves: a good certificate connects; a wrong host name, an unknown issuer and a server that declines encryption are each refused with a plain sentence.

### 15.3 Smaller things

- The re-run command printed by `init` includes `--automatic` for columns a named trigger sets, when that can be read from the catalog; otherwise it says the developer must add it and why.
- Printed commands use the absolute path of the program.
- Release builds do not contain the build machine's paths.
- The dependency audit is a script in the repository that the build instructions call, not a step done by hand.

### 15.4 The review page

Same structure, now using the brand's fixed tokens (colour, type scale, spacing, radius: see the brand decisions held outside this repository; the values are copied into one stylesheet here). Paper ground; values in the monospace stack; the words Before and After on every changed cell; the person's action in the accent colour; "applied" in green with the word; "unknown" and "not applied" as their own clearly different states. System font stacks until the typefaces are chosen. No logo yet. No script.

### 15.5 Not in this slice

Passkey approval and signed receipts (slice 4). The audit-rig adapter (its own task in the other repository). Inserts and deletes. Prebuilt binaries.

## 16. Slice 4: the second outside review (2026-12-12)

A second reviewer, different from the first, read the slice 3 source cold. Of the thirteen fixes it judged six complete and seven partial (the neighbouring case was missed), and it listed ten further defects. The same rule applies: **a failing test first, then the fix; a finding that cannot be reproduced is answered with evidence.** The review is kept outside this repository; the implementer is given its path.

### 16.1 Decided fixes

**Login (new 1; the most serious).** Chopmark must never send a password, or run a statement, on a connection whose server has not proved itself.
- The reader and writer connections accept only SCRAM-SHA-256 with a verified final proof. Anything else ends the connection with nothing sent.
- The owner's connection at `init`: with a password, SCRAM is required, unless the connection is encrypted with a verified certificate (`verify-ca` or `verify-full`), in which case the server's other password methods are accepted. Login with no challenge at all (`trust`) is accepted only when the connection string carries no password and the host is the local machine.

**Privileges (finding 4, new 2 and 3).**
- Ownership is checked before anything else and is always refused.
- Grants are compared per object and per column from the access lists themselves, so a grant to everyone on one column can never hide a grant to the role on another column or on the whole table.
- Also examined: the system catalogs for grants beyond the defaults; large objects; functions in languages that are not sandboxed, and functions from extensions, that the role may execute. What cannot be closed is reported, as before.
- The check runs at `init`, at `serve` start, and again before each `propose` and each apply, cheaply (one query), so a grant made while `serve` runs is caught before it matters for a write. For `read` it runs at most once a minute; the README says a new grant can be readable for up to that long.

**Settings (finding 3, new 7).** The fixed list gains `timezone_abbreviations`, `search_path` (set to the system schema only; every object Chopmark names is schema-qualified), `lc_numeric`, `lc_time`, and any other setting the implementer finds in the PostgreSQL documentation that changes text output or input parsing: list each with its reference. A check follows the last read of each transaction as well as preceding it. `read` sets and checks the same list.

**Identity (finding 1, new 6).** A missing system identifier or installation id on either side is a difference, not a match; if the writer cannot read the system identifier, `init` grants what is needed or refuses. Preview reads the identity from the live connection it is using. Folders moved aside get unique names. `init --replace` takes the same lock as `serve` and refuses while a server is running; local moves are prepared before any SQL is committed.

**Limits (finding 9, new 5, new 9, finding 13).** Server parameter messages are capped in number and size. Every cell counts for at least a fixed overhead, so empty cells cannot slip under the byte limit. Catalog and privilege queries run under a row budget. The pending-bytes limit is checked before a preview runs. The web server caps concurrent connections and times out slow request bodies. Requests without a session cannot push out an unlocked session.

**Certificates (new 4, new 8).** `verify-ca` verifies the chain and validity directly, without relying on the order in which a library happens to check the host name. Errors while loading the system's trusted roots are reported, not ignored. A connection-string option that Chopmark does not honour exactly as PostgreSQL documents it is refused, not silently accepted (this includes `sslsni`); the per-user root certificate file that PostgreSQL's own client reads is either honoured as documented or its absence of support is stated when such a file exists.

**Cryptography provider (decision).** The young pure-Rust provider is replaced. Use the TLS library's default provider; if it cannot be built on this machine without installing anything globally, use the long-established alternative provider instead, and say which and why. A C compiler at build time is acceptable: users receive built binaries. No refusal on older processors.

**Automatic columns (finding 12).** Re-verify in the page and view code, which the second reviewer was not shown, with a test that renders the page.

**Small.** Writing a file whose path has no folder part must not flush an empty path. The outcome-retry logic gets a unit test.

### 16.2 After this slice

A third cold read by the first reviewer, with the whole repository. The bar for calling the write path ready for strangers: a cold review that finds nothing above "low", and one human security reviewer. Until then the README says "not yet reviewed for production use".

## 17. Slice 5: the third outside review (2026-12-12)

A third cold read, of the whole source this time, found five defects: one high, two medium, two low. The first review found thirteen with nine serious; the second ten more. The same rule applies: a failing test first, then the fix.

1. **High. A table readable by everyone is hidden from the privilege report when any of its columns also has a column-level grant.** The report then omits the table, or shows only that column, while `read` can read all of it. Fix: table-level and column-level access lists are read in two separate branches and both always reported; tests for both variants the review describes, proving the table is listed in full by `init`, `serve` and `describe`.
2. **Medium. `init --replace` onto another database can leave the old database's records moved aside while the configuration still points at the old database**, if a step fails after the SQL commits or the process dies between the move and the commit. Fix: the folder move and the new configuration are the last two steps, done together after everything else has succeeded; a failure at any earlier point leaves the directory exactly as it was; a marker file makes a half-finished move detectable and `serve` refuses to start on one, saying how to finish or undo it.
3. **Medium. A connection string to the local machine with a root certificate but no mode quietly turns encryption off.** Fix: a root certificate with no mode means the chain is verified; a root certificate together with encryption off is refused. Also: unknown values of any recognised option are refused; a `#` fragment is refused; trailing text after a bracketed address is refused.
4. **Low. `propose_undo` does not limit the length of the reason** or reject a reason that is not text. Fix: the same checks as `propose`.
5. **Low. `init --replace` fails on a role that holds a grant on a sequence.** Fix: revoke by the object's real kind.

Two things from the review's "where I would look hardest" are also done here because they can be tested from outside:
- **The advisory lock key must not be guessable by the agent.** It is derived from the change id, which the agent knows, and the agent can take advisory locks through `read`. Fix: the key is derived from the change id together with a secret the agent never sees, kept with the configuration. A test shows an agent that guesses the old key can no longer delay an apply. Separately, `read` refuses statements that call advisory-lock functions, as a courtesy limit, not a security boundary.
- **Idle connections must not lock the person out.** A test opens the maximum number of idle keep-alive connections and shows the review page still answers within a stated time.

## 18. Slice 6: the fourth outside review (2026-12-12)

The first reviewer returned for a cold read of the whole repository after slice 5 and found seven defects: four high, two medium, one low. Its judgement: not yet ready for strangers' valuable databases. Counts so far: 13, then 10 with 7 partial, then 5, then 7. Each reviewer finds a different class of problem; the bar in section 16.2 is not met. Same rule: a failing test first, then the fix.

1. **High. A CHECK constraint that calls a user-defined function can write to other rows or tables without being shown.** Preview runs it and rolls back; apply runs it again and commits; only the proposed rows are re-read. Fix: a table (or a domain used by one of its columns) whose CHECK expressions depend on any function that is not built in is unsupported, with the reason, unless the developer sets "accept unseen effects" for that table. The same holds for column defaults and generated-column expressions that call such functions, and for expression and partial indexes on the table whose expressions call such functions. These dependencies are part of the saved table shape, so adding one after the preview makes the change stale.
2. **High. If the marker table is unlogged, a database crash can erase the marker while keeping the change**, and recovery then reports "not applied". Fix: `init`, every `serve` start, and apply and recovery (under a lock on the marker table) verify that `chopmark.applied` and `chopmark.installation` are ordinary, permanent, logged tables with the expected columns and constraints and no triggers, rules or row security; any difference refuses, and recovery stays "unknown".
3. **High. A chosen table with inheritance children exposes the children's rows through `read`** even when the children were not chosen. Fix: a table that has inheritance children (or is a child) is unsupported unless every relation in its inheritance tree is chosen; the privilege report lists the descendants reachable through each chosen table.
4. **High. An error while receiving the reply to a commit is treated as a definite failure.** If the connection is closed by Chopmark's own receive limits after the commit was sent, the outcome is recorded as "not applied" although the database committed. Fix: once the commit has been sent, the outcome is "applied" only on a complete success reply, "not applied" only on a complete, well-formed rejection of the commit by the server, and "unknown" in every other case, including any error Chopmark raises itself while reading.
5. **Medium. `init --replace` cleans up wrongly if the configuration was renamed into place and the folder flush then failed.** Fix: track whether the replacement happened; after it has, never run the before-replacement cleanup; keep the marker and the archived configuration and say what state the directory is in.
6. **Medium. A password given under a percent-encoded parameter name is printed in an error.** Fix: messages are built from the parsed, non-secret fields only; the original connection string is never printed, redacted or not. A test greps every output of failing `init` runs for the password under several encodings.
7. **Low. Columns in the INCLUDE part of a primary-key index are treated as key columns.** Fix: only the key columns count.

While fixing 1 and 3, list every other kind of database object that can run code or widen reach when a row of a chosen table is read or updated (for example: row security policies, rules, triggers, generated columns, defaults, domains, CHECK constraints, exclusion constraints with user operators, expression indexes, inheritance, partitioning, foreign tables, views), and state for each whether Chopmark refuses it, shows it, or documents it as out of scope. That table goes into the interface document. The aim is to stop finding these one review at a time.

## 19. Slice 7: the fifth outside review, and three decisions (2026-12-12)

A fifth cold read of the whole source after slice 6 found nothing rated high: two medium and four low. Counts by review: 13, 10 (with 7 partial), 5, 7, 6. Same rule: a failing test first, then the fix.

1. **Medium. The person can be locked out before unlocking.** If other local connections fill the general slots, a first visit without a session lands in a reserved slot and is refused, so the person can never reach the unlock form. Fix: the reserved slots also serve the requests a person needs before unlocking (the pages that show only the passphrase form, and the unlock post), one request per connection, then close.
2. **Medium. `init` can commit its SQL and then fail to build the role connection strings** (encryption mode "prefer" on the local machine with a per-user root certificate file present). Fix: the role connection strings are built and parsed before any SQL is committed; a string that would be refused stops `init` with nothing changed. A test covers that case and asserts the database is untouched.
3. **Low. A function used by an acknowledged trigger or accepted code can be replaced between the shape check and the write.** Fix: the shape is read again after the last statement that can run such code, in the same transaction, and a difference makes the change stale.
4. **Low. The function digest misses some changes**: bodies written in the newer SQL-standard form, and changes to a function's security mode or settings. Fix: the digest covers the function's full definition as Postgres reports it.
5. **Low. Column defaults.** They do not run on the updates Chopmark makes. The interface document now says so plainly, including that an acknowledged trigger could invoke one, which falls under that trigger's acknowledgement.
6. **Minor.** A zero byte budget in one message reads "limit of 0 bytes"; print the real limit.
7. The review repeated an earlier claim (revoking on a sequence fails) that slice 5 refuted by test on PostgreSQL 16. No change; the test stays as the evidence.

Decisions carried from slice 6:
- **Extension code.** A function that belongs to an extension, is written in C or the internal language, and is owned by a superuser is treated as built in when deciding whether a table is supported, so that common index extensions do not force "accept unseen effects". `init` lists the extensions whose code runs on each chosen table. Extension functions in any other language still count as not built in.
- **Range constructors** made by Postgres with a user range type no longer count as user code.
- **An unlogged chosen table is unsupported** unless "accept unseen effects" is set, because a crash can empty it after a change was reported applied.

## 20. Slice 8: the sixth outside review (2026-12-12)

A sixth cold read after slice 7 found one high, two medium and three low. Counts by review: 13, 10 (with 7 partial), 5, 7, 6, 6. Same rule: a failing test first, then the fix.

1. **High. `sslmode=verify-ca` with no root certificate named falls back to the operating system's trusted authorities and does not check the host name**, so any publicly issued certificate for any site would be accepted, and the connection would count as verified. Fix: `verify-ca` requires a root certificate file (named in the connection string, or the per-user file PostgreSQL's own client reads); without one it is refused with a sentence that says to name the file or use `verify-full`. The chain-only verifier never loads the operating system's authorities. The same applies to `require` when it is upgraded to chain checking by a root file: only that file is trusted.
2. **Medium. Functions in a trigger's `WHEN` condition are not examined or fingerprinted**, and functions called from inside another function's body cannot be seen at all. Fix: functions used in a trigger's condition are found from the catalogs, counted when deciding support, and included in the stored shape. For code called from inside function bodies, no catalog can list it reliably, so this is stated, not papered over: acknowledging a trigger, or accepting unseen effects, covers whatever that code calls, now or later; `init`, the review page and the interface document say so in those words.
3. **Medium. Stalled unlock requests without a session can hold the reserved connection slots** and keep the person out. Fix: a reserved slot is not committed to a request until its whole body has arrived and it carries a valid session cookie and form token; until then it can be displaced by a newer connection; the body deadline for requests without a session is short.
4. **Low. The preview's second shape read can miss a function replaced by another session**, because the preview holds one snapshot. The apply catches it. Fix: read the shape for that check on a fresh snapshot (a second connection, or a statement-level snapshot), so the preview is not accepted with a fingerprint that does not match the code that ran.
5. **Low. The code search stops silently at a fixed depth and misses indexes on partitions of a referenced partitioned table.** Fix: reaching the depth limit makes the table unsupported with that reason; partitions' indexes are included.
6. **Low. Housekeeping**: resolve column type names in one query in `read`; drop per-change locks when old records are swept; the index page reads summaries, not whole records.

Both reviewers' warning, kept in view: if most real tables have triggers Chopmark refuses, the useful scope collapses. Slice 3's compatibility survey is the check on that.

## 21. Launch scope 0.1: plain tables and verified encryption only (2026-12-12)

The first release does less, so that there is less to get wrong and less to review. Anything outside the scope below is refused with a reason that ends "not supported in this release". Widening comes later, one feature at a time, each with its own design note and review.

### 21.1 Tables that can be changed

A chosen table can be changed only when all of these hold:

- it is an ordinary table: not partitioned, not a partition, not a foreign table, not a view of any kind;
- it is logged;
- it has a primary key;
- it has no inheritance parent and no inheritance child;
- row-level security is neither enabled nor forced on it;
- it has no rules;
- it has no trigger that can fire on UPDATE: row, statement or constraint. The triggers Postgres makes itself for foreign keys do not count, as today;
- every column type is in the validated list;
- the search of section 7 of the interface finds no code outside built-in Postgres that an update can run.

Nothing overrides a failed condition. The agent can still read a chosen table that cannot be changed, as today. Every check that runs at init also runs where it runs today (serve start, propose, preview, apply), so a trigger added after init stops the next change.

### 21.2 Options removed

`--acknowledge-trigger`, `--automatic` and `--accept-unseen-effects` are removed. The command line refuses each by name and says it is not supported in this release. init no longer prints a command that would make an unsupported table supported; it prints the reason.

A configuration written by an earlier build that holds an acknowledged trigger, an automatic column or an accepted table is refused at serve start: the message says to run `init --replace`. A change that was previewed under the wider rules is never applied.

### 21.3 Encryption

For a database that is not on this machine, the only accepted mode is `sslmode=verify-full`, and it stays the default. `disable`, `allow`, `prefer`, `require` and `verify-ca` are refused before any connection is made. The option that accepted `sslmode=disable` for a database on another machine is removed. The rule for a database on this machine does not change. Root certificate handling does not change.

### 21.4 Code

Remove rather than switch off. The options go, their configuration fields go (an old file that has them is refused, 21.2), and code that only they could reach goes where it comes out cleanly. Where such code is tangled with code that stays, it stays, and 21.6 lists it and says why it cannot be reached. There is no feature flag and no hidden environment variable.

### 21.5 Tests

Every test of a removed feature becomes a test of its refusal: at init, at propose, and at preview or apply when the condition appears after init. The number of tests may fall. The counts before and after are recorded in 21.6.

### 21.6 What was done

**Removed.**

- The options `--acknowledge-trigger`, `--automatic`, `--accept-unseen-effects` and `--allow-unencrypted-remote-database`. The command line refuses each by name, with either command and in either form, as a usage error (exit 2), and says why (`cli.rs`, `REMOVED_OPTIONS`). `chopmark help` no longer lists them; it says what this release changes.
- Their configuration fields. A table's settings are its schema and name; `allowUnencryptedRemoteDatabase` is gone. serve refuses a `config.json` in which any of the old fields holds something, says what, and says to run `init --replace` (`config.rs`, `earlier_settings`). Empty lists and `false`, which earlier builds wrote for every table, hold nothing. `init --replace` still reads such a file for the lock secret and the database identity, and writes one without the fields.
- Every override in the support rule (`catalog.rs`, `compatibility`): its settings and chosen-tables arguments, the warnings, the lists of triggers and code an option could allow, the missing tables of an inheritance tree, and the split between reasons an option could fix and reasons it could not. Every reason is now final. Any trigger that can fire on UPDATE, an unlogged table, a table with an inheritance parent or child, and code that is not built in each make a table unsupported, with a reason that ends "not supported in this release".
- In init: the questions about triggers, unseen effects and automatic columns; the reading of trigger sources for the columns they set; the suggestions by column name; and the command that would make a table supported. init prints each unsupported table with its reasons and says that no option changes that.
- Automatic columns everywhere: the propose refusal for setting one, apply skipping them when it compares, the cell kind `automatic`, a cell's `written`, `counts.set_at_write_time`, and the column note in describe.
- What only the overrides could fill: describe's `warnings`, `acknowledged_triggers` and `accept_unseen_effects`; propose's `warnings`; the change view's `accept_unseen_effects`, `unseen_code`, `unlogged`, `automatic_columns` and `acknowledged_triggers`; the review page's notices for accepted effects, unlogged tables and acknowledged triggers, and the sentence on what an acknowledgement covers.
- The hint that named a trigger when a name was not found in the preview, with the trigger's function name read for it and the context field of a database error, which only the hint read.
- The flag of the connection-string reader. `ConnInfo::parse` refuses every mode but `verify-full` for a host that is not this machine, before any connection, saying why for each mode. serve says to run `init --replace` when a role's stored string is refused that way.
- The three old fields from new change records and from the change digest.

**Kept, and why.**

- The record fields `automaticColumns`, `acknowledgedTriggers` and `acceptUnseenEffects` are still read from a record an earlier build wrote (`model.rs`, `earlier_rules`). They are never written for a new change. Apply refuses such a record before it connects: the change ends stale, saying why. Without them the support and shape checks would still stop the change, but would not say why.
- `blank_comments_and_strings` moved from `init.rs` to `read.rs`: read's advisory-lock courtesy check uses it. It now has a test of its own.
- The checks that guarded code running in a preview or an apply stay at every point. The fixed settings are checked before each image read and each update, after `SET CONSTRAINTS ALL IMMEDIATE`, and after the last read. On a table that can be changed, nothing in the table's definition can now change a setting; the checks stay as a guard against what Chopmark counts as built in (an extension's C functions) and against what no catalog shows (server modules). They are no longer reached by a test.
- The shape is still read again after the last statement, in the preview's transaction and on a fresh snapshot, and in apply's transaction. That is still reached: a function of an extension in the shape, replaced or given another owner by another session while the preview or the apply runs (tested).
- The check that a column referenced with an ON UPDATE action comes out of the preview and the apply unchanged. It is still reached through a generated column.
- The search of a trigger's `WHEN` condition in the code query. It now only adds a reason to a table its trigger already makes unsupported, naming what the condition calls. It is part of one catalog query, so it stays.
- Triggers, with their enabled state and function digests, in the stored shape: a trigger added after the preview makes the change stale before anything runs.
- The cell kind `database` (not asked, changed by the database): still reached through generated columns.
- The modes `disable`, `prefer`, `require` and `verify-ca`, and the chain-only check, for a database on this machine, as 21.3 says.

**Differently, or beyond the letter of 21, and why.**

- A disabled trigger counts. 21.1 says "a trigger that can fire on UPDATE"; the table's owner can enable one at any time, and it counted before too. This is the safer reading.
- serve also refuses `allowUnencryptedRemoteDatabase: true`, and role connection strings that an earlier build wrote for another machine with a weaker mode (21.4: an old file that has the removed fields is refused).
- Two messages no longer blame a trigger: a changed setting now says "a function that ran, most likely", and a referenced column changed in the preview says "it is generated, most likely".
- The three sample review pages in `docs/` were made again from a run without the trigger. Their sample data no longer uses personal names.

**Tests.** Unit tests: 109 before, 110 after, all passing. Twelve were removed with what they tested, or rewritten as refusals: the support rule's overrides, automatic columns, reading trigger sources, the command that made a table supported. Thirteen were added: the removed options refused by name, an earlier configuration refused, an earlier record refused at apply, each new reason, and the kept blanking function.

Conformance: 292 before, 292 after. Before the change 291 passed; one (`web-limits.test.ts`, "connections past maxHttpConnections are closed at once") failed twice in a row on the unchanged build. It depends on timing, and it passes on the new build. After: 292 passed, none failed, none skipped. 51 tests were removed or renamed and 51 added or renamed. Every test of a removed feature became a test of its refusal: on the command line (each option by name, and `help`); at init (each reason, and no option or command printed); at serve start (an earlier configuration, and earlier role strings for another machine); at propose (row, statement, constraint and disabled triggers; code that is not built in; unlogged tables; inheritance trees chosen whole); at apply when the condition appears after the review (a trigger added, a table made unlogged, code added, an extension's function changed); and at apply for a record an earlier version previewed. Encryption to another machine is tested for each refused mode, with no connection made. Tests that used a trigger only as an instrument were rebuilt without one. "Never twice" and the lost-reply tests read the row's `xmin`, which names the transaction that last wrote it, instead of a counter a trigger kept. The driver test sees the preview's and apply's session settings in the texts they produce, with the database's own defaults set to others. The code-change tests of sections 19 and 20 use a function of the pg_trgm extension, changed by another session while the preview or the apply waits on a row the test holds. Six settings tests (a trigger changing one setting each) became one refusal test, since such a table is refused before any preview runs, whatever the setting.

### 21.7 The bar

Section 16.2 stands, with one change the owner made on 2026-12-12: for the first release, a structured automated security audit takes the place of the human security review. The README must say the audit was automated and must not say a person reviewed the code.

## 22. After the automated security audit (2026-12-12)

A structured automated security audit read the source of the 0.1 build. It could not run anything, so it confirmed nothing: it left 20 leads, each traced in the source and checked twice. This section decides what the first release fixes and what it states as a known limit. Each fix has a test that fails before the change. Nothing here widens the scope of section 21.

### 22.1 Which local address is used, and the login

A plain TCP port on this machine cannot be proved to belong to Postgres. Chopmark can still stop choosing the address by accident.

- The name `localhost`, and an empty host that becomes it, mean `127.0.0.1` and nothing else. The system resolver is not asked. Chopmark never tries `::1` unless the person writes `::1`. There is no second address to fall back to.
- When nothing answers at `127.0.0.1`, the message says so and says to write `::1` if Postgres listens only there.
- A literal address is used as written. Unix sockets and connections to another machine do not change.
- SCRAM: a server that asks for fewer than 4096 iterations is refused before any proof is sent. 4096 is Postgres's own default and the least RFC 7677 allows.

What stays true, and the README says it: on a machine where other people have accounts, another user who takes Postgres's port while Postgres is not running can pass a login through to it. A Unix socket, or `sslmode=verify-full` with a root certificate, closes that.

### 22.2 Roles and marker tables that existed before init

init may still use roles and a `chopmark` schema that already exist, so that running init again works. It no longer trusts them blindly.

- init records the name of the role it connected as (the operator) in the configuration. A configuration without it is refused at serve start: run `init --replace`.
- The standing privilege check (init, serve start, propose, apply) gains one arm: every `pg_auth_members` row in which the reader or the writer is the granted role. Each such row is a reason to refuse, unless the member is the operator. The message names the member and says to revoke the membership, or to drop the role and run init again, or to use another prefix.
- The `chopmark` schema, `chopmark.applied` and `chopmark.installation` must be owned by the operator. Another owner is a reason to refuse, at init and in the standing check.
- Names from the database that these new messages print are quoted as identifiers and have control characters replaced.

Not covered: before Postgres 16, a role with CREATEROLE can change any role that is not a superuser. That is Postgres's rule, and the README names it.

### 22.3 Built-in functions that are not immutable

The search for code an update can run accepted any built-in function not marked VOLATILE. Some STABLE built-ins run code that an argument names at run time (a table's rows through a view, a type's input function, a domain's checks).

New rule, read from the catalog, with no list of function names. A built-in function called directly in such an expression is accepted only when:

- it is IMMUTABLE; or
- it is STABLE, and its result and every argument have one of these types: `bool`, `int2`, `int4`, `int8`, `numeric`, `float4`, `float8`, `date`, `time`, `timetz`, `timestamp`, `timestamptz`, `interval`.

Any other built-in counts exactly as code that is not built in: the table is not supported, and the reason names the function. The same holds for the function behind an operator or a cast. A STABLE function that takes text, a name, an oid, a `reg*` type, `cstring` or a polymorphic type is therefore refused; `now()` and comparisons between date and time types are not.

A wrong refusal is possible (a CHECK that calls `to_char`, say) and is the safe direction. The reason ends "not supported in this release".

### 22.4 A read ends when its time is up

- Chopmark keeps the cancel key Postgres sends at login. When it stops waiting for a read (the deadline passes, or the request is dropped), it sends a cancel request for that backend and closes the connection. The cancel goes to the same address under the same encryption rule as the connection.
- The slot counted against `maxConcurrentDatabaseWork` is held until the cancel has been sent and the connection is closed. The wait for that is bounded.
- The time limit is set again before every FETCH, so SQL in the read cannot lift it for later statements. One deadline on Chopmark's own clock covers the whole read.
- Writer connections (preview and apply) keep their own rules. If the same gap exists there, fix it the same way and record it in 22.9.

### 22.5 Foreign keys to tables the agent was not given

A foreign-key check runs as the other table's owner, so its pass or fail tells the agent about rows it cannot read.

- A column is locked when it is part of a foreign key and the table at the other end is not a chosen table. This holds in both directions: a key that points out of the table, and a key in another table that points at it, whatever its ON UPDATE action.
- A locked column cannot be asked for in propose. The reason says the key reaches a table the agent was not given.
- A key whose other end is a chosen table, or the same table, changes nothing.
- Locked columns are already part of the table's shape, so a key added after the review stops the apply, as today.

### 22.6 A standby server is never the judge

Every connection that can write, and every recovery connection, asks `pg_is_in_recovery()` together with the identity check. On a standby:

- serve start, preview and apply refuse, and say the server is a standby;
- recovery leaves the change unknown and tries again later. It never records "not applied" from a standby's answer.

Not covered: a failover that loses committed transactions. The new primary's data is then the truth.

### 22.7 Characters that do not show, and mixed scripts

The hand-kept list is replaced by tables made from Unicode's own data. A script in `tools/` writes them, and the file states the Unicode version used.

- "Does not show": every Default_Ignorable code point; every Cc and Cf character; Zl, Zp and every Zs except U+0020; private use; and the blank symbols U+2800 and U+3164.
- New flag: a run of letters that mixes Latin with Cyrillic or Greek letters. The words on the page say that letters from two alphabets are mixed in one word.
- Tests pin samples that must be flagged (U+FFF0 to U+FFF8, U+1BCA0 to U+1BCA3, U+2800, and each entry of the old list) and samples that must not (ASCII, accented Latin, a wholly Cyrillic word, CJK text).

Not covered, and the README says it: a word written wholly in another alphabet that looks like a Latin word.

### 22.8 Two small corrections

- Apply reads the marker row straight after the identity check and before the checks that can end a change as stale or not applied. A marker that is there means applied. An error while reading it means unknown, not "not applied". With no marker table, or no `chopmark` schema, there is no marker: apply goes on, and the marker table check ends the change as not applied, as before. The interface document's order changes to match.
- When init writes the client file, it asks git whether that file is tracked. If it is, init says so and warns that the token is now in a tracked file. It says git will ignore the file only when that is true.

### 22.9 What was done

Every new conformance test below was run first against the build of commit 2e51323, before any of this section was built; the ones marked "control" passed there, and every other one failed.

**22.1, done.** `pg.rs`: `fixed_address` gives `127.0.0.1` for `localhost` (in any case, and for an empty host, which becomes `localhost`) and a literal address as itself; only another machine's name is asked of the resolver. When nothing answers for `localhost`, the message says that nothing answers at `127.0.0.1:<port>` and to write `[::1]`. `scram_iterations_allowed` reads the iteration count from the server's first SCRAM message and refuses fewer than 4096 (or none) before the proof is computed or sent. Unit tests: two. Conformance, `local-address.test.ts`: `localhost`, `LOCALHOST` and an empty host against a listener on `[::1]` only, which counts its connections (zero, and the message); `[::1]` used as written (control); 4095 iterations refused with no proof sent; 4096 accepted (control). The fake server takes an iteration count. Differs: the advice to write `[::1]` is given for `localhost` and an empty host, not for a `127.0.0.1` the person wrote.

**22.2, done.** `config.rs`: `operator`. `init.rs` records `CURRENT_USER` there and checks with it inside its transaction. `serve.rs` refuses a configuration without it, saying to run `init --replace`. `privileges.rs`: the one query gains two parts, every `pg_auth_members` row whose granted role is the reader or the writer (`granted`), and the owners of the `chopmark` schema and the two marker tables (`marker owner`); `classify` refuses a member other than the operator and an owner other than the operator. `sql.rs`: `quote_shown` quotes a name as an identifier with control characters replaced by U+FFFD. Unit tests: two. Conformance, `role-members.test.ts`: the operator is recorded; a member of the writer stops propose, apply and serve start, named with its newline replaced; the operator's own memberships, made by Postgres 16, are allowed (control); `chopmark.applied` given to another owner stops apply and serve start; a configuration without the operator is refused at serve start; init refuses a reused role with another member, and a `chopmark` schema owned by another role; with everything as init made it, a change applies (control). Differs: a member that is itself the reader or the writer is left to the existing membership arm, so it is not said twice. The REVOKE line is left out when a name holds a control character, since the name shown is not the real one. The owner problem has no SQL fix: another owner may have written marker rows, so the message says to drop and run init again, or to give it back after checking. Because the owner check is part of the standing query, it also runs before a read, at most once a minute.

**22.3, done.** `catalog.rs`, `CODE_QUERY`: a `plain` list of the thirteen types, as `regtype` names cast to OIDs, and one rule for every built-in function an expression calls directly (the functions behind operators and casts included): accepted when IMMUTABLE, or STABLE with `prorettype` and every type of `proallargtypes` (else `proargtypes`) in the list. `ShapeCode` gains `volatility`, set only for a built-in that counts, so the reason can say "marked stable"; tables that can be changed store the same shape as before. Unit test: one, and the query test names the new parts. Conformance, `stable-built-ins.test.ts`: `table_to_xml(regclass, ...)`, `pg_input_is_valid(text, text)` and `to_char(timestamptz, text)` in CHECK constraints are refused at init, in describe and at propose, with the function named; `now()`, date and timestamp comparisons and interval arithmetic are accepted and a change applies (control); such a CHECK added after the review stops the apply. The whole suite was run with the new rule before any other change of this section: no table that an existing test changes became unsupported, so no existing test had to become a refusal test. Differs: the rule covers the functions of extensions treated as built in too, as the volatile rule did ("a built-in function, of either kind").

**22.4, done.** `pg.rs`: the stream is opened by one function, used by a connection and by a cancel request, so a cancel goes to the same address under the same encryption rule. The key from `BackendKeyData` is kept; `CancelKey::send` sends Postgres's cancel request within 10 seconds; `CancelGuard` holds the work's permit until the cancel is sent, in the background when the request was dropped. `read.rs`: one deadline, `readTimeoutMs` from the start of the read's transaction; `statement_timeout` and `lock_timeout` are set to what is left before every FETCH and before the type-name query; 5 seconds past the deadline Chopmark stops waiting, cancels, closes the connection and refuses. `service.rs`: the agent's permits are owned, so they can wait for the cancel. Conformance, `read-cancel.test.ts`: SQL that sets `statement_timeout` to 0 in its first FETCH does not lift it for the next; a backend stopped with SIGSTOP (so its own timeout cannot fire) gets Chopmark's refusal at the deadline; a request dropped while the read runs is cancelled in the database, and the next read gets the slot. Writer connections: the first gap does not exist there (the agent sends no SQL; a table that can be changed runs no code but built-in code, and Chopmark's settings checks stay). The second does in the preview: a dropped propose left its statement running and gave its slot back. The preview now uses the same guard. Apply is not changed: it runs in its own task, not dropped with the request, its statements run under server-side limits nothing can lift, and a lost conversation there is decided by recovery. Differs: the 5 seconds of grace, so that the server's own timeout fires first and says why; the clock starts after the connection is made, which has its own limit of 10 seconds.

**22.5, done.** `catalog.rs`: `read_table` reads every foreign key either way with this table's columns in it and the table at the other end (`KeyReach`); `compatibility` takes the chosen tables and locks such a column when the other end is not one of them and is not the same table. Its callers pass the chosen tables (`init.rs`, `serve.rs`, `service.rs` for describe, `preview.rs`, `apply.rs`). Unit test: one. Conformance, `foreign-key-reach.test.ts`: a column of a key to a table not given is refused whatever value is guessed, with no foreign key error, and describe marks it; a column another table's key points at is locked with no ON UPDATE action; keys to a chosen table and to the same table change nothing (control); a key to a table not given, added after the review, makes the change stale (control: the shape already covered it). Differs: a column locked for both reasons keeps the ON UPDATE reason, which was found first.

**22.6, done, with a real standby.** `catalog.rs`: `read_identity` asks `pg_is_in_recovery()` in the same query and returns it; `standby_sentence` says why. serve start, the preview and init refuse; apply ends not applied (nothing was written by it); recovery stays unknown and tries again. Conformance, `standby.test.ts`: `pg_basebackup -R -X stream` of the scenario's cluster, started on its own port; it has the primary's system identifier, database and installation id, so only the new check tells them apart. Chopmark reaches the database through the test proxy, pointed at one or the other. The tests: it really is a standby with the primary's data (control); propose refuses; apply refuses and writes nothing; with the COMMIT held on its way to the primary, recovery against the standby stays unknown, and after the primary commits and the proxy points back, recovery says applied (before this section, recovery recorded "not applied" from the standby, and the primary then committed); serve start refuses; init refuses. Differs: init refuses a standby too; its connection is one that can write.

**22.7, done.** `tools/unicode-tables.py` writes `src/unicode_tables.rs`: what does not show, as listed above; letters and marks; and the Latin, Cyrillic and Greek letters. `page.rs` reads the tables (`unseen_characters`, `mixed_alphabet_letters`) and adds a second flag, `data-mixed`, with the words "This text has a word that mixes letters from two alphabets (Latin with Cyrillic or Greek): ...", naming the Cyrillic and Greek letters of such words. Unit tests: two (the samples of 22.7 that must and must not be flagged, every entry of the old list, and mixed words). Conformance, `page-flags.test.ts`. The three sample pages were made again with `tools/review-page-snapshots.ts`; they hold no flagged value, so only their ids and times changed. Differs: (a) the data comes from ICU 78.3's `icuexportdata`, installed on this machine, Unicode 17.0, offline. The system perl has Unicode 13.0, which does not count U+180F, an entry of the old list, as ignorable (it became so in 14.0); the installed Python's `unicodedata` is 17.0 but has neither Default_Ignorable_Code_Point nor Script. Regenerating needs ICU on that machine; building does not, and no crate was added. (b) Tab and line feed are still not flagged, although they are Cc: the page shows them as themselves, as the interface said before, and flagging every value of more than one line would bury the flags that matter. (c) A run of letters is a run of L* and M* characters, so a combining accent does not split a word.

**22.8, done.** `apply.rs`: the marker row is read straight after the identity check. A row with the change's digest means applied by an earlier attempt, a row with another digest means not applied, as before, and an error means unknown (`Stop::Unknown`). The read after a conflicting INSERT also gives unknown on an error, and an error in the ROLLBACK that follows a found marker no longer decides anything. Before the read, `to_regclass('chopmark.applied')` says whether the table exists; it never errs on a missing name, so the transaction stays usable. Without the table there is no marker, and the marker table check ends the change as not applied (final), as before section 22; otherwise such a change would stay unknown for good. The read after a conflicting INSERT cannot meet a missing table, since the INSERT found it. `init.rs`: `ask_git` asks `git ls-files --error-unmatch` and `git check-ignore -q`, in the client file's directory, with `core.fsmonitor` off; init says git will not pick the file up only when git says it ignores it, warns when git tracks it, and says so when git gives no answer. Conformance, `marker-first.test.ts`: a copy of the data directory made while the change waited approves a change the original applied, after the table's shape changed, and gets applied (before: stale); with SELECT on `chopmark.applied` revoked, the change is unknown, then not applied once recovery can read the table (before: not applied at once); with `chopmark.applied` dropped, apply ends not applied, not unknown (this one failed on the first build of this section, not on 2e51323). `client-file.test.ts`: a tracked `.mcp.json` gets the warning and no claim; an untracked one git ignores is said to be ignored (control); a `.gitignore` whose later rule undoes the entry is not taken at its word. Differs: init now runs a program outside Chopmark, `git` from the PATH; the two questions run no hook.

**Docs.** INTERFACE.md, sections 1, 3, 4, 5, 6, 7 and 8. MAP.md: the new file and checks. README: what changed, the limits of 22.10, and that the code has had a structured automated security audit, which could not run the code, and has not had a security review by a person.

**Tests.** Unit tests: 110 before, 118 after, all passing; none removed. The gitignore unit test reads the first of the lines `ignore_in_git` now returns; its assertions are the same. Conformance: 292 before, 331 after (39 added in nine files), all passing on the release build; none removed or weakened. The fake Postgres server of the tests takes an iteration count.

### 22.10 Known limits the README states

These leads are not fixed in the first release. The README lists them in "What this stops and what it does not", in plain words:

- A local TCP port is not proved to be Postgres (22.1). Use a Unix socket or `verify-full` on a shared machine.
- While Chopmark is not running, another program on this machine can take its port and receive the agent's token. The token only reads and proposes.
- Anyone who can send requests to the review page's port can use up the passphrase attempts and lock you out for a while, or push out a session that is not unlocked yet. They cannot approve.
- Browsers share cookies between all ports on localhost. Another local site open in the same browser can log you out of the review page or disturb your session. It cannot approve.
- A database user who can grant privileges to Chopmark's roles can stop Chopmark. It refuses to run while its roles can reach more than they should.
- Chopmark trusts its data directory. It does not check again that the directory and its files are private after it makes them. Keep it where only you can write. Windows is not supported.
- Names that come from the database are printed in the terminal as they are.
- Before Postgres 16, CREATEROLE can change Chopmark's roles (22.2).
- A word wholly in another alphabet can look like a Latin word (22.7).

### 22.11 After the cold review

A cold review of the tree after 22.1 to 22.8 found three faults. Each fix has a test that failed before it.

- **Row types of tables were not followed.** The search for code went from a type to its fields only for a free-standing composite type (`relkind = 'c'`). A cast to a table's row type runs record input, and so each field's input and a domain's checks: a CHECK with `(payload::public.carrier) IS NOT NULL`, where `carrier` has a column of a domain whose check calls a user function, left the table supported. Now the fields of every type with `typrelid <> 0` are followed, whatever the relation's kind. The same walk had a second gap of the kind: a range compares its bounds with its subtype's operator class (`rngsubopc`), which was not followed; now it is, so a user comparison function there counts. From Postgres 14 on, a type's subscripting handler (`typsubscript`) is followed too (`code_query`). A range's subtype, its canonical and subtype-difference functions and a multirange's range were followed already. A base type that is not built in was refused already: as a column it is not a validated type, and reached through an expression its input and output functions are followed and are not built in. Tests: `cold-review.test.ts` (the row type; the range's operator class); the query test names the new parts.
- **Foreign keys with the same name were merged.** Constraint names are unique per table only. The rows of 22.5 were merged by name and direction, so two incoming keys named alike, one from a chosen table and one from a table not given, became one and the unchosen end could be lost. Now each key is told apart by its oid. Test: `cold-review.test.ts` (two keys named `same_name` onto `hub.code`; the column is locked).
- **Dotted names collided in the inheritance check.** `privileges.rs` compared joined `schema.table` texts, so `a."b.c"` and `"a.b".c` were the same: a child not given could pass for a chosen decoy, and its rows be read through the parent. Now the check compares (schema, table) pairs; the list of tables granted to everyone is kept by pair too. A search of the source for other decisions made on a joined name found two more, now fixed: init's interactive choice by name took the first table that read the same (it now refuses and asks for the number), and the agent's `schema.table` that two given tables read the same fell through to "not given" (it now says plainly that Chopmark will not guess); an undo now finds its table by schema and name. `--tables` already refused a name with a dot in it. Tests: a unit test of the inheritance check with the decoy; the table resolution test gains the dotted pair.
- **A locked generated column could be changed through the columns it reads** (a second cold review). A stored generated column in a key to a table not given, or referenced with an ON UPDATE action, was locked, but the column its expression reads was not: proposing that column ran the update, recomputed the generated one, and let the key's check (or the action, with the other table's code) run before the later check that the database changed a locked column. Now a locked generated column locks every column it reads, with a reason that names it and its own reason (`read by the generated column "g", which is ...`). The columns it reads come from the catalog (`pg_depend` from its `pg_attrdef` row to the table's columns), not from the expression's text. Postgres forbids a generated column to read another, so one pass is enough. Tests: a unit test; `cold-review.test.ts` (a key on `g` to a table not given, and an incoming ON UPDATE CASCADE key on `g`: proposing `x` is refused before anything runs; a generated column that is not locked leaves its source changeable). Looked for other ways a propose can change a column it did not ask for in this release's scope: a key of the table onto itself with an ON UPDATE action locks the referenced column already; defaults and identity values never run on Chopmark's UPDATE; indexes, CHECK and exclusion constraints change no value. None found.
- **init touched marker tables that existed before it had checked them** (a further cold review). Its SQL keeps an existing `chopmark.installation` (`CREATE TABLE IF NOT EXISTS`) and inserts into it; the shape and owner checks ran only after that SQL. A role that made the `chopmark` schema first could leave a table there with a trigger, a rule, a default or a check whose function then ran as the role running init, perhaps a superuser, and a rollback does not undo everything such code can do. Now, when the schema exists, init checks it from the catalogs before any statement reads or writes it: the schema and each marker table that exists must be owned by the role running init, and each such table must pass the marker table check. Otherwise init stops, running nothing, names what is wrong, and offers no SQL beyond "drop it, or choose another database" (`marker.rs`, `check_before_init`). This covers `init --replace`. The sweep for other statements that read such an object before its owner and shape are known found two, now ordered the same way: serve start read `chopmark.installation` before the marker table and reach checks (now it reads it only when both pass), and recovery read it before locking and checking the marker tables (now it locks and checks first). The preview and apply also read `chopmark.installation` (and apply reads its marker row, 22.8) before the per-transaction marker check; after init those tables are owned by the role that ran init, which every serve start, preview and apply checks, so only that role or a superuser could have changed them; they are left as they are. Tests: `existing-marker.test.ts` (another role's schema and `installation` with an INSERT trigger that advances a sequence: init refuses, and the sequence has not moved); the marker table tests now expect init to refuse before running its SQL.
- **The preview could run a trigger that was being added** (the same review). The preview is REPEATABLE READ: its snapshot was taken by its first statement, before the UPDATE waited for the lock of a session adding a trigger; once that session committed, the UPDATE ran the new trigger, and only the later fresh-snapshot check refused. Now the preview locks before it looks: its time limits are set with `SET LOCAL` (which, unlike `SELECT set_config`, takes no snapshot), then `LOCK TABLE ONLY ... IN ROW EXCLUSIVE MODE`, and only then the first statement that takes the snapshot. The chosen tables at the other end of its foreign keys, whose indexes a key's check can use, are locked the same way, read just before outside the transaction; a key to another chosen table added in between refuses. Apply already locked its table before reading it (READ COMMITTED takes a snapshot per statement); it now locks those chosen tables too. Undo goes through the preview. No other path runs an UPDATE. Limit: a chosen table that is not supported cannot be locked by the writer, which holds no privilege on it; a key's check can use its indexes, so an index being added to it while a change is previewed or applied is not kept out (README). Keys to tables not given never run their checks: their columns are locked (22.5). Test: `lock-first.test.ts` (another session holds an uncommitted CREATE TRIGGER that advances a sequence; the preview waits, the session commits, the proposal is refused naming the trigger, and the sequence has not moved).

Unit tests: 118 before, 120 after. Conformance: 331 before, 339 after.

## 23. Release 0.3.0: inserts and deletes (2026-12-16)

Release 0.2.0 only updates existing rows. This release adds inserts and deletes. A draft design was read by two automated outside reviewers (programs, not people); where they agreed, the draft was amended, and the amendments won where they differed from it. This section is the result: what was decided, and why. Every claim of release 0.2 holds for all three actions: the agent cannot cause a write the person did not see, cell by cell; an approved change is never written onto rows that changed since the review; a change is applied at most once; after a lost reply the status is never a false "applied" or "not applied"; the agent cannot learn about data outside the chosen tables, also not from whether a proposal succeeds; the page shows what will really be stored; and Chopmark commits a change only when no code outside built-in Postgres ran because of it, and refuses a table where such code exists (if the database's owner changes the schema at the same moment with a statement Postgres does not hold back for a running write, the new code can run once before Chopmark notices, and that transaction is rolled back; 23.16, S4).

### 23.1 A finding against release 0.2.0: a key's check ignores row-level security

Postgres runs a foreign key's checks as the other table's owner and without row-level security. Release 0.2 locked a key column only when the table at the other end was not chosen. A chosen table with row security enabled is one the reader sees only in part (the policies decide which rows), so a key to it, either way, told the agent whether a row it cannot see exists.

The test came first and was run against the 0.2.0 build (`row-security-peer.test.ts`). It failed in three places. An update of `orders.code` to `hidden`, a row of the chosen `vault` that the reader cannot see, was previewed and became a pending change, while a guess with no such row was refused by the key's check: an oracle. An update of `stash.handle`, referenced from the chosen `notes`, whose rows the reader cannot see, was refused with Postgres's own `Key (handle)=(h1) is still referenced from table "notes"`, naming the hidden reference. And row security enabled on a chosen peer after the review did not stop the apply.

Fixed for updates, and the same rule holds for inserts and deletes: a chosen table with row-level security enabled or forced counts as a table the agent was not given, for every key, either way (`catalog.rs`, `KeyReach::reaches_only_readable`). The support rule is decided again at apply, so a peer given row security after the review makes the change stale. Such a peer is not locked as a key partner either, since its keys never run. Limit, as in 22.11: a chosen table that is not supported cannot be locked by the writer, so row security switched on for it between the last check and the write is not kept out.

### 23.2 One action per change (D1)

An operation is an update (`{"key": ..., "set": ...}`), an insert (`{"insert": {column: text or null}}`) or a delete (`{"delete": {primary key column: text}}`). Every operation of a change is the same action; a mix is refused before anything runs. A change is still one table and at most `maxRows` operations. The record carries `action`. An update record keeps exactly the form release 0.2 wrote, and a record without `action` is an update: a pending record made by 0.2.0 keeps its stored digest and stays approvable (`old-record.test.ts`, also run against the 0.2.0 build itself). Mixed changes would need an order of execution and rules for a key touched twice; not in this release.

### 23.3 Support is decided per action (D2)

Everything that made a table unsupported in release 0.2 still stops all three actions, except the trigger rule, which is now per event: no trigger that can fire on UPDATE for an update, on INSERT for an insert, on DELETE for a delete, enabled or not, row, statement or constraint. Deletes and inserts have rules of their own (23.7, 23.8). `describe` gives `actions`, each with whether it is possible and why not; `supported` and `reasons` keep release 0.2's meaning, the update. init reports each table per action.

init grants the writer INSERT and DELETE only where the table supports them, and `--actions update,insert,delete` narrows that (default: all). The configuration records what was granted on each table, and the privilege check expects exactly that: a grant beyond it is refused as a grant Chopmark did not make. A table set up by release 0.2 records nothing; it takes updates only, and an insert or a delete is refused with a sentence that says to run `chopmark init --replace`. A configuration of release 0.2 next to the grants this release makes is refused at serve start, as it should be.

### 23.4 Insert: the previewed row is the row that is stored (D3, A5, A8, A9)

The preview, rolled back: lock the table, judge every column (23.5 to 23.7), insert each row in the order given (a later row may point at an earlier one) with only the asked columns, `RETURNING` the primary key, `SET CONSTRAINTS ALL IMMEDIATE`, read the rows back whole. The key of a new row is its primary key as read back. There is no before image: no row, which is not a row of nulls.

Apply runs no default again. It inserts every column that is not generated with the text of the reviewed after image, with `OVERRIDING SYSTEM VALUE` only when an identity column is in the list, then `SET CONSTRAINTS ALL IMMEDIATE`, reads the rows back and compares every cell byte for byte, as an update does. So a serial id, a uuid or a `now()` default is stored as the person saw it. A `created_at` default holds the time of the preview; the page says so on the cell, and the notes list it as a limit to revisit. Generated columns, stored or virtual (`attgenerated <> ''`), are never in the column list. Before inserting, apply looks for a row with a reviewed key, only for a clearer message (stale); the unique index is the guard against a concurrent insert of the same key. Exactly one row must come back per operation, and the keys must be distinct.

### 23.5 Insert: which defaults may run in a preview (D4, A1, A2)

A default runs only in the preview, and only for a column the agent left out. What counts is the effective default, resolved as Postgres resolves it: an identity column's sequence; else the column's own default; else its type's default, which a domain over a domain holds as a copy of its base domain's. "No default" means no effective default. A default may run when, as a whole expression, it is built in and IMMUTABLE throughout (constants, casts, operators, arrays), or exactly one of `now()`, `transaction_timestamp()`, `statement_timestamp()`, `clock_timestamp()`, `gen_random_uuid()`, `uuidv4()`, `uuidv7()` with no arguments, matched by identity (`pg_catalog`, OID below 16384) and by name and argument count, or one of the keywords `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `LOCALTIME`, `LOCALTIMESTAMP` (a precision is fine), matched by their parse node and its date or time type; or a sequence under 23.6. The general "stable over plain types" rule is not used for defaults: a default's value is shown to the agent, so `pg_backend_pid()` or `current_user` would hand it server state. Anything else must be given by the agent, or the insert is refused. These are judged from the stored expression tree and the catalogs (`defaults.rs`), never from the text Postgres prints.

### 23.6 Insert: sequences (A3)

A sequence may feed a preview only when it is the column's identity sequence, or is owned by the column and the default is exactly `nextval` of it; no other default in the database depends on it (otherwise its numbers would tell about another table's rows); it does not CYCLE; and its type is integer or bigint. A column fed by a sequence, in any form, is never given by the agent: a chosen number could collide with a later one. Only an undo of a delete gives it, from the deleted row.

Previewing an insert takes numbers from the table's own sequence, as any rolled-back insert in Postgres does; nothing is written to a table before approval. The propose message says numbers were taken only when a column fed by a sequence was left to the database, and a failed preview says that they may have been. A new limit, `maxSequenceValuesPerHour` (default 5000), counts the rows of insert previews that leave such a column to the database, when the preview starts, whether it succeeds or not; past it, propose is refused with a sentence that says when to try again.

Before an explicit value goes into a column fed by a sequence, at apply and in the preview of an undo of a delete, the sequence must stand at or past it: a crash, a reset or a number given by hand can leave a sequence behind, and it would hand the same number out again. If it does not, an insert is stale and an undo is refused. Chopmark never calls `setval`. The position is read with `pg_sequence_last_value`, which says nothing for a sequence that has handed out no number since it was made or reset; that counts as not standing past.

### 23.7 Insert: keys out of reach (D5, A4, A6)

For a key of the table whose other end the agent cannot read whole (a table not chosen, or a chosen table with row security, 23.1), every column of the key must be proven null before anything runs: asked as null, or left out with no effective default (or a constant null default). With every column null the check does not run, under MATCH SIMPLE and MATCH FULL alike. A generated or identity column in such a key cannot be proven null, so the table cannot take inserts. A key to a chosen table without row security is allowed: its check reads a table the agent may read anyway.

### 23.8 Delete (D6, A5, A6, A7)

A table can be deleted from only when every foreign key that points at it comes from this table or from a chosen table without row security, and does nothing on delete (NO ACTION or RESTRICT). With CASCADE, SET NULL or SET DEFAULT a delete would change rows the review does not show; with a referencing table out of reach, whether the delete passed would tell about rows the agent cannot read. Every key counts: not validated ones (`convalidated` is not a filter) and the copies Postgres records for partitions (`conparentid` is not a filter).

The preview reads the rows whole by key (the before images), deletes the whole key set in one statement returning every column, requires the returned rows to be exactly the reviewed ones, runs `SET CONSTRAINTS ALL IMMEDIATE` and confirms the rows are gone. Apply compares each row with its before image, then runs one `DELETE FROM ONLY` for the whole key set, requires the returned key set to equal the reviewed one and each returned row to equal its before image, runs `SET CONSTRAINTS ALL IMMEDIATE`, confirms the rows are gone, checks the shape again and commits. One statement, because row-by-row deletes fail on a key of the table onto itself when a parent and its child are in the same change. The same key twice is refused before anything runs.

### 23.9 Undo (D7)

An undo of an update is as before. An undo of an insert is a delete of the inserted keys. An undo of a delete is an insert of the deleted rows whole, the keys and identity values included, each value of a column fed by a sequence checked as 23.6 says, with the key free. Each undo is a new proposal and passes the rules of its action.

### 23.10 What the person sees (D8, A9)

The page states the action in words before anything else (`This change deletes 3 rows from public.customers.`). A new row is shown as "New row", each cell with its after text and whether it was asked, stored differently, or set by the database, and how: the column's default, the time when the change was proposed, a random uuid, the next number of its sequence, a generated column, or null for want of a default. A row to delete is shown with every cell's before text. The approve button names the action and the count. The change view, `propose` and `status` carry `action`; a new row's cells have no `before` and a deleted row's no `after` (absent, which is not null).

### 23.11 Unchanged (D9)

The marker row and the advisory lock, the outcome rules after COMMIT, recovery, the other limits, the session settings, the shape check before and after the write, the list of validated types, and the digest, which covers `action` for new records.

### 23.12 Where this build reads the design one way, or differs from it

- **A delete does not lock its rows with FOR UPDATE.** `SELECT ... FOR UPDATE` needs UPDATE on the table, and a table can take deletes without updates (a trigger on update, or `--actions delete`). So the comparison before the delete reads the rows without a row lock, and the `DELETE ... RETURNING` of every column is the locked comparison: its rows must be exactly the reviewed ones, byte for byte, or nothing is written. A5 said to lock and compare first; the guarantee is the same, the stale message comes from the second comparison when a row changes between the two. The difference: the key checks of the delete run before that second comparison, so a row changed in that moment and also still referenced ends as "not applied" rather than "stale". Nothing is written either way.
- **A constant null default counts as proven null** for 23.7, beside "no default". It is provably null.
- **Defaults are matched strictly.** `timestamp DEFAULT now()` is stored as a cast around `now()`, which is not on the list alone, so the agent must give such a column. The same holds for any cast or arithmetic around a listed function. A function of an extension does not count as built in for a default.
- **A column whose default depends on any sequence, in any form, is never given by the agent**, and never left to the database unless 23.6 allows it. D4 named only identity columns and owned-sequence defaults. A `nextval` reached through a domain's default never feeds a preview.
- **Sequence grants.** The writer gets USAGE on a serial's own sequence that a preview takes numbers from, and SELECT on any other sequence a column takes numbers from exactly (an identity sequence among them, whose numbers a preview takes without a grant), because apply and an undo read its position. The draft named only USAGE on serial sequences. A cycling sequence gets nothing: an undo that would give its column a value is refused, since "at or past" means nothing for a sequence that wraps.
- **An undo of an insert is refused when an inserted row changed since**, as for an update (promise 6). D7 said the preview shows the rows as they are now; it does, and they must be the rows the insert wrote.
- **The rows of an insert stay in the order given**, not in primary-key order, so that a later row may point at an earlier one.
- **The A4 and A6 checks of an insert are made again at apply**: a key whose other end left the agent's reach since the review (row security switched on) makes the change stale when the row holds a value there.

### 23.13 Known limits

- Previewing an insert takes numbers from the table's own sequence, and Postgres does not give them back. `maxSequenceValuesPerHour` bounds how many.
- A time default holds the time of the preview, not of the approval. The page says so on each such cell. To revisit.
- A chosen table that is not supported cannot be locked by the writer, so row security switched on for it between the check and the write, or an index added to it, is not kept out (23.1, 22.11).
- A delete is refused for a table referenced with an action on delete, or by a table out of reach; an insert is refused when a key out of reach holds a generated or identity column. Cascading deletes are not in this release.
- Mixed actions in one change, upserts and truncate are not in this release.
- The new code of this release has had no outside review or audit yet.

### 23.14 What was done

`catalog.rs`: each column's effective default, the sequences it depends on and the functions it calls (one query); triggers per event; the other end's row security and the action on delete of every key, not validated ones and partitions' copies included; support per action, with the columns an insert must leave null; what init granted (`not_granted`, `action_state`). `defaults.rs` (new): reads Postgres's stored expression trees and judges each column for an insert. `privileges.rs`: the check expects the actions and sequences the configuration records. `init.rs` and `cli.rs`: `--actions`, the report per action, the grants, the recorded configuration. `preview.rs`: input of three shapes, one action per change, and a body per action between the shared locks and checks before and the shape checks after. `apply.rs`: the same, with a writer per action. `rows.rs`: insert, delete with every column returned, and where a sequence stands. `model.rs`, `view.rs`, `page.rs`: the action, rows with no before or no after, how the database filled each cell of a new row, the action in words, the button. `service.rs`: undo per action, the hourly count of sequence numbers. `mcp.rs`: the tool descriptions and the input schema. `config.rs`: `maxSequenceValuesPerHour`. The version is 0.3.0.

**Tests.** The A6 test (`row-security-peer.test.ts`) was written first and run against the 0.2.0 build, where three of its five tests failed and its two controls passed (23.1); it passes now. The other new tests were written with the code. New conformance files: `row-security-peer.test.ts` (A6 for each action, and after the review), `inserts.test.ts` (D3, D5, A3 to A5, A8, A9, the page, char(n) padding and array round trips of the after image, one action per change), `deletes.test.ts` (D6, A5 to A7: keys out of reach, cascades, row security, not validated and partition keys, a parent and child together, deferred keys), `actions.test.ts` (D2: triggers per event, the report, the grants, `--actions`, a grant not recorded, a configuration of release 0.2, a trigger added after the review), `defaults.test.ts` (A1 to A4, A8: domain defaults, server state, the listed functions and keywords, shared, cycling and small sequences, generated and identity columns in a key, the hourly limit, virtual generated columns on Postgres 18), `undo-actions.test.ts` (D7, with a sequence moved back), `old-record.test.ts` (a pending 0.2.0 record, rewritten in that form, and, with `CHOPMARK_TEST_EARLIER_COMMAND`, made by the 0.2.0 build itself; run so here, both pass). Unit tests for the tree reader and the judgement of defaults, support per action, what was granted, the hourly window, the parsing of three shapes, the check of deleted rows, cell kinds, the digest with and without an action, and the page.

Old expectations changed, because the design changes them: `built-in-rule.test.ts` (a fully supported table is reported `supported (update, insert, delete)`, two places, four tests); `init.test.ts` (the grant is `GRANT SELECT, UPDATE, INSERT, DELETE`); `roles.test.ts` (the writer may now insert into and delete from a chosen table that supports it: those two denials moved to the table not chosen, and a new test shows both allowed on a supported table and refused on one that is not); the unit test of init's closing lines (a table with a trigger on update now supports inserts and deletes, so it moves to the new list of tables that support only some changes).

Unit tests: 120 before, 140 after, all passing. Conformance: 339 before; 390 after, 388 passing and 2 skipped (virtual generated columns need Postgres 18; the run against a 0.2.0 build needs `CHOPMARK_TEST_EARLIER_COMMAND`), none failing.

### 23.15 After two outside reviews of the code

Two automated outside reviewers (programs, not people) read the code of 23.1 to 23.14 cold. Twelve items were decided from what they found; one proposal was not taken. For R1 to R5 the conformance test was written first and run against the build they read, where it failed; that output is kept beside the build notes. Where this section says something other than 23.5, 23.6 or 23.12, this section holds.

- **R1 (high, claim 7). A default could reach code that is not built in through a type.** "Built in and immutable throughout" checked the functions a default names, not the types it works on. A built-in function over a value of another type looks up that type's own operations: `range_eq` compares a range's bounds with its subtype's operator class, and that class's comparison can be a user's. The test makes a range type whose subtype class compares with a user function that advances a sequence, and a boolean column with `DEFAULT ('[1,2)'::user_range = '[1,3)'::user_range)`. Before: an insert that left the column out was previewed, and the user function ran in the preview. Now every type the default's stored tree names (a constant's, a function's or operator's result, an array's or its element's, and any other field that holds a type) must be built in (OID below 16384) and not a pseudo-type or `record`, unless it is one of the column's own types: its type, a domain's base or an array's element, which the table's search for code (CODE_QUERY) has judged already, so an enum or a domain column keeps its constant default. Otherwise the agent must give the column (`its default holds a value of the type <t>, which is not built into Postgres; a function over it can run that type's own code`). Chosen over starting CODE_QUERY from each default: the type rule is decided from the tree alone, refuses every type not built in rather than following one, and so cannot miss a dispatch the search does not model.
- **R2 (claim 5). An undo read where a sequence used outside the chosen tables stands.** A sequence that failed the rule of 23.6 (shared with another default, or not the column's own) was still read for an undo of a delete, and init granted SELECT on it, so the undo's success told the agent where it stood. Now the position is read only for a sequence that passes the same rule as a preview; otherwise the undo is refused (`cannot be given back: <why>`), init grants nothing on it, and the privilege check expects nothing. Before: SELECT was granted on a shared sequence, and the undo succeeded once another session moved it past the value.
- **R3. A sequence with CACHE.** `pg_sequence_last_value` counts the numbers another session holds in its cache and has not handed out. A number Chopmark did not draw itself (an undo of a delete gives one back, in its preview and at apply) is now given only to a sequence that caches 1; otherwise refused, saying why. An insert's own number, drawn by its preview on a connection that then closes, is not affected. Before: with another session holding 2 to 10 in its cache, the undo of a row that held 5 was accepted. Not covered, and stated: a `setval` by another session at the same moment as the check. Chopmark promises the exact reviewed row or a refusal; it does not promise that no later number collides.
- **R4. An undo of a delete could not bring back a parent whose key sorts after its child.** The delete removed both in one statement, but the undo inserted row by row in primary-key order, and the child's key check failed. Now the preview of an undo of a delete inserts all its rows in one multi-row INSERT, and so does the apply of every insert (every column that is not generated is given for every row, so the rows are uniform), with the returned keys matched as a set, exactly one row per reviewed key. Past Postgres's limit of 65535 parameters in one statement, both fall back to row by row in order. The preview of an agent's insert stays row by row, in the order given. Before: the undo was refused with a foreign-key violation.
- **R5. An undo of a delete with a generated column in the primary key.** The preview rebuilt the key from the columns given, where a generated key column is absent, and looked for the key `''`. Now the deleted rows' keys are passed to the preview and used for the check that the rows are not back and for matching what the insert returns. Before: `invalid input syntax for type integer: ""`.
- **R6. What an update trigger's condition calls stopped inserts and deletes.** It now counts only for the events the trigger fires on. The search and the stored shape are as strict as before.
- **R7. describe.** A column's `insert` note is given only when inserts are possible (it was given when they were supported but not granted). A column fed by a sequence in a key whose other end the agent cannot read can be neither given null nor left out, so such a table cannot take inserts, as one with a generated or identity column there cannot (A4); the note for such a column says so, where it said to give it as null.
- **R8.** The rows a delete returns in its preview are held to the image limit, as at apply. The hourly count of sequence numbers cannot overflow: a sum past the largest number counts as past the limit (a checked sum, stricter than the saturating one proposed).
- **R9. Common time defaults.** A cast to a date or time type around a listed time function or keyword now runs: up to three nested function calls written as casts (explicit or implicit), each built in, in `pg_catalog`, not volatile, returning one of the five date and time types, with the inner expression as its first argument and only built-in constants after it (a precision). So `timestamp DEFAULT now()`, `timestamp DEFAULT CURRENT_TIMESTAMP`, `date DEFAULT now()`, `timestamptz(0) DEFAULT now()` and `timestamp(3) DEFAULT now()` run; a cast to text, or a function written as a call around `now()`, does not. The uuid functions run only alone. Chopmark fixes the session's time zone, and apply stores the reviewed text, so such a cast cannot change what is stored. This replaces the second bullet of 23.12.
- **R10. A delete says before approval when Chopmark could not undo it.** From the same static rules the undo's insert would meet (inserts possible on the table; a value in a column that must be null in an inserted row; a number from a sequence an undo may not give back, or whose sequence the writer was not granted), the propose message, the change view (`undo_note`) and the review page say `Chopmark will not be able to undo this delete: <why>.` The delete is not refused. Where a sequence stands is not judged: it can move on before an undo.
- **R11.** An identity column added after init (or any column whose sequence init did not grant) refuses the insert's preview, and makes its apply stale, with a sentence that says to run `chopmark init --replace`, where apply failed with a bare permission error.
- **R12.** This section; NOTES.md, INTERFACE.md and the README where R3, R9 and R10 change what a person or agent sees; two limits stated plainly: the catalogs cannot prove that nothing else draws numbers from a table's own sequence (a direct call, or a default that names the sequence as text), so a preview's numbers can show that activity; and a chosen table the writer cannot lock is still not kept from a change between the check and the write (22.11, 23.13). The planned fix for the next release: the writer gets SELECT on every chosen table and locks key partners in ACCESS SHARE mode.

Not taken: refusing every preview that takes a sequence number until exclusive use of the sequence can be proven. It is stated as a limit (R12) instead. An automated reviewer's finding that a key partner the writer could not lock is left unlocked is the limit of 22.11 and 23.13, with the fix planned above.

Tests: `code-review.test.ts` (R1 to R7, R9 to R11; R8's delete budget cannot be reached from outside, since the preview's REPEATABLE READ snapshot cannot return rows larger than it read). Changed expectations, both of this release: `defaults.test.ts` (`timestamp DEFAULT now()` now runs, R9) and the unit test of a sequence not owned by its column (no longer read for an undo, R2). Unit tests: 140 before, 145 after, all passing. Conformance: 390 before (388 passing, 2 skipped); 403 after, 401 passing and the same 2 skipped, none failing.

### 23.16 After two hands-on tests

Two automated testers (programs, not people) ran the built program of 23.15: one as a hostile agent, with scripts against throwaway clusters, and one as a first-time user setting it up. Eight items were decided from what they found (S1 to S8). For S1, S2, S3 and S5 the conformance test was written first and run against the build they tested, where all four failed; that output is kept beside the build notes. Where this section says something other than an earlier one, this section holds.

- **S1 (high, claim 7). Extended statistics run code when a query is planned. A second finding against release 0.2.0, for updates.** Whenever Postgres plans a query on a table it loads the table's extended statistics and folds the constant parts of their expressions (`get_relation_statistics` in `plancat.c`). So an IMMUTABLE user function in `CREATE STATISTICS s ON (a + f()), b FROM t` runs in every statement of a preview or an apply that plans a query on `t`, and in the key's check of every table whose foreign key points at `t` or from it. Release 0.2 counted statistics as "collected by ANALYZE only". The test makes such a function advance a sequence. Before, on the 0.2.0 build: an update's preview ran it three times and the change became pending; a statistics object added after the review did not stop the apply. On the build of 23.15 the same, for every action, and through a key's check. Now the search for code (CODE_QUERY) starts from every statistics object of the table (`statistics <name>`) and of every table at the other end of a key (`foreign key <k> (statistics <name> of <table>)`), reaching a partition through the copy of the key Postgres records for it, and judges its expressions (`stxexprs`, and `pg_depend` for objects that are not pinned) by the built-in rule, as an index expression; one that is not built in makes the table unsupported for every action. The table's statistics objects (name and `pg_get_statisticsobjdef`) are part of the stored shape (`statistics`) in every new record, so one added, removed or changed after the review makes the change stale. A record made before has no such field: it is not added, the record's digest stays as it was, and the shape is not compared on it; at apply the support check still refuses such a record when a statistics expression is not built in, before anything plans a query on the table. The marker tables must have no statistics objects (init makes none). Looked at, for what else the planner loads or calls when it plans a query on a relation (`get_relation_info` and what it calls), and whether the audit covers it:
  - indexes (expressions and predicates, folded; operator classes; the access method's cost estimate through its handler): covered, on the table and on the tables at the other end of its keys, since release 0.1;
  - extended statistics (`get_relation_statistics`): covered now;
  - CHECK constraints (`get_relation_constraints`, under `constraint_exclusion`): the table's are judged anyway; another table's are not loaded, since `constraint_exclusion` is now fixed off (S2);
  - a partitioned table at the other end of a key (`set_relation_partition_info`): its partition key's expressions and the support functions and operators of its operator classes are judged now; partition bounds are stored constants, not code; each partition's indexes and statistics are reached through the key's copies;
  - the size estimate (`estimate_rel_size`, through the table access method): covered by the access method's handler, table and key partners;
  - foreign tables (`GetFdwRoutineForRelation`): not reachable; a foreign table cannot be changed and cannot be at either end of a foreign key;
  - an operator's selectivity estimators (`oprrest`, `oprjoin`), called when a clause that uses it is planned: covered now for every operator the search reaches (a key's operators, an operator class's);
  - `get_relation_info_hook` and the other planner hooks: code of server modules, not covered (interface section 7, server modules).
- **S2 (medium, claim 7). `constraint_exclusion = on`.** With it on (for example `ALTER DATABASE app SET constraint_exclusion = on`), planning any query on a table loads the table's CHECK constraints and folds their constant parts, so a key's check on another table ran that table's CHECK, which can call a user function. Before: an insert into a table whose key points at `checked`, with `CHECK (id > 0 OR public.bump() = 1)`, ran `public.bump()` in the key's check. Now `constraint_exclusion` is one of the fixed settings (interface section 6): `off`, set on every connection and with `SET LOCAL` in every transaction, and checked with the others, in previews, applies, recovery, reads and describe. Other settings looked at for whether they change what the planner evaluates: `enable_partition_pruning` (pruning compares with the partition key's support functions, judged above), `plan_cache_mode` (when a key's check folds its parameters, not what), `jit` (compiles the same expressions), the `enable_*`, cost and collapse settings (choose among plans, run nothing), `default_statistics_target` (ANALYZE only). None runs code that the audit does not judge, so none was added.
- **S3 (medium, claims 6 and 7). A domain's default changed while an insert's preview ran.** `ALTER DOMAIN ... SET DEFAULT` takes no lock on the tables that use the domain, and Postgres builds each INSERT's defaults from the catalogs as they are then. The test holds a row lock that the preview's first insert waits on (its key's check), changes the domain's default to a user function, and lets the preview go on. Before: the second row's default came from the new function, and the preview recorded it as the column's default. Now the fresh read of the table after the preview compares every column's effective default (its source, its stored tree, whether it is kept as text only, its sequences, identity), the column's and its domain's, with the one judged before the first insert; any difference refuses: `The table's defaults changed while the preview ran: column "<c>" takes another default now than the one Chopmark judged. Nothing was proposed; try again.` The new default ran once in the preview: that is the limit of S4. Where else an insert relies on a judged default: nowhere at apply, which gives every column that is not generated the reviewed text (identity with `OVERRIDING SYSTEM VALUE`), so no default runs there; an undo goes through the preview; a column added between the review and the apply is a shape difference.
- **S4 (claim 7). Schema changes Postgres does not hold back for a running write.** A domain's constraint or default (`ALTER DOMAIN`), `CREATE INDEX CONCURRENTLY` and `CREATE STATISTICS` do not wait for the ROW EXCLUSIVE lock a preview or an apply holds. Made at that moment, the new code can run once before the second read of the shape notices it; the transaction is then rolled back. The lock mode is not changed in this release. The claim now reads: Chopmark commits a change only when no code outside built-in Postgres ran because of it, and refuses a table where such code exists; if the database's owner changes the schema at the same moment with a statement Postgres does not hold back for a running write, the new code can run once before Chopmark notices, and that transaction is rolled back (README, interface section 7, the start of this section 23, NOTES.md). Tests: a domain constraint `NOT VALID` added while an insert's preview waits on a row lock (refused: `code that runs when a row is written was added: column code (domain public.code_t, check constraint code_audit) runs public.audit_ok(text)`), and while an update's apply waits (stale, the row as it was); `CREATE INDEX CONCURRENTLY` kept after its first step by a session holding the table, while an insert's preview waits (refused, naming the index). The waits are found in `pg_stat_activity`, not timed, and the tests passed on every run. A candidate for a later release: lock the table in SHARE UPDATE EXCLUSIVE mode where the writer's privileges allow it, which `CREATE INDEX CONCURRENTLY` and `CREATE STATISTICS` wait for; it does not hold back `ALTER DOMAIN`, and it waits for a running VACUUM or ANALYZE.
- **S5 (low, claim 1). Names that print the same.** `describe` listed `"a.b".c` and `a."b.c"` both as `a.b.c`, the page and its title showed the same text for both, and `public.accounts` and `public."accounts "` looked the same, as did a column `role` and one named `role` followed by U+200B. Now every schema, table and column name shown to a person or the agent is shown as it is when it is a plain lower-case identifier, and otherwise in double quotes with inner quotes doubled, as Postgres would need it (`sql.rs`, `shown_name`): in describe (with `unseen`, the characters of a name that do not show, white space at either end included), in propose's and status's answers, in messages that name a table, on the page (flagged as a value is, with `data-col` keeping the exact name) and in the list of changes. `propose` takes a table and a column as `describe` shows them, or by the exact name (a column whose exact name is another's shown name is refused), and the record holds the exact names. Test: the automated tester's four tables, recorded in the configuration as init records a choice by number, each proposed by the name describe shows, reaching its own rows. Not changed: refusal sentences that quote a column in double quotes show it as it is, without the flag (NOTES.md).
- **S6. White space at the ends.** When a cell's before and after differ only in white space at their start or end, the page says so on the cell (`data-space="edge"`). No Unicode normalisation is involved. NOTES.md: texts that differ only in look-alike or differently composed characters are not flagged.
- **S7. Time defaults without a zone.** Chopmark's sessions use UTC, so a `date`, `time` or `timestamp` filled by a time default holds the date or time in UTC. describe's insert note, the propose answer (message and cell note) and the page now say so for every such cell. When an ordinary session of the database starts in another time zone, they add a warning that the application's own rows may hold local time there and that the agent can give the column a value; the insert stays allowed. That zone is `pg_settings.reset_val` of `TimeZone` on Chopmark's own connection, the value the session started with before Chopmark set UTC: the server's setting or the database's (`ALTER DATABASE ... SET TimeZone`), not another role's or a client's. It counts as UTC when Postgres gives the same local time as UTC at every week of 2025 and 2026 (so `Etc/UTC` and `GMT` count, `Europe/London` does not). The record holds the columns and the zone (`utcTimes`), in the digest. Tests: a database in Asia/Kolkata and one in UTC.
- **S8. Messages.** init checks that both roles log in before it says it is done, and when one cannot, says what is in place, what to change in `pg_hba.conf` (lines to add) and the exact command to run next (with `--replace` only when this run had it, never the connection string); the doubled full stop is gone. The README says that the roles must log in with scram-sha-256 before init, how a person approves, and that in describe `supported` is about updates while `actions` is the full answer. An undo of an insert whose rows are gone says so (`... is no longer in <table>; it was deleted since, perhaps by an undo already.`). The page's undo note is one short sentence naming the column, the table and why (the record's `undoSummary`); the agent and the change view keep the full one. An undo's heading says what it undoes and on which table (`Undo of change 1a2b3c4d: deletes the rows it inserted into public.orders`). The facts block of an insert counts `Filled by the database with a value`, leaving out cells left null; `counts.changed_by_database` counts the same. The reasons an action is not possible name that action's own verb (`what it does when a row is inserted`), and a change found after the preview reads `code that runs when a row is written was added` for every action. A field Chopmark does not know inside an operation (`"comment"`) is refused, naming it. NOTES.md: the agent can read the catalogs (the names and columns of every table, approximate row counts and sizes, definitions of views and functions; not rows); on Postgres 17 and later an event trigger on login runs on every connection, Chopmark's included (not tested); a column named twice in one operation's JSON: the last one counts, the same in the record, the page and the apply.

Tests: `hands-on.test.ts` (S1 to S8: the four written first, the rest with the code), `old-record.test.ts` (a record in release 0.2 form now also has no statistics in its shape; a statistics object with a user function made after a release 0.2 review stops the apply by the support check, and the function does not run). The S1 tests were also run against the 0.2.0 build, where they fail as described. Old expectations changed: `init-replace-order.test.ts` (the login failure now reads `The role <role> cannot log in: ...`, not `... was created but cannot log in`, and the test now also checks what follows it), `code-review.test.ts` (R10: the page shows the short sentence), `old-record.test.ts` (the earlier build's test revokes inserts and deletes on the new table too), and the unit tests of `shape_difference` (`when a row is written`). Unit tests: 145 before, 147 after, all passing. Conformance: 403 before (401 passing, 2 skipped); 421 after, 419 passing and the same 2 skipped, none failing; with `CHOPMARK_TEST_EARLIER_COMMAND` naming the 0.2.0 build, the three tests of `old-record.test.ts` pass.

### 23.17 After an automated outside review of both fix rounds

An automated outside reviewer (a program, not a person) read the source of 23.15 and 23.16 and traced nine gaps without running anything (T1 to T9). Each was confirmed by a test before it was fixed: for T1, T2, T5, T6 and T9 the test was run against the build of 23.16, where it failed; for T4, T7 and T8 against this build with that one fix taken out. T3 could not be shown by a test (below). Both outputs are kept beside the build notes.

- **T1 (claim 7). R1's exemption for the column's own type.** A default computed over such a type, as `array_remove('{a,b}'::mood[], 'a'::mood)` on an enum array column, passed R1, and the array function compares elements with the equality Postgres's type cache finds in the type's default operator class, which a superuser can make for one enum with a user function. Before: the preview ran that function. Now a default whose tree, once relabelling and the coercion to the column's own domain are unwrapped, names a type that is not built in runs only if it is a single constant (`its default computes a value of the type <t>, which is not built into Postgres; only a constant of such a type runs in a preview ...`). The search for code (CODE_QUERY) also judges the default operator classes of every type that is not built in (a built-in type's are built in, and there can be only one per access method), which closes the same path for an index expression, a CHECK constraint and Chopmark's own ORDER BY on such a key.
- **T2 (claim 7). Partition keys.** The partition expressions of a partitioned table at the other end of a key were scanned for function ids only, so a built-in function over a range type whose comparison is a user function was not judged; Postgres folds partition expressions when it loads the key, which planning the key's check does. Before: deleting from the referenced table ran the user function. Now every type a partner's partition key names, in its expressions and its key columns, must be built in; otherwise the table is not supported, for every action. Checked in the same pass: index expressions and predicates, and statistics expressions, of the table and of partners, were judged for the types and operators `pg_depend` records (a constant's type, a relabel's result, an operator, a function that is not built in) and for the functions in their trees, but not for a type that appears only as a column's type inside the expression or as a built-in function's result. Now every type that is not built in which any stored expression names is judged as a column's type is.
- **T3. Reading statistics.** The shape read `pg_get_statisticsobjdef`, which deparses constants with their types' output functions, before support was settled. Now it stores the raw catalog fields (schema, name, `stxkeys`, `stxkind`, `stxexprs` as stored text). Not shown by a test: a type whose output function is not built in needs a function in C, which the suite does not build. The same pattern remains, and is not changed, in `pg_get_triggerdef` for the shape's triggers (a WHEN condition's constants), `pg_get_functiondef` for the digests of the functions the search finds (their argument defaults) and `format_type` (a type's typmod output function): each is part of the stored shape or digest that release 0.2 records verify against, so changing it would make every such pending record stale. The marker check deparses its own tables' defaults, constraints and indexes.
- **T4. Marker tables.** Apply read `chopmark.installation` and `chopmark.applied` before it checked them. Before: statistics with a user function on either ran in those reads, then apply refused. Now apply, after refusing a standby, locks both and checks them from the catalogs before either is read; when they are not as init made them it ends not applied, or unknown when an earlier attempt of the change went as far as COMMIT. Recovery locks and checks both the same way, and a preview checks them before it reads `chopmark.installation`.
- **T5. Table names.** `resolve_table` took a shown name before a joined exact name, so `public."A"`, the shown name of the table `A` and the exact name of the table `"A"`, picked the first. Now every reading is collected and a text that finds two tables is refused, naming both as describe shows them.
- **T6. Undo.** An undo's operations, built from the record's exact column names, went through the agent's name resolution again; with columns `A` and `"A"` an applied update or delete could not be undone. Now operations Chopmark builds carry exact names and skip it.
- **T7. Spaces in names.** Every schema, table and column name on the page is in one element that keeps its spaces (`white-space: pre-wrap`), as values are; the undo note too. Before: `"a b"` and `"a  b"` looked the same.
- **T8. Statistics compared by name alone.** Two statistics objects of one name in two schemas hid the removal of one. Now they are compared by schema and name both ways, and whole.
- **T9 (claim 6). A default changed and changed back while an insert's preview ran.** The first test changed the default back with another statement, so the stored tree differed (the literal's position) and S3 caught it; restored with the same statement, the tree is the same text, and the preview recorded the other default's value as the column's default. Now the row versions (`xmin`) of the `pg_attribute` and `pg_attrdef` rows and of every domain in the column's type chain are read with the judgement and again in the fresh read; any difference refuses with the sentence of S3.

Old expectations changed: page tests that read a name (`deletes.test.ts`, `inserts.test.ts`, `undo-actions.test.ts`, `old-record.test.ts`, `hands-on.test.ts` and three unit tests of `page.rs`: the name is now in `<span class="name">`), the unit test of R1 in `defaults.rs` (a computed default over the column's own enum is now refused, T1), and the S1 marker test in `hands-on.test.ts`, which now also checks that the function did not run. Unit tests: 147 before, 148 after. Conformance with the 0.2.0 build named: 421 before (420 passing, 1 skipped); 430 after, 429 passing and the same 1 skipped, none failing.

### 23.18 Forms could not be posted from a Chromium browser (2026-12-16)

Every response carried `Referrer-Policy: no-referrer`, and every page `<meta name="referrer" content="no-referrer">`. Under that policy, a browser that follows the Fetch standard sends `Origin: null` on a form post. That is the standard's rule for the `Origin` header of a request that is not GET or HEAD; it is not a browser bug. Chopmark rightly refuses `Origin: null` with `403` (interface section 2). So no Chromium browser could unlock the review page, approve or reject. Release 0.2.0 has the same fault: its header, its pages and its Origin rule are the same.

The tests missed it because they do not run a browser. Their helper (`Browser.post` in `conformance/test/helpers/chopmark.ts`) sends the page's real Origin itself.

The change: the policy is `strict-origin`, in the header and in the meta element. Under it, a same-origin form post carries the page's real Origin. A referrer never holds more than the origin (scheme, host and port), so the private path segment of an unlocked session is never sent in any header, to this server or to any other. Nothing else about the Origin rule changes: a missing, foreign or `null` Origin is still refused. This replaces "no referrer is sent" in 15.1, finding 6. The three sample pages in `docs/` were made again with `tools/review-page-snapshots.ts`.

Tests, written first and run against the build of 23.17, where the two about the policy failed: in `review-gate.test.ts`, every kind of response (the passphrase page, an unlocked page, the change view, a redirect, a plain-text refusal, a 404 in HTML and in plain text, a 405, a wrong Host or Origin, the MCP endpoint without a token, and its answer) carries `Referrer-Policy: strict-origin`, and every HTML page holds one meta referrer, `strict-origin`. A form post with `Origin: null` and everything else right is refused on unlock, approve and reject, and the same form with the page's Origin succeeds; this one passed before too, since the rule did not change. A unit test in `web.rs` checks the header and the meta element. Old expectation changed: the finding 6 test in `review-gate.test.ts` read `no-referrer`.

Not proven by the suite: what a real browser sends. The suite sets its own headers, so it shows only that the server sends `strict-origin` and still refuses `Origin: null`. A real browser's behaviour was checked separately, outside the suite, in a Chromium engine.

Unit tests: 148 before, 149 after. Conformance with the 0.2.0 build named: 430 before (429 passing, 1 skipped); 432 after, 431 passing and the same 1 skipped, none failing.
