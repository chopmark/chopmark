#!/usr/bin/env bash
# Starts Chopmark inside a container that an MCP directory builds to look at its tools.
#
#   bash tools/glama/start.sh        (after tools/glama/build.sh)
#
# With CHOPMARK_AGENT_TOKEN or CHOPMARK_AGENT_TOKEN_FILE set, it runs `chopmark mcp` and
# nothing else: the bridge to a `chopmark serve` that is already running.
#
# With neither, it makes a demo: a throwaway Postgres in a temporary folder with one small
# table of example rows, `chopmark init` on it, `chopmark serve`, and then `chopmark mcp`.
# The demo's passwords and passphrase are random and are thrown away with the container, so
# nobody can approve a change there. It is for looking at the five tools, not for real use.
#
# Standard output carries the MCP protocol only. Everything else goes to standard error.

set -euo pipefail
exec 3>&1 1>&2

if [ -n "${CHOPMARK_AGENT_TOKEN:-}" ] || [ -n "${CHOPMARK_AGENT_TOKEN_FILE:-}" ]; then
  exec chopmark mcp 1>&3 3>&-
fi

pg_bin=${CHOPMARK_DEMO_PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -n 1)}
if [ -z "$pg_bin" ] || [ ! -x "$pg_bin/initdb" ]; then
  echo "tools/glama/start.sh: no Postgres programs found. Run tools/glama/build.sh first, or set CHOPMARK_DEMO_PG_BIN." >&2
  exit 1
fi
pg_port=${CHOPMARK_DEMO_PG_PORT:-54329}
serve_port=${CHOPMARK_DEMO_PORT:-7420}

umask 077
work=$(mktemp -d "${TMPDIR:-/tmp}/chopmark-demo-XXXXXX")
pg_dir=$(mktemp -d "${TMPDIR:-/tmp}/chopmark-demo-pg-XXXXXX")
random_hex() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
pg_password=$(random_hex)
printf '%s\n' "$pg_password" > "$pg_dir/password"

# Postgres does not run as root. In a container that starts as root, it runs as the user
# `postgres` that the Debian package makes.
if [ "$(id -u)" = "0" ]; then
  chown -R postgres "$pg_dir"
  as_postgres() { runuser -u postgres -- "$@"; }
else
  as_postgres() { "$@"; }
fi

as_postgres "$pg_bin/initdb" -D "$pg_dir/data" -U postgres -A scram-sha-256 \
  --pwfile="$pg_dir/password" -E UTF8 --locale=C > "$pg_dir/initdb.log" 2>&1
as_postgres "$pg_bin/pg_ctl" -D "$pg_dir/data" -w -l "$pg_dir/postgres.log" \
  -o "-p $pg_port -c listen_addresses=127.0.0.1 -c unix_socket_directories=$pg_dir" start > /dev/null

sql() { PGPASSWORD="$pg_password" "$pg_bin/psql" -h 127.0.0.1 -p "$pg_port" -U postgres -q -v ON_ERROR_STOP=1 "$@"; }
sql -d postgres -c 'CREATE DATABASE demo'
sql -d demo <<'SQL'
CREATE TABLE public.customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  plan text NOT NULL,
  note text
);
INSERT INTO public.customers (id, name, plan, note) VALUES
  (1, 'Example One', 'free', 'asked about the pro plan'),
  (2, 'Example Two', 'pro', NULL),
  (3, 'Example Three', 'free', NULL);
SQL

cd "$work"
CHOPMARK_DATABASE_URL="postgres://postgres:${pg_password}@127.0.0.1:${pg_port}/demo?sslmode=disable" \
CHOPMARK_PASSPHRASE="$(random_hex)" \
  chopmark init --dir "$work/data" --tables public.customers --port "$serve_port" --apply \
  --client claude --client-config "$work/client.json" > "$work/init.log" 2>&1 || {
    cat "$work/init.log" >&2
    exit 1
  }

# init wrote the agent's address and token into the client file. The token goes into a file
# of its own, which the bridge reads; it is never an argument.
node -e '
  const fs = require("fs");
  const entry = Object.values(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).mcpServers)[0];
  fs.writeFileSync(process.argv[2], entry.headers.Authorization.replace(/^Bearer /, ""), { mode: 0o600 });
  fs.writeFileSync(process.argv[3], entry.url);
' "$work/client.json" "$work/agent-token" "$work/agent-url"

chopmark serve --dir "$work/data" > "$work/serve.log" 2>&1 &
for _ in $(seq 1 150); do
  grep -q 'Review page:' "$work/serve.log" && break
  sleep 0.2
done
if ! grep -q 'Review page:' "$work/serve.log"; then
  echo "tools/glama/start.sh: chopmark serve did not become ready:" >&2
  cat "$work/serve.log" >&2
  exit 1
fi

export CHOPMARK_AGENT_TOKEN_FILE="$work/agent-token"
CHOPMARK_MCP_URL="$(cat "$work/agent-url")"
export CHOPMARK_MCP_URL
exec chopmark mcp 1>&3 3>&-
