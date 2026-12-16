# Changelog

Each release is one version, the one in `Cargo.toml`. Security fixes are named as such, under their own heading.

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
