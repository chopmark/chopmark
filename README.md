<div align="center">
<p><img src="docs/assets/banner.webp" width="100%" alt="Chopmark. Your agent proposes. You approve the exact rows."></p>
<p><a href="https://github.com/chopmark/chopmark/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/chopmark/chopmark/ci.yml?branch=main&label=tests&style=flat-square&labelColor=18181b" alt="Tests on main"></a> <a href="https://www.npmjs.com/package/chopmark"><img src="https://img.shields.io/npm/v/chopmark?style=flat-square&labelColor=18181b&label=npm" alt="npm version"></a>
<img src="https://img.shields.io/badge/status-not_yet_reviewed_for_production-3f3f46?style=flat-square&labelColor=18181b" alt="Status: not yet reviewed for production use"> <img src="https://img.shields.io/badge/licence-Apache--2.0-3f3f46?style=flat-square&labelColor=18181b" alt="Licence: Apache-2.0">
<img src="https://img.shields.io/badge/Postgres-14+-3f3f46?style=flat-square&labelColor=18181b&logo=postgresql&logoColor=fafafa" alt="Postgres 14 or later"> <img src="https://img.shields.io/badge/MySQL-preview-3f3f46?style=flat-square&labelColor=18181b&logo=mysql&logoColor=fafafa" alt="MySQL: preview">
<img src="https://img.shields.io/badge/speaks-MCP-3f3f46?style=flat-square&labelColor=18181b&logo=modelcontextprotocol&logoColor=fafafa" alt="Speaks MCP"> <a href="https://glama.ai/mcp/servers/chopmark/chopmark"><img src="https://glama.ai/mcp/servers/chopmark/chopmark/badges/score.svg" height="20" alt="Chopmark MCP server: quality and maintenance score on Glama"></a></p>
<p><a href="https://chopmark.dev/docs/"><b>Documentation</b></a> · <a href="https://chopmark.dev/docs/quick-start/">Quick start</a> · <a href="#install">Install</a> · <a href="#connect-an-agent-over-stdio">Connect an agent</a> · <a href="#how-it-works">How it works</a> · <a href="#what-this-stops-and-what-it-does-not">What it stops</a> · <a href="https://chopmark.dev/blog/">Blog</a></p>
</div>

# Chopmark

Chopmark is a small local server between a coding agent and your database: the agent reads and proposes exact row changes, you review every cell, and Chopmark writes a change only after you approve it.

