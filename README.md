<div align="center">

<p><img src="docs/assets/banner.webp" width="100%" alt="Chopmark. Your agent proposes. You approve the exact rows."></p>

<p>
<a href="https://github.com/chopmark/chopmark/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/chopmark/chopmark/ci.yml?branch=main&label=tests&style=flat-square&labelColor=18181b" alt="Tests on main"></a>
<a href="https://www.npmjs.com/package/chopmark"><img src="https://img.shields.io/npm/v/chopmark?style=flat-square&labelColor=18181b&label=npm" alt="npm version"></a>
<img src="https://img.shields.io/badge/status-not_yet_reviewed_for_production-8a3f6e?style=flat-square&labelColor=18181b" alt="Status: not yet reviewed for production use">
<img src="https://img.shields.io/badge/licence-Apache--2.0-3f3f46?style=flat-square&labelColor=18181b" alt="Licence: Apache-2.0">
<img src="https://img.shields.io/badge/built_with-Rust-3f3f46?style=flat-square&labelColor=18181b&logo=rust&logoColor=fafafa" alt="Built with Rust">
<img src="https://img.shields.io/badge/Postgres-14+-3f3f46?style=flat-square&labelColor=18181b&logo=postgresql&logoColor=fafafa" alt="Postgres 14 or later">
<img src="https://img.shields.io/badge/speaks-MCP-3f3f46?style=flat-square&labelColor=18181b&logo=modelcontextprotocol&logoColor=fafafa" alt="Speaks MCP">
<img src="https://img.shields.io/badge/telemetry-none-3f3f46?style=flat-square&labelColor=18181b" alt="Telemetry: none">
</p>

<p>
<a href="https://chopmark.dev/docs/"><b>Documentation</b></a> ·
<a href="https://chopmark.dev/docs/quick-start/">Quick start</a> ·
<a href="https://chopmark.dev/blog/">Blog</a> ·
<a href="https://chopmark.dev/security/">What it stops</a> ·
<a href="#install">Install</a> ·
<a href="#connect-an-agent-over-stdio">Connect an agent</a> ·
<a href="#build-and-run-from-source">Build from source</a>
</p>

</div>

# Chopmark

Chopmark is a small local server that lets a coding agent read a Postgres database and propose exact row changes (updates, inserts and deletes), but not write them. A person sees every cell, before and after, as Postgres's own text, approves on a local page, and Chopmark writes only if the rows are still as the person saw them, then reports honestly what happened.

> **Status: this build is the coming release 0.4.0. It is not yet reviewed for production use.** It changes Postgres rows by update, insert and delete, one kind of change at a time, on plain tables. You approve with a passphrase; passkeys are not built. The code has had a structured automated security audit, which read the source and could not run it. The inserts and deletes of 0.3.0 came after that audit and have not been audited. The [CHANGELOG](CHANGELOG.md) lists the security fixes since 0.3.0, and the findings of the audit rounds of the MySQL engine (M2 and M4 to M8), which is not in the default build. The unit tests and the conformance suite run in CI on every push, against Postgres 16 on Linux, and the suite against Postgres 14, 15, 17 and 18 too. The suite has also run against Postgres 15, 16, 17 and 18 on macOS. Postgres 14 is the oldest version Chopmark supports; init refuses an older server. No person has reviewed the code for security.

<div align="center">
<img src="docs/assets/review-sheet.webp" width="100%" alt="An agent proposes changing one customer's plan from free to pro. The review sheet shows the database, the table, the primary key, the agent's reason, and the cell before and after. Nothing has been written.">
<sub>Illustration with example data.</sub>
</div>

## Why Chopmark

- **No tool that writes.** The agent's database role can only read. It proposes; it cannot apply.
- **Exact values.** Every value travels as the text Postgres itself prints. Chopmark never turns a value into a number, a date or a boolean on the way.
- **No write you did not see.** Only an approved change is written: only the cells you were shown, the rows you were shown to insert, exactly as shown, and the rows you were shown to delete.
- **No write onto changed rows.** A row that moved since your review stops the change.
- **Applied at most once.** An approved change cannot be applied a second time.
- **An honest answer after a failure.** A lost reply is reported as unknown, then settled from a record written in the same transaction as the change.

## How it works

