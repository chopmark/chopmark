# Changelog

Each release is one version, the one in `Cargo.toml`. Security fixes are named as such, under their own heading.

## Unreleased

### Security fixes

- **Another program on Chopmark's port could leave its own script in the browser, and it would run in the real review pages.** While Chopmark was stopped, a program that took its port could answer the script's address; the browser kept that answer and ran it inside later real pages, where it could read the passphrase as it was typed. The script element now carries an `integrity` attribute with the hash of the real file, so the browser runs no other file there. The real Unlock page also tells the browser to drop what it kept for this address (`Clear-Site-Data: "cache"`).
- **An open review tab could follow another program on Chopmark's port.** The page's background checks moved the whole tab to whatever answered when the database looked unreachable. Background checks now never move the tab, and take in an answer only when it carries the page's own anti-forgery token.
- **The page could show one change while its Approve form was for another.** A late answer could put one change's page under another's address, and a bar swapped in afterwards then belonged to a different change than the one shown; the passphrase approved the change that was not on screen. The script now swaps a bar only into the pane of the same change, checks after every swap that the bar and its forms name the change shown, and stops any form that does not before it is sent. Each answer is used only if nothing has changed since it was asked for, and a newer click cancels an older one.
- **Copy could put hidden characters into the message you paste into your agent.** A row's key that held characters that do not show reached the clipboard as they were. The message now writes each such character as a token, as the page shows it. The command the Setup pages give leaves out a table whose name holds such characters, and init then asks for the tables.
- **An update that changed a row's primary key did not show the new key.** It is now shown before and after, like any changed cell.
- Every answer the review app gives now carries `Cross-Origin-Resource-Policy: same-origin`, and a request with two `Host` headers is refused.
- **A name from the database could write to your terminal.** Up to 0.3.0, `init` and `serve` printed names and server messages from the database as they were. A table named with control characters could move the cursor, clear the screen, or print a line that looked like one of Chopmark's own, such as `Review page: ...`. The README of 0.3.0 listed this as a known limit. Now each control character, and each character that reorders text, is shown as a token such as `<U+001B>`, in everything `init` and `serve` print. In the SQL init shows and runs, such a name is written as `U&"..."`, which Postgres reads as the same name.

### Added

- The review page is now an app in three panes: a sidebar, a list, and the change beside it, with the decision in a bar under it. The Inbox lists what waits for you and, first, what needs a look. History lists every decision, with filters for applied, rejected and not applied.
- Each change shows its status, Chopmark's own summary of what changes, the agent's reason, four facts, every flagged value with a link to its cell, and the rows in one table: what is removed in red, what is added in green, and the cells the change leaves in grey. "Changed columns only" hides the grey ones. On a phone each row is a card.
- Approve asks for the passphrase in the bar and writes in one transaction. Reject opens a message box for the agent, and asks for the passphrase too. A wrong passphrase says how many tries are left.
- An applied change shows a receipt with a stamp, the transaction, the commit time and the fingerprint, and how to ask the agent for an undo.
- When a change goes stale, its page names the rows that changed since you reviewed them, marks each moved cell with its value now and when proposed, and gives a message to paste into the agent's chat.
- A small script, served by the app itself, adds moving between changes without loading the page, single-key shortcuts (J, K, A, R, ?) that can be turned off, copy buttons, and moving on to the next change after a decision. Every page works without it.
- Changes that were not applied can be dismissed from the Inbox; History keeps them. A change stopped by locked rows says so, with the lock's real wait and a message for the agent.
- The Inbox updates by itself while it is open, keeps your place, and says when a new change arrives. A change decided elsewhere while you read it says so. A long Inbox is grouped by time.
- When the database does not answer, a bar says so and approving and rejecting wait until it is back. A notice two minutes before the session locks says when.
- A change's facts say about how many rows its table held when it was proposed, as Postgres estimated it; not for an insert, and not when the estimate is smaller than the change. The read gives up after 2 seconds and counts against the agent's limit of database work.
- A Database page lists each table with what the agent may propose (update, insert, delete) and, for what it may not, the reason, as `serve` prints it. It also shows the roles, the round trip to the database and the rules for every change.
- The agent is shown as Connected (heard in the last two minutes), Idle with the time of its last call, or Not connected. Once one has been heard, the Agent page folds the setup steps under "Connect another client"; the steps lead with "Already ran init?", and `init --replace` has its own heading that says what it replaces.
- An Agent page says whether the agent was heard from in the last two minutes, lists its last 50 calls (the tool, the time, what it touched, and whether it was refused; never a value or a reason), and shows how to connect one with this install's own command and address. The agent token is never shown: Chopmark keeps only its hash.
- Changes keep the name the agent's client gives itself, and the pages say "Proposed by agent claude-code" and "Reason from agent claude-code", Chopmark's own word always first, so a client that calls itself "Chopmark" or "You" still reads as the agent. The name is shown escaped, with hidden characters as tokens, at most 40 characters. It decides nothing.
- Before the first change and the first request from an agent, the Inbox shows how to connect one.
- The pages use Commit Mono at weight 500 too; the typeface is embedded, under the SIL Open Font License, like the others.

- A delete Chopmark cannot undo is the first of the flagged values and is said again in the decision bar. When the rows of a change are on several pages, the bar says how many are not on this page. Two long values that are the same for their first 120 characters say where they first differ.
- "Changed columns only" now hides the columns no row changes; it never hides a key, a changed column or a flagged one. It is on at first for a change that shows more than 8 columns.

### Changed

