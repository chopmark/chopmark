# Releasing Chopmark

How a release is built, checked and published. Releases 0.2.0 and 0.3.0 were made this way.

Seen at the 0.3.0 release: for some minutes after a staged package is approved, npm can list the new version while its file still answers "Not found" (about five minutes for one of the five packages). An install made in that time leaves out the platform package without an error, and `npx` keeps that incomplete install in its cache. So wait a few minutes after the last approval before the check from a clean machine; if the launcher says the platform package is not installed, remove the `chopmark` folder under `~/.npm/_npx/` and run it again.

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

A program built against a glibc runs on that glibc and later ones. AlmaLinux 8 has glibc 2.28, so the Linux binaries run on RHEL, AlmaLinux and Rocky 8 and later, Debian 10 and later, Ubuntu 20.04 and later, and Amazon Linux 2023. They do not run on Amazon Linux 2 (glibc 2.26) or on Alpine (musl). `tools/release-target.sh` fails if a Linux binary needs a glibc newer than 2.28. The container image is pinned by its digest; `tools/release-linux.sh` installs gcc from AlmaLinux and Rust with `rustup-init`, checked against a pinned SHA-256. The container sees the source at `/src/chopmark-release-build`, a path none of Chopmark's own text holds, because `tools/build-release.sh` fails if the binary holds the source folder's path and Chopmark's web addresses hold `/chopmark`.

Each job runs the unit tests on its runner before the build. The conformance suite runs on x86_64 Linux against PostgreSQL 16, with the x86_64 Linux release binary. Then one job extracts the four binaries from the archives, assembles the npm packages with `tools/npm-pack.mjs`, tests the launcher with `tools/npm-test.mjs`, and writes `SHA256SUMS`.

## Set up once

npm's staging commands need npm 11.15.0 or later and Node 22.14.0 or later. The commands below run npm 11.21.3 through `npx`, so they work whatever npm you have. Log in first (`npx --yes npm@11.21.3 login`) as a member of the `@chopmark` organisation who can publish.

1. Create the four platform packages. npm sets a trusted publisher only on a package that exists, and `@chopmark/darwin-arm64`, `@chopmark/darwin-x64`, `@chopmark/linux-x64` and `@chopmark/linux-arm64` do not exist yet. Staging a placeholder creates each one. From a checkout of `main`:

   ```sh
   node tools/npm-placeholder.mjs /tmp/chopmark-placeholders
   for p in darwin-arm64 darwin-x64 linux-x64 linux-arm64; do
     (cd /tmp/chopmark-placeholders/$p && npx --yes npm@11.21.3 stage publish --access public --tag placeholder)
   done
   ```

   Each placeholder holds a `package.json` and a README, never a program. Each line ends with `(staged with id <stage-id>)`; keep the four ids. On npmjs.com each package now exists, with one public version, `0.0.0-stage`, which npm makes for a new package. The placeholder version, `0.0.0-placeholder`, waits under the package's staged versions and is not public. `chopmark` exists already.

2. For each of the five packages, on npmjs.com, add a trusted publisher in the package's settings: GitHub Actions; organisation or user `chopmark`; repository `chopmark`; workflow filename `release.yml`; environment name empty; and under allowed actions leave both boxes unticked. Then the workflow can stage and do nothing else, with a short-lived token from GitHub, and no npm token is stored anywhere. npm says a new trusted publisher must make its first successful publish within two days or it expires; its pages do not say whether staging counts. If the first release is later than that, add them again just before it.
3. In each of the five packages' settings, under publishing access, require two-factor authentication and disallow tokens.
4. Reject the four placeholders, with your second factor: `npx --yes npm@11.21.3 stage reject <stage-id>` for each id from step 1 (`npx --yes npm@11.21.3 stage list @chopmark/<platform>` shows them again). The public `0.0.0-stage` versions stay; they are harmless, because `chopmark` names its platform packages by exact version. Leaving the placeholders staged does no harm either, but they would sit in the review list.

On GitHub: nothing secret. No token or secret is stored in the repository. The repository must be public before the first release (see below). Once it is public, consider a tag ruleset that lets only you create tags matching `v*`, because pushing such a tag stages a release.

## Release steps

1. On `main`, set the new version in `Cargo.toml`, run `cargo build` so that `Cargo.lock` records it, set the same version in the listing files (below, "The listing files"), and merge. CI's `listings` job fails until they all name the version in `Cargo.toml`.
2. Run a dry run on that commit: Actions, `release`, Run workflow, on `main`. Wait until every job is green. Download the `release` artifact and look at it.
3. Tag the same commit and push the tag:

   ```sh
   git tag v0.2.0 <commit>
   git push origin v0.2.0
   ```

