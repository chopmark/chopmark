# Releasing Chopmark

How a release is built, checked and published. Nothing here has been released yet.

## What a release is

A release is one version, the one in `Cargo.toml`. It ships:

- four archives, `chopmark-<version>-<target>.tar.gz`, each holding the `chopmark` binary and the licence;
- five npm packages: `chopmark`, a small launcher, and `@chopmark/darwin-arm64`, `@chopmark/darwin-x64`, `@chopmark/linux-x64` and `@chopmark/linux-arm64`, each holding one binary;
- `SHA256SUMS`, listing the archives and the npm tarballs.

`npx chopmark init` installs the launcher. npm installs only the platform package whose `os`, `cpu` and `libc` match the computer, because the four are optional dependencies of the launcher. The launcher runs that package's binary with the same arguments, standard streams, signals and exit code. No package has an install script, and nothing is downloaded when Chopmark runs.

## How each target is built

`.github/workflows/release.yml` builds every target on a GitHub-hosted runner of that target, from a clean checkout, with Rust 1.100.1 and `--locked`. Nothing is cached. Every action is pinned to a full commit.

| Target | Runner | Built where | Runs on |
|---|---|---|---|
| `aarch64-apple-darwin` | `macos-15` | on the runner | macOS 11 or later, Apple silicon |
| `x86_64-apple-darwin` | `macos-15-intel` | on the runner | macOS 11 or later, Intel |
| `x86_64-unknown-linux-gnu` | `ubuntu-26.04` | in an AlmaLinux 8 container | glibc 2.28 or later |
| `aarch64-unknown-linux-gnu` | `ubuntu-26.04-arm` | in an AlmaLinux 8 container | glibc 2.28 or later |

A program built against a glibc runs on that glibc and later ones. AlmaLinux 8 has glibc 2.28, so the Linux binaries run on RHEL, AlmaLinux and Rocky 8 and later, Debian 10 and later, Ubuntu 20.04 and later, and Amazon Linux 2023. They do not run on Amazon Linux 2 (glibc 2.26) or on Alpine (musl). `tools/release-target.sh` fails if a Linux binary needs a glibc newer than 2.28. The container image is pinned by its digest; `tools/release-linux.sh` installs gcc from AlmaLinux and Rust with `rustup-init`, checked against a pinned SHA-256.

Each job runs the unit tests on its runner before the build. The conformance suite runs on x86_64 Linux against PostgreSQL 16, with the x86_64 Linux release binary. Then one job extracts the four binaries from the archives, assembles the npm packages with `tools/npm-pack.mjs`, tests the launcher with `tools/npm-test.mjs`, and writes `SHA256SUMS`.

## Set up once

On npmjs.com:

1. Own the package name `chopmark` and the organisation `@chopmark`.
2. For each of the five packages, add a trusted publisher: GitHub Actions, owner `chopmark`, repository `chopmark`, workflow `release.yml`, no environment. Then the workflow can publish with a short-lived token from GitHub, and no npm token is stored anywhere.
3. npm adds a trusted publisher in a package's settings, so the package must exist first. If npmjs.com does not let you add one before the first version, publish a placeholder `0.0.0` of each package once from your own machine (a `package.json` and a README that says it is a placeholder), add the trusted publisher, then run `npm deprecate <name>@0.0.0 "placeholder"`.
4. In each package's settings, under publishing access, require two-factor authentication and disallow tokens. Then only the workflow, or you with your second factor, can publish.

On GitHub: nothing secret. No token or secret is stored in the repository. The repository must be public before the first npm publish (see below). Once it is public, consider a tag ruleset that lets only you create tags matching `v*`, because pushing such a tag publishes.

## Release steps

1. On `main`, set the new version in `Cargo.toml`, run `cargo build` so that `Cargo.lock` records it, and merge.
2. Run a dry run on that commit: Actions, `release`, Run workflow, on `main`. Wait until every job is green. Download the `release` artifact and look at it.
3. Tag the same commit and push the tag:

   ```sh
   git tag v0.2.0 <commit>
   git push origin v0.2.0
   ```

