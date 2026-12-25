# Running Chopmark as a separate user

> These steps have been checked against the manual pages and the code. The Linux steps of this guide are run from start to end by a job of this repository's CI on every push, with the script `tools/separate-user-linux.sh`. The macOS steps have not yet been run by a person.

Chopmark keeps the passwords of its two database roles in `config.json`, in its data directory. That file is readable only by the operating-system user who ran `chopmark init`, and by an administrator. An agent that runs as that same user can read it too, and then connect to the database directly, around Chopmark. File permissions do not stop it.

The fix is to run Chopmark as another operating-system user, as a system service. A separate user on the same machine raises the bar for an agent; another machine is the real boundary. This guide shows the setup on macOS and on Linux, and what it does not protect against.

## What changes

With Chopmark under a separate user, as long as the agent cannot act as an administrator or reach the terminal where you set it up:

- **The agent keeps** the MCP address (`http://localhost:<port>/mcp`) and its agent token. Chopmark listens on the loopback address only, which every user of this machine can reach, so the agent connects as before, with the same five tools. It reads and proposes. It has no tool that writes to your tables.
- **The agent loses** the data directory. Under a separate user, the agent cannot read `config.json`: the roles' passwords, the secret Chopmark derives its database lock keys from, the stored form of the review passphrase and the hash of the agent token. It cannot read the change records either, or serve's memory.
- **You keep** the review page. You open `http://localhost:<port>` in your own browser and approve or reject with your passphrase, as before.

serve runs as a system service of the new user: a launchd daemon on macOS, a systemd unit on Linux. It starts when the machine starts, and the system starts it again if it stops. You do not type `sudo` to use Chopmark, and nothing runs as the new user in your terminal. Chopmark makes the data directory readable by its owner only (the folder `0700`, `config.json` `0600`), and the service runs with a umask of `077`.

## Before you start

- You need administrator rights for the one-time setup. The agent must not have them (see the last section).
- Do the setup in a new window of a terminal application that the agent does not run in, not inside tmux or screen: other programs running as you can type into and read those. Close the window when you are done.
- Call sudo by its full path, `/usr/bin/sudo`, as every command below does, so that a fake `sudo` that another program put earlier in your `$PATH` is not the one that runs. Under sudo, every command below has its full path too, and curl has `-q` as its first option: sudo can look a command up in your own `$PATH`, where a folder you can write may come first (on a Mac with Homebrew, `/opt/homebrew/bin` is yours), and it can keep your `HOME`, so that root's curl would read your own `~/.curlrc` unless `-q` comes first. Your shell's startup files can still change what runs (see the last section).
- Install Chopmark from a GitHub release archive into a folder that only an administrator can change. Do not run it through `npx`, or from a folder your own user can write to: an agent running as you could replace the program the service runs.
- If your database server itself runs as your own user (a database installed with Homebrew does, for example), the agent can reach the database's own files, whatever user Chopmark runs as. It can also, while the database runs, move the database's socket file, listen in its place and answer COMMIT itself: Chopmark then says "Applied" for a change the database does not hold. Run the database as a service of its own user too, or on another machine reached over TLS with full verification.

### Moving from a setup under your own user

If you already ran `init` as yourself:

1. Decide every pending change first: the new data directory starts empty. Then stop the old serve.
2. In step 3, choose a new passphrase that you never used for Chopmark. The stored form of the old one is in your old configuration, and the agent may already have read it.
3. In step 3, use the same `--role-prefix` as before. `init` gives the roles new passwords, so the copies in your old configuration stop working. On MySQL, `init` asks for `--replace` when the accounts exist, and `init --replace` ends the accounts' sessions, then drops the accounts and makes them again.
4. On Postgres, `init` in step 3 (and `init --replace`) ends the sessions the two roles still had open with their old passwords, once the new ones are in force, and says how many it ended. If the role running `init` may not end them, `init` says how many are still open, of which role, and gives the statement that ends them. Either way, check that none is left before step 5:

   ```sql
   SELECT usename, pg_catalog.count(*) FROM pg_catalog.pg_stat_activity WHERE usename IN ('<reader>', '<writer>') GROUP BY usename;
   ```

   It should return no rows. If it does, end them as `init` said, as a superuser or as a role that is a member of `pg_signal_backend`:

   ```sql
   SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename IN ('<reader>', '<writer>');
   ```

   `<reader>` and `<writer>` are the role names `init` printed (`chopmark_reader` and `chopmark_writer` by default).