4. Wait for the run. It checks that the tag names the version in `Cargo.toml` (otherwise it stops before building), builds and tests everything again, stages the four platform packages and then the launcher, and makes a draft GitHub release with the archives, the npm tarballs and `SHA256SUMS`. Nothing is public yet. The summary of the "Stage on npm" job lists the five stage ids and the approval commands, in order.
5. Check at least one staged tarball against `SHA256SUMS` from the draft release:

   ```sh
   npx --yes npm@11.21.3 stage download <stage-id>     # writes chopmark-linux-x64-0.2.0-<stage-id>.tgz here
   shasum -a 256 chopmark-linux-x64-0.2.0-<stage-id>.tgz
   grep ' chopmark-linux-x64-0.2.0.tgz$' SHA256SUMS
   ```

   The two sums must be the same.
6. Approve the four platform packages, then the launcher, each with your second factor: `npx --yes npm@11.21.3 stage approve <stage-id>` in the order the summary gives, or Approve on npmjs.com in the same order. The launcher goes last so that it never names a platform package that is not public yet.
7. Check from a clean machine: `npx chopmark@0.2.0 version`, and the provenance section of each version on npmjs.com.
8. Publish the draft GitHub release.

If the staging job stops part of the way, use "Re-run failed jobs". A version already public with the same tarball is skipped; one public with other contents stops the job. A workflow cannot list staged packages (a trusted publisher may stage and nothing else), and npm refuses to stage a version that is already staged; so the job stages the rest and names the ones it could not. `npx --yes npm@11.21.3 stage list <name>` shows the staged one: check it against `SHA256SUMS` and approve it, or reject it and run the job again.

A version with a hyphen (`0.3.0-rc.1`) is staged under the npm tag `next`, not `latest`. A staged package's tag cannot be changed: reject it and stage it again. npm never lets a version be published twice, and a staged version holds its number, so a bad release is fixed with a new version.

## Listing in MCP directories

The files below list Chopmark in MCP directories, as a server that an agent's client starts with `npx -y chopmark@<version> mcp`. The npm package has `chopmark mcp` from 0.4.0 on, so submit nothing below before 0.4.0 is public on npm.

### The listing files