| | Step | What happens |
|:-:|:--|:--|
| **1** | **The agent proposes** | The agent connects over MCP with a bearer token and has five tools: `describe`, `read`, `propose`, `status`, `propose_undo`. There is no tool that writes. |
| **2** | **You review** | A local page shows each changed cell, before and after, as Postgres's own text. You approve with a passphrase that the agent is not given. |
| **3** | **Chopmark checks, then writes** | In one transaction it compares the rows with what you saw. If anything changed, it writes nothing and the change is stale. A new row is stored exactly as you saw it. |
| **4** | **It tells you what happened** | Applied, not applied, or unknown. If the reply to COMMIT is lost, the status is "unknown" until Chopmark can be certain. |

## Install

Version 0.3.0 is on npm as `chopmark`. Needs Node 18 or later and a Postgres 14 or later database.

```sh
npx chopmark init
npx chopmark serve
```

Before `init`, Postgres must let Chopmark's two roles (`chopmark_reader` and `chopmark_writer` by default) log in with `scram-sha-256`: in `pg_hba.conf`, a line such as `host app chopmark_reader,chopmark_writer 127.0.0.1/32 scram-sha-256` above any line that would match them first, then `SELECT pg_reload_conf();`. init checks that both roles can log in before it says it is done, and says what to change if one cannot.