5. Delete your old data directory (`.chopmark/` in your project), and give your agent the new token (step 4).

What an agent did with the old passwords before the move stays done. The move cannot undo it.

In the commands below, `<version>` is the release (for example `0.4.1`), and `<target>` is your machine's archive:

| Machine | `<target>` |
|:--|:--|
| macOS, Apple silicon | `aarch64-apple-darwin` |
| macOS, Intel | `x86_64-apple-darwin` |
| Linux, x86_64 | `x86_64-unknown-linux-gnu` |
| Linux, arm64 | `aarch64-unknown-linux-gnu` |

## 1. Make the user

On macOS, the user is a role account named `_chopmark`, with no password, so no one can log in as it. Role accounts need a user id from 450 to 499. This lists the ones taken:

```sh
/usr/bin/dscl . -list /Users UniqueID | /usr/bin/awk '$2 >= 450 && $2 <= 499'
```

Then make the account with a user id the list does not show (450 here):

```sh
/usr/bin/sudo /usr/sbin/sysadminctl -addUser _chopmark -fullName "Chopmark" -UID 450 -shell /usr/bin/false -home /var/empty -roleAccount
```

On Linux, the user is a system user named `chopmark`, with no password and no login shell, and the home folder `/var/lib/chopmark`, where its data directory will be:

```sh
/usr/bin/sudo /usr/sbin/useradd --system --user-group --create-home --home-dir=/var/lib/chopmark --shell=/usr/sbin/nologin chopmark
```

## 2. Install Chopmark

The program goes into a folder owned by the administrator: `/Library/Chopmark` on macOS, `/opt/chopmark` on Linux. The download goes into a folder inside it that only an administrator can enter, so that nothing your own user can write or reach is ever between the download and the program. Each folder is made with its owner and its mode stated, so that your umask does not decide who can write to it. Your own shell never enters the download folder: each command names the files in it by their full paths, and the checksums are checked by the administrator's own shell, which changes into the folder for that one command.

On macOS:

```sh
/usr/bin/sudo /usr/bin/install -d -m 755 -o root -g wheel /Library/Chopmark
/usr/bin/sudo /usr/bin/install -d -m 700 -o root -g wheel /Library/Chopmark/download
/usr/bin/sudo /usr/bin/curl -q -fL -o /Library/Chopmark/download/chopmark-<version>-<target>.tar.gz https://github.com/chopmark/chopmark/releases/download/v<version>/chopmark-<version>-<target>.tar.gz
/usr/bin/sudo /usr/bin/curl -q -fL -o /Library/Chopmark/download/SHA256SUMS https://github.com/chopmark/chopmark/releases/download/v<version>/SHA256SUMS
/usr/bin/sudo /bin/sh -c 'cd /Library/Chopmark/download && /usr/bin/shasum -a 256 -c SHA256SUMS --ignore-missing'
/usr/bin/sudo /usr/bin/tar --no-same-owner -xzf /Library/Chopmark/download/chopmark-<version>-<target>.tar.gz -C /Library/Chopmark/download
/usr/bin/sudo /usr/bin/install -o root -g wheel -m 755 /Library/Chopmark/download/chopmark-<version>-<target>/chopmark /Library/Chopmark/chopmark
/usr/bin/sudo /bin/mkdir -m 700 /Library/Chopmark/data
/usr/bin/sudo /usr/sbin/chown _chopmark /Library/Chopmark/data
/usr/bin/sudo /usr/bin/install -d -m 755 -o root -g wheel /Library/Logs/Chopmark
/usr/bin/sudo /usr/bin/touch /Library/Logs/Chopmark/serve.log
/usr/bin/sudo /usr/sbin/chown _chopmark /Library/Logs/Chopmark/serve.log
/usr/bin/sudo /bin/chmod 644 /Library/Logs/Chopmark/serve.log
```

