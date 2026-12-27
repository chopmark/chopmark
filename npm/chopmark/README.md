# chopmark

Chopmark is a small local server that lets a coding agent read a Postgres database, or a MySQL database as a preview, and propose exact row changes, but not write them. A person approves each change on a local page.

To try it on a throwaway database, with the programs of Postgres 14 to 18 on your machine, run this yourself in a terminal, from a folder you trust:

```sh
npx -y chopmark demo
```

On your own database:

```sh
npx chopmark init --client claude
npx chopmark serve
```

This package holds a small launcher. npm also installs one of `@chopmark/darwin-arm64`, `@chopmark/darwin-x64`, `@chopmark/linux-x64` or `@chopmark/linux-arm64`, which holds the program for your computer. Nothing is downloaded when it runs, and no package has an install script.

It runs on macOS and on Linux with glibc 2.28 or later, on x64 and arm64. Source, documentation and checksums: https://github.com/chopmark/chopmark