**Status:** release 0.4.1, not yet reviewed for production use. What was audited and what was not is in the [CHANGELOG](CHANGELOG.md) and [docs/NOTES.md](docs/NOTES.md#status-of-this-build).

<div align="center">
<img src="docs/assets/review-page.png" width="100%" alt="Chopmark's review page with one waiting change: update 1 row in public.customers. The plan goes from free to pro, and the note becomes null, which is flagged for a look. Reject and Approve 1 row are in the bar at the bottom.">
<sub>Example data.</sub>
</div>

## Try it

One command shows the whole path, from a proposed change to an approved one, on a throwaway database:

```sh
npx -y chopmark demo
```

It needs the programs of Postgres 14 to 18 on your machine (`brew install postgresql@17`, or `sudo apt install postgresql`, which also starts a Postgres service). It makes a database of its own in the temporary folder, reached over a Unix socket only, and does not use your databases, your projects or your agent's settings. Ctrl+C stops its programs and removes its folder, with the database in it.

Run it from a folder you trust, since a project's `node_modules` or `.npmrc` can choose what `npx` runs. Run it yourself in a terminal, not through your agent: it shows an approval passphrase, and that is for a person.

## Install

Needs Node 18 or later and Postgres 14 or later (or MySQL, as a preview), on macOS 11+ or Linux (glibc 2.28+). In your project folder:

```sh
npx chopmark init
npx chopmark serve
```

Leave `serve` running. The first command asks which tables the agent may read, prints the agent token once, and checks that Chopmark's two roles can log in; if they cannot, it says what to change in `pg_hba.conf` ([docs/NOTES.md](docs/NOTES.md#things-to-know)).

For Claude Code, add `--client claude` to the first command: it then also writes the agent's settings to `./.mcp.json` (an HTTP entry with the token, file mode 0600, added to `.gitignore`).

<details>
<summary><a name="build-and-run-from-source"></a>Build and run from source</summary>

Rust 1.89 or later and a C compiler: `tools/build-release.sh`, then `./target/release/chopmark init` and `serve`. A build from source includes MySQL only with `cargo build --release --features mysql`. Tests: [docs/TESTING.md](docs/TESTING.md).

</details>

## Connect an agent over stdio

For other MCP clients, `chopmark mcp` carries the agent's messages to `chopmark serve`; serve must be running. Put the agent token from `init` in place of `<token>`, or set `CHOPMARK_AGENT_TOKEN_FILE` to a file that holds it. With `chopmark` on your PATH, the command is `chopmark` with the argument `mcp`.

```json
{ "mcpServers": { "chopmark": {
    "type": "stdio",
    "command": "/bin/sh",
    "args": ["-c", "cd / && exec npx -y chopmark@0.4.1 mcp"],
    "env": {
      "CHOPMARK_AGENT_TOKEN": "<token>"
    }
} } }
```

A client may start the server in the open project, and a project's `node_modules` or `.npmrc` can choose what `npx` runs. So the entry goes to `/` first; your own `~/.npmrc`, `PATH` and npx cache still apply.

While `chopmark serve` is not running, any program on this machine can listen on its port and receive the agent token with the next request; start serve before the agent, and if the token may have been taken, run `chopmark init --replace` to make a new one.

After `init`, one click adds the same entry:

<a href="https://insiders.vscode.dev/redirect/mcp/install?name=chopmark&inputs=%5B%7B%22type%22%3A%22promptString%22%2C%22id%22%3A%22chopmark-agent-token%22%2C%22password%22%3Atrue%2C%22description%22%3A%22Chopmark%20agent%20token%2C%20printed%20by%20npx%20chopmark%20init%22%7D%5D&config=%7B%22type%22%3A%22stdio%22%2C%22command%22%3A%22%2Fbin%2Fsh%22%2C%22args%22%3A%5B%22-c%22%2C%22cd%20%2F%20%26%26%20exec%20npx%20-y%20chopmark%400.4.1%20mcp%22%5D%2C%22env%22%3A%7B%22CHOPMARK_AGENT_TOKEN%22%3A%22%24%7Binput%3Achopmark-agent-token%7D%22%7D%7D"><img src="https://img.shields.io/badge/Install_in-VS_Code-3f3f46?style=flat-square&labelColor=18181b" alt="Install in VS Code"></a> <a href="https://cursor.com/en/install-mcp?name=chopmark&config=eyJ0eXBlIjoic3RkaW8iLCJjb21tYW5kIjoiL2Jpbi9zaCIsImFyZ3MiOlsiLWMiLCJjZCAvICYmIGV4ZWMgbnB4IC15IGNob3BtYXJrQDAuNC4xIG1jcCJdLCJlbnYiOnsiQ0hPUE1BUktfQUdFTlRfVE9LRU4iOiIke2VudjpDSE9QTUFSS19BR0VOVF9UT0tFTn0ifX0%3D"><img src="https://img.shields.io/badge/Install_in-Cursor-3f3f46?style=flat-square&labelColor=18181b" alt="Install in Cursor"></a>

VS Code asks for the token. Cursor reads it from `CHOPMARK_AGENT_TOKEN` in the environment it was started in.

Claude Code has a plugin, which asks for the token and keeps it in Claude Code's credential store (Claude Code 2.1.275 or later):

```
/plugin install chopmark --marketplace chopmark/chopmark
```

<details>
<summary>Claude Code by hand, Cursor, VS Code and Codex</summary>

**Claude Code**, by hand: the command below puts the token in your shell's history and in Claude Code's settings. Add `--scope user` to use it in every project.

```sh
claude mcp add --env CHOPMARK_AGENT_TOKEN=<token> --transport stdio chopmark -- /bin/sh -c 'cd / && exec npx -y chopmark@0.4.1 mcp'
```

**Cursor**: in `.cursor/mcp.json` (or `~/.cursor/mcp.json` for every project). The token comes from the environment Cursor was started in:

```json
{ "mcpServers": { "chopmark": { "type": "stdio", "command": "/bin/sh", "args": ["-c", "cd / && exec npx -y chopmark@0.4.1 mcp"],
  "env": { "CHOPMARK_AGENT_TOKEN": "${env:CHOPMARK_AGENT_TOKEN}" } } } }
```

**VS Code**: in `.vscode/mcp.json`. VS Code asks for the token the first time the server starts:

```json
{ "inputs": [{ "type": "promptString", "id": "chopmark-agent-token", "password": true,
               "description": "Chopmark agent token, printed by npx chopmark init" }],
  "servers": { "chopmark": { "type": "stdio", "command": "/bin/sh", "args": ["-c", "cd / && exec npx -y chopmark@0.4.1 mcp"],
                             "env": { "CHOPMARK_AGENT_TOKEN": "${input:chopmark-agent-token}" } } } }
```

**Codex**: in `~/.codex/config.toml`. `env_vars` passes the token, and the address when you set one, from the shell that starts Codex:

```toml
[mcp_servers.chopmark]
command = "/bin/sh"
args = ["-c", "cd / && exec npx -y chopmark@0.4.1 mcp"]
env_vars = ["CHOPMARK_AGENT_TOKEN", "CHOPMARK_MCP_URL"]
```

</details>

## How it works

<a href="docs/assets/architecture-light.svg"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <img src="docs/assets/architecture-light.svg" width="100%" alt="Architecture. The coding agent's MCP client holds a bearer token and five tools: describe, read, propose, status and propose_undo. There is no write tool. Across a dashed line is Chopmark, a local server. It keeps proposals and the roles' passwords in .chopmark/ and serves the review page, where you approve with a passphrase the agent is not given. Chopmark reads the database through a reading role and writes, only after approval, through a writing role.">
</picture></a>

The life of one change:

<a href="docs/assets/one-change-light.svg"><picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/one-change-dark.svg">
  <img src="docs/assets/one-change-light.svg" width="100%" alt="The life of one change. The agent proposes exact cells, and Chopmark previews them and rolls back. You review every cell, before and after; a rejected change writes nothing. You approve with your passphrase. In one transaction, Chopmark checks that the rows of an update or delete are unchanged, or the change is stale, then writes what you approved and a marker row. Endings: applied, not applied, or unknown: settled from the database or recorded by you.">
</picture></a>

## What this stops and what it does not

| Stops | Does not stop |
|:--|:--|
| A write you did not see, cell by cell | A person who approves without reading |
| An approval without the passphrase | Anyone else who has the passphrase |
| A write to rows that changed since your review | A hostile agent running as you ([a separate user raises the bar](docs/SEPARATE-USER.md)) |
| The same change applied twice | A compromised Chopmark, or a database administrator |

**MySQL preview** (tested on MySQL 26.10): no deletes, no undo of an insert, no updates of indexed columns; after an unsure COMMIT, Chopmark never says applied by itself. [Every known limit](docs/NOTES.md#what-this-stops-and-what-it-does-not).

## More

- [Documentation](https://chopmark.dev/docs/): quick start, guides and the blog
- [Running Chopmark as a separate user](docs/SEPARATE-USER.md), on macOS and Linux
- [docs/NOTES.md](docs/NOTES.md): what to know when you run it, and every known limit
- [SECURITY.md](SECURITY.md): report a vulnerability privately
- [CONTRIBUTING.md](CONTRIBUTING.md): how to help

Apache-2.0. No telemetry. Chopmark as you run it on your own machine is free and open source, and stays so. Features for teams, such as a shared server, single sign-on and approval rules, are planned and will be paid.

<br>

<div align="center">
<sub>Built by <a href="https://sparsh.build/">Sparsh Prakash</a> · <a href="https://chopmark.dev/">chopmark.dev</a></sub>
</div>
