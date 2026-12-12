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
