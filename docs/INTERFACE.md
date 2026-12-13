# Chopmark: the interface

This is the contract an implementation must match. The TypeScript prototype (slice 1, now in `prototype/`) defined it; design section 14 amended it; the Rust build (slice 2) implements it; design section 15 (slice 3: the outside code review, encrypted connections, the review page) amended it again, design section 16 (slice 4: the second outside review) once more, design section 17 (slice 5: the third outside review) after that, design section 18 (slice 6: the fourth outside review) next, design section 19 (slice 7: the fifth outside review) and design section 20 (slice 8: the sixth outside review) after that, and design section 21 (slice 9, launch scope 0.1: plain tables and verified encryption only) most recently. The conformance suite in `conformance/` drives only what is described here: the command line, the HTTP routes, the MCP endpoint, the files in the data directory, and the database.

Words used below: a **cell** is Postgres's text for one value, or `null`. Cells are never numbers, booleans or objects, anywhere. The text is the **one text form** of design section 14: the type's own output text, what Postgres sends in text format and what `COPY` writes. A boolean is `t` or `f`; `char(n)` keeps its padding. Nothing is compared with `::text`, which gives other texts for some types (`true`, unpadded `char(n)`).

## 1. Command line

```
chopmark init  [options]
chopmark serve [options]
chopmark help        (also --help, -h)
chopmark version     (also --version)
```

Options take a value as `--name value` or `--name=value`. List options accept a comma-separated list and may be repeated. An unknown option, a missing value, or an unknown command is a usage error.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Success. For `serve`: stopped by SIGINT or SIGTERM. |
| 1 | Refused or failed. The reason is on standard error, or for refusals of `init`'s checks on standard output. |
| 2 | Usage error. Standard error says `chopmark: <message>` and `Run "chopmark help" for usage.` |

### Options

| Option | Commands | Meaning |
|---|---|---|
| `--dir <path>` | both | Data directory. Default: `CHOPMARK_DIR`, else `./.chopmark`. |
| `--tables <schema.table,...>` | init | Tables to give Chopmark. Without it, init lists the tables and asks (needs a terminal). |
| `--role-prefix <name>` | init | Roles are `<name>_reader` and `<name>_writer`. Default `chopmark`. Lower-case letters, digits, `_`. |
| `--port <n>` | both | init: the port written into the configuration (default 7420). serve: the port to listen on (default: `CHOPMARK_PORT`, else the configured port). |
| `--approver <label>` | init | Name recorded on receipts. Default: the operating-system user name. |
| `--retention-days <n>` | init | Keep decided changes this many days. Default 30. |
| `--client claude` | init | Write the MCP client configuration for Claude Code. Only `claude` is accepted. |
| `--client-config <path>` | init | Where to write it. Default `./.mcp.json` (relative to the directory init runs in). |
| `--apply` | init | Run the SQL without asking to type `apply`. |
| `--replace` | init | Set up again over an existing configuration (new role passwords, new grants, new token). When the configuration was for another database, its change records are moved aside (section 4). |

Names in `--tables` are split on `.`; names containing a dot cannot be given by flag.

Removed options (design section 21.2). These four are refused by name, with either command, in either form (`--name value` or `--name=value`), as a usage error (exit 2), before anything is read, asked or connected to: `chopmark: The option --<name> was removed: <reason> not supported in this release.` The reasons:

| Option | Message after `was removed: ` |
|---|---|
| `--acknowledge-trigger` | `changing a table with a trigger that runs on update is not supported in this release.` |
| `--automatic` | `changing a table whose columns a trigger sets on update is not supported in this release.` |
| `--accept-unseen-effects` | `changing a table where code Chopmark cannot show runs on update is not supported in this release.` |
| `--allow-unencrypted-remote-database` | `a database on another machine is reached only with sslmode=verify-full, and an unencrypted connection to one is not supported in this release.` |

`chopmark help` does not list them. Nothing else takes their place: no option, setting or environment variable makes an unsupported table supported, or lets a weaker mode reach another machine.

### Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `CHOPMARK_DATABASE_URL` | init | Connection string (`postgres://` or `postgresql://` URL), as described below. Without it, init asks with a hidden prompt (needs a terminal). |
| `CHOPMARK_PASSPHRASE` | init | Approval passphrase, at least 12 characters. Without it, init asks twice with a hidden prompt. |
| `CHOPMARK_DIR` | both | Data directory. |
| `CHOPMARK_PORT` | serve | Port to listen on. |
| `CHOPMARK_LIMIT_<NAME>` | both | Override one limit (section 9) with a positive whole number. `NAME` is the limit's name in upper snake case, for example `CHOPMARK_LIMIT_MAX_IMAGE_BYTES`. |
| `HOME` | both | The per-user root certificate file is `$HOME/.postgresql/root.crt` (section 1, connection strings). |
| `SSL_CERT_FILE`, `SSL_CERT_DIR` | both | When set, the operating system's trusted roots are read from these instead of the system's store. Only `verify-full` uses those roots (section 1, connection strings). |

### Connection strings and encryption (design sections 15.2, 16.1 and 20)