The log is readable by every user of this machine: it holds what serve prints, which names no password. The log is not rotated: it grows with every start of serve, and while serve fails at start, launchd starts it again about every 10 seconds.

On Linux:

```sh
/usr/bin/sudo /usr/bin/install -d -m 755 -o root -g root /opt/chopmark
/usr/bin/sudo /usr/bin/install -d -m 700 -o root -g root /opt/chopmark/download
/usr/bin/sudo /usr/bin/curl -q -fL -o /opt/chopmark/download/chopmark-<version>-<target>.tar.gz https://github.com/chopmark/chopmark/releases/download/v<version>/chopmark-<version>-<target>.tar.gz
/usr/bin/sudo /usr/bin/curl -q -fL -o /opt/chopmark/download/SHA256SUMS https://github.com/chopmark/chopmark/releases/download/v<version>/SHA256SUMS
/usr/bin/sudo /bin/sh -c 'cd /opt/chopmark/download && /usr/bin/sha256sum -c SHA256SUMS --ignore-missing'
/usr/bin/sudo /bin/tar --no-same-owner -xzf /opt/chopmark/download/chopmark-<version>-<target>.tar.gz -C /opt/chopmark/download
/usr/bin/sudo /usr/bin/install -o root -g root -m 755 /opt/chopmark/download/chopmark-<version>-<target>/chopmark /opt/chopmark/chopmark
```

The check must say `OK` for the archive. If it does not, stop.

Then check that only an administrator can change the program, or any folder above it, and enter the download folder. On macOS:

```sh
/bin/ls -ld / /Library /Library/Chopmark /Library/Chopmark/chopmark /Library/Chopmark/download
```

On Linux:

```sh
/bin/ls -ld / /opt /opt/chopmark /opt/chopmark/chopmark /opt/chopmark/download
```

Every line must name `root` in its third column, the owner. The first column must have no `w` in its 6th and 9th places: those are the group's and everyone else's right to write. The last line is the download folder: its first column must begin with `drwx------`, so that no one else can enter it, whatever mode the files in it have. A good answer on Linux looks like this; on macOS the fourth column says `wheel`:

```text
drwxr-xr-x 20 root root    4096 Dec 20 09:12 /
drwxr-xr-x  4 root root    4096 Dec 20 09:30 /opt
drwxr-xr-x  3 root root    4096 Dec 20 09:30 /opt/chopmark
-rwxr-xr-x  1 root root 9437184 Dec 20 09:30 /opt/chopmark/chopmark
drwx------  3 root root    4096 Dec 20 09:30 /opt/chopmark/download
```

A folder above the program that others can write to lets them replace the program, which runs as the new user and can read its passwords. If such a folder is yours to administer, take away the others' right to write to it (`<folder>` is the folder on that line):

```sh
/usr/bin/sudo /bin/chmod go-w <folder>
```

Anything in it may have been changed while it was open. So then delete the program's folder, with `/usr/bin/sudo /bin/rm -rf /Library/Chopmark` on macOS or `/usr/bin/sudo /bin/rm -rf /opt/chopmark` on Linux, and do this step again from its first command. Do the same when the download folder's line is not as above. If a folder is owned by another account, or is not yours to administer, install under another folder whose every line is clean, and use that folder in every command below. Do not go on until every line is clean.

## 3. Run init as the new user

`sudo -u` runs this one command as the new user; it opens no shell. `init` asks for the database owner's connection string (hidden), the tables, the passphrase and then `apply`, as it does for you. Do not pass `--client`: your agent's settings belong in your project, written as yourself (step 4).

