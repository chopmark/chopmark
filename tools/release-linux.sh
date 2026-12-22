#!/bin/sh
# Runs inside AlmaLinux 8 (glibc 2.28) for the release workflow: installs a C
# compiler and Rust, then runs tools/release-target.sh for this machine's target.
# Building on glibc 2.28 makes a binary that runs on glibc 2.28 and later.
#
#   docker run --rm -e RUSTUP_TOOLCHAIN -v "$PWD:/src/chopmark-release-build" -w /src/chopmark-release-build <almalinux:8 image> tools/release-linux.sh <target>
#
# rustup-init is checked against the SHA-256 below; rustup checks the toolchain it fetches.
set -eu
cd "$(dirname "$0")/.."
rustup_version=1.29.3
case "$(uname -m)" in
x86_64) sum=b1c8cb14e30889e7e2999e6b69e62d9e9b9ffc0f4df8180564d306d9680e6c55 ;;
aarch64) sum=9f608c142e0e38a78957d0661ba1dfaf0b6fb37184cfaa4b9a0aa57af6184282 ;;
*) echo "tools/release-linux.sh: no rustup-init checksum for $(uname -m)." >&2; exit 1 ;;
esac
dnf install -y --setopt=install_weak_deps=False gcc binutils tar gzip
ldd --version | head -n 1
curl --proto '=https' --tlsv1.2 -fsSL -o /tmp/rustup-init "https://static.rust-lang.org/rustup/archive/$rustup_version/$(uname -m)-unknown-linux-gnu/rustup-init"
echo "$sum  /tmp/rustup-init" | sha256sum -c -
chmod +x /tmp/rustup-init
export CARGO_HOME=/opt/cargo RUSTUP_HOME=/opt/rustup
# tools/build-release.sh fails if the binary holds $HOME. Root's home, /root, is
# also part of Chopmark's own text (~/.postgresql/root.crt), so use another.
export HOME=/home/release
mkdir -p "$HOME"
/tmp/rustup-init -y --no-modify-path --profile minimal --default-toolchain "${RUSTUP_TOOLCHAIN:?RUSTUP_TOOLCHAIN names the Rust version}"
PATH=$CARGO_HOME/bin:$PATH
export PATH
exec tools/release-target.sh "$1"
