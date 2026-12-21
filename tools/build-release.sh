#!/bin/sh
# Builds the release binary without the build machine's paths in it (design
# section 15.3), and checks that none is left.
#
# Rust records the source path of every crate for panic messages. Those paths
# would name this machine's home folder (and so its user). They are rewritten:
# the crates registry becomes /cargo, the toolchain /rustup, this folder /chopmark.
# The C of the cryptography (aws-lc-sys) maps its own source paths when it is
# built; the check below covers it too.
#
# The release binary has MySQL support (the cargo feature mysql), as a preview (ruling R8 of the
# owner's decisions). A build from source without the feature serves Postgres alone.
#
#   tools/build-release.sh          builds target/release/chopmark (or $CARGO_TARGET_DIR/release/chopmark)
set -eu
cd "$(dirname "$0")/.."
here=$(pwd)
cargo_home=${CARGO_HOME:-$HOME/.cargo}
rustup_home=${RUSTUP_HOME:-$HOME/.rustup}
sep=$(printf '\037')
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$cargo_home=/cargo$sep--remap-path-prefix=$rustup_home=/rustup$sep--remap-path-prefix=$here=/chopmark"
export CARGO_ENCODED_RUSTFLAGS
cargo build --release --locked --features mysql
binary=${CARGO_TARGET_DIR:-$here/target}/release/chopmark
found=0
for path in "$here" "$cargo_home" "$rustup_home" "$HOME"; do
    if LC_ALL=C grep -a -F -q "$path" "$binary"; then
        echo "tools/build-release.sh: $binary still contains the path $path" >&2
        found=1
    fi
done
if [ "$found" -ne 0 ]; then
    exit 1
fi
echo "Built $binary ($(wc -c < "$binary" | tr -d ' ') bytes); it contains none of this machine's paths."