Each names the version in `Cargo.toml`, and `tools/listing-versions.mjs` (CI's `listings` job) checks that they do. 0.4.0 was the first version with `chopmark mcp`. The command they give works only once the version they name is public on npm, so it does not work between release step 1 and the publish. Release step 1 sets the new version in each:

- `server.json`: `version` and `packages[0].version`. The registry never takes the same version twice: a fix to metadata alone needs a new version, such as `0.4.0-1`.
- `gemini-extension.json`: `version`, and `chopmark@<version>` in `args`.
- `plugins/claude/.claude-plugin/plugin.json`: `version`. `plugins/claude/.mcp.json`: `chopmark@<version>` in `args`.
- `plugins/cursor/.cursor-plugin/plugin.json`: `version`. `plugins/cursor/mcp.json`: `chopmark@<version>` in `args`.
- `README.md`, "Connect an agent over stdio": `chopmark@<version>` in the five entries and in the two install links (one is URL-encoded JSON, the other base64 JSON; build each again from the entry of the same client). `docs/INTERFACE.md`, section 3: `chopmark@<version>` in the npm entry. These are not listing files, but the same check reads them: each names the version in `Cargo.toml`, and starts npx only as `/bin/sh -c 'cd / && exec npx -y chopmark@<version> mcp'`.

`plugins/claude/package.json` and `plugins/claude/package-lock.json` are not set in step 1. They lock what `npx -y chopmark@<version>` installs (the launcher and the four platform packages, each with its integrity value), so the Claude directory's scan can check it. A version can be locked only once it is public on npm, so they change after the publish (below). Until then they name the version before, and `tools/listing-versions.mjs` says so without failing.

`npm/chopmark/package.json` holds `mcpName`, `io.github.chopmark/chopmark`, the registry name in `server.json`; `tools/npm-pack.mjs` copies it into the published launcher, and the registry checks it there. The registry name is permanent. Publishing under `io.github.chopmark` needs an owner of the `chopmark` GitHub organisation.

At 0.4.0 the sentence that began "Until 0.4.0 is on npm" was removed from the README's "Connect an agent over stdio", and the status lines in the README and `docs/NOTES.md` were brought in line with the PostgreSQL versions CI has passed on.

### After the npm packages are approved

```sh
npm view chopmark@<version> mcpName              # io.github.chopmark/chopmark
npx -y chopmark@<version> mcp </dev/null; echo $?   # 0: the bridge starts, and exits when its input ends
```

Then lock the new version beside the Claude plugin, and commit both files:

```sh
cd plugins/claude
npm pkg set dependencies.chopmark=<version>
npm install --package-lock-only --ignore-scripts   # writes package-lock.json; installs nothing
cd ../.. && node tools/listing-versions.mjs
```

### The official MCP Registry

The npm version must be public first. With `mcp-publisher` (modelcontextprotocol.io/registry/quickstart), from the repository root:

```sh
mcp-publisher validate server.json
mcp-publisher login github --token "<token>"     # an owner of the chopmark organisation; a classic token with read:org,
                                                 # or a fine-grained one with Organization > Members > Read-only, and no repository scopes
mcp-publisher publish server.json
curl "https://registry.modelcontextprotocol.io/v0.1/servers?search=io.github.chopmark/chopmark"
mcp-publisher logout
```

The interactive `mcp-publisher login github` grants only a personal namespace. In GitHub Actions, `mcp-publisher login github-oidc` is the other way. The registry is a preview, and says that its data may be reset.

### Each listing

- **Claude directory.** The plugin is `plugins/claude` (its icon is `.claude-plugin/icon.png`, a copy of `docs/assets/icon-1024.png`). First time: on claude.ai/directory/manage, Submit new, Plugin bundle, repository `chopmark/chopmark`, plugin path `plugins/claude`; Validate; answer the data handling and compliance pages; keep the GitHub push webhook, choose whether passing versions publish themselves, and submit for review. `claude plugin validate ./plugins/claude` checks the folder locally.
- **Chopmark's own marketplace.** `.claude-plugin/marketplace.json` at the repository root names the plugin in `plugins/claude`, so `/plugin install chopmark --marketplace chopmark/chopmark` works in Claude Code with no review by anyone. It carries no version; the plugin's own `plugin.json` does. `claude plugin validate .` checks it.
- **Cursor Marketplace.** The plugin is `plugins/cursor`. First time: submit the repository at cursor.com/marketplace/publish. Every plugin and every update is reviewed by hand. If the repository ever holds more than one Cursor plugin, add `.cursor-plugin/marketplace.json` at the root, naming `plugins/cursor`.
- **Gemini CLI extensions gallery.** It reads `gemini-extension.json` at the repository root, in repositories with the topic `gemini-cli-extension`, and looks for updates by the latest GitHub release tag. Add the topic once. Whether the gallery still takes new extensions has not been confirmed.
- **Glama.** It reads `glama.json` at the repository root, which names the maintainer's GitHub account. First time: Add MCP Server on glama.ai/mcp/servers with the repository URL, then claim the listing at its `/admin` page.
- **awesome-mcp-servers** (`punkpeye/awesome-mcp-servers`). First time, after Glama: a pull request that adds one line to the Databases section, with the Glama link.
- **mcpservers.org.** First time: the form at mcpservers.org/submit, with the registry name.
- **GitHub MCP Registry** (github.com/mcp). Look a few days after publishing to the official registry; if Chopmark is not there, write to GitHub as its blog of October 2025 says.

The README has two install links, in "Connect an agent over stdio": one for VS Code and one for Cursor. Both name the version, so both change at each release (step 1). An earlier form of the VS Code link was followed to its `vscode:` address; neither link was tried in its present form inside a client. A VS Code link by registry name (`vscode:mcp/by-name/io.github.chopmark/chopmark`) was drafted and not tested; it is not in the README.

## Provenance while the repository is private

The workflow stages with `--provenance`. In npm 11.15.0, `npm stage publish` is `npm publish` sent to the registry's staging route, so it makes and sends provenance the same way. npm's pages do not say whether the provenance is kept when a staged package is approved: look at the provenance section of the first approved version on npmjs.com. npm makes provenance only when the source repository is public: the record goes into a public log, and it names the repository and the commit. While this repository is private, the "Stage on npm" job stops at its first step, says why, and stages nothing. The draft GitHub release is still made. Make the repository public, then re-run the failed job; it reads the repository's visibility again.

## What the dry run proves, and what it cannot

A dry run (Run workflow, or a push to a branch named `release-test/<anything>`) does everything except the last two jobs (it stages nothing, and runs the staging command only with `--dry-run`), and keeps the results as workflow artifacts for 30 days.

It proves that every target builds on its own kind of machine from a clean checkout with the pinned compiler and the locked dependencies; that the unit tests pass on all four; that the x86_64 Linux release binary passes the conformance suite against PostgreSQL 16; that each binary prints the version in `Cargo.toml` and holds none of the build machine's paths; that the Linux binaries need no glibc newer than 2.28; that each npm tarball holds exactly its expected files; and that the launcher, installed offline from the tarballs, passes on arguments, output, exit codes and signals, and says one clear sentence when its platform package is missing or the platform has no build; and that `npm stage publish --dry-run` accepts each tarball with its tag (npm checks the manifest, the tag rules and the versions already public, and sends nothing).

It cannot prove:

- that npm stages the packages: the trusted publishers, the login by OIDC and provenance are checked only by a real staging;
- that a staged tarball downloads exactly as it was sent, and that approving it publishes it with its provenance;
- that the draft release is made: that needs a tag and write access to the repository;
- that the launcher works on macOS x64 and Linux arm64: the dry run installs and runs only the linux-x64 package (and `tools/npm-test.mjs` can be run by hand on a Mac);
- that the conformance suite passes on macOS or on arm64 Linux: it runs only on x86_64 Linux;
- that macOS lets a person open a downloaded binary: the binaries are not signed or notarised.

## How a user checks a download

No install scripts run: no npm package of Chopmark has one, and the archives hold the binary and its licence.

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
