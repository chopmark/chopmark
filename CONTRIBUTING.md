# Contributing

Thank you for wanting to help. Chopmark has one maintainer, who may decline a change that is outside the project's scope. Please keep pull requests small.

## Build

You need Rust 1.89 or later and a C compiler. Then:

```sh
tools/build-release.sh      # cargo build --release --features mysql
```

The README's "Build and run from source", under [Install](README.md#install), has the details. A build without `--features mysql` serves Postgres alone.

## Run the tests

Unit tests:

```sh
cargo test
```

One unit test needs the `openssl` program on the `PATH` (OpenSSL 3 or later; on macOS, `/usr/bin/openssl` is LibreSSL, so put Homebrew's first).

The conformance suite drives a built binary from outside:

```sh
tools/build-release.sh
cd conformance && npm ci && cd ..
node conformance/run.mjs
```

It needs Node 22.18 or later, the Postgres programs `initdb` and `pg_ctl` (set `CHOPMARK_TEST_PG_BIN` if they are not in the default place), the contrib extensions and `openssl` 3.4 or later. The suite starts its own throwaway Postgres clusters in temporary directories, on random ports bound to 127.0.0.1, and removes them afterwards. It is not pointed at a database of yours.

[docs/TESTING.md](docs/TESTING.md) has the full list of what the tests need.

## Rules

- There is one maintainer. Said plainly, so you know who decides.
- There is no contributor licence agreement and no sign-off line. The licence's own contribution clause covers your contribution.
- A change in behaviour comes with a test that covers it. A bug fix comes with a test that failed before the fix.
- Open an issue with a short design note before writing code, but only for changes to: database privileges and grants; how SQL is built; the approval and session rules; or what the MCP tools can do. The maintainer may waive this for a small fix.
- Security reports stay private. See [SECURITY.md](SECURITY.md).
- Write in plain English. Keep pull requests small.
- The maintainer may decline a change that does not fit the project's scope.

## Where things go

- Questions: [Discussions](https://github.com/chopmark/chopmark/discussions).
- Bugs: [Issues](https://github.com/chopmark/chopmark/issues). If a table you expect to work is not supported, use the "table not supported" template.
- Vulnerabilities: private reporting, as [SECURITY.md](SECURITY.md) says.

There is no chat server.

## What the project will not accept

- An agent that writes without a person's review.
- Telemetry.
- Any network connection except to your database.
- Changing a database value on the way, instead of passing Postgres's own text.

## Conduct

See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
