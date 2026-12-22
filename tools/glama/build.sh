#!/usr/bin/env bash
# The build step of the container that an MCP directory builds to look at Chopmark's tools.
# It needs a Debian image with Node, and runs as root:
#
#   bash tools/glama/build.sh
#
# It installs Postgres from Debian, for the demo database of tools/glama/start.sh, and the
# released Chopmark from npm, in the version that server.json names.

set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
version=$(node -p 'require(process.argv[1]).version' "$root/server.json")

export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends postgresql
npm install -g "chopmark@${version}"
chopmark version
