# Chopmark

Chopmark is a Postgres MCP server, with MySQL as a preview, that sits between your agent and your database. The agent can read tables and propose exact row changes (updates, inserts and deletes; on MySQL, updates and inserts), but it has no tool that writes. You review every changed cell, before and after, on a local review page and approve with a passphrase the agent does not have. Chopmark writes only what you approved, only if the rows are still as you saw them, and each write gets a receipt.

Source, documentation and licence: https://github.com/chopmark/chopmark (Apache-2.0). Website: https://chopmark.dev. Status: not yet reviewed for production use.

## Before you install this plugin

Chopmark has two parts. You run the first one yourself; this plugin only adds the second.

1. In your project, once: run `npx chopmark init`. It asks for your Postgres or MySQL connection string, the tables the agent may see and an approval passphrase, shows the SQL it will run, and runs it only after you type `apply`. It prints an agent token.
2. Keep `npx chopmark serve` running. It holds the database passwords and serves the review page on this machine.

Then install the plugin from Chopmark's own marketplace, in Claude Code 2.1.275 or later:

```
/plugin install chopmark --marketplace chopmark/chopmark
```

On an earlier Claude Code, run `/plugin marketplace add chopmark/chopmark` and then `/plugin install chopmark@chopmark`.

When you enable the plugin, it asks for the agent token (stored in Claude Code's credential store) and, if serve uses another port than 7420, the address serve prints under Agent.

## What this plugin runs, sends and fetches

- It runs `npx -y chopmark@<version> mcp`, with the exact version written in this plugin's `.mcp.json`. npx downloads the `chopmark` npm package at that version and the one platform package for your computer (`@chopmark/darwin-arm64`, `@chopmark/darwin-x64`, `@chopmark/linux-x64` or `@chopmark/linux-arm64`). No package runs an install script.
- `package-lock.json` in this folder records those packages at this plugin's version, each with its integrity value, so a reader or a scanner can check what `npx` installs. The plugin installs nothing from it.
- `chopmark mcp` is a bridge. It reads MCP messages from Claude, sends each to the `chopmark serve` already running on this machine, with the agent token in the `Authorization` header, and passes serve's answers back. It talks only to `http` on `localhost`, `127.0.0.1` or `[::1]`, and refuses any other address.
- It never starts serve, never reads Chopmark's data directory, and sends nothing anywhere else. Chopmark has no telemetry.
- The agent gets five tools from serve: `describe`, `read`, `propose`, `status` and `propose_undo`. None of them writes to the database.

## Requirements

Node 18 or later. macOS 11 or later, or Linux with glibc 2.28 or later, on x64 or arm64. Not Windows. Postgres 14 or later, or MySQL 26.10 as a preview.