On macOS:

```sh
cd /
/usr/bin/sudo -H -u _chopmark /Library/Chopmark/chopmark init --dir /Library/Chopmark/data
```

On Linux:

```sh
cd /
/usr/bin/sudo -H -u chopmark /opt/chopmark/chopmark init --dir /var/lib/chopmark/data
```

Three things differ from a setup under your own user:

- The new user has no `~/.postgresql/root.crt` of yours. If your connection string relies on a root certificate, copy the file into the program's folder (`/Library/Chopmark` or `/opt/chopmark`) with `/usr/bin/sudo /bin/cp`, and name it with `sslrootcert=` in the connection string. A login the database grants by operating-system user name (Postgres's `peer`) does not carry over: use a connection string with a password.
- Without `--client`, `init` prints a section `Agent` with the MCP address and the `Authorization` header that holds the agent token. It is shown once: copy both now.
- `init`'s own next steps tell you to start serve. Here the service does that (step 5).

## 4. Give the agent the address and the token

As yourself, in a terminal of your own. For Claude Code, write `.mcp.json` in your project folder, with the address and the token from step 3:

```json
{
  "mcpServers": {
    "chopmark": {
      "type": "http",
      "url": "http://localhost:7420/mcp",
      "headers": { "Authorization": "Bearer <the agent token>" }
    }
  }
}
```

Use the port `init` printed if it is not 7420. Add `.mcp.json` to your `.gitignore`: it holds the agent token. For another MCP client, add an HTTP server with the same address and header in its settings.

## 5. Start serve as a service

The service runs serve as the new user, with no other options than the data directory. serve itself listens on the loopback address only (`127.0.0.1` and `::1`), on the port `init` wrote.

On macOS, a launchd daemon. `UserName` is the user it runs as, `Umask` 63 is `077`, and `KeepAlive` starts it again if it stops:

```sh
/usr/bin/sudo /usr/bin/tee /Library/LaunchDaemons/dev.chopmark.serve.plist > /dev/null <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.chopmark.serve</string>
  <key>UserName</key>
  <string>_chopmark</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Library/Chopmark/chopmark</string>
    <string>serve</string>
    <string>--dir</string>
    <string>/Library/Chopmark/data</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/var/empty</string>
  </dict>
  <key>Umask</key>
  <integer>63</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>/Library/Logs/Chopmark/serve.log</string>
  <key>StandardErrorPath</key>
  <string>/Library/Logs/Chopmark/serve.log</string>
</dict>
</plist>
EOF
/usr/bin/sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/dev.chopmark.serve.plist
/usr/bin/tail /Library/Logs/Chopmark/serve.log
```

On Linux, a systemd unit. `User=` is the user it runs as, and `Restart=always` starts it again whenever it stops, unless you stop it with `systemctl`:

```sh
/usr/bin/sudo /usr/bin/tee /etc/systemd/system/chopmark.service > /dev/null <<'EOF'
[Unit]
Description=Chopmark serve
After=network-online.target
Wants=network-online.target

[Service]
User=chopmark
UMask=0077
ExecStart=/opt/chopmark/chopmark serve --dir /var/lib/chopmark/data
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
EOF
/usr/bin/sudo /bin/systemctl daemon-reload
/usr/bin/sudo /bin/systemctl enable --now chopmark
/bin/systemctl status chopmark
```

serve's output goes to the system journal: `/bin/journalctl -u chopmark` shows it to members of the groups `systemd-journal`, `adm` or `wheel`, depending on the distribution.

The log's last line, `Review page: http://localhost:7420`, says serve is ready.

## 6. Close the setup

End sudo's memory of your password, then close the window:

```sh
/usr/bin/sudo -k
```

sudo remembers your password for a while in the terminal where you typed it. How long depends on the sudo program and its settings, and it differs between systems. `/usr/bin/sudo -k` ends it at once, whatever the length.

