#!/usr/bin/env bash
# Releases 0.2.0 and 0.3.0 for the conformance suite's upgrade cases, in CI on x86_64 Linux:
# old-record.test.ts runs a 0.2.0 binary, seal-upgrade.test.ts a 0.3.0 one; without them those
# cases skip. The archives are this repository's own public release files, so no token is used.
# Each must match the SHA-256 written here, copied from that release's SHA256SUMS, before
# anything in it is unpacked. Each binary goes to $HOME/.cache/chopmark-test/chopmark-<version>.
set -euo pipefail

fetch() {
  local version=$1 digest=$2
  local name="chopmark-$version-x86_64-unknown-linux-gnu"
  local archive="$RUNNER_TEMP/$name.tar.gz"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 \
    --output "$archive" "https://github.com/chopmark/chopmark/releases/download/v$version/$name.tar.gz"
  echo "$digest  $archive" | sha256sum --check --strict -
  mkdir "$RUNNER_TEMP/$name"
  tar -xzf "$archive" -C "$RUNNER_TEMP/$name" --strip-components=1 "$name/chopmark"
  mkdir -p "$HOME/.cache/chopmark-test"
  install -m 0755 "$RUNNER_TEMP/$name/chopmark" "$HOME/.cache/chopmark-test/chopmark-$version"
  test "$("$HOME/.cache/chopmark-test/chopmark-$version" version)" = "$version"
}
fetch 0.2.0 a772f0f65696cf50c8ca707b8803a96051a445de46f5b1daaf86b0ab4f7cf354
fetch 0.3.0 14af45f54806976f4bf195e966c3c8f17bd6e46864175bd5b4fa962881604678
