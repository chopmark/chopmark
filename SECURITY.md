# Security

## Reporting a vulnerability

Report it privately through this repository's private vulnerability reporting: open the Security tab, then choose "Report a vulnerability". Or go straight to <https://github.com/chopmark/chopmark/security/advisories/new>.

Please do not open a public issue or discussion for a vulnerability.

Chopmark has one maintainer. They will acknowledge your report as soon as they can. There is no promised number of days.

Please include the version (`chopmark version`), the database and its version (Postgres or MySQL), what you did and what you saw. Steps that reproduce it help most.

## How disclosure works

Disclosure is coordinated. The report stays private while it is looked at and fixed. When a fix is released, the maintainer publishes an advisory on this repository and says so in [CHANGELOG.md](CHANGELOG.md). Please keep the details private until then.

## Supported versions

Only the latest release is supported. Version 0.2.0 is deprecated. It has two security problems that are fixed in 0.3.0, each with its own advisory on this repository. If you run 0.2.0, upgrade.

## In scope

A flaw in Chopmark that does one of these:

- lets an agent write to the database without a person's approval on the review page;
- lets a change be applied that differs from what the person reviewed, or onto rows that changed since the review, or more than once;
- lets an agent learn about rows it was not given;
- lets code that is not built into Postgres run because of a change Chopmark applies or previews, on a table Chopmark accepted;
- exposes the passphrase, the agent token or a database password;
- lets a web page or another local site approve a change.

## Out of scope

- Limits that the documentation already states as limits. They are listed in the README under ["What this stops and what it does not"](README.md#what-this-stops-and-what-it-does-not) and in [docs/NOTES.md](docs/NOTES.md). If you find that a stated limit is worse than stated, that is in scope.
- A hostile agent or program that runs as you, in the quick local setup. The README says that setup protects against mistakes, not against a hostile agent.
- A table Chopmark refuses to change. The reasons are listed in [docs/INTERFACE.md](docs/INTERFACE.md#7-refusals). A table that is refused is working as designed. If you want it supported, open an issue.
- A database owner or administrator who changes Chopmark's roles or grants. Chopmark refuses to run when its roles can reach more than they should.

## Threat model in brief

The full account is in the README and the linked documents. These are the main points.

**What the agent can reach.** The agent connects over MCP with a bearer token and has five tools: `describe`, `read`, `propose`, `status` and `propose_undo`. There is no tool that writes to your tables. Chopmark gives its database role no right to change a table, and of your tables it can read only the ones you chose and any that are granted to everyone. Chopmark rolls every read back, but a rollback does not take back everything a statement did. On Postgres, everyone may by default call the function `pg_logical_emit_message`, which sends a message to the programs that read the database's change stream (logical replication, change data capture), and the message stays sent. A read could also end another session of its own role, it can use up a transaction id, and its text can be written to the server's log. `read` refuses a statement that names the message function or the functions that end a session or cancel its statement, which is a first check, not a complete one; `init`, `serve` and `describe` say when the right to send a message is there, with the `REVOKE` that takes it away. A `REVOKE` takes back only the grants of one role, so for a grant that another role than the function's owner made, what they print runs it as the role that gave it. Where the role that gave the right is a superuser now, that would do nothing, and what they print runs the `REVOKE` as a new role that is a member of it, and drops that role again. Before an upgrade to Postgres 17 or later, grant the right back to everyone and take away every separate grant of the function, and after it run what Chopmark prints again, or the upgrade fails. The full list, with the lock a read holds while it runs and what an extension everyone may use can do, is in [docs/NOTES.md](docs/NOTES.md). It can also read Postgres's catalogs, as every role can: table and column names, approximate row counts and sizes, and the definitions of views and functions. It cannot approve a change, because it is not given the passphrase. See [the README](README.md#how-it-works) and [docs/INTERFACE.md](docs/INTERFACE.md).

**What a review does not show.** The review shows every cell, before and after, as Postgres's own text. It cannot show what code inside the database does, because the preview runs and is rolled back, and only the proposed rows are read back. So Chopmark refuses a table where code that is not built into Postgres would run when a row changes. A schema change that Postgres does not hold back for a running write, made at the same moment as a preview or an apply, can run new code once before Chopmark notices. That transaction is rolled back, but what the code did outside it stays. See [docs/INTERFACE.md](docs/INTERFACE.md#7-refusals) and the known limits in the README.

**Limits on a shared machine.** The quick local setup does not defend against a process running as you. On a machine where other people have accounts, another user who takes Postgres's port while Postgres is not running can pass Chopmark's login through to it. Use a Unix socket, or `sslmode=verify-full` with a root certificate. The same holds for a MySQL socket in a folder other people can write to, such as `/tmp`, while MySQL is stopped: when `init` says that another user serves the socket, answer yes only if MySQL runs as that user, or put `socket-peer-uid` with MySQL's user id in the address. Anyone who can reach the review page's port can use up the passphrase attempts, but they cannot approve. A real boundary needs the separate setup: Chopmark under another operating-system user or on another machine, holding the only copy of the connection string. Passphrase approval is the weaker mode, because anyone who knows the passphrase can approve, including a script. Passkey approval is not built. See [docs/NOTES.md](docs/NOTES.md).

## What has been checked

The code has had a structured automated security audit. It read the source and did not run it. The inserts and deletes of 0.3.0 were written after that audit: two automated reviewers read their design and then their code, automated testers ran it, and an automated review read both rounds of fixes. For 0.4.0, [CHANGELOG.md](CHANGELOG.md) lists the security fixes since 0.3.0. MySQL support, a preview in 0.4.0, has been through automated audits (M2, M4 to M8, and M7 of the seal), and the changelog lists what they found. For 0.4.1, [CHANGELOG.md](CHANGELOG.md) lists the security fixes since 0.4.0. No person has reviewed the code for security, and the cold review of the write path has not happened yet. Chopmark is not yet reviewed for production use.