- Names a decision rests on (columns, tables, the database and its address) wrap instead of being cut with an ellipsis. A hidden character in the key of an updated row is flagged.
- A wrong passphrase clears the field; the typed text is never written back into the page.
- The pages' Content-Security-Policy allows one script, the app's own, by its path, and fetches from the app's own address. It still allows no inline script and no inline style.
- What `init` and `serve` print has one layout: headings and white space, prose wrapped at the terminal's width (at most 78 columns), and the same text in a terminal and through a pipe. Bold and the one green are used only in a terminal, without `NO_COLOR` and with a `TERM` that is not `dumb`.
- Every error starts `chopmark:`, says what went wrong in one sentence, then why, then how to fix it. A script that matches the old error text needs to change.
- `init` asks for the passphrase before it shows the SQL and asks "apply". A script that feeds init's answers in order needs to change.
- A file name with control characters is shown the same way as a name from the database, with tokens.
- Run through the npm package, `init` writes the next commands as `npx chopmark serve`.
- The keyboard shortcuts panel opens above the list, inside the window (it opened below it), and on a phone in the middle of the screen; Esc returns you where you were. It lists every key, Home and End included.
- Toasts appear in the list, one Tab after the selected change, and no longer cover the sidebar. They stay while you point at them or move into them.
- On a phone, the Agent page is one column, the first run shows how to connect an agent in the Inbox, and History, Database and Agent have Lock in their header. The "Changed columns only" switch is not shown where cards replace the table.
- The Timeline says one plain sentence per event, such as "You approved. Written in transaction 928"; it no longer shows the record's internal notes.
- After an approval, the move to the next change is announced with the outcome, with how to stay, and its pause is announced once. Moving focus away from the list holds it, so "Move on automatically" can be reached by keyboard in time. A rejection is announced once.
- Words: "the database is unchanged" for a change not written; the receipt's undo line says what to paste into your agent, with a Copy button; a delete says how its rows come back and when they cannot; an insert names the keys it needs unused; Unlock says "Locked." after Lock and what happens after the last wrong try. Copy buttons show that they copied.
- Wide tables keep the key column narrow; long table names wrap after "." and "_"; History shows each applied change's transaction; the empty Inbox shows the stamp and the last applied change.
- On the Database page, a long table name keeps its column at 320 pixels on a wide screen; before, the column still grew with the name.
- When the Database page gives up waiting for the database's catalogs, it now asks Postgres to cancel the read too, as a dropped agent read does.
- The tests of the review app check what they claim: a decision with another version's digest is refused, a form without Origin is refused even with every other right part, and each security fix of this release has a test that fails without it.

## 0.3.0 (16 December 2026)

### Security fixes

Both affect 0.2.0. Each has its own advisory on this repository. Version 0.2.0 is deprecated; if you run it, please upgrade.

- **A foreign key could tell the agent whether a hidden row exists.** Postgres checks a foreign key as the other table's owner and ignores row-level security. In 0.2.0, when a chosen table had row-level security, a key to it or from it could be changed, and whether the key's check passed told the agent about rows it cannot read. Now a chosen table with row-level security counts as a table the agent was not given, for every key, either way.
- **A function in a table's extended statistics could run without being judged.** Postgres evaluates the expressions of `CREATE STATISTICS` objects whenever it plans a query on the table. 0.2.0 did not look at them, so a function there could run when a change was previewed or applied. Now those expressions, partition key expressions and operator estimators are judged like any other code, and a statistics object added after a review makes the change stale.

### Added

- Inserts and deletes. An agent can propose inserts and deletes as well as updates, one kind of change per proposal. A previewed insert is stored exactly as shown. A delete must return exactly the rows you saw. Undo covers all three.
- Support is decided per action. `describe` returns `actions` for each table: for update, insert and delete, whether the agent can propose it, and every reason when it cannot.
- Names that are not plain lower-case identifiers are shown in double quotes, and characters that do not show are flagged, so two names can no longer look the same.
- Time defaults filled in UTC are marked on the page and for the agent.
- Clearer messages from `init` when a role cannot log in.

### Fixed

- The review pages work in Chromium browsers. In 0.2.0 the pages sent a referrer policy under which Chrome and other Chromium browsers post a form with `Origin: null`, which Chopmark refuses. Unlock, approve and reject answered 403 there. The Origin rule is as strict as before.
- `constraint_exclusion` is fixed off in Chopmark's sessions, so the planner does not load another table's CHECK constraints during a key's check.

### Upgrading from 0.2.0

```sh
npx chopmark@0.3.0 version
npx chopmark@0.3.0 init --replace     # needed for inserts and deletes
npx chopmark@0.3.0 serve
```

A configuration written by 0.2.0 still works for updates. Inserts and deletes are refused until you run `init --replace`, which grants the writer role what it needs and makes new role passwords and a new agent token. Change records written by 0.2.0 are read as they are.

### Limits to know

- Previewing an insert takes numbers from the table's sequence, and Postgres does not give them back, so ids can have gaps. The hourly limit (`maxSequenceValuesPerHour`, 5000) counts previewed rows. A sequence with `CACHE` above 1 can use up more numbers than that.
- Not tested on Postgres 17 or 18.
- Not yet reviewed for production use. The code has had a structured automated security audit, which read the source and did not run it. No person has reviewed the code for security.

The full list of limits is in [docs/NOTES.md](docs/NOTES.md).

## 0.2.0 (14 December 2026)

The first release. Updates to existing rows, on plain tables. Deprecated: see the security fixes under 0.3.0.

## Release integrity

Every release lists its files in `SHA256SUMS`, on the GitHub release page. [docs/RELEASING.md](docs/RELEASING.md) says how a release is built and how to check a download, for an archive and for an npm package. Checksums show that a file is the one listed on the release page. They do not show who made the list: signed checksums are not done yet.