It runs on macOS 11 or later (Apple silicon and Intel) and on Linux with glibc 2.28 or later (x86_64 and arm64). It does not run on Windows. No install scripts run. Downloads and `SHA256SUMS` are on the [GitHub release](https://github.com/chopmark/chopmark/releases/tag/v0.3.0); to check a download, see [docs/RELEASING.md](docs/RELEASING.md#how-a-user-checks-a-download).

The npm packages and the downloads on the GitHub release are the default build: they serve Postgres, and have no MySQL code. MySQL is built only with `cargo build --release --features mysql` ([docs/NOTES.md](docs/NOTES.md)). `chopmark help` ends with the databases its build supports.

## Connect an agent over stdio

Some MCP clients start a local server as a command, over standard input and output. For them, `chopmark mcp` carries the agent's messages to `chopmark serve`, which must be running; the bridge never starts it. It holds only the agent token and serve's address. It never reads `.chopmark/`.

```json
{ "mcpServers": { "chopmark": { "type": "stdio", "command": "chopmark", "args": ["mcp"], "env": { "CHOPMARK_AGENT_TOKEN": "<token>" } } } }
```

Put the agent token from `chopmark init` in place of `<token>`, or set `CHOPMARK_AGENT_TOKEN_FILE` to the path of a file that holds it instead; set one of the two, not both. The token is never given as an argument. When serve listens on another port than 7420, set `CHOPMARK_MCP_URL` to the address serve prints under `Agent`. While chopmark serve is not running, any program on this machine can listen on its port and receive the agent token with the next request; start serve before the agent, and if the token may have been taken, run chopmark init --replace to make a new one. Make the token file readable by your user only (chmod 600): chopmark mcp does not check its permissions. The HTTP settings still work: chopmark mcp carries the same messages to the same endpoint. [docs/INTERFACE.md](docs/INTERFACE.md) (section 3) has the details.

Through npm, the command is `npx` and its arguments are `-y`, `chopmark` and `mcp`; `-y` lets npx install the package without asking. To run one exact release, write `chopmark@<version>` in place of `chopmark`. The npm package has `chopmark mcp` from release 0.4.0 on; release 0.3.0 does not have it. Until 0.4.0 is on npm, build from source ([below](#build-and-run-from-source)) and give the binary's path as the command. The settings for four clients follow.

### Claude Code

```sh
claude mcp add --transport stdio --env CHOPMARK_AGENT_TOKEN=<token> chopmark -- npx -y chopmark mcp
```

Add `--scope user` to use it in every project. This writes the token into Claude Code's settings. `npx chopmark init --client claude` writes an HTTP entry for the same endpoint, with the token, into `./.mcp.json` instead.

### Cursor

In `.cursor/mcp.json` (this project) or `~/.cursor/mcp.json` (every project). `${env:CHOPMARK_AGENT_TOKEN}` reads the token from the environment Cursor was started in, so the token stays out of the file:

```json
{
  "mcpServers": {
    "chopmark": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "chopmark", "mcp"],
      "env": { "CHOPMARK_AGENT_TOKEN": "${env:CHOPMARK_AGENT_TOKEN}" }
    }
  }
}
```

### VS Code

In `.vscode/mcp.json`. VS Code asks for the token the first time the server starts and keeps it out of the file:

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "chopmark-agent-token",
      "description": "Chopmark agent token, printed by npx chopmark init",
      "password": true
    }
  ],
  "servers": {
    "chopmark": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "chopmark", "mcp"],
      "env": { "CHOPMARK_AGENT_TOKEN": "${input:chopmark-agent-token}" }
    }
  }
}
```

### Codex

In `~/.codex/config.toml`. `env_vars` passes the token, and the address when you set one, on from the shell that starts Codex, so the token is not written into the file:

```toml
[mcp_servers.chopmark]
command = "npx"
args = ["-y", "chopmark", "mcp"]
env_vars = ["CHOPMARK_AGENT_TOKEN", "CHOPMARK_MCP_URL"]
```

## Build and run from source

Needs Rust (1.89 or later), a C compiler (for the cryptography, aws-lc; no CMake or other tool on macOS and Linux), and a Postgres 14 or later database whose owner (or another user with `CREATEROLE` and grant rights on the tables) you can connect as. Chopmark serve runs on macOS and Linux; it does not run on Windows yet (see below).

```sh
tools/build-release.sh                           # cargo build --release, without this machine's paths in the binary (it checks)
tools/audit.sh                                   # checks every crate in Cargo.lock against the RustSec advisories
./target/release/chopmark init --client claude   # asks for the connection string (hidden), the tables, the passphrase, then "apply"
./target/release/chopmark serve                  # prints the database, its tables and the review page address
```

`tools/build-release.sh` is `cargo build --release` with the source paths Rust records for error messages rewritten, so the binary does not carry your home folder or user name; it fails if any is left. `tools/audit.sh` installs a pinned `cargo-audit` into `.tools/` the first time (nothing outside this folder), fetches the advisory database there, prints the dependencies, and fails on any known vulnerability.

Run both from your project directory: `init` writes Chopmark's configuration and data to `./.chopmark/` (it holds the two roles' passwords; the directory ignores itself in git) and, with `--client claude`, the agent's configuration to `./.mcp.json`, which holds the agent token; `init` adds it to the `.gitignore` beside it, then asks git whether it tracks that file and whether it ignores it. It says git will not pick the file up only when git says so, and warns when git already tracks it: a `.gitignore` entry does not apply to a tracked file, so the token would go into the next commit of it. For scripts, `init` also takes `CHOPMARK_DATABASE_URL`, `CHOPMARK_PASSPHRASE`, `--tables`, `--apply` and other options; `chopmark help` lists them.

The [quick start](https://chopmark.dev/docs/quick-start/) walks through the same steps with what each one prints. [docs/NOTES.md](docs/NOTES.md) lists what to know when you run it: which tables are supported and why, connections and encryption, roles and grants, limits, and what "applied" can and cannot mean.

## What it does

- `chopmark init` checks that your database user can create what is needed, shows which of your tables Chopmark can handle exactly (and why not), prints the SQL for two roles (a reader and a writer) and the `chopmark` schema, and runs it only after you type `apply`. It sets an approval passphrase (stored only as a slow salted hash) and can write the MCP client configuration for Claude Code. When a table is not supported, it says why; no option changes that.
- `chopmark serve` listens on the loopback address. The agent connects over MCP with a bearer token and has five tools: `describe`, `read`, `propose`, `status`, `propose_undo`. There is no tool that writes. In `describe`, a table's `supported` says only whether it can be updated, as release 0.2 said it; `actions` is the full answer: for each of update, insert and delete, whether the agent can propose it, and why not. You review and approve at `http://localhost:<port>`; the page shows nothing until you give the passphrase, and then shows the changes only under a private address that belongs to that browser session. A link the agent gives you asks for the passphrase each time; a tab you already unlocked lists the same changes.
- On approval, Chopmark applies the change in one transaction: it takes a lock for the change, locks the table against schema changes, checks the table's columns and types, records a marker row in `chopmark.applied`, locks the target rows, compares every column with the text you saw, writes only the asked cells, reads the rows back and commits only if they equal what you approved. An insert runs no default again: it writes every column with the text you saw, and reads the rows back to compare. A delete compares the rows, removes them in one statement that must return exactly the rows you saw, and checks they are gone. If the reply to COMMIT is lost, or is anything but the plain success or a plain refusal by the server, the status is "unknown" until Chopmark can be certain, and it is decided from the marker row.

How you approve a change: the agent proposes it and gives you its review address. Open the review page (`serve` prints its address, `http://localhost:<port>`) and unlock it with the passphrase. The Inbox lists what waits for review and what needs attention; History lists every change. Read the change: what it does in one sentence ("This change inserts 2 rows into public.orders."), the agent's reason, what to look at first (characters that do not show, values stored differently than asked, cells that become null, a delete Chopmark could not undo), and every cell, before and after, as Postgres's own text, with what cannot be seen marked in place. Then approve, giving the passphrase again, or reject, giving it too, with a message to the agent if you like; the agent reads that message with `status`. An approved change is applied at once, and the page shows what happened.

