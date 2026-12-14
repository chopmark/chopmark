<div align="center">

<p><img src="docs/assets/banner.webp" width="100%" alt="Chopmark. Your agent proposes. You approve the exact rows."></p>

<p>
<a href="https://github.com/chopmark/chopmark/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/chopmark/chopmark/ci.yml?branch=main&label=tests&style=flat-square&labelColor=18181b" alt="Tests on main"></a>
<a href="https://www.npmjs.com/package/chopmark"><img src="https://img.shields.io/npm/v/chopmark?style=flat-square&labelColor=18181b&label=npm" alt="npm version"></a>
<img src="https://img.shields.io/badge/status-not_yet_reviewed_for_production-8a3f6e?style=flat-square&labelColor=18181b" alt="Status: not yet reviewed for production use">
<img src="https://img.shields.io/badge/licence-Apache--2.0-3f3f46?style=flat-square&labelColor=18181b" alt="Licence: Apache-2.0">
<img src="https://img.shields.io/badge/built_with-Rust-3f3f46?style=flat-square&labelColor=18181b&logo=rust&logoColor=fafafa" alt="Built with Rust">
<img src="https://img.shields.io/badge/Postgres-13+-3f3f46?style=flat-square&labelColor=18181b&logo=postgresql&logoColor=fafafa" alt="Postgres 13 or later">
<img src="https://img.shields.io/badge/speaks-MCP-3f3f46?style=flat-square&labelColor=18181b&logo=modelcontextprotocol&logoColor=fafafa" alt="Speaks MCP">
<img src="https://img.shields.io/badge/telemetry-none-3f3f46?style=flat-square&labelColor=18181b" alt="Telemetry: none">
</p>

<p>
<a href="https://chopmark.dev/docs/"><b>Documentation</b></a> ·
<a href="https://chopmark.dev/docs/quick-start/">Quick start</a> ·
<a href="https://chopmark.dev/blog/">Blog</a> ·
<a href="https://chopmark.dev/security/">What it stops</a> ·
<a href="#install">Install</a> ·
<a href="#build-and-run-from-source">Build from source</a>
</p>

</div>

# Chopmark

Chopmark is a small local server that lets a coding agent read a Postgres database and propose exact row updates, but not write them. A person sees every changed cell, before and after, as Postgres's own text, approves on a local page, and Chopmark writes only if the rows are still as the person saw them, then reports honestly what happened.

> **Status: version 0.2.0 is released.** Updates to existing rows only, on plain tables. You approve with a passphrase; passkeys are not built. It is not yet reviewed for production use. Being released changes none of that. The code has had a structured automated security audit, which read the source and could not run it. It has not had a security review by a person.

<div align="center">
<img src="docs/assets/review-sheet.webp" width="100%" alt="An agent proposes changing one customer's plan from free to pro. The review sheet shows the database, the table, the primary key, the agent's reason, and the cell before and after. Nothing has been written.">
<sub>Illustration with example data.</sub>
</div>

## Why Chopmark

- **No tool that writes.** The agent's database role can only read. It proposes; it cannot apply.
- **Exact values.** Every value travels as the text Postgres itself prints. Chopmark never turns a value into a number, a date or a boolean on the way.
- **No write you did not see.** Only an approved change is written, and only the cells you were shown.
- **No write onto changed rows.** A row that moved since your review stops the change.
- **Applied at most once.** An approved change cannot be applied a second time.
- **An honest answer after a failure.** A lost reply is reported as unknown, then settled from a record written in the same transaction as the change.

## How it works

| | Step | What happens |
|:-:|:--|:--|
| **1** | **The agent proposes** | The agent connects over MCP with a bearer token and has five tools: `describe`, `read`, `propose`, `status`, `propose_undo`. There is no tool that writes. |
| **2** | **You review** | A local page shows each changed cell, before and after, as Postgres's own text. You approve with a passphrase that the agent is not given. |
| **3** | **Chopmark checks, then writes** | In one transaction it compares the rows with what you saw. If anything changed, it writes nothing and the change is stale. |
| **4** | **It tells you what happened** | Applied, not applied, or unknown. If the reply to COMMIT is lost, the status is "unknown" until Chopmark can be certain. |

## Install

Version 0.2.0 is on npm as `chopmark`. Needs Node 18 or later and a Postgres 13 or later database.

```sh
npx chopmark init
npx chopmark serve
```

It runs on macOS 11 or later (Apple silicon and Intel) and on Linux with glibc 2.28 or later (x86_64 and arm64). It does not run on Windows. No install scripts run. Downloads and `SHA256SUMS` are on the [GitHub release](https://github.com/chopmark/chopmark/releases/tag/v0.2.0); to check a download, see [docs/RELEASING.md](docs/RELEASING.md#how-a-user-checks-a-download).

## Build and run from source

Needs Rust (1.89 or later), a C compiler (for the cryptography, aws-lc; no CMake or other tool on macOS and Linux), and a Postgres 13 or later database whose owner (or another user with `CREATEROLE` and grant rights on the tables) you can connect as. Chopmark serve runs on macOS and Linux; it does not run on Windows yet (see below).

```sh
tools/build-release.sh                           # cargo build --release, without this machine's paths in the binary (it checks)
tools/audit.sh                                   # checks every crate in Cargo.lock against the RustSec advisories
./target/release/chopmark init --client claude   # asks for the connection string (hidden), the tables, "apply", the passphrase
./target/release/chopmark serve                  # prints "Connected: ..." and the review page address
```

`tools/build-release.sh` is `cargo build --release` with the source paths Rust records for error messages rewritten, so the binary does not carry your home folder or user name; it fails if any is left. `tools/audit.sh` installs a pinned `cargo-audit` into `.tools/` the first time (nothing outside this folder), fetches the advisory database there, prints the dependencies, and fails on any known vulnerability.

Run both from your project directory: `init` writes Chopmark's configuration and data to `./.chopmark/` (it holds the two roles' passwords; the directory ignores itself in git) and, with `--client claude`, the agent's configuration to `./.mcp.json`, which holds the agent token; `init` adds it to the `.gitignore` beside it, then asks git whether it tracks that file and whether it ignores it. It says git will not pick the file up only when git says so, and warns when git already tracks it: a `.gitignore` entry does not apply to a tracked file, so the token would go into the next commit of it. For scripts, `init` also takes `CHOPMARK_DATABASE_URL`, `CHOPMARK_PASSPHRASE`, `--tables`, `--apply` and other options; `chopmark help` lists them.