4. The workflow checks that the tag names the version in `Cargo.toml` (otherwise it stops before building), builds and tests everything again, publishes the four platform packages and then the launcher, and makes a draft GitHub release with the archives, the npm tarballs and `SHA256SUMS`.
5. Check the result from a clean machine: `npx chopmark@0.2.0 version`, and `npm view chopmark@0.2.0`. Then publish the draft release on GitHub.

If the publish job stops part of the way, use "Re-run failed jobs". A package already published with the same tarball is skipped; one published with other contents stops the job. npm never lets a version be published twice, so a bad release is fixed with a new version, and the bad one is deprecated with `npm deprecate`.

A version with a hyphen (`0.3.0-rc.1`) is published under the npm tag `next`, not `latest`.

## Provenance while the repository is private

npm records provenance only when the source repository is public: the record goes into a public log, and it names the repository and the commit. While this repository is private, the "Publish to npm" job stops at its first step, says why, and publishes nothing. The draft GitHub release is still made. Make the repository public, then re-run the failed job; it reads the repository's visibility again.

## What the dry run proves, and what it cannot

A dry run (Run workflow, or a push to a branch named `release-test/<anything>`) does everything except the last two jobs, and keeps the results as workflow artifacts for 30 days.

It proves that every target builds on its own kind of machine from a clean checkout with the pinned compiler and the locked dependencies; that the unit tests pass on all four; that the x86_64 Linux release binary passes the conformance suite against PostgreSQL 16; that each binary prints the version in `Cargo.toml` and holds none of the build machine's paths; that the Linux binaries need no glibc newer than 2.28; that each npm tarball holds exactly its expected files; and that the launcher, installed offline from the tarballs, passes on arguments, output, exit codes and signals, and says one clear sentence when its platform package is missing or the platform has no build.

It cannot prove:

- that npm accepts the packages: the names, the trusted publishers and provenance are checked only by a real publish;
- that the draft release is made: that needs a tag and write access to the repository;
- that the launcher works on macOS x64 and Linux arm64: the dry run installs and runs only the linux-x64 package (and `tools/npm-test.mjs` can be run by hand on a Mac);
- that the conformance suite passes on macOS or on arm64 Linux: it runs only on x86_64 Linux;
- that macOS lets a person open a downloaded binary: the binaries are not signed or notarised.

## How a user checks a download

An archive from the GitHub release: download `SHA256SUMS` from the same release and run

```sh
sha256sum -c SHA256SUMS --ignore-missing          # Linux
shasum -a 256 -c SHA256SUMS --ignore-missing      # macOS
```

This shows the file is the one listed on the release page. It does not show who made the list; signed checksums are not done yet.

An npm package: npmjs.com shows a provenance section that links each version to this repository, the workflow run and the commit it was built from. In a project that has Chopmark installed, `npm audit signatures` checks the registry's signatures and the provenance. The npm tarballs on the release page are the ones that were published: their SHA-512 is what `npm view chopmark@<version> dist.integrity` shows, and their SHA-256 is in `SHA256SUMS`.

## Not done yet

- Apple signing and notarisation. macOS may refuse to open a binary downloaded with a browser; one installed with npm or downloaded with `curl` is not marked as downloaded.
- A Homebrew formula.
- Windows. `chopmark serve` does not run on Windows yet.
- Linux with musl (Alpine).
- Signed checksums, or signed build records for the archives.
- Reproducible builds: two builds of the same commit are not byte for byte the same.

## Keeping the pins current

- Rust: `RUSTUP_TOOLCHAIN` in both workflows.
- `rustup-init`: the version and the two SHA-256 sums in `tools/release-linux.sh`, from `https://static.rust-lang.org/rustup/archive/<version>/<arch>-unknown-linux-gnu/rustup-init.sha256`.
- The AlmaLinux 8 image: its digest in `release.yml` (the `Docker-Content-Digest` of `almalinux:8`).
- Actions: each commit, with its version in the comment beside it (`gh api repos/<action>/git/ref/tags/<version>`).
