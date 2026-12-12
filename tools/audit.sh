#!/bin/sh
# The dependency audit (design section 15.3): every crate in Cargo.lock is
# checked against the RustSec advisory database, and the dependencies are
# counted. Exit status 1 when a crate has a known vulnerability.
#
# cargo-audit, pinned, is installed once into .tools/ (ignored by git); the
# advisory database is fetched into .tools/advisory-db. Nothing is installed
# outside this folder. Only the advisory database is downloaded; nothing about
# this project is sent anywhere.
#
#   tools/audit.sh
set -eu
cd "$(dirname "$0")/.."
version=0.23.0
tools=$(pwd)/.tools
audit=$tools/bin/cargo-audit
if ! [ -x "$audit" ] || ! "$audit" audit --version 2>/dev/null | grep -q "$version"; then
    echo "Installing cargo-audit $version into .tools/ (once; it takes a few minutes)."
    build=$(mktemp -d "${TMPDIR:-/tmp}/chopmark-cargo-audit.XXXXXX")
    CARGO_TARGET_DIR=$build cargo install --locked --quiet --root "$tools" cargo-audit --version "=$version"
    rm -rf "$build"
fi
echo "Direct dependencies (Cargo.toml):"
cargo tree --locked -e normal --depth 1 --prefix none | tail -n +2 | sort -u | sed 's/^/  /'
direct=$(cargo tree --locked -e normal --depth 1 --prefix none | tail -n +2 | sort -u | wc -l | tr -d ' ')
total=$(cargo tree --locked -e normal --prefix none | sed 's/ (\*)$//' | sort -u | wc -l | tr -d ' ')
echo "Crates in the build for this platform: $total (direct: $direct), counting chopmark itself."
echo "Advisories:"
"$audit" audit --db "$tools/advisory-db" --file Cargo.lock