The [quick start](https://chopmark.dev/docs/quick-start/) walks through the same steps with what each one prints. [docs/NOTES.md](docs/NOTES.md) lists what to know when you run it: which tables are supported and why, connections and encryption, roles and grants, limits, and what "applied" can and cannot mean.

## What it does

- `chopmark init` checks that your database user can create what is needed, shows which of your tables Chopmark can handle exactly (and why not), prints the SQL for two roles (a reader and a writer) and the `chopmark` schema, and runs it only after you type `apply`. It sets an approval passphrase (stored only as a slow salted hash) and can write the MCP client configuration for Claude Code. When a table is not supported, it says why; no option changes that.
- `chopmark serve` listens on the loopback address. The agent connects over MCP with a bearer token and has five tools: `describe`, `read`, `propose`, `status`, `propose_undo`. There is no tool that writes. You review and approve at `http://localhost:<port>`; the page shows nothing until you give the passphrase, and then shows the changes only under a private address that belongs to that browser session. A link the agent gives you asks for the passphrase each time; a tab you already unlocked lists the same changes.
- On approval, Chopmark applies the change in one transaction: it takes a lock for the change, locks the table against schema changes, checks the table's columns and types, records a marker row in `chopmark.applied`, locks the target rows, compares every column with the text you saw, writes only the asked cells, reads the rows back and commits only if they equal what you approved. If the reply to COMMIT is lost, or is anything but the plain success or a plain refusal by the server, the status is "unknown" until Chopmark can be certain, and it is decided from the marker row.

Every value travels as one text: the type's own output text, as Postgres sends it and as `COPY` writes it. A boolean is `t` or `f`; `char(n)` keeps its padding. Chopmark never turns a value into a number, date or boolean, and never compares with `::text`.

Only updates to existing rows are supported. Approval is by passphrase only in this slice; it is the weaker mode, because anyone who knows the passphrase can approve, including a script. Passkey approval comes later.

## What this stops and what it does not

- **Stops:** a write the developer did not see cell by cell; a write to rows that changed since the review; the same change applied twice; a script approving silently.
- **Does not stop, in the quick local setup:** a process running as you can read Chopmark's configuration and memory, replace its page, or find the database password elsewhere. The quick setup protects against mistakes, not against a hostile agent.
- **The separate setup** (Chopmark under another operating-system user or on another machine, holding the only copy of the connection string) is what gives a real boundary. A container the agent can control is not separation.
- **Does not stop:** a compromised Chopmark. Database grants limit it to the given tables; inside those, nothing outside Chopmark checks the approval. Verifying the approval inside Postgres is a later step and is not claimed.

Known limits of this release (design section 22.10). The code has had a structured automated security audit, which could not run the code; it has not had a security review by a person. These are not fixed:

- A port on this machine is not proved to be Postgres. On a machine where other people have accounts, another user who takes Postgres's port while Postgres is not running can pass Chopmark's login through to it. Use a Unix socket, or `sslmode=verify-full` with a root certificate, on a shared machine.
- While Chopmark is not running, another program on this machine can take its port and receive the agent's token. The token only reads and proposes.
- Anyone who can send requests to the review page's port can use up the passphrase attempts and lock you out for a while, or push out a session that is not unlocked yet. They cannot approve.
- Browsers share cookies between all ports on `localhost`. Another local site open in the same browser can log you out of the review page or disturb your session. It cannot approve.
- A database user who can grant privileges to Chopmark's roles can stop Chopmark: it refuses to run while its roles can reach more than they should.
- Chopmark trusts its data directory. It does not check again that the directory and its files are private after it makes them. Keep it where only you can write. Windows is not supported.
- Names that come from the database are printed in the terminal as they are, except in the messages about role members and marker table owners.
- Before Postgres 16, a role with CREATEROLE can change any role that is not a superuser, Chopmark's included. That is Postgres's rule.
- A chosen table that Chopmark cannot change (it is unsupported) cannot be locked by its writer role. When a foreign key of a table being changed points to it, the key's check can use its indexes, and an index someone adds to it while a change is previewed or applied is not kept out.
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

For a security problem, write to hello@chopmark.dev and do not open a public issue. For anything else, open an issue.

## Licence

Apache-2.0. No telemetry.

<br>

<div align="center">
<sub>Built by <a href="https://sparsh.build/">Sparsh Prakash</a> · <a href="https://chopmark.dev/">chopmark.dev</a></sub>
</div>
