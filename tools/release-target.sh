#!/bin/sh
# Builds Chopmark for one release target, on a machine of that target, checks the
# binary, and packs it with the licence into dist/chopmark-<version>-<target>.tar.gz.
# The release workflow runs it once per target, after the unit tests.
#
#   tools/release-target.sh <target>      for example x86_64-unknown-linux-gnu
#
# On Linux it fails if the binary needs a glibc newer than 2.28, so that it runs on
# every current long-term-support distribution (tools/release-linux.sh builds there).
set -eu
cd "$(dirname "$0")/.."
target=$1
max_glibc=2.28
version=$(sed -n '/^\[package\]/,/^\[/s/^version = "\(.*\)"$/\1/p' Cargo.toml)
host=$(rustc -vV | sed -n 's/^host: //p')
if [ "$host" != "$target" ]; then
    echo "tools/release-target.sh: this machine builds $host, not $target." >&2
    exit 1
fi
rustc --version
tools/build-release.sh
binary=${CARGO_TARGET_DIR:-target}/release/chopmark
said=$("$binary" version)
if [ "$said" != "$version" ]; then
    echo "tools/release-target.sh: the binary says version $said; Cargo.toml says $version." >&2
    exit 1
fi
case $target in
*-linux-gnu)
    objdump -p "$binary" | grep NEEDED
    needed=$(objdump -T "$binary" | grep -o 'GLIBC_[0-9][0-9.]*' | sed 's/^GLIBC_//' | sort -u -t. -k1,1n -k2,2n -k3,3n | tail -n 1)
    echo "Needs glibc $needed or later."
    if [ "$(printf '%s\n%s\n' "$needed" "$max_glibc" | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)" != "$max_glibc" ]; then
        echo "tools/release-target.sh: the binary needs glibc $needed; the limit is $max_glibc." >&2
        exit 1
    fi
    ;;
*-apple-darwin)
    otool -L "$binary"
    vtool -show-build "$binary"
    ;;
esac
name=chopmark-$version-$target
rm -rf "dist/$name" "dist/$name.tar.gz"
mkdir -p "dist/$name"
cp "$binary" LICENSE "dist/$name/"
COPYFILE_DISABLE=1 tar -C dist -czf "dist/$name.tar.gz" "$name"
rm -rf "dist/$name"
echo "Packed dist/$name.tar.gz"