Every value travels as one text: the type's own output text, as Postgres sends it and as `COPY` writes it. A boolean is `t` or `f`; `char(n)` keeps its padding. Chopmark never turns a value into a number, date or boolean, and never compares with `::text`.

Updates, inserts and deletes are supported, one kind per change, each where the table supports it: a trigger that runs on an action stops that action. Not supported: mixed changes, deletes that cascade or that another table's key out of the agent's reach would check, upserts and truncate. Approval is by passphrase only in this slice; it is the weaker mode, because anyone who knows the passphrase can approve, including a script. Passkey approval comes later.

## What this stops and what it does not

- **Stops:** a write the developer did not see cell by cell; a write to rows that changed since the review; the same change applied twice; a script approving silently; an insert or delete whose success or failure would tell the agent about rows it cannot read.
- **Code that is not built in:** Chopmark commits a change only when no code outside built-in Postgres ran because of it, and refuses a table where such code exists; if the database's owner changes the schema at the same moment with a statement Postgres does not hold back for a running write, the new code can run once before Chopmark notices, and that transaction is rolled back.
- **Does not stop, in the quick local setup:** a process running as you can read Chopmark's configuration and memory, replace its page, or find the database password elsewhere. The quick setup protects against mistakes, not against a hostile agent.
- **The separate setup** (Chopmark under another operating-system user or on another machine, holding the only copy of the connection string) is what gives a real boundary. A container the agent can control is not separation. [Running Chopmark as a separate user](docs/SEPARATE-USER.md) shows how, on macOS and Linux.
- **Does not stop:** a compromised Chopmark. Database grants limit it to the given tables; inside those, nothing outside Chopmark checks the approval. Verifying the approval inside Postgres is a later step and is not claimed.

Known limits of this release (design section 22.10). The code has had a structured automated security audit, which could not run the code; it has not had a security review by a person. These are not fixed:

- A port on this machine is not proved to be Postgres. On a machine where other people have accounts, another user who takes Postgres's port while Postgres is not running can pass Chopmark's login through to it. Use a Unix socket, or `sslmode=verify-full` with a root certificate, on a shared machine.
- While Chopmark is not running, another program on this machine can take its port and receive the agent's token. The token only reads and proposes.
- Anyone who can send requests to the review page's port can use up the passphrase attempts and lock you out for a while, or push out a session that is not unlocked yet. They cannot approve.
- Browsers share cookies between all ports on `localhost`. Another local site open in the same browser can log you out of the review page or disturb your session. It cannot approve.
- A database user who can grant privileges to Chopmark's roles can stop Chopmark: it refuses to run while its roles can reach more than they should.
- Chopmark trusts its data directory. It does not check again that the directory and its files are private after it makes them. Keep it where only you can write. Windows is not supported.
- In the terminal, text that comes from the database (a name, a server's message) shows each control character, and each character that reorders text, as a token such as `<U+001B>`, so it cannot move the cursor, clear the screen or start a line of its own. A name that holds the text `<U+001B>` itself looks the same as one that holds the character. On the review page and in what the agent is told about a change, a name is quoted when it is not a plain lower-case identifier (`"a.b".c`, `public."accounts "`), and a name with characters that do not show is flagged on the page.
- On Postgres 14 and 15, a role with CREATEROLE can change any role that is neither a superuser nor a replication role, Chopmark's included: set its password, give it settings, or grant membership in it. So can every role that can become such a role. That is how those versions work, and init lists those roles. On 16 and later, every role that is a member of the role that ran init, in any way, can do some or all of this: one that can become it, or that inherits its rights, can make a role a member of Chopmark's; one that holds CREATEROLE itself can set their passwords and settings. So can every superuser. Chopmark refuses a membership or a setting at its next check; a changed password shows as a failed login, which serve writes to its log. [docs/NOTES.md](docs/NOTES.md) says how to list such roles.
- Where everyone may create objects in a schema (on Postgres 14, the schema `public` by default), Chopmark's roles can create objects there too. Whoever holds either role's password can then create a function there that a call of another role, whose search path holds the schema, resolves to before the built-in one of the same name, because its argument types fit the call better; that role runs it with its own rights. init, serve and describe report each such schema under a heading of its own, with its owner, the statement that removes the grant and who can run it; Chopmark does not change your grants. It sees an object its roles own only at its next check, when Chopmark is used.
- Chopmark never guesses the server's version: when the version the server names at login and `server_version_num` name different major versions, or the version cannot be read, init and serve stop and say so. When the version named at login changes while serve runs, serve refuses each session whose login does not name the version it found at start, and its log and the review page say to stop serve and start it again. If serve then does not start, something between Chopmark and the server, such as a pooler or proxy, may hide or change the server's version.
- A chosen table that Chopmark cannot change (it is unsupported) cannot be locked by its writer role. When a foreign key of a table being changed points to it, the key's check can use its indexes, and an index someone adds to it, or row-level security someone switches on for it, while a change is previewed or applied is not kept out.
- Previewing an insert takes numbers from the table's own sequence, as any rolled-back insert in Postgres does, and Postgres does not give them back: ids can have gaps. At most `maxSequenceValuesPerHour` (5000) are taken an hour.
- A time default of an inserted row (`created_at DEFAULT now()`) holds the time of the preview, not of the approval. The review page says so on the cell. In a column without a time zone (`timestamp`, `date`, `time`) that time is in UTC; when the database's sessions start in another zone, describe, the proposal and the page warn that the application's own rows may hold local time there.
- A schema change that Postgres does not hold back for a running write (`ALTER DOMAIN`, `CREATE INDEX CONCURRENTLY`, `CREATE STATISTICS`) made at the same moment as a preview or an apply can run its new code once before Chopmark notices; that transaction is rolled back and nothing is written, but what the code did outside it stays.
- The agent can read Postgres's catalogs, as every role can: the names and columns of every table, their approximate row counts and sizes, and the definitions of views and functions. Not the rows of tables it was not given.
- Texts that differ only in look-alike or differently composed characters are not flagged on the review page. Texts that differ only in white space at their start or end are.
- A default that is not a constant of built-in types, one of the plain time and uuid functions alone, a time function inside casts to a date or time type (`timestamp DEFAULT now()` runs), or the column's own sequence does not run in a preview: the agent must give that column.
- An undo of a delete gives a number back to a column fed by a sequence only when the sequence is the column's own, no other default uses it, and it caches one number per session (`CACHE 1`, the default). Chopmark promises the exact reviewed row or a refusal; it cannot promise that no later number collides, since another session can call `setval` at the same moment.
- When Chopmark can tell that it could not undo a delete, the proposal and the review page say so before you approve.
- The catalogs cannot prove that nothing else draws numbers from a table's own sequence (a direct call, or a default that names the sequence as text), so a preview's numbers can show that activity.
- A word written wholly in another alphabet can look like a Latin word (the Cyrillic "сосо" looks like the Latin "coco"). The review page flags only a word that mixes alphabets.

In this slice, "a script approving silently" is stopped only as far as the passphrase stays secret from the agent: passphrase approval is the weaker mode, and passkey approval is not built yet.

A program serving web pages on another port of this machine can receive the review page's session cookie (browsers do not keep cookies apart by port). It cannot use it: every page that shows a change also needs the session's private address, which the browser does not send to other sites, and approving also needs the passphrase.

## Tests

Unit tests run with `cargo test`. The conformance suite in `conformance/` drives a built `chopmark` binary only from outside, against throwaway Postgres clusters it starts and removes itself. [docs/TESTING.md](docs/TESTING.md) has what both need and how to run them.

## More to read

| | |
|:--|:--|
| [docs/INTERFACE.md](docs/INTERFACE.md) | The contract: every command, tool, status, limit and message. |
| [docs/NOTES.md](docs/NOTES.md) | Things to know when you run it, and how this build came about. |
| [docs/DESIGN.md](docs/DESIGN.md) | The design and its history, review by review. |
| [docs/TESTING.md](docs/TESTING.md) | The unit tests and the conformance suite. |
| [docs/RELEASING.md](docs/RELEASING.md) | How a release is made and how to check a download. |
| [docs/MAP.md](docs/MAP.md) | Where things live in the source. |

## Reporting a problem

For a security problem, report it privately as [SECURITY.md](SECURITY.md) says, and do not open a public issue. For a question, use Discussions. For anything else, open an issue.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) to help, [SECURITY.md](SECURITY.md) to report a vulnerability, and [CHANGELOG.md](CHANGELOG.md) for what changed in each release.

## Licence

Apache-2.0. No telemetry. The review page's typefaces, Hanken Grotesk and Commit Mono, are embedded in the binary under the SIL Open Font License 1.1; their licence texts are in `assets/fonts/`.

<br>

<div align="center">
<sub>Built by <a href="https://sparsh.build/">Sparsh Prakash</a> · <a href="https://chopmark.dev/">chopmark.dev</a></sub>
</div>
