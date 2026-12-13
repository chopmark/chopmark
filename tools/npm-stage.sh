#!/bin/sh
# Stages Chopmark's five npm packages from their tarballs: the four platform
# packages first, the launcher last. Staging makes nothing public; a maintainer
# approves each staged package with two-factor authentication, in the same order.
# The release workflow runs it on a tag; its dry run runs it with --dry-run.
#
#   tools/npm-stage.sh <dir> [--dry-run]      <dir> holds the tarballs from tools/npm-pack.mjs
#
# A package whose version is already public with the same tarball is skipped, and
# one public with other contents stops the script. npm refuses to stage a version
# that is already staged; then the script goes on with the others, and at the end
# says which failed and how to check them. It ends by printing the approval
# commands, and writes them to the GitHub job summary when there is one.
set -eu
# An absolute path: npm reads a relative one such as dist/x.tgz as a GitHub repository.
dir=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."
dry=${2:-}
case $dry in '' | --dry-run) ;; *) echo "usage: tools/npm-stage.sh <dir> [--dry-run]" >&2; exit 2 ;; esac
summary=${GITHUB_STEP_SUMMARY:-/dev/null}

# npm stage needs npm 11.15.0 and Node 22.14.0 or later (docs.npmjs.com/staged-publishing).
at_least() {
    node -e 'const [have, need] = process.argv.slice(1).map((v) => v.replace(/^v/, "").split(".").map(Number));
for (let i = 0; i < 3; i++) if (have[i] !== need[i]) process.exit(have[i] > need[i] ? 0 : 1);' "$1" "$2"
}
if ! at_least "$(npm --version)" 11.15.0 || ! at_least "$(node --version)" 22.14.0; then
    echo "tools/npm-stage.sh: npm stage needs npm 11.15.0 and Node 22.14.0 or later; this is npm $(npm --version) on Node $(node --version)." >&2
    exit 1
fi

version=$(sed -n '/^\[package\]/,/^\[/s/^version = "\(.*\)"$/\1/p' Cargo.toml)
tag=latest
case $version in *-*) tag=next ;; esac

approvals=""
failed=""
for name in @chopmark/darwin-arm64 @chopmark/darwin-x64 @chopmark/linux-x64 @chopmark/linux-arm64 chopmark; do
    file="$dir/$(echo "$name" | sed 's,^@chopmark/,chopmark-,')-$version.tgz"
    ours="sha512-$(openssl dgst -sha512 -binary "$file" | openssl base64 -A)"
    theirs=$(npm view "$name@$version" dist.integrity 2>/dev/null || true)
    if [ "$theirs" = "$ours" ]; then
        echo "$name@$version is already public with this tarball; skipped."
        continue
    elif [ -n "$theirs" ]; then
        echo "tools/npm-stage.sh: $name@$version is already public with other contents; stopping." >&2
        exit 1
    fi
    if out=$(npm stage publish "$file" --provenance --access public --tag "$tag" $dry); then
        echo "$out"
        id=$(echo "$out" | sed -n 's/^+ .* (staged with id \([0-9A-Fa-f-]*\))$/\1/p')
        approvals="$approvals
npm stage approve ${id:-<stage-id>}    # $name@$version"
    else
        failed="$failed $name"
    fi
done

{
    echo "### npm: staged with tag $tag${dry:+ (dry run: nothing was sent)}"
    echo
    echo "Check a staged tarball against SHA256SUMS (npm stage download <stage-id>), then approve in this order, with your second factor:"
    echo
    echo '```sh'
    echo "${approvals#?}"
    echo '```'
} | tee -a "$summary"

if [ -n "$failed" ]; then
    echo "tools/npm-stage.sh: staging failed for:$failed. If one is already staged from an earlier run, 'npm stage list <name>' (logged in as a maintainer) shows its id; check and approve it, or reject it and run this again." | tee -a "$summary" >&2
    exit 1
fi