A connection string names one host (a `host=/path` parameter names a Unix socket directory). A parameter Chopmark would not honour exactly as PostgreSQL documents it is refused, never silently ignored (design sections 16.1 and 17, finding 3). Also refused, each with a sentence that says why: a value PostgreSQL does not know for any parameter below (`The connection string sets <name> to a value that is not a value Postgres knows for <name> (<the values it knows>). ...`); a parameter given twice, or given in the address and again as a parameter (`The connection string gives "<name>" twice ...`, or `gives a parameter twice` when the name is not one Postgres knows: PostgreSQL's own client uses the last one); a `#` anywhere (`The connection string holds a #. ...`: PostgreSQL reads it as part of the value it is in, so a `#` in a password is written `%23`); an `@` after the first `/` or `?` (`The connection string has an @ after its first / or ?. ...`: the user and password part ends at the last `@` before them, so a password holding an unencoded `/`, `?` or `@` would be read in part as the host, the port, the database name or a parameter; such characters, and an `@` in a database name or parameter, are written `%2F`, `%3F`, `%40`); text after a bracketed address other than a port (`The connection string has text after a bracketed address that is not a port. ...`); an IPv6 address without brackets; a port that is not a number from 0 to 65535 (`The port in the connection string is not a number ...`).

No refusal and no other message shows any text of the connection string other than the names of parameters PostgreSQL knows and the values Chopmark lists as known: a value Postgres does not know, a parameter name it does not know, a port or a host that could not be read are described, never repeated, because part of a password can end up in any of them when it is not written as PostgreSQL expects (design section 18, finding 6). Where a connection is described, the description is built from the parsed fields that are not secret: `<database> on <host>:<port> as <user>`. The connection string itself is never printed, redacted or not. Parameters:

- Used: `host`, `port`, `user`, `password`, `dbname`, `sslmode`, `sslrootcert`, `sslsni` (`0` sends no server name in the handshake), `keepalives` (TCP keepalives, on unless `0`, as in libpq), `connect_timeout` (seconds; `0` or less waits as long as it takes, `1` counts as `2`, as in libpq; it replaces Chopmark's own connection timeouts). `sslsni=0`, `keepalives=0` and `connect_timeout` are kept in the roles' connection strings.
- Accepted, because Chopmark does exactly what they ask: `fallback_application_name` (Chopmark always names its sessions, so libpq too would not use it), `client_encoding` naming UTF-8 (`UTF8`, `utf-8`, `unicode`), `sslcompression=0`, `load_balance_hosts=disable`, `channel_binding=disable|prefer` (Chopmark does no channel binding, as a libpq built without it), `gssencmode=disable|prefer` (likewise for GSSAPI), `target_session_attrs=any`, `sslnegotiation=postgres`, `ssl_min_protocol_version` up to `TLSv1.2` (Chopmark never uses less than TLS 1.2), `ssl_max_protocol_version=TLSv1.3`, `sslcertmode=disable|allow` (Chopmark sends no client certificate), `sslsni` `0` or `1`, `sslcompression=0`.
- Refused with a sentence that names them: `application_name` (Chopmark names its own sessions, such as `chopmark apply`), `keepalives_idle`, `keepalives_interval`, `keepalives_count`, `tcp_user_timeout` (Chopmark turns keepalives on or off but does not set their timings), `sslcompression=1`, `load_balance_hosts=random`, `client_encoding` other than UTF-8, `channel_binding=require`, `sslcert`, `sslkey`, `sslpassword`, `sslcrl`, `sslcrldir`, `sslkeylogfile`, `require_auth`, `krbsrvname`, `gsslib`, `gssdelegation`, `service`, `servicefile`, `passfile`, `hostaddr`, `options`, `replication`, `requirepeer`, `min_protocol_version`, `max_protocol_version`, `oauth_issuer`, `oauth_client_id`, `oauth_client_secret`, `oauth_scope`, `gssencmode=require`, other values of the ones above, more than one host. Any other parameter is refused as unknown (Postgres refuses unknown parameters too), without its name: `The connection string has a parameter that neither Chopmark nor Postgres knows ... Chopmark does not show its name: it may be part of a password whose & or = was not written as %26 or %3D. ...`.

`sslmode`:

| Value | Meaning |
|---|---|
| (none) | `disable` for this machine (a Unix socket, `localhost`, a loopback address); `verify-ca` for this machine, other than a Unix socket, when `sslrootcert` names a file (PostgreSQL's own client would try encryption and, if the server has none, go on without it; Chopmark refuses instead); `verify-full` for any other host, and for any host when `sslrootcert=system`. |
| `disable` | No encryption. This machine only. Refused together with `sslrootcert` (`The connection string names a root certificate (sslrootcert) and asks for sslmode=disable, which turns encryption off. ...`). |
| `prefer` | Encrypt if the server agrees, checking no certificate; otherwise plain. This machine only. Refused together with `sslrootcert`, for the same reason; and init stops, changing nothing, when the per-user root certificate file below exists, because the roles' connection strings would name it (init step 1; design section 19, item 2). |
| `require` | Encrypt; check no certificate, unless there is a root file (`sslrootcert` naming a file, or the per-user file below): then it behaves as `verify-ca` (as Postgres does), and trusts only that file. This machine only. |
| `verify-ca` | Encrypt; the certificate must chain to a root in the root file (`sslrootcert`, or the per-user file below) and be valid now. Chopmark checks the chain and the validity itself and never looks at the host name. Without a root file it is refused before any connection is made; the operating system's roots are never used for it (below). This machine only. |
| `verify-full` | Encrypt; the certificate must chain to a trusted root (the root file's, or else the operating system's), be valid now, and name the host (a DNS name, or an IP address in its subject alternative names). The only mode accepted for a database on another machine, and its default. |
| `allow`, anything else | Refused. |

A database that is not on this machine is reached only with `verify-full` (design section 21.3). Any other mode, given or implied, is refused when the connection string is read, before any connection is made: by init for the developer's string, by init again for the roles' strings it builds, and by serve for the strings in its configuration. The message: `The connection string asks for sslmode=<mode>, but <host> is not this machine, and <why>. Chopmark made no connection. For a database on another machine only sslmode=verify-full is accepted; sslmode=<mode> is not supported in this release.` `<why>` is, for `disable`: `with it the passwords and every value would cross the network unencrypted`; for `prefer`: `it checks no certificate and lets anyone between Chopmark and <host> turn encryption off unseen`; for `require`: `it does not check that the server's certificate names <host> (and without a root certificate file it checks no certificate at all)`; for `verify-ca`: `it checks who issued the server's certificate, but not that it names <host>`. (`allow` is refused for every host, as before; `sslrootcert=system` with a mode other than `verify-full` is refused first, as below.) The rule for this machine, and root certificate handling, are as before.

Which address a TCP connection goes to (design section 22.1): the host `localhost`, in any case, and an empty host (which becomes `localhost`) mean `127.0.0.1` and nothing else. The system resolver is not asked, `::1` is never tried unless the connection string names it (`[::1]`), and there is no second address to fall back to. A literal address is used as written. Only another machine's name is asked of the resolver, as before; Unix sockets do not change. When nothing answers for `localhost`, the message is `Could not connect to localhost:<port>: nothing answers at 127.0.0.1:<port> (<why>). Chopmark takes localhost to mean 127.0.0.1 and nothing else. If Postgres listens only on ::1, write [::1] as the host.` A plain TCP port on this machine cannot be proved to belong to Postgres; a Unix socket, or `sslmode=verify-full` with a root certificate, can (README).

The root file is the PEM file named by `sslrootcert`, else the per-user file `$HOME/.postgresql/root.crt` when it exists, as PostgreSQL's own client reads it (init writes its path into the roles' connection strings, except with `sslmode=disable`). Trusted roots, by mode (design section 20, item 1):

- `verify-ca`, and `require` with a root file: the root file's, and only those. The operating system's are never used: this check does not look at the host name, so with them any certificate the system trusts, issued to anyone for any name, would pass. Without a root file, `verify-ca` is refused before any connection is made (`sslmode=verify-ca needs a root certificate file, and none is given (no sslrootcert, and no ~/.postgresql/root.crt). ... Chopmark made no connection. Name the server's root certificate with sslrootcert=<file>, or use sslmode=verify-full.`); with `sslrootcert=system` it is refused as the next item says.
- `verify-full`: the root file's; the operating system's with `sslrootcert=system` (as in Postgres 16, a mode weaker than `verify-full` is then refused: `The connection string asks for sslmode=<mode> with sslrootcert=system. ...`); otherwise, when there is no root file, the operating system's. There libpq would refuse for want of a root file; Chopmark uses the system's, because `verify-full` also checks that the certificate names the host.

What PostgreSQL 16's own client does, in its documentation's words. On `sslrootcert` (https://www.postgresql.org/docs/16/libpq-connect.html): "This parameter specifies the name of a file containing SSL certificate authority (CA) certificate(s). If the file exists, the server's certificate will be verified to be signed by one of these authorities. The default is ~/.postgresql/root.crt." On `sslrootcert=system` (same page): "In most cases it is trivial for anyone to obtain a certificate trusted by the system for a hostname they control, rendering verify-ca and all weaker modes useless." On verifying the server (https://www.postgresql.org/docs/16/libpq-ssl.html): "To allow server certificate verification, one or more root certificates must be placed in the file ~/.postgresql/root.crt in the user's home directory." and "If the parameter sslmode is set to verify-ca, libpq will verify that the server is trustworthy by checking the certificate chain up to the root certificate stored on the client. [...] The SSL connection will fail if the server certificate cannot be verified." So `verify-ca` with no root file fails in PostgreSQL's own client too. Chopmark refuses it as well, before it connects.

An error while loading the operating system's roots is reported once on standard error (`chopmark: warning: while loading the operating system's trusted certificate authorities: <errors>. The <n> that loaded are used; ...`), not ignored. Postgres does not encrypt Unix socket connections, so `sslmode` and `sslrootcert` do not apply to them (as in PostgreSQL's own client). Encryption starts as Postgres's protocol says: the request (8 bytes), one byte of answer (`S` or `N`), then the TLS handshake (TLS 1.2 or 1.3, ALPN `postgresql`, with the server name unless `sslsni=0`). The cryptography is rustls's default provider, aws-lc-rs; it runs on any processor. Refusals, on standard error after `chopmark init: Could not connect to <database> on <host>:<port> as <user>: ` (the parsed fields that are not secret; design section 18, finding 6):

- `The server at <host>:<port> does not accept encrypted connections, and sslmode=<mode> needs one. Chopmark did not log in.`
- `The certificate of the server at <host>:<port> is not valid for the host name <host>. Chopmark did not log in. ...`
- `sslmode=verify-ca needs a root certificate file, and none is given (no sslrootcert, and no ~/.postgresql/root.crt). verify-ca checks who issued the server's certificate but not the host name in it, so with the operating system's certificate authorities it would accept a certificate anyone can get for a site of their own. Chopmark made no connection. Name the server's root certificate with sslrootcert=<file>, or use sslmode=verify-full.` (before any connection)
- `The certificate of the server at <host>:<port> was not issued by a certificate authority Chopmark trusts for this connection: one in the root certificate file (named by sslrootcert, or ~/.postgresql/root.crt), or, for sslmode=verify-full with no root file, one the operating system trusts. Chopmark did not log in.`
- `... has expired`, `... is not valid yet`, or `The encrypted connection to <host>:<port> could not be set up: <reason>. Chopmark did not log in.`

The login is a strict sequence (design sections 15.1, finding 5, and 16.1, "Login"). Chopmark never sends a password, or runs a statement, on a connection whose server has not proved itself. The server's first login request is judged by whose connection it is:

| Connection | The server asks for | Accepted when |
|---|---|---|
| reader, writer (serve, and init's check that they can log in) | SCRAM-SHA-256 | always (the final proof must then verify) |
| reader, writer | nothing (it lets them in at once), a cleartext password, an MD5 password | never |
| the owner's, at init | SCRAM-SHA-256 | the connection string has a password |
| the owner's | a cleartext or an MD5 password | the connection string has a password and the connection is encrypted with a verified certificate (`verify-ca` or `verify-full`, or `require` with a root file) |
| the owner's | nothing | the connection string has no password and the host is this machine (a socket, `localhost`, a loopback address) |
| any | GSSAPI, SSPI, Kerberos, SCM credentials | never |

A refused request ends the connection with nothing sent after the startup message (not even a goodbye). Messages: `The server let <user> in without asking for its password. Chopmark's roles log in only with SCRAM-SHA-256, ...`, `The server asks for a cleartext password for <user>. Chopmark's roles log in only with SCRAM-SHA-256, ...`, `The server let <user> in without asking for a password, although the connection string gives one. ...`, `The server at <host>:<port> let <user> in without asking for any password. Chopmark accepts that only from a server on this machine; ...`, `The server asks for a cleartext password. Sent that way, the password could be taken ... (sslmode=verify-ca or verify-full); it closed the connection without sending the password. ...` (or `an MD5 password`), and, with no password given, `The server asks for a password for <user>, but the connection string has none.` A SCRAM login whose server asks for fewer than 4096 iterations (Postgres's own default, and the least RFC 7677 allows), or gives no iteration count, is refused before any proof is computed or sent (design section 22.1): `The server asks for a SCRAM login with <n> iterations, fewer than 4096, which is Postgres's own default and the least the standard allows. A server that asks for so few may be trying to learn the password. Chopmark sent no proof and closed the connection.` A SCRAM login must end with the server's final message, verified, before anything else is sent; a server that says the login succeeded without it is refused (`The server said the login succeeded without proving that it knows the password ...`). A server that asks for another login method in the middle of one is refused, and nothing more is sent (`The server changed the login method in the middle of the login ...`). Channel binding is not done.

What the server sends during and after the login is bounded (design section 16.1, "Limits"): at most 64 different parameters (`ParameterStatus`), each message at most 4096 bytes; past either, the connection is closed (`The server sent parameter messages for more than 64 different parameters; ...`).

### `chopmark init`: steps and output

1. Read the connection string; connect; require Postgres 13 or later, and a server that is not a standby (`pg_is_in_recovery()`, asked with the identity; a standby stops init: `<database> on <host>:<port> is a standby server (Postgres says it is in recovery). ... Run init against the primary. Nothing was changed.`; design section 22.6). Record the role connected as (`CURRENT_USER`) as `operator` in the configuration (design section 22.2). Prints `Connected to <database> on <host>:<port> (Postgres <version>).` Then build the roles' connection strings (section 4: where the database is and how to reach it, with the root certificate this connection uses, the per-user file included) and read them back as serve will. One that Chopmark would refuse stops init before anything is asked or run, and nothing is changed (design section 19, item 2): standard error says `chopmark init: The connection strings for Chopmark's roles, made from this one, would be refused: <reason> Nothing was changed.`, exit 1. The case that can happen is `sslmode=prefer` while the per-user root certificate file exists: `chopmark init: This connection string asks for sslmode=prefer, and the per-user root certificate file <path> exists. The roles' connection strings would name that file, as PostgreSQL's own client uses it, but with sslmode=prefer the server can turn encryption off, so the certificate might never be checked, and Chopmark refuses that. Use sslmode=verify-ca or verify-full to check the server against that file, or sslmode=disable. Nothing was changed.`
2. **Before anything else is asked**, check what the connecting user can do and print:
   ```
   Checking what <user> can do:
     yes: can create roles
     yes: can create the schema "chopmark"          (or: can use the existing schema "chopmark")
     NO:  <problem>
   ```
   When `pg_catalog.pg_control_system()` is not granted to everyone, the writer could not read the server's system identifier, which is part of how Chopmark tells this database from another (design section 16.1, "Identity"): when the connecting user may grant it, the line `yes: can let the writer read the server's system identifier (pg_control_system() is not granted to everyone)` is printed and the SQL of step 7 grants it to the writer; otherwise it is a problem (`<user> cannot let the writer read the server's system identifier: ... Run init as a superuser, or have one run: GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO PUBLIC;`).
   Problems: cannot create roles (`<user> cannot create roles. A superuser can allow it with: ALTER ROLE "<user>" CREATEROLE;`); an existing role it cannot alter; an existing role with SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS; cannot create or use the schema `chopmark`; the system identifier above. Any problem: print `Nothing was changed. ...`, exit 1, change nothing.
   Then, when a `chopmark` schema exists already, it is checked from the catalogs before any statement reads or writes it or anything in it (design section 22.11): the schema and each of `chopmark.applied` and `chopmark.installation` that exists must be owned by the role running init, and each such table must be as init makes it (the marker table check of section 6, a table that is not there yet not counting). Otherwise init stops, running nothing: `A "chopmark" schema exists in this database already, and init will not run anything on it, because it is not as init would make it:`, the `  NO:  ...` lines (`the schema "chopmark" is owned by "<owner>", not by "<user>", the role running init`, `chopmark.installation has triggers (<names>)`, ...), and `Code left in it (a trigger, a rule, a default, a view) would run as the role running init. Nothing was changed. Drop it, or choose another database.`; no SQL is offered. This covers `init --replace` too.
3. Choose tables (flag, or numbered list and a question). In the numbered list, a name that more than one table reads as (`"a.b".c` and `a."b.c"`) is refused: `More than one table reads as "<name>"; give its number instead.`
4. Nothing is asked per table: no option of init makes an unsupported table supported (design section 21.1).
5. Print the report:
   ```
   Compatibility report
     <schema.table>: supported
     <schema.table>: NOT SUPPORTED (the agent can read it; Chopmark will refuse changes to it)
       - <reason>                       (one line per reason, see section 7)
       extensions whose code runs when a row is updated: <extension> (<where>, ...); ...   (design section 19; section 7, "Built in")
       column "<c>" cannot be changed: <why>
   ```
6. Check grant options on the chosen tables (SELECT; UPDATE for supported tables), USAGE on their schemas when PUBLIC lacks it, CONNECT on the database when PUBLIC lacks it. Problems: `  NO:  <user> cannot grant ...`, `Nothing was changed. ...`, exit 1.
7. Print `Chopmark will run this SQL as <user>:` and every statement on its own line, indented two spaces, ending in `;` (section 6). Passwords are shown as `'(a SCRAM-SHA-256 verifier; the password is stored only in Chopmark's configuration)'`.
8. Without `--apply`, ask `Type apply to run it, anything else to stop: ` on standard output and read one line from standard input (a terminal or a pipe). Anything but exactly `apply`: print `Nothing was changed.`, exit 1. End of input: same, exit 1. Then the approval passphrase (`CHOPMARK_PASSPHRASE`, or asked twice with a hidden prompt), hashed before any SQL runs, so that a mistyped one changes nothing.
9. Run all statements in one transaction. Then, in the same transaction, check that `chopmark.applied` and `chopmark.installation` are as init makes them (section 6, "The marker tables"; `CREATE TABLE IF NOT EXISTS` keeps a table that exists already as it is): any difference prints `chopmark init: chopmark.applied and chopmark.installation are not as init makes them:`, a line `  NO:  <difference>.` for each, `To put them right, an administrator can run:` and the SQL where there is some, then `... Nothing was changed: the SQL was rolled back.` on standard error; the SQL is rolled back; exit 1 (design section 18, finding 2). Then ask Postgres what each role can actually do (section 6, "What the roles can reach"). Anything Chopmark did not grant: print `Checking what the roles can reach, as Postgres decides it:`, a line `  NO:  <problem>.` for each, `To remove them, an administrator can run:` and the SQL that removes them, then `Nothing was changed: the SQL was rolled back. ...`; roll back; exit 1. Otherwise read the installation id, still in the transaction. When the directory holds a configuration for another database (its identity differs: section 4) and change records, those records will be moved aside at step 11, into `<dir>/moved-aside-<YYYY-MM-DDTHH-MM-SSZ>`, or that name followed by `-2`, `-3`, ... when it is taken; before the COMMIT is sent, init only checks that this folder can be made, by making it and removing it again (a folder that cannot be made rolls the SQL back: `... Nothing was changed: the SQL was rolled back.`; design section 16.1). Nothing in the data directory is changed before step 11. Then print `Done: roles, grants, chopmark.applied and chopmark.installation are in place.`, then, when there are any, what the roles can reach because it is granted to everyone:
   ```
   Chopmark's roles can also reach these, because they are granted to everyone (Chopmark cannot revoke it):
     <schema.table>: SELECT[, ...]
     <schema.table> (<column>, ...): SELECT[, ...]
   Functions anyone can run that run with their owner's rights (read can call them, and they are granted to everyone):
     <schema.function(argument types)>
   Functions anyone can run that are written in a language that is not sandboxed (read can call them; they can do what the server can):
     <schema.function(argument types)> (<language>)
   Extensions whose functions anyone can run (read can call them):
     <extension>: <n> function(s)
   Functions of the system catalogs that anyone can run, beyond what Postgres grants by default:
     <pg_catalog.function(argument types)>
   Large objects anyone can read or write (read can reach them with lo_get): <count> (<first oids>[, ...])
   Settings anyone may change:
     <setting> (<privileges>)
   ```
10. Log in as both roles, with the connection strings built at step 1 (with the reader's and writer's login rules); on failure explain (`The role <role> was created but cannot log in: ... (see pg_hba.conf). Fix that, then run init again with --replace.`) and exit 1, the data directory as it was. The writer reads the server's system identifier, which must be readable.
11. Write the data directory (section 4), as the last steps of init on it (design section 17, finding 2). Without records to move aside, the configuration is written atomically. With them, in this order, each file flushed and its folder after it: write the marker `<dir>/moving-aside.json`; write the new configuration as `<dir>/config.json.next`; make the moved-aside folder and copy the old `config.json` into it; move `<dir>/changes` into the folder; rename `config.json.next` over `config.json`, then flush the folder; remove the marker. A failure at any of these steps before the rename puts back what the earlier ones did, so the data directory is exactly as it was (`chopmark init: Chopmark could not move the old records aside and save the new configuration (<error>). The data directory <dir> is as it was, still set up for <label>.`). A failure after the rename (the flush, or removing the marker) puts nothing back: the new configuration is in place and the old records and configuration are in the folder, the marker stays, and init says so (`chopmark init: This data directory is now set up for <label>, and the old records and configuration are in <folder>, but Chopmark could not flush <dir> after saving the configuration (<error>), so a crash could still undo that save. The marker <dir>/moving-aside.json stays: serve will not start until it is settled, and says how.`; design section 18, finding 5). Then print `Configuration written to <dir>/config.json (...)` and, when records were moved aside, `This data directory held <n> change record(s) for another database (<label>: <difference>). They were moved to <folder>; serve will not show or apply them.`
12. With `--client claude`: write the client file (section 3) and print its path and a warning that it holds the agent token. Then add `/<file name>` to the `.gitignore` in the same directory as the client file (creating that `.gitignore` when absent; nothing is added when a line `<file name>` or `/<file name>` is already there), and ask git, in that directory, whether it tracks the file (`git ls-files --error-unmatch`) and whether it ignores it (`git check-ignore -q`), with `core.fsmonitor` off (design section 22.8). Print which of the three happened (`Created <dir>/.gitignore with /<name>`, `Added /<name> to <dir>/.gitignore`, `<dir>/.gitignore already lists <name>`), followed by `, so git will not pick it up.` only when git says it ignores the file. When git tracks it: `.`, then `WARNING: git already tracks <path>, so the agent token is now in a tracked file, and the next commit of it would record the token. A .gitignore entry does not apply to a tracked file. Stop tracking it (git rm --cached <name>) before you commit, or move the client file with --client-config.` When git does not ignore it all the same: `.`, then `git does not ignore <name> all the same (another rule may undo the entry), so it could be committed. Do not commit it.` When git gives no answer (not a repository, or git cannot be run): `. git gave no answer about the file (<why>).` Without `--client`, print the token once:
    ```
    MCP client settings (shown once):
      URL:    http://localhost:<port>/mcp
      Header: Authorization: Bearer <token>
    ```
13. When any chosen table is not supported, print `Some tables are not supported: the agent can read them, but Chopmark will refuse changes to them. No option of init changes that; only a change to the table itself can.`, then one line per such table, `  <schema.table>: <reasons, separated by "; ">.` No command or option that would make a table supported is printed (design section 21.2).
14. Print `Next: <program> serve` (with `--dir <dir>` unless the directory is `./.chopmark`). Exit 0.

`<program>` is the absolute path of the running program (design section 15.3), so that printed commands work from any folder.

Errors after step 1 print `chopmark init: <message>` on standard error and exit 1. An existing configuration without `--replace`: `<dir>/config.json already exists. Pass --replace ...`. When the data directory exists, init holds the same exclusive lock as serve (`<dir>/serve.lock`) for as long as it runs, so `init --replace` refuses while a serve uses the directory: `chopmark init: Another chopmark serve is already using <dir>. Stop it first, or give this one its own --dir.`, exit 1, nothing changed (design section 16.1). When the data directory holds `moving-aside.json` (an earlier init stopped during step 11), init refuses with the same message as serve (below), before it connects.

### `chopmark serve`: output

On Windows, serve does not start: `chopmark: Chopmark serve does not run on Windows yet: it cannot yet hold the exclusive lock on its data directory ...`, exit 1 (design section 15.1, finding 8).

Before anything else, serve reads the configuration. One written by an earlier build that holds a setting this release does not support is refused before the data directory is locked or the database reached (design section 21.2): any table with a non-empty `automaticColumns` or `acknowledgedTriggers`, or `acceptUnseenEffects: true`, and `allowUnencryptedRemoteDatabase: true`. Standard error says `chopmark: <dir>/config.json was written by an earlier version of Chopmark and holds settings that are not supported in this release: <what, separated by "; ">. Chopmark will not start with it, and a change reviewed under those settings is never applied. Set Chopmark up again with chopmark init --replace (with the same --dir).`, where `<what>` is `acknowledged triggers (<schema.table.trigger>, ...)`, `automatic columns (<schema.table.column>, ...)`, `accept unseen effects (<schema.table>, ...)` or `an unencrypted connection to a database on another machine (--allow-unencrypted-remote-database)`; exit 1. Empty lists and `false`, which earlier builds wrote for every table, hold nothing. A role's connection string that this release refuses (one an earlier build wrote for another machine with a mode other than `verify-full`) stops serve before it connects: `chopmark: The connection strings of Chopmark's roles in <dir>/config.json would be refused: <reason> Set Chopmark up again with chopmark init --replace (with the same --dir).`; exit 1. No connection string is shown.

First, under its lock: when the data directory holds `moving-aside.json` (init --replace stopped during its step 11: killed, or the machine went down), serve does not start (design section 17, finding 2). Standard error says `chopmark: init --replace stopped before it finished setting this data directory up for <new label> (it was set up for <old label>). Chopmark will not start until that is settled. What is there:`, one line saying how far it got (nothing moved yet; the records moved but the new configuration not saved; or everything done but removing the marker), and then, each followed on the next line by a shell command indented two spaces, `To go back to <old label> ..., run:` and `To finish setting up for <new label> ..., run:` (or, when nothing was moved yet, `To set it up for <new label>, go back as above, then run init --replace again.`); exit 1. A marker that cannot be read stops serve too, with a sentence saying what to look at. Then, when the configuration has no `operator` (it was made before design section 22.2), serve does not start: `chopmark: <dir>/config.json does not name the role that ran init (it was written by an earlier version of Chopmark), so Chopmark cannot tell which role may be a member of its roles and own its marker tables. Chopmark will not start with it. Set Chopmark up again with chopmark init --replace (with the same --dir).`, exit 1. Then, when the configuration has no `lockSecret` (it was made before slice 5), serve makes one, saves it in `config.json` and prints `This configuration had no secret for the keys of the database locks apply takes (it was made by an earlier version of Chopmark), so serve made one and saved it in <dir>/config.json.` (design section 17).

Then it checks that both roles can log in and that the database, as the writer sees it, is the one init saw (section 4: same name, database OID, system identifier and installation id; a value missing on either side is a difference); otherwise standard error says `chopmark: This is not the database Chopmark was set up for: <difference>.` and the exit code is 1. The same query asks `pg_is_in_recovery()`; on a standby server serve does not start (design section 22.6): `chopmark: Chopmark will not start: <database> on <host>:<port> is a standby server (Postgres says it is in recovery). A standby cannot be written, and its data can lag behind the primary's, so Chopmark previews, applies and decides outcomes only on the primary. Connect it to the primary.`, exit 1. Then checks `chopmark.applied` and `chopmark.installation` (section 6, "The marker tables"), and what the roles can reach, from the catalogs; `chopmark.installation` itself is read for the installation id only when both are as they should be (design section 22.11). Any difference stops it: standard error says `chopmark: chopmark.applied and chopmark.installation are not as init made them, so Chopmark will not start:`, the `  NO:  ...` lines and the SQL that puts them right where there is some, exit 1 (design section 18, finding 2). Then asks Postgres what both roles can reach (section 6); anything Chopmark did not grant stops it: standard error says `chopmark: Chopmark's roles can reach more than the tables they were given, so it will not start:`, the `  NO:  ...` lines and the SQL that removes them, exit 1. Then marks interrupted changes (section 8), removes expired changes, listens, and prints, in this order:

```
Connected: <database> on <host>:<port> / <schema.table>, <schema.table> (unsupported: <reasons>), ...
<the lines init prints about what is granted to everyone>                                                        (only when there is any)
<n> change(s) were being applied when Chopmark last stopped; their outcome is unknown until recovery finishes.   (only when n > 0)
Removed <n> decided change(s) older than <days> days.                                                           (only when n > 0)
MCP endpoint: http://localhost:<port>/mcp (bearer token required)
Review page: http://localhost:<port>
```

`Review page:` is printed last and means the server is ready. Recovery of unknown outcomes runs at start and every `recoveryIntervalMs`; retention runs at start and every hour. SIGINT or SIGTERM prints `Stopping.` and exits 0.

A port that is taken is reported in one sentence on standard error, exit 1: `chopmark: Port <n> on 127.0.0.1 is already in use, perhaps by another Chopmark. Stop the program using it, or choose another port with --port.` The same applies to `[::1]` when the machine has IPv6 and another program holds the port there (otherwise `localhost` could reach that program instead). A port below 1024 that may not be used: `chopmark: Chopmark is not allowed to listen on port <n> (ports below 1024 need special rights). Choose another port with --port.`

## 2. HTTP

`serve` listens on `127.0.0.1:<port>` and, when the machine has IPv6, `[::1]:<port>`. Nothing else.

### Rules for every request

- `Host` must be exactly one of `localhost:<port>`, `127.0.0.1:<port>`, `[::1]:<port>`. Otherwise `403`, body `Host not allowed.`
- `Origin`, when present, must be exactly one of `http://localhost:<port>`, `http://127.0.0.1:<port>`, `http://[::1]:<port>`. Otherwise `403`, body `Origin not allowed.` (`null` is not allowed.)
- Every response carries `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Cache-Control: no-store`, and `Content-Security-Policy: default-src 'none'; style-src 'sha256-<hash of the page's one style element>'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`.
- Plain-text error bodies are one line ending in a newline, `Content-Type: text/plain; charset=utf-8`.
- At most `maxHttpConnections` connections (both addresses together) are served at one time. Of them, 4 (at most half of `maxHttpConnections`) are kept for the person, so that idle connections cannot keep the person out of the review page (design sections 17 and 19). A connection that finds every other one taken gets a kept one. A kept connection serves one request and is then closed; its answer carries `Connection: close`, so no connection, the person's own included, sits idle on one. The request, headers and body, must arrive within 2 seconds of the connection opening. It is served when it carries the cookie of a session unlocked with the passphrase, or when it is one a person needs before unlocking: `GET /`, `GET /changes/<id>` (the passphrase page) and `POST /unlock` (design section 19, item 1). A `POST /unlock` without an unlocked session does not hold its kept connection until its whole body has arrived, within 0.5 seconds, carrying a valid session cookie and anti-forgery token; until then a newer connection can push it out, as one that has sent nothing can (design section 20, item 3). Any other request is answered `503`, `Chopmark is serving as many connections as it allows. Try again in a few seconds.`, with `Retry-After: 5`. When the kept ones are taken too, a new connection closes the oldest kept one that has sent nothing yet; when every kept one has sent its request, the new connection is closed at once, before anything is read from it.
- A connection is closed when it has waited 10 seconds for a request's headers: from when it opens, and between the requests of a kept-alive connection (an idle connection). A request's body must arrive within 10 seconds (on a kept connection, within the 2 seconds above); a body that takes longer is answered `408`, `The request body took too long to arrive.`, and the connection is closed (design section 16.1, "Limits").

### Routes

Reading anything about a change needs both the session cookie and the session's private path, `/s/<segment>/` (43 base64url characters, made when the session is unlocked; design section 15.1, finding 6). Cookies are not kept apart by port, so another program serving pages on this machine can receive the cookie; it never learns the path: no response to a request without the path names it, every link on the pages is relative, and no referrer is sent. The address given to the agent, `/changes/<id>`, shows the passphrase page.

| Method and path | Request | Responses |
|---|---|---|
| `POST /mcp` (also `GET`, `DELETE`) | `Authorization: Bearer <token>`; MCP streamable HTTP (section 3). | `401` with `WWW-Authenticate: Bearer` when the token is missing or wrong. Otherwise the MCP response. `413` over 4 MiB. |
| `GET /` | — | `200` HTML, the passphrase page (below), whatever the session. Sets the session cookie if absent. |
| `GET /changes/<id>` | — | `200` HTML, the passphrase page, with `next` set to this path, whatever the session. Sets the session cookie if absent. |
| `GET /changes/<id>.json` | — | `403`, `Unlock the review page with the passphrase first.` |
| `POST /unlock` | Form: `csrf`, `passphrase`, `next`. Needs the session cookie and an allowed `Origin`. | See below. |
| `GET /s/<segment>/` | The session's cookie and its own segment. | `200` HTML: changes waiting for review, then up to 50 decided changes. Otherwise the passphrase page. `GET /s/<segment>` (no slash) is `303` to it for that session. |
| `GET /s/<segment>/changes/<id>` | As above. `<id>` is a lower-case UUID. | `200` HTML review page, `404` HTML when unknown. Otherwise the passphrase page, `next` = `/changes/<id>`. |
| `GET /s/<segment>/changes/<id>.json` | As above. | `200` JSON: the change view (section 5); `404` when unknown. Otherwise `403`, `Unlock the review page with the passphrase first.` |
| `POST /s/<segment>/changes/<id>/approve` | Form (`application/x-www-form-urlencoded`): `csrf`, `digest`, `passphrase`. Needs the session cookie, its own segment, and an allowed `Origin`. | See below. |
| `POST /s/<segment>/changes/<id>/reject` | Same as approve. | Same as approve. |
| `POST /changes/<id>/approve` or `/reject` | — | The checks of approve up to step 4, then `403`, `Unlock the review page with the passphrase first.` |
| `GET` on `/unlock` or an approve or reject path | — | `405`, `Allow: POST`. |
| anything else | — | `404`, body `Not found.` |

**The passphrase page** (design section 14): until a browser gives the passphrase, the review page shows nothing about any change: no ids except one in the page's own address, no reasons, no cells, no digests, no counts. It holds `<form ... action="/unlock">` with `<input type="hidden" name="csrf" value="...">`, `<input type="hidden" name="next" value="...">` and `<input type="password" ... name="passphrase">`.

Unlock, checked in this order:

1. `Authorization` header present: `403`, `The agent token cannot unlock the review page.`
2. `Origin` missing or not allowed: `403`.
3. Body over 16 KiB: `413`. Content type not form-urlencoded: `415`.
4. No session cookie, or `csrf` missing or not equal to the session's token: `403` (the anti-forgery message below).
5. Too many wrong passphrases in the window (the same count as approving): `429` with `Retry-After: <seconds>`, the passphrase page with `Too many wrong passphrases. Try again in <n> seconds.`
6. Wrong passphrase: `401`, the passphrase page with `Wrong passphrase. Nothing is shown until it is right.` (counts toward the limit). Every attempt, on unlock and on approve or reject, is counted when it begins, before the slow check, and taken back only when the passphrase was right; so guesses sent at once cannot pass the limit together.
7. Otherwise: the old session ends; a new, unlocked session is made (new cookie, new anti-forgery token, new private path segment); `303` to `/s/<segment>` followed by `next` when it is `/` or `/changes/<uuid>`, otherwise `/s/<segment>/`. This `Location` is the only place the segment is sent.

Approve and reject, checked in this order:

1. `Authorization` header present: `403`, `The agent token cannot approve or reject changes.`
2. `Origin` missing or not allowed: `403`.
3. Body over 16 KiB: `413`. Content type not form-urlencoded: `415`.
4. No session cookie, or `csrf` missing or not equal to the session's token: `403`, `The anti-forgery token is missing or wrong. Reload the review page and try again.`
5. The session is not unlocked, or the path's segment is not its own: `403`, `Unlock the review page with the passphrase first.`
6. Unknown change: `404`.
7. Too many wrong passphrases in the window: `429` with `Retry-After: <seconds>`, the review page with `Too many wrong passphrases. Try again in <n> seconds.`
8. Wrong passphrase: `401`, the review page with `Wrong passphrase. Nothing was approved.` (counts toward the limit).
9. Change not pending: `409`, the review page with `This change is <status>; only a pending change can be approved.` (or `rejected`). `digest` not equal to the change's digest: `409`, `This page showed a different version of the change. Reload it and review again.`
10. Otherwise: approve applies the change before answering (section 8); reject marks it rejected. `303` with `Location: ../<id>` (relative, so the segment is not repeated), which is the change's page.
11. When the outcome was decided but could not be saved to the data directory (section 8): `500` HTML, `The change is <status>, but Chopmark could not record that in its data directory (<error>). It keeps the outcome and records it as soon as it can; ...`.

Session cookie: `chopmark_session_<port>=<43 base64url characters>; HttpOnly; SameSite=Strict; Path=/`. One anti-forgery token per session, 43 base64url characters, in the form field `csrf`. Sessions live 12 hours; a session is unlocked only by `POST /unlock`, which gives it its private path segment. Sessions without the passphrase are kept apart from unlocked ones: at most 1000 of the first and 100 of the second, and a new session can push out only the oldest of its own kind, so requests without a session can never end an unlocked one (design section 16.1).

### Review page markup the tests read

- The form: `<input type="hidden" name="csrf" value="...">`, `<input type="hidden" name="digest" value="...">`, `<input type="password" name="passphrase">`; approve posts to the relative `../changes/<id>/approve` (that is, `/s/<segment>/changes/<id>/approve`), the reject button uses `formaction="../changes/<id>/reject"`. Present only while pending. Every link on a page under the private path is relative; none spells out the segment.
- Status: `<p class="status ..." data-status="<status>">`, holding `<span class="badge badge-<status with - for space>">` with the status as a word (Pending, Approved, Applied, Rejected, Stale, Not applied, Unknown), each in a shape of its own, then a sentence.
- A changed cell: `<tr data-col="<column>" data-kind="<kind>">` with `<td class="before" data-label="Before">` and `<td class="after" data-label="After">`; the words Before and After are shown on every such cell (CSS-generated, so the cell's own text stays exact). Kinds: `asked`, `asked-differs`, `database`.
- An untouched cell, inside `<details><summary><n> untouched cell(s)</summary>`: `<tr data-col="<column>" data-kind="unchanged">` with `<td class="value" data-label="Value">`.
- A cell's text: `<code data-text="">escaped text</code>`; empty text: `<code class="empty" data-text=""></code>`; null: `<code class="null" data-null="true"></code>`. Labels for empty text and null are CSS-generated, so the element's text is exactly the cell. When the text holds characters that do not show (design section 22.7: every Default_Ignorable code point; every Cc and Cf character; Zl, Zp and every Zs except U+0020; private use; and the blank symbols U+2800 and U+3164; tab and line feed excepted, since the page shows them as themselves), the `code` element is followed by `<span class="note flag" data-unseen="U+200B ...">This text holds characters that do not show, or look like others: U+200B, ....</span>`. When a word (a run of letters and combining marks) mixes Latin letters with Cyrillic or Greek ones, it is followed, after that, by `<span class="note flag" data-mixed="U+0430 ...">This text has a word that mixes letters from two alphabets (Latin with Cyrillic or Greek): U+0430, ....</span>`, naming the Cyrillic and Greek letters of such words. A word wholly in another alphabet is not flagged, even when it looks like a Latin word (README). The tables come from Unicode's own data: `tools/unicode-tables.py` writes `src/unicode_tables.rs`, and its first line names the Unicode version (17.0).
- Asked but stored differently: `<span class="note flag" data-asked="true">Asked for <code ...>asked text</code>; the database stored the text above.</span>`.
- Every interpolated value is HTML-escaped (`& < > " '`). The page has no script, no external assets, and one style element (design section 15.4: paper ground and ink text in light mode, ink ground with the content on a paper sheet in dark mode; the accent only on the person's action).

## 3. MCP

Endpoint `http://localhost:<port>/mcp`, streamable HTTP, stateless. Both protocol eras are served: 2025-era clients (`initialize` handshake, revisions up to 2025-11-25) and 2026-07-28 clients. Server name `chopmark`. Tools only; no resources or prompts.

Per request: a request whose `params._meta` carries `io.modelcontextprotocol/protocolVersion`, or whose `MCP-Protocol-Version` header names a version after 2025-11-25, is served by revision 2026-07-28 (the `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `Mcp-Name` headers must match the body: otherwise `400` with error `-32020`; a version other than 2026-07-28: `400` with `-32022` and `data.supported`; an unknown method: `404` with `-32601`; results carry `resultType: "complete"` and `_meta["io.modelcontextprotocol/serverInfo"]`; `server/discover` is answered). Anything else is served by the 2025 revisions. Every answer is one JSON object (`Content-Type: application/json`), never an SSE stream. A POST must accept both `application/json` and `text/event-stream` (otherwise `406`) and send `application/json` (otherwise `415`); invalid JSON is `400` with `-32700`; a JSON array (batch) is `400` with `-32600`; a notification is `202` with no body. `GET` and `DELETE` are `405` with `Allow: POST`. No session id is made; `Mcp-Session-Id` is ignored.

A refused or failed call returns `isError: true` with one text content item: the message. A successful call returns one text content item holding pretty-printed JSON.

`describe`, `read`, `propose` and `propose_undo` each take one of `maxConcurrentDatabaseWork` permits for their database work; with none free the call is refused at once: `Chopmark is already doing <n> things in the database for the agent, the most it does at once. Try again when one has finished.` (design section 15.1, finding 13).

The client file written by `init --client claude` (other entries in an existing file are kept, though their keys may be reordered; the file is written with mode 0600, an existing one atomically; it is then listed in the `.gitignore` beside it, section 1):

```json
{ "mcpServers": { "chopmark": { "type": "http", "url": "http://localhost:<port>/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
```

The token is 32 random bytes in base64url (43 characters). Chopmark keeps only its SHA-256.

### `describe`

Input `{}`. Output:

```json
{
  "database": "<database> on <host>:<port>",
  "tables": [{
    "table": "public.customers",
    "supported": true,
    "reasons": ["<why not supported>"],
    "primary_key": ["id"],
    "columns": [{ "name": "id", "type": "integer", "nullable": false, "primary_key": true, "changeable": true },
                { "name": "name_length", "type": "integer", "nullable": true, "changeable": false, "note": "generated by the database" }],
    "extensions": ["pg_trgm (index customers_name_trgm)"]
  }],
  "limits": { "rows_per_change": 500, "read_rows": 1000, "read_bytes": 1048576, "read_timeout_ms": 5000 },
  "how_to_change": "<text>",
  "granted_to_everyone": {
    "note": "These are granted to everyone (PUBLIC) in this database, so Chopmark's roles have them too, and Chopmark cannot revoke them. ...",
    "tables": [{ "table": "public.everyone_reads", "privileges": ["SELECT"], "inheritance_children": ["public.everyone_reads_2025"] }, { "table": "public.users", "columns": ["id"], "privileges": ["SELECT"] }],
    "functions_with_owner_rights": ["public.peek_secret()"],
    "functions_in_unsandboxed_languages": ["public.raw_lo(oid) (internal)"],
    "extensions_with_functions": [{ "extension": "pgcrypto", "functions": 36 }],
    "catalog_functions_beyond_defaults": ["pg_catalog.pg_read_file(text)"],
    "large_objects": { "count": 1, "first": ["16415"] },
    "settings_anyone_may_change": []
  }
}
```

A table everyone may read that has inheritance children carries `inheritance_children` (every level): a query on it returns their rows too, and Postgres checks only its own privileges (design section 18, finding 3); init and serve print it as `  <schema.table>: SELECT (and through it the rows of its inheritance children: <tables>)`. `granted_to_everyone` is what Chopmark found the last time it asked what the roles can reach (at serve start, and again before each propose, each apply, and a read at most every `privilegeCheckIntervalMs`; section 6): relations and columns the roles can reach only because everyone can (in the system catalogs, only grants beyond the defaults), functions everyone can run that run with their owner's rights (SECURITY DEFINER), that are written in a language that is not sandboxed, or that come from an extension, functions of the system catalogs granted to everyone beyond the defaults, large objects everyone can read or write (`null` when none), and settings everyone may change (Postgres 15 and later). `read` can reach all of them.

`note` for a column that is not changeable: `generated by the database`, `not changeable: referenced by <table> (constraint "<name>") with ON UPDATE <action>; changing it would write to that table`, `not changeable: part of the foreign key "<name>", which points to <table>, a table the agent was not given; the key's check runs as that table's owner, so its result would tell the agent about rows it cannot read` (or `..., which points at it from <table>, ...` for another table's key; design section 22.5), `not changeable: read by the generated column "<g>", which is <its reason>` (a stored generated column that is locked locks every column its expression reads, as Postgres recorded them in `pg_depend`; design section 22.11), or `unsupported: <reason>`. A column is locked by a foreign key, either way and whatever its ON UPDATE action, when the table at the other end is not one of the chosen tables; a key whose other end is a chosen table, or the same table, changes nothing. propose refuses such a column: `Operation <n>: column "<c>" cannot be changed: it is part of the foreign key ...`. `type` is the column's declared type (a domain shows its own name), as `format_type` gives it under the fixed `search_path`: a type outside `pg_catalog` is named with its schema (`public.mood`).

### `read`

Input `{ "sql": string }`: one SELECT or VALUES (a trailing `;` is allowed). A query that names one of Postgres's advisory lock functions (`pg_advisory_...`, `pg_try_advisory_...`, in any case, quoted or not, outside comments and string literals) is refused before it reaches the database: `Chopmark refused the read: it calls an advisory lock function (pg_advisory_... or pg_try_advisory_...). Chopmark takes advisory locks to apply changes; read does not take them.` This is a courtesy, not a boundary: what keeps the agent from delaying an apply is that the lock key is derived with a secret the agent never sees (section 10). Runs as the reader role on a new connection, `REPEATABLE READ READ ONLY`, through `DECLARE ... NO SCROLL CURSOR FOR <sql>` over the extended protocol, with the fixed session settings of section 6 set for the transaction and checked before the query and after its last row: a query that changes one of them is refused (`Chopmark refused the read: the session setting <name> is now ...`). `search_path` is `pg_catalog, pg_temp`, so tables are named with their schema (`public.customers`), and a function the query calls runs under that `search_path` too unless it sets its own; a name that is not found is refused with `... read runs with search_path set to pg_catalog, pg_temp: name tables with their schema, as describe lists them (for example public.customers).` When the last check of what the roles can reach is older than `privilegeCheckIntervalMs`, the read asks again first, in its own transaction, and is refused on anything Chopmark did not grant (`Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses: <problems>. An administrator can remove that with: <SQL>`). Output:

```json
{ "columns": [{ "name": "id", "type": "integer" }], "rows": [["42", "free"]], "rowCount": 1, "truncated": false, "note": "<text>" }
```

Cells are the text Postgres sends for the result (its output function, the one text form; a boolean is `t` or `f`, `char(n)` keeps its padding). A result column of a domain type is described with the domain's base type, as Postgres reports it; a type outside `pg_catalog` is named with its schema. Over `readMaxRows` rows or `readMaxBytes` bytes (each cell counts its text's bytes and 2 more, a null counts 4; section 9): the first rows, `"truncated": true`, and `note` starting `Only the first <n> rows are shown`. Rows past the byte limit are read past without being held in memory. Errors: `The database refused the query: <message> (SQLSTATE <code>)` or `The query failed: <message>`.

The time limit (design section 22.4). `readTimeoutMs` covers the whole read, on Chopmark's own clock, from the start of its transaction. Before every `FETCH`, and before the query for the columns' type names, Chopmark sets `statement_timeout` to what is left of it (at least 1 ms) and `lock_timeout` to the lesser of `lockTimeoutMs` and that, with `set_config(..., true)`; so SQL in the read that changes either one cannot lift it for the statements that follow, and the server's own timeout ends the read (`The query failed: canceling statement due to statement timeout (SQLSTATE 57014)`). When the server has not answered 5 seconds after the limit, Chopmark stops waiting: `The read did not finish within its time limit of <readTimeoutMs> ms (readTimeoutMs). Chopmark cancelled it and closed the connection.` Whenever Chopmark stops waiting for a read (that deadline, a lost conversation, or the agent's request dropped), it sends Postgres a cancel request for the read's backend, with the process id and key the server gave at login, to the same address and under the same encryption rule as the connection, and closes the connection. The read's permit of `maxConcurrentDatabaseWork` is given back only after that; the wait for the cancel is at most 10 seconds. A preview stopped the same way (a lost conversation, or the request dropped) is cancelled the same way before its permit is given back. Apply is not: its statements are Chopmark's own, under server-side time limits that nothing in the transaction can lift, and a lost conversation there is decided by recovery (section 8).

### `propose`

Input:

```json
{ "table": "public.customers", "reason": "One sentence.", "operations": [{ "key": { "id": "42" }, "set": { "plan": "pro", "note": null } }] }
```

`table` is `schema.table`, or a bare name when it is unique among the tables given. When two tables given read the same as `schema.table` (a schema or table name holds a dot, as `"a.b".c` and `a."b.c"`), that text is refused, never guessed: `More than one table given to Chopmark reads as "<text>" (a schema or table name holds a dot). Chopmark will not guess which one is meant.` (design section 22.11). An undo finds its table by schema and name, not by that text. Output:

```json
{
  "change_id": "<uuid>",
  "status": "pending",
  "review_url": "http://localhost:<port>/changes/<uuid>",
  "message": "Nothing has been written. ...",
  "table": "public.customers",
  "reason": "One sentence.",
  "digest": "<64 hex>",
  "counts": { "rows": 1, "asked_cells": 1, "stored_differently": 0, "changed_by_database": 0 },
  "rows": [{ "key": { "id": "42" }, "cells": [<changed cell views, section 5>] }]
}
```

Rows are in primary-key order. Refusals (section 7) never create a change.

### `status`

Input `{ "change_id": string }`. Output:

```json
{ "change_id": "...", "status": "applied", "status_reason": "Applied.", "kind": "change", "undo_of": null,
  "table": "public.customers", "review_url": "...", "receipt": <receipt or null>, "recovery": <recovery or null>,
  "history": [{ "at": "<ISO time>", "status": "pending", "note": "proposed" }, ...] }
```

### `propose_undo`

Input `{ "change_id": string, "reason": string }`. The reason is checked as `propose` checks it, before anything else is done (design section 17, finding 4): text, not empty, at most 500 characters (`Give one sentence of reason for the change.`, `The reason is longer than 500 characters; give one sentence.`). Output as `propose`. The new change has `kind: "undo"`, `undo_of` set, operations keyed by the applied rows' keys, setting each asked column back to its before text.

## 4. The data directory

```
<dir>/                 mode 0700
  .gitignore           "*" (the directory is never committed by accident)
  config.json          mode 0600
  changes/             mode 0700
    <uuid>.json        mode 0600, one per change, written atomically and durably
  serve.lock           mode 0600, held by serve, and by init while it runs
  moved-aside-<YYYY-MM-DDTHH-MM-SSZ>[-<n>]/   mode 0700, made by init --replace onto another database; never an existing folder
    changes/           the records of that database
    config.json        its configuration
  moving-aside.json    mode 0600, only while init --replace moves records aside (section 1, init step 11)
  config.json.next     mode 0600, only then: the new configuration, before it is renamed over config.json
```

`moving-aside.json` is `{ format: 1, startedAt, folder, from, to }`: the moved-aside folder (absolute path), and the labels of the database the directory was set up for and of the one init --replace sets it up for. It is written first and removed last; while it is there, serve and init refuse to start and say how to finish or undo the move (section 1). What they read from the directory, besides it: whether `changes/` is still in place, whether `<folder>/changes/` exists, and whether `config.json.next` exists.

A record is written to a temporary file, which is flushed, renamed over the record, and then its folder is flushed, so that the new name survives a crash; the data directory, its changes folder and the folder above are created and flushed before serve starts (design section 15.1, finding 7). A record is read from disk each time it is needed; serve keeps an index of every record's status, times and size, built when it starts and kept by every save, so that recovery and the index page read only the records they need. The index page reads of each record only what it shows (its table, reason, status, time and number of rows), not its row images (design section 20, item 6). Swept records' per-change locks are dropped with them. At most one `serve` uses a directory at a time: it holds an exclusive lock on `<dir>/serve.lock` (mode 0600, holding its process id) for as long as it runs, and a second `serve` on the same directory stops with `chopmark: Another chopmark serve is already using <dir>. Stop it first, or give this one its own --dir.` and exit 1. (Otherwise the second would mark the first's change in progress as interrupted.) init takes the same lock while it runs (section 1). A file whose path names no folder is flushed by flushing the current folder.

`config.json`:

| Field | Meaning |
|---|---|
| `version` | `1` |
| `createdAt` | ISO time |
| `database` | `{ label, host, port, database, databaseOid, systemIdentifier, serverVersion, installationId }`. The installation id is the random id in `chopmark.installation` (section 6). A configuration whose system identifier or installation id is null (made by an earlier version) names no database Chopmark can recognise: serve refuses it until init is run again (design section 16.1). |
| `readerUrl`, `writerUrl` | Connection strings for the two roles: `postgresql://<role>:<password>@<host>:<port>/<database>?sslmode=<mode>[&sslrootcert=<absolute path>][&sslsni=0][&keepalives=0][&connect_timeout=<n>]` (for a socket, `host=` and `port=` parameters). Built from where the database is and how to reach it only; no other parameter of the developer's string, and so none of its credentials, is kept (design section 15.1, finding 11). `sslrootcert` is the developer's, or the per-user file `~/.postgresql/root.crt` when that was used. |
| `lockSecret` | 32 random bytes in base64url: the secret the database lock keys of apply and recovery are derived with (section 10; design section 17). Never sent to the agent, never printed. init keeps it when the directory was set up for the same database (so that a change whose outcome is unknown is recovered under its apply's key); otherwise makes a new one. A configuration without it (from an earlier version) gets one when serve starts. |
| `roles` | `{ reader, writer }` |
| `operator` | The role init connected as (`CURRENT_USER`; design section 22.2): the only role that may be a member of the reader or the writer, and the owner the `chopmark` schema, `chopmark.applied` and `chopmark.installation` must have (section 6). A configuration without it (from an earlier version) is refused at serve start. |
| `tables` | `[{ schema, name }]`. Earlier builds also wrote `automaticColumns`, `acknowledgedTriggers` and `acceptUnseenEffects` here, and `allowUnencryptedRemoteDatabase` at the top level; serve refuses a configuration in which any of them holds something (section 1, `chopmark serve`), and `init --replace` writes a configuration without them. |
| `port` | Default port for serve. |
| `tokenSha256` | Hex SHA-256 of the agent token. |
| `passphrase` | `{ algorithm: "scrypt", N, r, p, keyLength, salt (base64), hash (base64) }`; written with N = 2^17, r = 8, p = 1, 32 bytes, 16-byte salt; the passphrase is NFC-normalised first. |
| `approverLabel` | Name on receipts. |
| `retentionDays` | Retention. |
| `limits` | Section 9. |

`changes/<uuid>.json`, the change record:

| Field | Meaning |
|---|---|
| `format` | `1` |
| `id`, `kind` (`change` or `undo`), `undoOf` | |
| `createdAt`, `updatedAt` | ISO times |
| `database` | The identity of the database the change was previewed on, as in config. Apply and recovery refuse a connection that reaches another (section 8). |
| `table` | `{ schema, name }` |
| `reason` | Trimmed. |
| `shape` | `{ tableOid, columns: [{ name, typeOid, type, generated }], primaryKey, triggers: [{ name, enabled, definition, functionDigest }], rowSecurity, rules, foreignKeys: [{ direction ("incoming" or "outgoing"), table, constraint, definition }], code: [{ origin, via, function, notBuiltIn, digest, extension? }], inheritance: [<schema.table>], extensionCode?: [<as code>], unlogged? }`. `code` is the code other than triggers that runs when a row is updated and cannot be shown (section 7); `inheritance` the other tables of the table's inheritance tree (design section 18, findings 1 and 3). A record made before slice 6 has neither, which reads as none. `extensionCode` lists the functions of extensions that run when a row is updated and are treated as built in, and `extension` names the extension a function belongs to; `unlogged` is `true` for an unlogged table (design section 19). Each is left out when empty or false, so a record made before slice 7 reads as none and logged. Every function digest (`functionDigest`, `digest`) is the hex SHA-256 of the function's full definition as Postgres reports it, `pg_get_functiondef` (arguments with their defaults, result, language, volatility, strictness, `SECURITY DEFINER`, leakproof, cost, rows, support function, every `SET` setting, and the body, a body in the SQL-standard form (`BEGIN ATOMIC`) included), then its owner's name, its access list, and the version of its row in `pg_proc` (`xmin`), which changes with any change to the function, even one that leaves the same text. `pg_get_functiondef` refuses aggregates, so for an aggregate the text of its `pg_aggregate` row stands in for the definition. A function replaced or altered in place, given another owner, or granted to someone, makes the shape differ (design section 19, item 4). The digest was the source alone before slice 7, so a change previewed by an earlier version on a table with triggers or such code is stale under slice 7. |
| `columns` | `[{ name, type }]` in column order. |
| `primaryKey` | |
| `automaticColumns`, `acknowledgedTriggers`, `acceptUnseenEffects` | Written only by builds before release 0.1, which allowed what they name (design section 21.2); left out of every new record. A record in which any of them holds something (a non-empty list, or `true`) is never applied: approving it ends it as stale before Chopmark connects (section 8). |
| `operations` | As the agent sent them: `[{ key, set }]`. |
| `rows` | Per row in primary-key order: `{ key, afterKey, asked, before: [cells], after: [cells] }`. |
| `digest` | Section 10. |
| `status`, `statusReason`, `history: [{ at, status, note }]` | Section 8. |
| `authorisation` | `null` or `{ changeId, digest, database, approver, method: "passphrase", approvedAt, note }`. |
| `attempt` | `null` or `{ startedAt, transactionId, transactionTime, readBack: [[cells]] }`, saved just before COMMIT is sent. |
| `execution` | `null` or `{ outcome: "applied", transactionId, transactionTime, rowDigests: [{ key, digest }], learnedFrom }`. |
| `appliedRows` | `null` or the rows as read back in the applying transaction; used by undo. |
| `recovery` | `null` or `{ attempts, lastAttemptAt, lastResult }`. |
| `keyedLock` | `true` once approved by a version that derives the lock key with `lockSecret` (saved with the approval); absent on a change an earlier version approved, whose apply took the key derived from the change id alone, so recovery takes that one (section 10). |

Retention: a change whose status is applied, rejected, stale or not applied, and whose `updatedAt` is older than `retentionDays`, is deleted. Pending, approved and unknown changes are kept.

## 5. The change view

`GET /changes/<id>.json` returns this; `propose` and `status` return parts of it.

```json
{
  "change_id": "...", "kind": "change", "undo_of": null, "status": "pending", "status_reason": "...",
  "created_at": "...", "updated_at": "...",
  "database": "<label>",
  "database_identity": { "database": "app", "database_oid": "16384", "system_identifier": "7718...", "server_version": "16.15" },
  "table": "public.customers", "reason": "...", "digest": "...",
  "counts": { "rows": 1, "asked_cells": 1, "stored_differently": 0, "changed_by_database": 0 },
  "rows": [{ "key": { "id": "42" }, "changed": [<cell>], "untouched": [<cell>] }],
  "receipt": null, "recovery": null, "history": [...], "review_url": "..."
}
```

Before design section 21 the view also carried `accept_unseen_effects`, `unseen_code`, `unlogged`, `automatic_columns` and `acknowledged_triggers`, `counts.set_at_write_time`, and a cell's `written`; only the options removed in section 21.2 could make them other than empty, so they are gone. A table with code the review cannot show, or an unlogged one, can no longer be changed (section 7).

A cell view: `{ "column", "type", "kind", "note", "before", "after", "asked" }`. `asked` is present only for kinds `asked` and `asked-differs`.

| Kind | Note | When |
|---|---|---|
| `asked` | `stored as asked` | Asked, and the after text equals the asked text. |
| `asked-differs` | `asked, but the database stored a different text` | Asked, and Postgres stored another text (for example `1.005` into `numeric(10,2)` gives `1.01`). |
| `database` | `not asked: changed by the database` | Not asked; before and after differ (a generated column computed from an asked one, for example). |
| `unchanged` | `unchanged` | Everything else; listed under `untouched`. |

The receipt:

```json
{
  "authorisation": { "change_id": "...", "digest": "...", "database": "<label>", "approver": "<label>", "method": "passphrase",
                     "approved_at": "<ISO time>", "note": "Unsigned. Approved with the passphrase, the weaker mode: ... does not prove who ..." },
  "execution": { "outcome": "applied", "transaction_id": "<xid8 text>", "transaction_time": "<timestamptz text>",
                 "row_digests": [{ "key": { "id": "42" }, "digest": "<64 hex>" }],
                 "learned_from": "commit reply" }
}
```

`learned_from` is `commit reply`, `recovery`, or `marker from an earlier attempt`. `execution` is null until applied. Recovery: `{ "attempts": 3, "last_attempt_at": "...", "last_result": "unknown" }`.

## 6. The database

### Roles and SQL run by init

```sql
CREATE ROLE "<prefix>_reader" WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '<SCRAM verifier>';
CREATE ROLE "<prefix>_writer" WITH ... same ...;
-- an existing role instead: ALTER ROLE "<role>" WITH LOGIN NOINHERIT PASSWORD '<SCRAM verifier>';
--   then REVOKE ALL ON TABLE <each table it has privileges on, except chopmark.applied and chopmark.installation> FROM "<role>";
GRANT CONNECT ON DATABASE "<db>" TO reader, writer;            -- only when PUBLIC lacks CONNECT
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO writer;  -- only when PUBLIC lacks it (section 1, init step 2)
GRANT USAGE ON SCHEMA "<schema>" TO reader, writer;            -- only when PUBLIC lacks USAGE
GRANT SELECT ON TABLE "<schema>"."<table>" TO reader;          -- every chosen table
GRANT SELECT, UPDATE ON TABLE "<schema>"."<table>" TO writer;  -- every chosen table that is supported
CREATE SCHEMA IF NOT EXISTS chopmark;
REVOKE ALL ON SCHEMA chopmark FROM PUBLIC;
CREATE TABLE IF NOT EXISTS chopmark.applied (
  change_id  pg_catalog.text PRIMARY KEY,
  digest     pg_catalog.text NOT NULL,
  applied_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now(),
  approver   pg_catalog.text NOT NULL,
  xact_id    pg_catalog.xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id()
);
COMMENT ON TABLE chopmark.applied IS '...';
CREATE TABLE IF NOT EXISTS chopmark.installation (
  only_row   pg_catalog.bool PRIMARY KEY DEFAULT true CHECK (only_row),
  id         pg_catalog.text NOT NULL,
  created_at pg_catalog.timestamptz NOT NULL DEFAULT pg_catalog.now()
);
INSERT INTO chopmark.installation (id) VALUES (pg_catalog.gen_random_uuid()::pg_catalog.text) ON CONFLICT (only_row) DO NOTHING;
COMMENT ON TABLE chopmark.installation IS '...';
REVOKE ALL ON TABLE chopmark.installation FROM PUBLIC;
REVOKE ALL ON TABLE chopmark.installation FROM reader;
REVOKE ALL ON TABLE chopmark.installation FROM writer;
GRANT SELECT ON TABLE chopmark.installation TO writer;
REVOKE ALL ON TABLE chopmark.applied FROM PUBLIC;
REVOKE ALL ON TABLE chopmark.applied FROM reader;
REVOKE ALL ON SCHEMA chopmark FROM reader;
GRANT USAGE ON SCHEMA chopmark TO writer;
REVOKE ALL ON TABLE chopmark.applied FROM writer;
GRANT INSERT, SELECT ON TABLE chopmark.applied TO writer;
```

Role passwords are 32 random bytes in base64url. The server gets only a SCRAM-SHA-256 verifier (4096 iterations, 16-byte salt). The installation id is made by the server (`gen_random_uuid()`); a second init on the same database keeps it, so its records stay valid.

### What the roles can reach (design sections 15.1, finding 4, and 16.1, "Privileges")

Postgres records what each role may do, and Chopmark reads the records themselves, for both roles, in one query (on the connection at hand, held to `catalogMaxBytes`). It runs in init's transaction after its own grants, at every serve start, in the transaction of every preview and every apply, and in a read's transaction when the last check is older than `privilegeCheckIntervalMs` (so a grant made while serve runs can be readable for up to that long, and no longer). It asks:

- `pg_roles` for the two roles' attributes, and `pg_auth_members` for their memberships, both ways: every row in which either role is the member, and every row in which either role is the granted role (design section 22.2);
- the owners of the `chopmark` schema, `chopmark.applied` and `chopmark.installation` (`pg_namespace.nspowner`, `pg_class.relowner`; design section 22.2);
- `pg_shdepend` for every object either role owns (`deptype` `o`) and every object whose access list names either role (`deptype` `a`), in this database and among the cluster's shared objects;
- for those objects that are relations, columns, functions, schemas, this database and large objects, the access list itself (`aclexplode` of `relacl`, `attacl`, `proacl`, `nspacl`, `datacl`, `lomacl`), entry by entry, with the grant option;
- for what everyone (`PUBLIC`, grantee 0) may reach: every relation's and column's access list; every function's; `pg_largeobject_metadata` and the setting `lo_compat_privileges`; on Postgres 15 and later, `pg_parameter_acl`;
- `pg_inherits`, at every level, for the inheritance children of every table either role may read or update (`has_any_column_privilege`), in a schema it may use; partitions are not counted (a partitioned table's partitions hold its rows) (design section 18, finding 3).

The names these two new kinds of problem print come from the database: each is quoted as an identifier, and every control character in it is replaced by U+FFFD. A grant to everyone is a different entry of an access list from a grant to a role, so one never hides the other. What Chopmark grants: on relations, the reader may SELECT the chosen tables; the writer may SELECT and UPDATE them, INSERT and SELECT `chopmark.applied`, and SELECT `chopmark.installation`; both may have USAGE on the chosen tables' schemas, and the writer on `chopmark`; both may have CONNECT on the database; the writer may run `pg_catalog.pg_control_system()`. None of it with the grant option. Refused, ownership first, each with the SQL that removes it where there is one:

- owning anything (`<role> owns <object>, so it can do anything with it; Chopmark's roles must own nothing`), whatever anyone else may do with it;
- a role membership (`<member> is a member of <role>: it can take on that role's rights (SET ROLE), whatever NOINHERIT says, ...`; `REVOKE "<role>" FROM "<member>";`);
- a member of the reader or the writer other than the operator, the role that ran init (Postgres 16 makes the role that creates a role a member of it; design section 22.2): `"<member>" is a member of "<role>", so it can act as "<role>" (SET ROLE) and reach or write what only Chopmark should. Only the role that ran init ("<operator>") may be a member. Revoke the membership, or drop "<role>" and run init again, or run init with another --role-prefix`; `REVOKE "<role>" FROM "<member>";`, left out when either name holds a control character. Not covered: before Postgres 16, a role with CREATEROLE can change any role that is not a superuser (README);
- the `chopmark` schema, `chopmark.applied` or `chopmark.installation` owned by another role than the operator: `the schema "chopmark" is owned by "<owner>", not by "<operator>", the role that ran init. Its owner can change the records that say whether a change was applied. Drop it and run init again, or give it back to "<operator>" after checking that nobody else changed it` (for a table, `the table "chopmark"."applied" is owned by ...`); no SQL. Absent ones are left to the marker table check below.
- SUPERUSER, CREATEROLE, CREATEDB, REPLICATION or BYPASSRLS on either role, or a role that does not exist;
- a privilege on a table or sequence Chopmark did not grant (`<role> can <privileges> on <schema.table> through a grant Chopmark did not make`; `REVOKE <privileges, or ALL when Chopmark granted nothing there> ON TABLE <table> FROM "<role>";`), in the system catalogs too;
- a column grant beyond that (`<role> holds a column grant on <table> (<columns>: <privileges>), which Chopmark did not make`; `REVOKE ALL ("<c>", ...) ON TABLE <table> FROM "<role>";`);
- a grant option (`<role> holds <privilege> on <table> WITH GRANT OPTION, which Chopmark did not give`; `REVOKE GRANT OPTION FOR ...`);
- the right to run a function, granted to the role (`<role> can run <schema.function(argument types)>[, which runs with its owner's rights,] through a grant Chopmark did not make`; `REVOKE ALL ON FUNCTION ... FROM "<role>";`), even when everyone may run it too;
- a privilege on a schema or on the database beyond the above (`<role> holds <privileges> on schema <s> through a grant Chopmark did not make`);
- a privilege on a large object (`<role> can <privileges> large object <oid> through a grant Chopmark did not make`; `REVOKE ALL ON LARGE OBJECT <oid> FROM "<role>";`);
- any other grant naming the role: a type, a language, a foreign server, another database, default privileges (`ALTER DEFAULT PRIVILEGES ... TO <role>`), a setting (`<role> holds a grant on <object> that Chopmark did not make`);
- a chosen table with an inheritance child (at any level) that was not chosen: a query on a parent table returns its children's rows, and PostgreSQL checks only the parent's privileges (PostgreSQL 16, section 5.10: "Inherited queries perform access permission checks on the parent table only"), so the roles would read rows of a table they were not given (`<parent> has the inheritance child <child>, which Chopmark was not given: a query on <parent> also returns the rows of <child>, and Postgres checks only <parent>'s privileges, so <roles> can read them. Give Chopmark <child> too, or do not give it <parent>`; no SQL: the fix is the choice of tables). A child made while serve runs is caught by the next check: before the next propose or apply, and before a read at most `privilegeCheckIntervalMs` later (design section 18, finding 3).

What the roles reach because it is granted to everyone (PUBLIC), in a schema they may use, cannot be revoked by Chopmark. It is listed by init and serve and in `describe` (`granted_to_everyone`):

- relations and columns granted to everyone, each table's access list and each column's read apart, so that a grant on a column never hides that the whole table is granted (design section 17, finding 1): such a table is listed whole, and its column grants to everyone beside it. In the system catalogs only grants beyond the defaults count: the defaults are what initdb recorded in `pg_init_privs` (`privtype` `i`), and, for the `information_schema` views (created after that record is made), SELECT;
- functions everyone may run that run with their owner's rights (SECURITY DEFINER), that are written in a language that is not sandboxed (`lanpltrusted` false: C, internal, plpython3u, ...), or that belong to an extension, all of them created after initdb; and functions of the system catalogs granted to everyone beyond the defaults recorded in `pg_init_privs`;
- large objects whose access list grants anything to everyone, or every large object when `lo_compat_privileges` is on;
- settings everyone may change (Postgres 15 and later).

In the preview and in apply, any problem refuses: `Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses: <problems>. An administrator can remove that with: <SQL>` (apply ends as not applied with that reason). The query costs one round trip; on a database of 427 relations and 3,335 functions it took about 4.5 ms (12 ms on a cold connection), and about 17.5 ms with 3,000 tables all granted to everyone (every one is reported).

### The marker tables (design section 18, finding 2)

Whether a change was applied is read from `chopmark.applied`: apply inserts its row in the same transaction as the change, and recovery reads it after a lost reply. `chopmark.installation` tells this database from another. Both must be as init makes them: ordinary (`relkind` `r`), permanent and logged (`relpersistence` `p`: PostgreSQL empties an unlogged table after a crash, so a marker could vanish while the change it records survives, and an absent marker would read as "not applied"), stored by `heap`, with no triggers, no rules, no row-level security (enabled or forced), no part in inheritance or partitioning, exactly their columns as created (name, type, NOT NULL, default; for example `xact_id xid8 not null default pg_current_xact_id()`), exactly their constraints (`PRIMARY KEY (change_id)`; `CHECK (only_row)`, `PRIMARY KEY (only_row)`) and only their primary key index. Chopmark reads this from the catalogs in one query and refuses on any difference, naming it (`chopmark.applied is unlogged: ...`, `chopmark.applied has triggers (<names>)`, `chopmark.applied has rules (<names>)`, `chopmark.applied has row-level security enabled`, `chopmark.applied has a column Chopmark did not make: <name>`, `column <name> of chopmark.applied is "<what it is>", not "<what init made>"`, `the constraints of ...`, `the indexes of ...`, `... is stored by the access method <name>, not heap`), with the SQL that puts it right where there is some (`ALTER TABLE chopmark.applied SET LOGGED;`, `DROP TRIGGER ...`, `DROP RULE ...`, `ALTER TABLE ... DISABLE ROW LEVEL SECURITY; ...`, `ALTER TABLE ... DROP COLUMN ...;`).

It is checked by init before its SQL runs, when the tables exist already (section 1, step 2), and again inside its transaction (step 9), by every serve start (section 1), by apply after `LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE` (no `ALTER TABLE` can change the table until the apply's transaction ends; a difference ends apply as not applied before anything is written, with the differences as the reason), and by recovery after `LOCK TABLE chopmark.applied IN ACCESS SHARE MODE` (a difference keeps the change unknown: `Recovery cannot decide: the tables chopmark.applied and chopmark.installation must be as init made them ...`; the lock not granted within `recoveryLockTimeoutMs` keeps it unknown too). Not covered, and stated in the README: the table's owner (or a superuser) deleting or truncating marker rows, or making the table unlogged and logged again across a crash; a restore from backup or a failover.

### Session settings on every connection (design sections 15.1, finding 3, and 16.1, "Settings")

Each connection sets these first, and every preview, apply and read transaction sets them again (`SET LOCAL`) and checks them in the same round trip. Each one changes the text output or the input parsing of the supported types, or which object a name reaches. References are to the PostgreSQL 16 documentation, chapter 20 (Server Configuration).

| Setting | Value | Why it is fixed | Reference |
|---|---|---|---|
| `search_path` | `pg_catalog, pg_temp` | Which object an unqualified name reaches, and how `format_type`, `pg_get_triggerdef` and `pg_get_constraintdef` name objects (part of the table's stored shape). The temporary schema is named last so that it can never come first (otherwise it is searched first for tables and types). | 20.11.1, `search_path` |
| `TimeZone` | `UTC` | Output of `timestamptz`; input of a `timestamptz` text without a zone. | 20.11.2, `TimeZone` |
| `DateStyle` | `ISO, YMD` | Output of `date`, `time`, `timestamp`, `timestamptz`; the field order of ambiguous date input. | 20.11.2, `DateStyle` |
| `IntervalStyle` | `iso_8601` | Output of `interval`; the meaning of ambiguous interval input (a leading sign under `sql_standard`). | 20.11.2, `IntervalStyle` |
| `timezone_abbreviations` | `Default` | Which zone abbreviations (`IST`, `EST`, ...) `timestamptz` and `timestamp` input accept, and what they mean. | 20.11.2, `timezone_abbreviations` |
| `extra_float_digits` | `3` | Output of `float4` and `float8` (not supported types, but text a query may compute). | 20.11.2, `extra_float_digits` |
| `lc_monetary` | `C` | Output of `money` and `to_char(..., 'L')` (text a query may compute). | 20.11.2, `lc_monetary` |
| `lc_numeric` | `C` | `to_char` and `to_number` of numbers (text a query may compute). | 20.11.2, `lc_numeric` |
| `lc_time` | `C` | `to_char` of dates and times (text a query may compute). | 20.11.2, `lc_time` |
| `bytea_output` | `hex` | Output of `bytea` (input accepts both forms). | 20.11.1, `bytea_output` |
| `client_encoding` | `UTF8` | The encoding of every text sent and received. | 20.11.2, `client_encoding` |
| `standard_conforming_strings` | `on` | How a backslash in a string literal is read (Chopmark's one literal, and string literals in trigger bodies). | 20.13.1, `standard_conforming_strings` |
| `array_nulls` | `on` | Whether array input reads an unquoted `NULL` as a null element or as the text `NULL`. | 20.13.1, `array_nulls` |
| `quote_all_identifiers` | `off` | How `format_type` and the `pg_get_*def` functions quote names, which are part of the stored shape. | 20.13.1, `quote_all_identifiers` |

Considered and not fixed, with the reason: `lc_messages` (the language of messages, not values; only a superuser may set it), `lc_collate` and `lc_ctype` (fixed for each database; they change ordering and `upper`/`lower`, not any output function), `xmlbinary`, `xmloption` (the `xml` type is not supported), `default_text_search_config` (text search types are not supported), `backslash_quote` and `escape_string_warning` (matter only when `standard_conforming_strings` is off, which is refused), `transform_null_equals` (changes `x = NULL` written in SQL; Chopmark never writes it), `icu_validation_level`, `row_security` (row-level security makes a table unsupported), the transaction settings (`default_transaction_*`, `transaction_*`; Chopmark names the isolation level and read-only mode of each transaction itself), and `session_replication_role` (only a superuser may set it; under `replica` triggers and foreign-key checks would not run, in the preview and at apply alike; it changes no text).

After setting them, the connection also checks the values the server reports back (`TimeZone`, `DateStyle`, `IntervalStyle`, `client_encoding`, `standard_conforming_strings`) and refuses to continue if any differs.

A function that runs can change them (`set_config`), and then the same text can stand for a different value. In a read, the agent's query can call one. In a preview or an apply no trigger runs, and no code that is not built into Postgres, since a table with either cannot be changed (design section 21.1); the checks stay all the same, as a guard against what Chopmark counts as built in. So the preview and apply transactions read all of them with `current_setting` before every image read, before every UPDATE (code that ran for an earlier row must not change how the next row's texts are read), after `SET CONSTRAINTS ALL IMMEDIATE`, the last statement that can run code, and after the last read of the transaction; read checks them after its last row. Any difference refuses the preview or the read, or ends apply as not applied: `the session setting <name> is now "<value>", not "<expected>": something in the database (a function that ran, most likely) changed it, ...`. `application_name` is `chopmark <purpose>` (`init`, `init check`, `serve check`, `describe`, `read`, `preview`, `apply`, `recovery`); the tests look for `chopmark preview` and `chopmark apply` in `pg_stat_activity`.

Because `search_path` is the system schema only, everything Chopmark runs, and every function that runs within its statements, runs with it, unless a function sets its own `search_path` (`ALTER FUNCTION ... SET search_path = ...`). It fails loudly, never quietly differently: the same `search_path` holds in the preview and at apply. Check constraints, defaults, generated columns and domain checks are stored with their objects resolved, so they are not affected; a function they call that is written in SQL or PL/pgSQL is, but such a function is not built in, so its table cannot be changed (section 7). (Until design section 21, an acknowledged trigger that named an object without its schema failed at the preview, and the refusal named the trigger. No trigger runs any more, so that sentence is gone.)

### Cells in SQL

Before- and after-images are every column selected as it is (`"<column>"`, never cast), with results in text format: the one text form. Rows are found with `"<pk>" = $n` (typed, for the index) and matched to a key by the exact text of the primary key in that form. Values are always parameters, sent as text with an unspecified type, so Postgres converts each with the target type's input function. Statements without parameters are sent with the simple query protocol (`COMMIT` and `SET CONSTRAINTS ALL IMMEDIATE` among them); statements with parameters, and the agent's SQL in `read`, with the extended protocol. Identifiers come only from the catalog and are quoted. Every table, function and type Chopmark names in its own SQL is schema-qualified (`pg_catalog.` or the table's schema); operators are not, and with `search_path = pg_catalog, pg_temp` only the system schema's can be found (the temporary schema is never searched for operators or functions). The only literal Chopmark places in SQL text is the role password verifier in `CREATE ROLE`/`ALTER ROLE`, quoted with quotes doubled, and only on a connection that reports `standard_conforming_strings = on`.

## 7. Refusals

Unsupported table reasons (shown by init, describe and propose). Nothing overrides any of them (design section 21.1); the reasons for what was outside the scope of release 0.1 end `not supported in this release`. They are decided again at serve start (listed, not refused), at every propose, and at apply, so a trigger, code or an inheritance child added after init stops the next change:

- `the table was not found`
- `it is a view` / `a materialized view` / `a foreign table` / `a partitioned table` / ...
- `it is a partition of another table`, `it is a temporary table`
- `it is unlogged: Postgres empties an unlogged table after a crash, so a change Chopmark reported applied can vanish; changing an unlogged table is not supported in this release` (design sections 19 and 21.1). Whether the table is unlogged is part of the stored shape: made unlogged (or logged) after the preview, the change is stale (`the table was made unlogged`).
- `it has no primary key`
- `row-level security is enabled on it`
- `it has rules (<names>), which can rewrite an update into other statements`
- `column "<c>": type <t> is not one whose text form Chopmark has validated` (also `domain ...: ...`, `array ...: ...`)
- `trigger "<t>" runs on update (<kind>); changing a table with a trigger that runs on update is not supported in this release`, one per trigger, where `<kind>` is `a row trigger`, `a statement-level trigger` or `a constraint trigger` (design section 21.1). Any trigger that can fire on UPDATE counts, enabled or disabled (a disabled one can be enabled at any time). A trigger on INSERT, DELETE or TRUNCATE only does not. The triggers Postgres makes itself for foreign keys (`tgisinternal`) are not read.
- `the search for code that runs when a row is updated stopped at its limit of 12 steps, from <where>; what runs beyond that is not known` (design section 20, item 5). No option of init allows it. A change whose table reaches the limit after the preview is stale with the same sentence.
- `<where>[ (<via>)] runs <schema.function(argument types)>, which is not built into Postgres; what it does when a row is updated is not seen in the preview, so changing this table is not supported in this release` (or `..., a built-in function marked volatile (Postgres marks the functions that can change things so); ...`, or `..., a built-in function marked stable whose result or arguments are not all plain numbers, dates, times or booleans (such a function can run code that a value names when it runs); ...`), one per function (design section 21.1). `<where>` is `check constraint <name>`, `column <name>` (through its type), `generated column <name>`, `index <name>`, `foreign key <name>`, `exclusion constraint <name>` or `the table's access method`; `<via>` the steps from there, such as `domain public.email, check constraint email_check` or `operator class public.my_ops` (design section 18, finding 1; the rule is below). A function of an extension that counts because it is called directly and marked volatile is named `..., a function of the extension <name>, marked volatile (...)`.
- `it is part of an inheritance tree (<tables>); changing a table with an inheritance parent or child is not supported in this release` (design sections 18, finding 3, and 21.1). `<tables>` are the table's ancestors and descendants, at every level; partitioning does not count (a partition and a partitioned table have their own reasons). The tree can still be read; a chosen table with an inheritance child that was not chosen is refused as a privilege problem (section 6).

Validated types: smallint, integer, bigint, numeric, text, character varying, character, boolean, date, time without time zone, timestamp without time zone, timestamp with time zone, interval, uuid, bytea, json, jsonb; enums; arrays and domains over these.

### Code that runs when a row is updated (design section 18, finding 1)

Besides triggers, Postgres runs code when a row is written: CHECK constraints, the CHECK constraints of a column's domain, generated columns, index expressions and predicates, the support functions of index operator classes, access methods. The preview runs it and rolls back, apply runs it again and commits, and only the proposed rows are read back, so whatever else such code does is not seen. A table with such code that is not built into Postgres is unsupported, and nothing overrides that (design section 21.1). What runs, with a digest of each function's full definition (section 4), is part of the stored shape, so adding such code after the preview, removing it, or replacing or altering a function in place makes the change stale. Apply reads the shape again after the last statement that can run such code, in its own transaction, and the preview does the same, on a fresh snapshot too, so a function replaced while either runs is caught too (design sections 19, item 3, and 20, item 4). On a table that can be changed, the functions in the shape are those of extensions that count as built in (below). Chopmark reads it from the catalogs in one query, per table, in `read_table`:

- **Where code is attached.** The table's CHECK constraints (`pg_constraint`, `contype` `c`); each column's type, and through it a domain's CHECK constraints and its base type, an array's element type, the fields of every row type (a table's or a view's too, since a cast to it runs record input and so each field's input and checks; design section 22.11), a range type's subtype, canonical and subtype-difference functions and its subtype's operator class (a range compares its bounds with it), and every type's input and output functions (and, on Postgres 14 and later, its subscripting handler); generated columns (`pg_attrdef` of columns with `attgenerated`); every index of the table: its expressions and predicate, the support functions (`pg_amproc`) and operators (`pg_amop`) of the families of its operator classes, and its access method's handler; foreign keys either way and exclusion constraints: their operators (`conpfeqop`, `conppeqop`, `conffeqop`, `conexclop`) and the index they use, and for a foreign key every index of the other table and its access method too, since the key's checks query that table and may use any of its indexes; the table's access method's handler.
- **A trigger's condition.** The `WHEN` condition of a trigger that fires on update (`pg_trigger.tgqual`) is searched like a CHECK constraint, as `the condition of trigger <t>` (design section 20, item 2). Since design section 21.1 the trigger alone makes the table unsupported; the search still names what its condition calls. A condition of built-in operators only, such as `OLD.v IS DISTINCT FROM NEW.v`, adds no reason of its own.
- **Calls from inside a function's body are not followed.** No catalog lists them: a PL/pgSQL or SQL function's calls are in its source text, resolved when it runs. On a table that can be changed no such function runs (a function that is not built in makes the table unsupported), so nothing depends on following them. Only the digest of each function found here, and of each trigger's function, is in the stored shape.
- **The search's limit.** The search follows 12 steps from where code is attached (a constraint to the function it calls, a function to the type it returns, a domain to its CHECK constraint, and so on). A table where the search would go further is unsupported (design section 20, item 5).
- **Partitions of the other table of a foreign key.** Postgres records a foreign key that references a partitioned table once more for each of its partitions, at every level, and a partitioned table's foreign key once more on each partition; the search reaches each partition's own indexes through those rows.
- **What an expression calls.** `pg_depend` records every normal dependency of a constraint, a trigger's condition, a generated column or an index on a function, an operator or a type that initdb did not pin. It records none on pinned, built-in objects, so the built-in functions an expression calls are read from its stored tree instead (the `:funcid`, `:opfuncid`, `:hashfuncid` and `:negfuncid` fields of `conbin`, `adbin`, `indexprs`, `indpred`, `tgqual`). An operator runs the function that implements it (`oprcode`).
- **Built in.** A function is built into Postgres when its OID is below 16384 and it is in the schema `pg_catalog`: OIDs below 16384 are assigned only by initdb ("OIDs assigned during normal database operation are constrained to be 16384 or higher", PostgreSQL 16, section 75.2.2), and initdb puts Postgres's own functions in `pg_catalog`. Two more kinds count as built in (design section 19):
  - a function of an extension (a `pg_depend` row of type `e` on its `pg_extension` row) that is written in C or `internal` and owned by a superuser: only a superuser can create such a function, and a trusted extension installed by another user runs its script as the bootstrap superuser (PostgreSQL 16, section 38.17.1, `trusted`). So the index support of `pg_trgm`, `btree_gin`, `btree_gist` and the like does not make a table unsupported. init lists, per table, the extensions whose functions run when a row is updated (`extensions whose code runs when a row is updated: pg_trgm (index notes_body_trgm)`, section 1), and `describe` gives the same as `extensions`. Their digests are part of the stored shape (`extensionCode`), so such a function changed, added or removed after the preview makes the change stale (`the function <f> of the extension <e> that <where> runs was changed since the review`). A function of an extension in any other language (for example PL/pgSQL added with `ALTER EXTENSION ... ADD FUNCTION`), or owned by a role that is not a superuser, is not built in;
  - a constructor Postgres makes with a range type, and on Postgres 14 and later with its multirange type: written in `internal`, its source one of `range_constructor2`, `range_constructor3`, `multirange_constructor0`, `multirange_constructor1` and `multirange_constructor2`, returning that type, with an internal dependency (`pg_depend` type `i`) on it, which only Postgres records. The range type's own functions are still judged: what a called function returns, and the type of each column of an index (which an expression index computes), are followed like a column's type, so a user `canonical` or `subtype_diff` function counts (GiST calls `subtype_diff` on every insertion).

  Every other function is not built in: a function a user wrote in any language (an IMMUTABLE one can still call a VOLATILE one that writes, which section 38.7 notes), and a function created by a superuser in language `internal` around a built-in C function outside an extension.
- **Built in, but not immutable** (design section 22.3). A built-in function (of either kind above) that an expression calls directly, the function behind an operator or a cast included, is accepted only when it is IMMUTABLE, or STABLE with a result and every argument (`proallargtypes` when set, otherwise `proargtypes`) of these types: `bool`, `int2`, `int4`, `int8`, `numeric`, `float4`, `float8`, `date`, `time`, `timetz`, `timestamp`, `timestamptz`, `interval`. Any other counts exactly as code that is not built in. This is read from the catalog (`pg_proc.provolatile`, `prorettype`, the argument types); there is no list of function names. A VOLATILE one counts: "Any function with side-effects must be labeled VOLATILE" (section 38.7), and Postgres's own functions that change things (`nextval`, `setval`, `pg_notify`, `lo_unlink`, `set_config`, `pg_advisory_lock`, `pg_terminate_backend`, ...) are. Some STABLE ones run code that an argument names at run time: `table_to_xml(regclass, ...)` reads a relation, so a view's functions run; `pg_input_is_valid(text, text)` runs the input function, and a domain's checks, of a type named in text. So a STABLE function that takes or returns text, a name, an oid, a `reg*` type, `cstring` or a polymorphic type counts; `now()` and comparisons and arithmetic between the date and time types do not. A wrong refusal is possible (a CHECK that calls `to_char`) and is the safe direction. In practice this reaches only CHECK constraints (of the table or of a domain): generated columns, index expressions and index predicates must use immutable functions. Built-in input and output functions, operator-class support functions and access-method handlers are not judged by this rule (handlers are marked volatile and are core code), as before.
- **Not refused: column defaults.** A default is evaluated when a row is inserted without a value for the column, or when an UPDATE writes `DEFAULT` (PostgreSQL 16, section 5.2 and UPDATE). Column defaults do not run on the updates Chopmark makes: its UPDATE sets only the asked columns, each to a parameter, so a default never runs in a preview or at apply (a test shows it). Only a trigger could run one in such an update, and a table with a trigger that runs on update cannot be changed (design section 21.1). This differs from design section 18, which decided to refuse defaults too; it matters again when inserts come. A default of another table runs when a foreign key's `ON UPDATE SET DEFAULT` fires, which is refused already (section 3, `note`).

### Database objects that can run code or widen reach (design section 18)

Every kind of object that can run code, or let the roles reach more, when a row of a chosen table is read (by `read`) or updated (by a preview or apply), from the PostgreSQL 16 documentation. **Refuses**: the table is unsupported, a privilege problem stops Chopmark, or the change is not applied, with the reason. **Shows**: allowed, and the review or init says what it is. **Documents**: out of scope, with the reason. References are to the PostgreSQL 16 documentation (section numbers, or the reference page).

Rows that slice 7 changed say so (design section 19), and so do rows that release 0.1 changed (design section 21: nothing overrides a refusal any more).

| Object | When it runs, or what it reaches | Reference | Chopmark, release 0.1 | Proved by |
|---|---|---|---|---|
| Row-level security policies | Their expressions filter reads and check updates; referential checks bypass them | 5.8 | Refuses: a table with row-level security enabled or forced is unsupported; on the marker tables, refused at init, serve, apply and recovery | `compatibility.test.ts` (with_rls); `marker-table.test.ts` (row-level security) |
| Rules | Rewrite an UPDATE into other statements, or none | 41.4; CREATE RULE | Refuses: a table with rules is unsupported; on the marker tables, refused | `compatibility.test.ts` (with_rule); `marker-table.test.ts` (a rule) |
| Row triggers on UPDATE (BEFORE, AFTER, with WHEN) | Per row, before or after the update; may change the row or anything else | 39.1; CREATE TRIGGER | Refuses. Release 0.1: any trigger that can fire on UPDATE makes the table unsupported, at init, serve start, propose and apply, and nothing overrides it (before, a row trigger was allowed once acknowledged by name). Its definition, enabled state and function digest are in the shape, so a trigger added after the preview makes the change stale before anything runs. Functions in a `WHEN` condition are searched and named (slice 8) | `compatibility.test.ts` (row, statement, constraint and disabled triggers refused; one added after init refused at propose; one added after the preview: stale, and it never runs); `object-kinds.test.ts` (added and disabled after the preview: stale); `review-findings.test.ts`, `settings.test.ts`, `code-changes.test.ts`, `sixth-review.test.ts` (the tables of earlier findings, refused at propose) |
| Statement-level and constraint triggers | Once per statement, or deferred to commit | 39.1; CREATE TRIGGER | Refuses, as row triggers (release 0.1; before, allowed with accept unseen effects) | `compatibility.test.ts` (stmt_trigger, constraint_trigger) |
| Triggers on INSERT, DELETE or TRUNCATE | Do not fire on UPDATE | 39.1 | Documents: they do not count, since they never fire on the updates Chopmark makes (inserts and deletes are not built) | `compatibility.test.ts` (insert_only: supported and applied) |
| Trigger firing and `session_replication_role` (ENABLE REPLICA / ALWAYS) | Decides which triggers and rules fire | ALTER TABLE; 20.11.1 | Refuses: a trigger counts whatever its enabled state, since it can be enabled at any time; the enabled state is in the shape; `session_replication_role` can be set only by a superuser, and Chopmark's roles are not | `compatibility.test.ts` (disabled_trigger); `object-kinds.test.ts` (a trigger added disabled) |
| Event triggers | Fire on DDL (`ddl_command_start`, `ddl_command_end`, `table_rewrite`, `sql_drop`), not DML | 40.1 | Documents: Chopmark runs no DDL on the chosen tables (`LOCK TABLE` is not an event) | none |
| CHECK constraints | On every insert and update of a row | 5.4.1 | Refuses when they call a function not built in, or a built-in volatile one; nothing overrides it (release 0.1; before, accept unseen effects did); in the shape, so one added after the preview makes the change stale | `unseen-code.test.ts` (check: refused, also where accept unseen effects once allowed it, added after the preview; nextval); `code-changes.test.ts` (a function with a BEGIN ATOMIC body: refused) |
| NOT NULL constraints | No code | 5.4.2 | Documents: no code runs | none |
| Domains of columns (their CHECK constraints; domains over domains; arrays of domains) | When a value is converted to the domain | CREATE DOMAIN | As CHECK constraints | `unseen-code.test.ts` (domain) |
| Generated columns | Computed on every insert and update; must use immutable functions | 5.3; CREATE TABLE | As CHECK constraints | `unseen-code.test.ts` (generated; added after the preview is stale through the column list: Postgres 16 cannot change an expression in place) |
| Column defaults, identity columns, `serial` | Only on insert without a value, or an explicit `DEFAULT` | 5.2; UPDATE; CREATE TABLE (identity); 8.1.4 | Documents: never run by Chopmark's UPDATE (see above); not refused, which differs from design section 18. Only a trigger could run one in such an update, and a table with one cannot be changed (release 0.1) | `unseen-code.test.ts` (a column default is not evaluated) |
| Expression and partial indexes | Computed for each insert and non-HOT update; must use immutable functions | 11.7; 11.8; CREATE INDEX | As CHECK constraints | `unseen-code.test.ts` (expression index, partial index) |
| Operator classes and families of an index (support functions, operators) | On every index insertion and search | 11.10; 38.16 | Refuses when a support function, or an operator's function, is not built in; nothing overrides it (release 0.1). Slice 7: an extension's C functions count as built in (next row) | `unseen-code.test.ts` (operator class); `built-in-rule.test.ts` (pg_trgm) |
| Functions of extensions (`pg_depend` type `e`) | Wherever they are attached: index support, operators, checks | CREATE EXTENSION; 38.17 | Slice 7: built in when written in C or `internal` and owned by a superuser, listed by init and describe, and kept in the shape; in any other language, not built in. Release 0.1: on a table that can be changed, these are the only functions in the shape, so they carry the checks of design sections 19 (items 3 and 4) and 20 (item 4): changed after the preview, the change is stale; changed by another session while the preview or the apply runs, the preview is refused or the change is stale | `built-in-rule.test.ts` (pg_trgm index supported and listed; changed after the preview; PL/pgSQL added to an extension refused); `code-changes.test.ts` (another owner while the apply runs; SECURITY DEFINER, a SET setting, another owner after the preview); `sixth-review.test.ts` (replaced in place, or given another owner, while the preview runs) |
| Range and multirange constructors made by `CREATE TYPE ... AS RANGE` | When an expression builds a range | 8.17.6; CREATE TYPE | Slice 7: built in (identified by language, source, result type and internal dependency); the range type's own canonical and subtype_diff functions are still judged, also through an expression index's column type | `built-in-rule.test.ts` (exclusion constraint, CHECK, multirange: supported; user subtype_diff refused) |
| Unique, primary key and exclusion constraints | Through their index; exclusion constraints through their operators | 5.4.3 to 5.4.6; CREATE TABLE (EXCLUDE) | As operator classes (their index, and their operators) | `unseen-code.test.ts` (operator class, same query part) |
| Index access methods | All index work goes through the handler | Chapter 64; CREATE ACCESS METHOD | Refuses when the handler is not built in | none of its own (the same query part as table access methods) |
| Table access methods | All reads and writes of the table | Chapter 63; CREATE ACCESS METHOD | Refuses as above; the marker tables must be stored by `heap` | `unseen-code.test.ts` (table access method) |
| Foreign keys, incoming, with ON UPDATE CASCADE, SET NULL or SET DEFAULT | Change the other table's rows when a referenced column changes | 5.4.5 | Refuses: the referenced column cannot be changed, also when the database changes it in the preview (a generated column); the foreign keys are in the shape | `compatibility.test.ts` (parent); `review-findings.test.ts` (finding 2) |
| Foreign keys, either way, their checks | Query the other table, through any of its indexes, with the key's operators; bypass row security | 5.4.5; 5.8 | Refuses when those operators, an operator class of one of the other table's indexes, or its access method are not built in. A key's check runs as the other table's owner, so its pass or fail tells about that table's rows: a column in a key whose other end is not a chosen table cannot be changed (design section 22.5; `foreign-key-reach.test.ts`) | `unseen-code.test.ts` (foreign key, both ways) |
| Inheritance (parents and children) | A query on a parent returns its children's rows; only the parent's privileges are checked; CHECK constraints are inherited | 5.10 | Refuses: a chosen table with a child not chosen is a privilege problem (init rolls back; serve does not start; read, propose and apply refuse); a table with an inheritance parent or child is unsupported for changes, whatever was chosen (release 0.1; before, a tree chosen whole could be changed); a table granted to everyone is listed with its children; Chopmark's own reads and writes use `ONLY` | `inheritance.test.ts` |
| Partitioned tables and partitions | A partitioned table's rows live in its partitions | 5.11.2 | Refuses: both unsupported for changes; reading a chosen partitioned table returns its partitions' rows, which are its own | `object-kinds.test.ts` |
| Foreign tables | Reads and writes go to another server through a wrapper | 5.12 | Refuses: unsupported (`it is a foreign table`) | none (the same `relkind` rule as views) |
| Views and materialized views | A view's rules or INSTEAD OF triggers run instead; a materialized view is refreshed only by REFRESH | CREATE VIEW; 41.3 | Refuses: unsupported | `compatibility.test.ts` (a_view); `object-kinds.test.ts` (materialized view) |
| Column types: base types made with CREATE TYPE, composite types, range types | Their input and output functions (written in C), a range's canonical and subtype-difference functions | CREATE TYPE; 8.17.8 | Refuses: only validated types are supported (section 7); reached from an expression, their functions are judged by the rule; slice 7 also follows a called function's result type and an index's column types | `compatibility.test.ts` (odd_type); `built-in-rule.test.ts` (subtype_diff) |
| Enums | Built-in input, output and comparison | 8.7 | Shows: a validated type | `exact-values.test.ts` |
| Casts | A cast function runs on conversion; assignment casts implicitly | CREATE CAST | Refuses in expressions (a cast function is a function call there); Chopmark sends every value as an untyped parameter, converted by the column type's input function, never by a cast | none of its own (a cast in an expression is a call of its function, judged by the same rule) |
| Operators in other schemas | An operator is a call to its function; names are looked up through `search_path` | 38.14; 10.2 | Refuses in expressions (by `oprcode`); Chopmark's own SQL runs with `search_path` `pg_catalog, pg_temp`, where only system operators are found | `settings.test.ts` (an operator in another schema) |
| Sequences (`nextval`, `setval`) | Their changes are never rolled back | 9.17 | Refuses when a CHECK constraint calls them (built-in, volatile); in defaults and identity columns they run only on insert | `unseen-code.test.ts` (nextval) |
| Nondeterministic collations | Equality differs from byte equality | 24.2.2.4 | Documents: no code runs; Chopmark finds a row by typed equality and then matches its key by exact text | none |
| Extended statistics | Collected by ANALYZE only | 14.2.2 | Documents: nothing runs on update | none |
| Logical replication row filters | Applied when changes are published, after commit; only immutable built-in functions | 31.3.1; 31.3.2 | Documents: not run by Chopmark's transaction | none |
| NOTIFY | Delivered only if the transaction commits | NOTIFY | Documents: reachable only through triggers or rules, and a table with either cannot be changed | none |
| Unlogged tables | Emptied after a crash | CREATE TABLE (UNLOGGED); ALTER TABLE | Refuses for the marker tables (init, serve, apply, recovery). A chosen unlogged table is unsupported, and nothing overrides it (release 0.1; before, accept unseen effects did); persistence is in the shape, so a table made unlogged after the preview makes the change stale | `marker-table.test.ts`; `marker-crash.test.ts`; `built-in-rule.test.ts` (unlogged: refused, the option that allowed it refused by name, made unlogged after the preview) |
| The marker tables otherwise altered (triggers, rules, columns, defaults, constraints, indexes, access method) | Decide what "applied" means | section 6 above | Refuses at init, serve, apply; recovery stays unknown | `marker-table.test.ts`; `marker-crash.test.ts` |
| Temporary objects | A temporary schema can be searched first | 5.9.3 | Refuses temporary tables; `search_path` is `pg_catalog, pg_temp` on every connection and every name Chopmark writes is schema-qualified | `settings.test.ts` (search_path); none for a temporary table, which another session cannot see |
| Functions granted to everyone: SECURITY DEFINER, unsandboxed languages, extensions | `read` can call them | CREATE FUNCTION | Shows: listed by init, serve and describe | `privileges-review.test.ts`; `privileges.test.ts` |
| Large objects | Their own access lists; `lo_compat_privileges` | 35.2; 20.13.1 | Refuses a grant to the roles; shows what everyone may reach | `privileges-review.test.ts` |
| Grants on tables, columns, schemas, functions, settings, default privileges, memberships | Widen reach | GRANT | Refuses everything Chopmark did not grant (section 6) | `privileges.test.ts`; `privileges-review.test.ts`; `privileges-public.test.ts` |
| Role and database settings (`ALTER ROLE ... SET`, `ALTER DATABASE ... SET`) | Applied at login | ALTER ROLE | Shows nothing; every setting that changes text forms or name lookup is set and checked in every connection and transaction (section 6) | `settings.test.ts` (read sets the fixed settings whatever the role's defaults) |
| Server modules: `shared_preload_libraries`, `session_preload_libraries`, `local_preload_libraries` | Load code at server or connection start that can act on every statement | 20.11.3 | Documents: the catalogs do not say what such code does; it is the server administrator's | none |
| Built-in functions replaced in place by a superuser | A superuser can change any catalog | — | Documents: out of scope (a superuser can do anything, Chopmark included) | none |

Propose refusals:

- `Table "<name>" was not given to Chopmark. Use describe to see the tables it was given.`
- `Table <schema.table> is not supported: <reasons>.`
- `Give one sentence of reason for the change.` / `The reason is longer than 500 characters; give one sentence.`
- `A change may touch at most <limit> rows; this one has <n> operations. Split it into smaller changes.`
- `Operation <n>: "<c>" is not a primary key column of <table>. The primary key is (<columns>).`
- `Operation <n>: the key must give every primary key column of <table>: (<columns>).`
- `Operation <n>: <table> has no column "<c>".`
- `Operation <n>: Postgres text cannot hold the NUL character.`
- `Operation <n>: column "<c>" is generated by the database and cannot be set.`
- `Operation <n>: column "<c>" cannot be changed: it is referenced by ...`
- `Two operations name the same row (primary key <key>). Give one operation per row.`
- `No row of <table> has exactly the primary key text <key>. Give keys as the text Postgres shows for them.`
- `The database refused the change in the preview: <message> (SQLSTATE <code>)`
- The preview locks before it looks (design section 22.11). In its REPEATABLE READ transaction it first sets its time limits with `SET LOCAL` and takes `LOCK TABLE ONLY <table> IN ROW EXCLUSIVE MODE` on the table and on the chosen tables at the other end of its foreign keys (read just before, outside the transaction), neither of which takes the transaction's snapshot; only then does it run the first statement that does. So a change to those tables' definitions (a trigger, a rule, a constraint, an index, row security) is either committed and seen, or kept out until the preview ends. A table the writer may not lock (a chosen table that is not supported) is skipped. A lock not granted within `lockTimeoutMs` refuses (`The target rows are locked by another session. Try again shortly.`); a foreign key to another chosen table added in between refuses: `A foreign key of <table> changed as the preview began. Nothing was proposed; try again.` Apply already locks its table before it reads it (each statement of READ COMMITTED takes a new snapshot), and now locks those chosen tables too.
- `The table changed while the preview ran: <difference>. Nothing was proposed; try again.`: the preview reads the table's shape again after its last statement that can run code (after `SET CONSTRAINTS ALL IMMEDIATE` and the read of the after-images) and refuses when it differs from the shape read before the updates: a change by another session became visible, such as a function of an extension in the shape replaced or given another owner; the second read is on a fresh snapshot (design sections 19, item 3, and 20, item 4).
- `The before and after images of this change are <n> bytes, more than the limit of <limit>. Split the change.` When the rows' text alone passes the limit while they arrive, Chopmark stops reading and closes the connection (design section 15.1, finding 9): `The before and after images of this change are more than the limit of <limit> bytes. Split the change.`
- `Chopmark refused the preview: the session setting <name> is now ...` (section 6).
- `The preview reached <label>, which is not the database Chopmark was set up for (<label>): <difference>. Nothing was proposed.`: the preview reads the identity from its own connection (design section 16.1).
- `<label> is a standby server (Postgres says it is in recovery). A standby cannot be written, and its data can lag behind the primary's, so Chopmark previews, applies and decides outcomes only on the primary. Nothing was proposed.`: the same query asks `pg_is_in_recovery()` (design section 22.6).
- `Chopmark's roles can now reach more than the tables they were given, so Chopmark refuses: <problems>. ...` (section 6).
- `The preview failed: the database's answer to a question about its catalogs was larger than the limit of <n> bytes (catalogMaxBytes); ...`.
- `The database changed column "<c>" in the preview (it is generated, most likely), and it is referenced by <table> (constraint "<name>") with ON UPDATE <action>; changing it would write to that table. Chopmark refuses the change.` (design section 15.1, finding 2).
- `<n> changes are waiting for review, the most Chopmark keeps. A person must approve or reject one before the agent proposes another.`, `The changes waiting for review already hold <n> bytes, as much as Chopmark keeps (the limit is <limit> bytes); nothing was previewed. ...` (both checked before any database work), and, after the preview, `The changes waiting for review would hold <n> bytes with this one (<m> bytes), more than the limit of <limit> bytes. ...` (finding 13, design section 16.1). None keeps a record.
- `The target rows are locked by another session. Try again shortly.`
- Undo: `Only an applied change can be undone; this one is <status>.`, `Stale: the row with primary key <key> changed since the change was applied: column "<c>" was <old> and is now <new>.`, `Stale: the table changed since the change was applied: <difference>.`

Keys in messages are JSON arrays of the key texts in primary-key column order, for example `["1"]`.

## 8. Statuses

| Status | Meaning |
|---|---|
| `pending` | Proposed; waiting for a person. |
| `approved` | A person approved; Chopmark is applying it now. |
| `applied` | Committed. The receipt has both parts. |
| `rejected` | A person rejected it. Nothing was written. |
| `stale` | A target row, the table's columns or types, or its support changed since the review, or an earlier version previewed it under rules this release does not support (section 4). Nothing was written. |
| `not applied` | Postgres refused it, the result differed from the review, the server is a standby, the connection was lost before COMMIT was sent, or recovery found no marker on the primary. Nothing was written. |
| `unknown` | The reply to COMMIT was lost, or apply could not read the marker row that says whether an earlier attempt applied it (design section 22.8). Resolved by recovery only, and only on the primary (design section 22.6). |

Transitions:

```
pending  -> approved   (a person approves)          approved -> applied | stale | not applied | unknown
pending  -> rejected   (a person rejects)           unknown  -> applied | not applied   (recovery holds the change lock)
approved -> unknown    (at serve start: a change left "approved" was interrupted)
approved -> applied | not applied | unknown   (recovery: no apply holds the change, and its outcome was never saved)
```

When an outcome cannot be saved to the data directory, it is saved again after 0.1, 0.3, 0.7 and 1.5 seconds; then it is kept in memory and every recovery round tries to save it (the person's request is answered `500`, section 2). Recovery also looks at approved records that no apply in this process holds and whose outcome is not kept: they are decided by the marker, as unknown ones are (design section 15.1, finding 10).

There is no "failed". Every transition is appended to `history`. While unknown, each recovery attempt updates `status_reason` and `recovery` without a history entry.

Apply first refuses, before it connects, a change whose record holds `automaticColumns`, `acknowledgedTriggers` or `acceptUnseenEffects` (written by a build before release 0.1, section 4): it ends stale, `This change was previewed by an earlier version of Chopmark under rules that are not supported in this release: <what>. Chopmark never applies such a change; ask the agent to propose it again. Nothing was written.` (design section 21.2). Then, in one READ COMMITTED transaction with `lock_timeout = lockTimeoutMs` and `statement_timeout = statementTimeoutMs` (design section 14): the fixed settings again, checked (section 6); the database's identity (name, oid, system identifier, installation id; a value missing on either side is a difference) against the one the change was previewed on (any difference: not applied, `This change was reviewed on another database than the one Chopmark is connected to now (<label>): <difference>. ...`), with `pg_is_in_recovery()` in the same query (a standby server: not applied, `<Label> is a standby server (Postgres says it is in recovery). A standby cannot be written, and its data can lag behind the primary's, so Chopmark previews, applies and decides outcomes only on the primary. Nothing was written.`; design section 22.6); then the marker row, before any check that can end the change as stale or not applied (design section 22.8): `SELECT digest, xact_id, applied_at FROM chopmark.applied WHERE change_id = $1`, where a row with the change's digest means applied by an earlier attempt (`learned_from: "marker from an earlier attempt"`), whatever the table is like now, a row with another digest means not applied (`chopmark.applied holds a different record for this change id. Nothing was written.`), and an error while reading it means unknown, for recovery to decide; `to_regclass('chopmark.applied')` is asked first, and with no such table (or no `chopmark` schema) there is no marker, so apply goes on and the marker table check below ends it as not applied (`Chopmark could not read chopmark.applied to see whether an earlier attempt applied this change (<error>). Nothing was written by this attempt; Chopmark will find out from the marker table.`); what the roles can reach (section 6; anything Chopmark did not grant: not applied, with the problems); `pg_advisory_xact_lock(<key>)`; `LOCK TABLE ONLY <table> IN ROW EXCLUSIVE MODE` (so no `ALTER TABLE` can commit until this transaction ends); check the table's shape (foreign keys, the code that runs when a row is updated and the inheritance tree included) and support, and that no asked column is now referenced with an ON UPDATE action (stale); `LOCK TABLE chopmark.applied IN ROW EXCLUSIVE MODE` and check the marker tables (section 6; any difference: not applied, nothing written); `INSERT INTO chopmark.applied ... ON CONFLICT (change_id) DO NOTHING RETURNING xact_id, applied_at` (no row: an earlier attempt committed while this one waited for the change's lock; the marker row is read as above, and an error reading it means unknown); `SELECT <every column> ... FOR UPDATE` the rows by key, `ORDER BY` the primary key, so they are locked in primary-key order; compare each whole row, in the one text form, byte for byte with its before-image, in Chopmark (a missing row or any difference: stale); `UPDATE ONLY ... SET <asked> WHERE <pk> = $ RETURNING <pk>` per row, exactly one row and the reviewed key (otherwise stale or not applied); `SET CONSTRAINTS ALL IMMEDIATE`; read back, check the fixed settings once more, read the table's shape again and compare it with the stored one (a function in the shape, such as an extension's, replaced or given another owner by another session after the first check, makes the change stale: `The table changed while Chopmark was writing the change: <difference>. Nothing was written.`; design section 19, item 3), and compare every cell with the after-image, and require every column referenced with an ON UPDATE action to be as it was (not applied); save the attempt; `COMMIT`, whose reply is judged as below. The rows read are held to `maxImageBytes` while they arrive. Before-images past it end apply as stale (`The target rows are now larger than the limit of <maxImageBytes> bytes. Nothing was written.`); rows read back that, with the before-images, pass it end it as not applied (`The before and after images came out larger than the limit of <maxImageBytes> bytes. Nothing was written.`). Both name the limit itself, not what was left of it (design section 19, item 6).

Outcomes (design section 18, finding 4). Once COMMIT may have been sent, Chopmark reads the reply message by message, up to ReadyForQuery, and decides only on a plain one: `CommandComplete "COMMIT"` then `ReadyForQuery` idle, and nothing else (notices and parameter messages within their limits aside): applied. A complete, well-formed refusal by the server, `CommandComplete "ROLLBACK"` or one `ErrorResponse` of severity ERROR with a code outside class 08 and 57P01 to 57P03, then `ReadyForQuery` idle, and nothing else: not applied. Every other case is unknown, and recovery decides it from the marker: the connection closing or failing before the ReadyForQuery (a FATAL or PANIC included: Postgres can report an error after a COMMIT is already durable), no complete reply within the reply deadline, a message Postgres does not send in reply to COMMIT (a data row, an unknown type), more than one answer (a CommandComplete and an error, two CommandCompletes), a ReadyForQuery that is not idle, a garbled message, and any error Chopmark raises itself while reading, its own limits included (a parameter message over 4096 bytes, more than 64 parameter names, a message over 8 MiB). (Before slice 6 such a limit, an error after CommandComplete, or a ReadyForQuery that was not idle could end as "not applied" although the database had committed.) Connection lost before COMMIT was sent: not applied.

Reply deadline: on the connections for preview, apply, read and recovery, Chopmark waits for each complete reply at most 30 seconds past the larger of the server-side statement and lock timeouts it set (and at least 60 seconds); other connections wait at most 60 seconds, except init's, which waits as long as the server takes. When the deadline passes, the connection is dropped and counts as lost.

Recovery, for each unknown change: new connection, READ COMMITTED, `lock_timeout = recoveryLockTimeoutMs`; first `LOCK TABLE chopmark.applied IN ACCESS SHARE MODE` and the marker tables check (a difference, or the lock not granted: stays unknown), so neither table is read before its shape is known (design section 22.11); then the database's identity against the change's, and `pg_is_in_recovery()` in the same query (a difference, or a standby server: stays unknown, `Recovery cannot decide: ...`; from a standby, `Recovery cannot decide: <label> is a standby server (Postgres says it is in recovery). ... Chopmark will try again.`, and never "not applied" from a standby's answer; design section 22.6); `pg_advisory_xact_lock(<key>)` (lock not available, SQLSTATE 55P03: stays unknown), then in a new statement read the marker: present with the same digest: applied (`learned_from: "recovery"`); absent: not applied.

## 9. Limits

| Name | Default | Meaning |
|---|---|---|
| `maxRows` | 500 | Operations per change. |
| `maxImageBytes` | 4194304 | Size of the JSON of all before and after images. |
| `readMaxRows` | 1000 | Rows returned by read. |
| `readMaxBytes` | 1048576 | Bytes returned by read: each cell counts its text's bytes and 2 more (the quotes it takes in JSON), a null counts 4, so empty cells are not free (design section 16.1). The same count holds the preview's and apply's rows to `maxImageBytes` while they arrive; it is never more than the images' JSON. |
| `readTimeoutMs` | 5000 | Statement timeout for read. |
| `lockTimeoutMs` | 3000 | Lock timeout for preview and apply. |
| `statementTimeoutMs` | 15000 | Statement timeout for preview and apply. |
| `recoveryLockTimeoutMs` | 1000 | Lock timeout for one recovery attempt. |
| `recoveryIntervalMs` | 2000 | Time between recovery rounds. |
| `passphraseMaxFailures` | 5 | Wrong passphrases allowed in the window. |
| `passphraseWindowSeconds` | 600 | The window. |
| `maxPendingChanges` | 100 | Changes waiting for review at one time. |
| `maxPendingBytes` | 67108864 | Bytes of the records of the changes waiting for review, together. |
| `maxConcurrentDatabaseWork` | 4 | Database operations run for the agent at one time (section 3). |
| `catalogMaxBytes` | 16777216 | The most an answer about the catalogs, or about what the roles can reach, may hold, counted as above; past it Chopmark stops reading, closes the connection and refuses (design section 16.1). |
| `privilegeCheckIntervalMs` | 60000 | The longest read goes without asking again what the roles can reach (section 6). Propose and apply always ask. |
| `maxHttpConnections` | 64 | HTTP connections served at one time, 4 of them (at most half) kept for the person, one request per connection: a browser that has unlocked the review page, and the passphrase page and unlocking before that; past them a connection is closed at once (section 2). |

Replies from the database are checked before they are kept (design section 15.1, finding 9): a message longer than 8 MiB that is not a row under a budget is refused without being read, and the connection is closed (`The server sent a message of <n> bytes, more than the 8388608 bytes Chopmark accepts for one message. ...`); an error or notice longer than 64 KiB is cut to its first 64 KiB and the rest is read past (`… (cut: the server's message was <n> bytes; Chopmark kept the first 65536)`); rows past `readMaxBytes` are read past (read), and rows past `maxImageBytes` stop the preview or apply; parameter messages are capped at 64 different names and 4096 bytes each (section 1); catalog answers are held to `catalogMaxBytes`.

## 10. Digests and keys

- Canonical JSON: `JSON.stringify` of the value with object keys sorted at every level and `undefined` members left out.
- Change digest: hex SHA-256 of the canonical JSON of `{ format, id, kind, undoOf, createdAt, database, table, reason, shape, columns, primaryKey, operations, rows }` (the record's fields of those names). Records made before release 0.1 also covered `automaticColumns`, `acknowledgedTriggers` and `acceptUnseenEffects`; their digests were computed then, are stored, and are never computed again.
- Row digest: hex SHA-256 of the canonical JSON of the row's cells as read back, in column order (an array of strings and nulls).
- Advisory lock key (design section 17): the first 8 bytes of HMAC-SHA-256, keyed with `lockSecret` (its text as UTF-8), of `chopmark apply <change id>`, read as a big-endian signed 64-bit integer. The agent knows the change id but not the secret, so it cannot take the lock before an apply does. While an apply or recovery holds the lock, its key can be seen in `pg_locks` by any role. For a change approved by an earlier version (no `keyedLock`), recovery takes the key that version's apply took: the first 16 hex digits of SHA-256 of `chopmark apply <change id>`, read as a signed 64-bit integer.
