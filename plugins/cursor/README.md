# Chopmark

Chopmark is a Postgres MCP server, with MySQL as a preview, that sits between your agent and your database. The agent can read tables and propose exact row changes (updates, inserts and deletes; on MySQL, updates and inserts), but it has no tool that writes. You review every changed cell, before and after, on a local review page and approve with a passphrase the agent does not have. Chopmark writes only what you approved, only if the rows are still as you saw them, and each write gets a receipt.

Source, documentation and licence: https://github.com/chopmark/chopmark (Apache-2.0). Website: https://chopmark.dev. Status: not yet reviewed for production use.

## Setup

1. In your project, once: run `npx chopmark init`. It asks for your Postgres or MySQL connection string, the tables the agent may see and an approval passphrase, shows the SQL it will run, and runs it only after you type `apply`. It prints an agent token.
2. Keep `npx chopmark serve` running. It holds the database passwords and serves the review page on this machine.
3. Install this plugin and set the variable `CHOPMARK_AGENT_TOKEN` to the token from step 1 (Plugins, then Configure).

The plugin expects serve on its default port, 7420. If serve uses another port, add the server to your own `mcp.json` instead, with `CHOPMARK_MCP_URL` set to the address serve prints under Agent.

## What this plugin runs and sends

- It runs `npx -y chopmark@<version> mcp`, with the exact version written in this plugin's `mcp.json`. npx downloads the `chopmark` npm package at that version and the platform package for your computer. No package runs an install script.
- The plugin starts npx outside the project, in the folder `/`. So files in the project, such as `.npmrc` and `node_modules`, do not choose what runs. Your own npm settings (your `~/.npmrc`, for example) still apply.
- `npx chopmark init` or `npx chopmark serve`, typed inside a project, is different: npx still reads that project's `.npmrc` and `node_modules`, and they can choose what runs. Run them only in a project you trust.
- `chopmark mcp` passes the agent's MCP messages to the `chopmark serve` already running on this machine, with the agent token, and passes serve's answers back. It talks only to `localhost`, `127.0.0.1` or `[::1]`. It never starts serve and sends nothing anywhere else. No telemetry.
- The agent gets five tools: `describe`, `read`, `propose`, `status` and `propose_undo`. None of them writes to the database.

Runs on macOS 11 or later and Linux with glibc 2.28 or later (x64, arm64), with Node 18 or later and Postgres 14 or later, or MySQL 26.10 as a preview. Not Windows.