## 7. Open the review page

Open `http://localhost:7420` (or the port `init` printed) in your own browser. Unlock it with your passphrase, and approve or reject changes with it. Nothing about the review page changes.

## 8. Check that it worked

As yourself, try to read the new user's data directory:

```sh
/bin/ls /Library/Chopmark/data
/bin/ls /var/lib/chopmark/data
```

The one for your system must say `Permission denied`. Then start your agent and ask it to read a row through Chopmark: the setup works when the agent's calls are answered.

## Upgrades and init --replace

Do them as you did the setup: in a new window of a plain terminal, with `/usr/bin/sudo` by its full path, and `/usr/bin/sudo -k` at the end.

1. Stop the service: `/usr/bin/sudo /bin/launchctl bootout system/dev.chopmark.serve` on macOS, `/usr/bin/sudo /bin/systemctl stop chopmark` on Linux.
2. Install the new release with step 2's commands, from the first through the `install` that puts the program in its folder. They name every file by its full path, so they work from your home folder, where a new window starts. Or run `init --replace` with the command of step 3, `--replace` added.
3. Start it again: `/usr/bin/sudo /bin/launchctl bootstrap system /Library/LaunchDaemons/dev.chopmark.serve.plist` on macOS, `/usr/bin/sudo /bin/systemctl start chopmark` on Linux.

After `init --replace`, give your agent the new token, as in step 4. From then on Chopmark refuses the old one.

## The review passphrase

`config.json` also holds the review passphrase, in a stored form: scrypt with N = 2^17, r = 8 and p = 1 (about 128 MiB of memory for each try), a 16-byte random salt and a 32-byte key, made by `hash_passphrase` in `src/passphrase.rs`. An agent that runs as the same operating-system user as Chopmark can read that stored form and try guesses on its own, without the review page's limit on wrong tries (by default 5 in 10 minutes). The cost slows each guess. It does not save a short or common passphrase. Under a separate user, the agent can only guess through the review page, where the limit holds, for a passphrase that was never stored where the agent could read it. Choose a long passphrase that you use nowhere else.

## What this does not protect against

- **An agent that is an administrator.** An agent that can use `sudo` without a password, run as root, or knows an administrator's password can read any file and the memory of any process, `config.json` and serve included. Give the agent no rule that lets it use `sudo`.
- **An agent that can type into or read a terminal where you act as the separate user or type an administrator password.** tmux and screen, a terminal application that other programs can drive (Terminal.app answers AppleScript from any program macOS lets control it), and a terminal the agent itself runs in all let it do that. Do the setup only in a plain terminal window that the agent does not use, and close it afterwards.
- **A program placed earlier in your `PATH`.** A command you type without its full path can be a program the agent put in a folder that comes earlier in your `PATH` than the system's (on a Mac with Homebrew, `/opt/homebrew/bin` is yours). Every program this guide runs is called by its full path for that reason; anything else you type during the setup is not.
- **An agent that changes your shell's startup files.** It can make even `/usr/bin/sudo` run a program of its own first, and catch your administrator password when you type it. Look at your shell's startup files (`.zshrc`, `.zprofile`, `.bashrc`, `.profile`) before the setup.
- **A container the agent controls.** Chopmark in a container is not separate from an agent that can start, stop, enter or change that container, or read its volumes. On Linux, a member of the `docker` group can act as root through Docker.
- **The database's passwords kept elsewhere.** The connection string you give `init` is the database owner's. If the agent can find it (in a `.env` file, your shell history, a password manager it can reach), it can reach the database without Chopmark, whichever user Chopmark runs as. The same holds for a database server that runs as your own user.
- **The port while serve is stopped.** While serve is not running (during an upgrade, for example), any program on this machine, the agent included, can take its port and show a page of its own that asks for your passphrase. Open the review page only while the service runs.
- **What you type and see.** An agent that can watch your screen or keyboard, or drive your browser, can learn the passphrase as you type it.
