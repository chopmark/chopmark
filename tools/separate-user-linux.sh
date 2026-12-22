#!/usr/bin/env bash
# Runs the Linux steps of docs/SEPARATE-USER.md ("Running Chopmark as a separate user") from
# start to end on a real machine, as a person would, and checks each claim of the guide that a
# machine can check. CI runs it on a fresh GitHub-hosted Ubuntu runner, after the job that builds
# the release binary (.github/workflows/ci.yml, job separate-user).
#
#   tools/separate-user-linux.sh <chopmark-ci.tar.gz>
#       On a throwaway Linux machine with systemd, passwordless sudo, jq, and PostgreSQL 16
#       from apt. The argument is CI's tar of the release binary (one file, chopmark). The
#       script changes the machine: it adds two users, a system service, files under /opt,
#       /var/lib and /etc, and a database. Do not run it on a machine you keep.
#
#   tools/separate-user-linux.sh --dry-run
#       Anywhere with bash and python3: takes the commands out of the guide, prints each as it
#       would run, with what is filled in, and stops. It changes nothing.
#
# Who is who. The guide speaks of you, who can use sudo, and of the agent, which runs as your
# own user and cannot use sudo. On the runner:
#   - the runner's own user is you: it types the guide's sudo commands, and does what the guide
#     says to do as yourself in your terminal;
#   - a user named "agent", made here without administrator rights, stands for your own user as
#     the agent uses it: your project folder, with the agent's settings of step 4, is in its
#     home, and every call and every attempt of the agent is made as this user;
#   - "chopmark" is the user the guide makes in step 1.
#
# How the commands are taken from the guide. tools/separate-user-guide.py reads the guide and
# takes out its Linux commands: in steps 1, 2, 3 and 5, the code blocks after the paragraphs that
# start "On Linux" (in step 2, the install and then the check of the program's folders); in step
# 2 also the command for a folder open to others and the one, marked "on Linux", that deletes the
# program's folder; in steps 4, 6 and 8, the section's code block (in step 8, its line for
# Linux); in "Upgrades and init --replace", the commands marked "on Linux". It fails, and says
# what changed, when one is missing or no longer has the shape this script expects. The script
# fills in only what the guide says to fill in: <version> and <target> in step 2 (the target
# from the guide's own table), <folder> for a folder the check shows open, and the port and
# <the agent token> in step 4. Each block then runs as written, with bash, one line after the
# other, and stops at the first that fails. Where the guide has a person read or type
# something, what is done instead is said there.
#
# It ends with a table: each section of the guide, each claim checked, pass or fail, and the
# steps not run here. It exits 1 when any check failed. Passwords, passphrases, agent tokens and
# the review page's private path are masked in everything it prints.
set -euo pipefail

here=$(cd "$(dirname "$0")/.." && pwd)
guide=$here/docs/SEPARATE-USER.md
helper=$here/tools/separate-user-guide.py

# The names the guide uses. The extraction checks that the guide's blocks use these.
service_user=chopmark
unit=chopmark
data=/var/lib/chopmark/data
# The user that stands for your own user as the agent uses it. Not in the guide.
agent=agent

usage() {
    echo "usage: tools/separate-user-linux.sh <chopmark-ci.tar.gz> | --dry-run" >&2
}

dry_run=0
artifact=
case "${1:-}" in
--dry-run) dry_run=1 ;;
"" | -h | --help)
    usage
    exit 2
    ;;
*) artifact=$1 ;;
esac

work=$(mktemp -d "${RUNNER_TEMP:-/tmp}/separate-user.XXXXXX")
g=$work/guide

# ---- what is printed ----------------------------------------------------------------------

heading() { printf '\n==== %s ====\n' "$*"; }
say() { printf '%s\n' "$*"; }

# Values that must never show in the log. On GitHub Actions the runner masks them too: the
# line that asks it to goes to the step's own output (descriptor 3), even from inside a check.
exec 3>&1
secrets=()
secret() {
    secrets+=("$1")
    if [ "${GITHUB_ACTIONS:-}" = true ]; then printf '::add-mask::%s\n' "$1" >&3; fi
}
# The passwords, passphrases, agent tokens and lock secret of this run, for the check that
# serve's output names none of them.
credentials=()
credential() {
    credentials+=("$1")
    secret "$1"
}
# Masks every secret, and any agent token after "Bearer " even if it was never read.
mask() {
    local text s
    text=$(cat)
    for s in ${secrets[@]+"${secrets[@]}"}; do
        if [ -n "$s" ]; then text=${text//"$s"/[masked]}; fi
    done
    printf '%s\n' "$text" | sed 's/Bearer [A-Za-z0-9_-][A-Za-z0-9_-]*/Bearer [masked]/g'
}
indent() { sed "s/^/$1/"; }

# ---- results ------------------------------------------------------------------------------

results_section=()
results_outcome=()
results_claim=()
failures=0
not_run=()

record() { # record <section> <pass|fail> <claim>
    results_section+=("$1")
    results_outcome+=("$2")
    results_claim+=("$3")
    if [ "$2" = fail ]; then failures=$((failures + 1)); fi
}

# check <section> <claim> <command> [<argument>...]: the claim holds when the command (most
# often a function below) returns 0. What it printed is shown under the claim, masked. It runs
# in this shell, so what it sets stays set.
check() {
    local section=$1 claim=$2 status=0
    shift 2
    "$@" > "$work/check.out" 2>&1 < /dev/null || status=$?
    if [ "$status" -eq 0 ]; then
        say "PASS  $claim"
        record "$section" pass "$claim"
    else
        say "FAIL  $claim"
        record "$section" fail "$claim"
    fi
    if [ -s "$work/check.out" ]; then mask < "$work/check.out" | indent '        '; fi
}

skip() { not_run+=("$1"); }

print_table() {
    local i
    heading "Results"
    printf '%-6s  %-44s  %s\n' "Result" "Section of the guide" "Claim checked"
    for i in ${results_claim[@]+"${!results_claim[@]}"}; do
        printf '%-6s  %-44s  %s\n' "$(printf '%s' "${results_outcome[$i]}" | tr a-z A-Z)" "${results_section[$i]}" "${results_claim[$i]}"
    done
    printf '\n%s claims checked, %s failed.\n' "${#results_claim[@]}" "$failures"
    printf '\nNot run here:\n'
    for i in ${not_run[@]+"${!not_run[@]}"}; do
        printf '  - %s\n' "${not_run[$i]}"
    done
}

# What the service says, for a failure.
diagnostics() {
    [ "$dry_run" = 1 ] && return 0
    heading "The service, for the failure above"
    /bin/systemctl status "$unit" --no-pager -l 2>&1 | mask | indent '    ' || true
    say "    -- journalctl -u $unit (the last 200 lines)"
    /usr/bin/sudo /bin/journalctl -u "$unit" --no-pager -n 200 2>&1 | mask | indent '    ' || true
}

finished=0
on_exit() {
    local code=$?
    if [ "$finished" = 0 ] && [ "$dry_run" = 0 ]; then
        say ""
        say "The script stopped before its end (exit $code). The check or step above is where."
        diagnostics
        print_table
    fi
}
trap on_exit EXIT

# die <section> <what failed>: a step the rest depends on failed. Records it, shows the
# service's state, prints the table and stops.
die() {
    record "$1" fail "$2"
    say "FAIL  $2 (the steps after it depend on it, so the run stops here)"
    finished=1
    diagnostics
    print_table
    exit 1
}

# ---- who does what --------------------------------------------------------------------------

# The agent: the stand-in for your own user as the agent uses it. From / so that no command
# starts in a folder it cannot read.
as_agent() { (cd / && /usr/bin/sudo -H -u "$agent" -- "$@"); }
# The guide's new user, for the controls that show a check can succeed.
as_service_user() { (cd / && /usr/bin/sudo -H -u "$service_user" -- "$@"); }
# An administrator.
as_root() { /usr/bin/sudo -- "$@"; }
# shown <command>...: a command on one line for the log (a Python program is shown by its
# first line).
shown() {
    local word out=""
    for word in "$@"; do
        case $word in *$'\n'*) word="'${word%%$'\n'*} ...'" ;; esac
        out="$out $word"
    done
    printf '%s' "${out# }"
}
# agent_denied <command>...: run as the agent's user, it must fail with "Permission denied"
# or "Operation not permitted".
agent_denied() {
    local out status=0
    out=$(as_agent "$@" 2>&1) || status=$?
    say "as the agent: $(shown "$@") -> exit $status: $out"
    [ "$status" -ne 0 ] || return 1
    case $out in *"Permission denied"* | *"Operation not permitted"* | *"EPERM"* | *"EACCES"*) return 0 ;; esac
    return 1
}
# allowed <who> <run as> <command>...: the same command succeeds for another user.
allowed() {
    local who=$1 runner=$2 out status=0
    shift 2
    out=$("$runner" "$@" 2>&1) || status=$?
    say "as $who: $(shown "$@") -> exit $status${out:+: $out}"
    [ "$status" -eq 0 ]
}

# run_block <name> <commands> [<folder>]: prints the commands as they will run, then runs them
# with bash, as a person types them one after the other, and stops at the first that fails. It
# runs as you, with standard input closed (no command of these blocks asks anything), in the
# folder the script was started in, or in <folder>: your home folder stands for a new window.
run_block() {
    local name=$1 text=$2 from=${3:-$PWD} status=0
    if [ -n "${3:-}" ]; then say "  As you, in a new terminal window (it starts in $from):"; else say "  As you, in a terminal:"; fi
    printf '%s\n' "$text" | indent '    | '
    (cd "$from" && PS4='+ ' /bin/bash --noprofile --norc -e -x -c "$text") > "$work/$name.out" 2>&1 < /dev/null || status=$?
    say "  What it printed (the lines with + are the commands, as bash ran them):"
    mask < "$work/$name.out" | indent '    > '
    say "  Exit status: $status"
    return "$status"
}

guide_lines() { cat "$g/$1.lines"; }

main_pid() { /bin/systemctl show -p MainPID --value "$unit"; }
active_state() { /bin/systemctl show -p ActiveState --value "$unit"; }
restarts() { /bin/systemctl show -p NRestarts --value "$unit"; }

# ---- the guide's commands, filled in ----------------------------------------------------------

# Step 2's commands, with <version> and <target> filled in. The two downloads cannot run here:
# this commit has no GitHub release. Each is replaced by a command that writes the same file to
# the path curl names with -o, as root and the way curl does: a shell redirection opens the file
# with mode 0666, so the umask and the folder's access list decide its mode, as they would for
# curl. The files are the release binary CI built from this commit, packed as a release archive
# is packed (tools/release-target.sh), and a SHA256SUMS that lists it. Every other line runs as
# written. With "upgrade", only the lines from the first through the install of the program, as
# "Upgrades and init --replace" says.
install_commands() {
    local standin=$1 line dest out=""
    while IFS= read -r line; do
        line=${line//<version>/$version}
        line=${line//<target>/$target}
        case $line in
        */usr/bin/curl*)
            # The path curl writes to (its -o), and the stand-in file of the same name.
            dest=${line#* -o }
            dest=${dest%% *}
            out="$out# Not run here, the download: $line"$'\n'
            out="$out/usr/bin/sudo /bin/sh -c '/bin/cat \"\$1\" > \"\$2\"' sh $standin/${line##*/} $dest"$'\n'
            ;;
        *) out="$out$line"$'\n' ;;
        esac
        case $line in
        */usr/bin/install*" /opt/chopmark/chopmark") if [ "${2:-}" = upgrade ]; then break; fi ;;
        esac
    done < "$g/install"
    printf '%s' "$out"
}

# Step 3's commands; with "replace", with --replace added to init's command, as "Upgrades and
# init --replace" says.
init_commands() {
    local line out=""
    while IFS= read -r line; do
        case $line in
        *" init --dir "*) if [ "${1:-}" = replace ]; then line="$line --replace"; fi ;;
        esac
        out="$out$line"$'\n'
    done < "$g/init"
    printf '%s' "$out"
}

# Step 4's settings, with the port init printed (the guide: "Use the port init printed if it is
# not 7420") and the agent token filled in.
agent_settings() {
    local json
    json=$(cat "$g/agent-settings.json")
    json=${json//localhost:$default_port/localhost:$port}
    json=${json//<the agent token>/$1}
    printf '%s\n' "$json"
}

# The questions init asks in a terminal, in order (step 3: "the database owner's connection
# string (hidden), the tables, the passphrase and then apply"), each with the variable that
# holds what is typed. The passphrase is asked twice.
write_init_questions() {
    printf '%s\t%s\n' \
        'Connection string \(hidden\): $' ANSWER_CONNECTION \
        'Tables to give Chopmark [^\n]*: $' ANSWER_TABLES \
        'Passphrase: $' ANSWER_PASSPHRASE \
        'Passphrase again: $' ANSWER_PASSPHRASE \
        'Type apply to run [^\n]*: $' ANSWER_APPLY > "$work/init-questions"
}

# ---- the guide, taken apart ------------------------------------------------------------------

heading "The Linux commands of docs/SEPARATE-USER.md"
(cd "$here" && python3 -I tools/separate-user-guide.py blocks docs/SEPARATE-USER.md "$g")
version=$(sed -n '/^\[package\]/,/^\[/s/^version = "\(.*\)"$/\1/p' "$here/Cargo.toml")
case "$(uname -m)" in
x86_64) machine="Linux, x86_64" ;;
aarch64 | arm64) machine="Linux, arm64" ;;
*) machine="Linux, $(uname -m)" ;;
esac
target=$(awk -F '\t' -v m="$machine" '$1 == m { print $2 }' "$g/targets")
if [ -z "$target" ]; then
    say "The guide's table of targets has no row for $machine."
    exit 1
fi
default_port=$(cat "$g/default-port")
ready_line=$(cat "$g/ready")
write_init_questions

# What cannot run on a runner, or is left out, and what stands in for it.
skip "Every macOS command (this job runs Linux)"
skip "Moving from a setup under your own user: this job starts from a machine where init never ran"
skip "Before you start and step 6: a new window of a terminal application, outside tmux and screen, closed at the end (a runner has no windows)"
skip "Step 2: the two downloads with curl from GitHub (the CI build, packed as a release archive, stands in)"
skip "Step 3: a person reading the section Agent and copying it (the script reads it from init's output)"
skip "Step 4 and step 8: Claude Code, or another real agent (a curl MCP client, reading the same .mcp.json, stands in)"
skip "Step 5 and What changes: starting when the machine starts (no reboot here; only that the unit is enabled is checked)"
skip "Step 7: a browser (HTTP requests as a browser sends them stand in: no page is drawn, no passphrase typed)"
skip "What this does not protect against: every item but the port while serve is stopped"

if [ "$dry_run" = 1 ]; then
    port=$default_port
    heading "Dry run: what would run"
    say "<version> is the version the CI binary prints (Cargo.toml says $version); <target> is $target, the guide's row \"$machine\"."
    say ""
    say "Step 2:"
    install_commands '<folder of the stand-in release files>' | indent '    | '
    say "Then the check of the program and every folder above it, as you:"
    indent '    | ' < "$g/folders-check"
    say "and, for each folder it shows open to others (<folder> filled in), then once:"
    indent '    | ' < "$g/folders-remedy"
    indent '    | ' < "$g/folders-remove"
    say "and step 2 again from its first command, until the check is clean."
    say ""
    say "Step 3, in a new pseudo-terminal; init's questions, and what is typed:"
    init_commands | indent '    | '
    say "    Connection string (hidden) -> postgres://app_owner:<a generated password>@127.0.0.1:<the cluster's port>/app"
    say "    Tables                     -> public.customers"
    say "    Passphrase, twice          -> <a generated passphrase>"
    say "    Type apply ...             -> apply"
    say ""
    say "Step 4, written as the agent's user to its project folder's .mcp.json (if init prints port $default_port):"
    agent_settings '<the agent token init printed>' | indent '    | '
    say ""
    say "Step 5:"
    indent '    | ' < "$g/unit"
    say "Then waits for serve's last line to be: $ready_line"
    say ""
    say "Step 6:"
    indent '    | ' < "$g/close"
    say ""
    say "Step 8, as you and as the agent's user; it must say $(cat "$g/check-says"):"
    indent '    | ' < "$g/check"
    say ""
    say "Upgrades and init --replace, twice. Stop; step 2's commands from the first through the install"
    say "of the program, in a new window (your home folder); start:"
    indent '    | ' < "$g/upgrade-stop"
    install_commands '<folder of the stand-in release files>' upgrade | indent '    | '
    indent '    | ' < "$g/upgrade-start"
    say "Stop; step 3's commands with --replace added; start; then step 4 again with the new token:"
    indent '    | ' < "$g/upgrade-stop"
    init_commands replace | indent '    | '
    indent '    | ' < "$g/upgrade-start"
    indent '    | ' < "$g/upgrade-token"
    say ""
    say "Read serve's output as the guide says: $(cat "$g/journal") (for members of: $(cat "$g/journal-groups"))"
    say ""
    say "Not run on a runner:"
    for item in "${not_run[@]}"; do say "  - $item"; done
    finished=1
    exit 0
fi

# ---- before the guide: the program, the agent's user, the database -------------------------------

heading "Before the guide: the program, the agent's user, the database (none of this is in the guide)"
say "Your umask here: $(umask). A command run with sudo gets the umask $(/usr/bin/sudo /bin/sh -c umask)."
say "sudo here: $(/usr/bin/sudo --version 2>&1 | sed -n 1p) (/usr/bin/sudo is $(readlink -f /usr/bin/sudo))."
say "/opt before the guide: $(stat -c '%a %U:%G' /opt)$(/bin/ls -ld /opt | awk '{ if ($1 ~ /\+$/) print ", with an access list (+)" }')"
if [ -x /usr/bin/getfacl ]; then /usr/bin/getfacl -p /opt 2> /dev/null | indent '    '; fi
case "$artifact" in
/*) ;;
*) artifact=$PWD/$artifact ;;
esac
mkdir "$work/ci"
tar -xzf "$artifact" -C "$work/ci" chopmark
built=$("$work/ci/chopmark" version)
if [ "$built" != "$version" ]; then
    say "The CI binary says version $built; Cargo.toml says $version."
    exit 1
fi
say "The CI binary is version $version. <version> is $version, <target> is $target (the guide's row \"$machine\")."
name=chopmark-$version-$target
standin=$work/release
mkdir -p "$standin/$name"
cp "$work/ci/chopmark" "$here/LICENSE" "$standin/$name/"
chmod 755 "$standin/$name/chopmark"
(cd "$standin" && tar -czf "$name.tar.gz" "$name" && rm -r "$name" && sha256sum "$name.tar.gz" > SHA256SUMS)
say "Stand-in release files, as a release has them: $name.tar.gz (a folder $name with chopmark and LICENSE), SHA256SUMS."

# The agent's user: a plain user, with a home and a project folder, and no administrator rights.
if getent passwd "$agent" > /dev/null; then
    say "A user named $agent exists already on this machine."
    exit 1
fi
as_root /usr/sbin/useradd --create-home --shell /bin/bash "$agent"
agent_home=$(getent passwd "$agent" | cut -d: -f6)
as_agent /bin/mkdir -p "$agent_home/project"

agent_has_no_sudo() {
    as_root /usr/bin/sudo -l -U "$agent" > "$work/agent-sudo" 2>&1 || true
    cat "$work/agent-sudo"
    id "$agent"
    grep -q 'is not allowed to run sudo' "$work/agent-sudo"
}
check "Setup (not in the guide)" "the agent's user ($agent) has no administrator rights" agent_has_no_sudo

# The database. The guide asks for a database server that runs as a service of its own user
# (Before you start), and a connection string with a password, not a login by operating-system
# user name (step 3). PostgreSQL 16 from apt runs as its own user, postgres, and takes passwords
# (scram-sha-256) on 127.0.0.1. The database's owner is a role with a password that can create
# roles and is not a superuser, as a database owner often is; it owns one table.
if ! pg_lsclusters -h | awk '$1 == "16" && $2 == "main" { found = 1 } END { exit !found }'; then
    as_root pg_createcluster 16 main
fi
as_root /bin/systemctl start postgresql@16-main
db_port=$(pg_lsclusters -h | awk '$1 == "16" && $2 == "main" { print $3 }')
owner_password=$(openssl rand -hex 24)
credential "$owner_password"
psql_admin() { (cd / && /usr/bin/sudo -u postgres /usr/bin/psql -X -q -v ON_ERROR_STOP=1 -p "$db_port" "$@"); }
psql_admin -d postgres <<SQL
CREATE ROLE app_owner LOGIN CREATEROLE PASSWORD '$owner_password';
CREATE DATABASE app OWNER app_owner;
\connect app
SET ROLE app_owner;
CREATE TABLE public.customers (id integer PRIMARY KEY, name text NOT NULL, plan text NOT NULL);
INSERT INTO public.customers VALUES (41, 'Ada', 'free'), (42, 'Grace', 'free');
SQL
owner_url="postgres://app_owner:$owner_password@127.0.0.1:$db_port/app"
PGPASSWORD=$owner_password /usr/bin/psql -X -q -At "host=127.0.0.1 port=$db_port user=app_owner dbname=app" -c 'SELECT count(*) FROM public.customers' > /dev/null
say "PostgreSQL 16 listens on port $db_port; the database app, owned by app_owner (password login checked), has public.customers."

# The passphrases init is given (one for the setup, one for init --replace), kept in files
# only this user can read, for the review page's form.
passphrase=$(openssl rand -hex 16)
credential "$passphrase"
second_passphrase=$(openssl rand -hex 16)
credential "$second_passphrase"
(umask 077 && printf '%s' "$passphrase" > "$work/passphrase" && printf '%s' "$second_passphrase" > "$work/second-passphrase")

if [ -n "$(ss -H -ltn "sport = :$default_port")" ]; then
    say "Port $default_port, init's default, is taken on this machine already."
    exit 1
fi

# ---- Before you start ----------------------------------------------------------------------------

heading "Before you start"
programs_are_there() {
    local p bad=0
    for p in $(cat "$g/make-user" "$g/install" "$g/folders-check" "$g/folders-remedy" "$g/folders-remove" "$g/init" "$g/unit" "$g/close" \
        "$g/check" "$g/upgrade-stop" "$g/upgrade-start" "$g/journal" |
        grep -o '/\(usr/\)\{0,1\}s\{0,1\}bin/[A-Za-z0-9._-]*' | sort -u); do
        if [ -f "$p" ] && [ -x "$p" ]; then say "$p is there"; else
            say "$p is not on this machine"
            bad=1
        fi
    done
    return "$bad"
}
check "Before you start" "every program the Linux commands call by its full path is at that path" programs_are_there
database_runs_as_its_own_user() {
    local users
    users=$(ps -o user= -C postgres | sort -u | tr '\n' ' ')
    say "the database server's processes run as: $users"
    [ "$users" = "postgres " ]
}
check "Before you start" "the database server runs as a service of its own user, not as yours" database_runs_as_its_own_user

# ---- 1. Make the user ------------------------------------------------------------------------------

S1="1. Make the user"
heading "$S1 (guide line $(guide_lines make-user))"
run_block make-user "$(cat "$g/make-user")" || die "$S1" "the guide's command makes the user"
record "$S1" pass "the guide's command makes the user"
user_is_a_system_user() {
    local uid min
    uid=$(id -u "$service_user")
    min=$(awk '$1 == "UID_MIN" { print $2 }' /etc/login.defs)
    say "$(getent passwd "$service_user"); UID_MIN is ${min:-1000}"
    [ "$uid" -lt "${min:-1000}" ]
}
check "$S1" "chopmark is a system user (its id is below UID_MIN)" user_is_a_system_user
user_has_no_password() {
    local field
    field=$(as_root /usr/bin/getent shadow "$service_user" | cut -d: -f2)
    say "its password field in /etc/shadow: '$field'"
    case $field in '!'* | '*'*) return 0 ;; esac
    return 1
}
check "$S1" "chopmark has no password" user_has_no_password
user_has_no_login_shell() {
    local shell
    shell=$(getent passwd "$service_user" | cut -d: -f7)
    say "its shell: $shell"
    [ "$shell" = /usr/sbin/nologin ] && [ -x /usr/sbin/nologin ]
}
check "$S1" "chopmark has no login shell" user_has_no_login_shell
user_home_is_there() {
    local home
    home=$(getent passwd "$service_user" | cut -d: -f6)
    say "its home: $home; $(stat -c '%A %U:%G %n' "$home")"
    [ "$home" = /var/lib/chopmark ] && [ "$(stat -c %U "$home")" = "$service_user" ]
}
check "$S1" "its home folder is /var/lib/chopmark, made and owned by it" user_home_is_there

# ---- 2. Install Chopmark ------------------------------------------------------------------------------

S2="2. Install Chopmark"
heading "$S2 (guide lines $(guide_lines install))"
say "  The two downloads are replaced: this commit has no release on GitHub. The CI binary, packed"
say "  as a release archive, and its SHA256SUMS are put where curl would put them, as root."
run_block install "$(install_commands "$standin")" || die "$S2" "the guide's commands install the program (downloads replaced)"
record "$S2" pass "the guide's commands install the program (downloads replaced)"
sum_says_ok() { # sum_says_ok [<name of the run>]
    grep -F -x "$name.tar.gz: $(cat "$g/install-ok")" "$work/${1:-install}.out"
}
check "$S2" "the check says $(cat "$g/install-ok") for the archive" sum_says_ok
program_is_installed() {
    say "$(stat -c '%a %U:%G %n' /opt/chopmark/chopmark); it says it is version $(/opt/chopmark/chopmark version)"
    [ "$(stat -c '%a %U:%G' /opt/chopmark/chopmark)" = "755 root:root" ] && [ "$(/opt/chopmark/chopmark version)" = "$version" ]
}
check "$S2" "the program is /opt/chopmark/chopmark, owned by root, mode 755, and runs" program_is_installed
# only_an_administrator_can_change <path>...: each path, and every folder above it, is owned
# by root and writable by no one else.
only_an_administrator_can_change() {
    local p mode bad=0
    for p in "$@"; do
        while :; do
            mode=$(stat -c '%a' "$p")
            say "$(stat -c '%a %U:%G %n' "$p")"
            if [ "$(stat -c %U "$p")" != root ] || [ $((8#$mode & 8#022)) -ne 0 ]; then bad=1; fi
            [ "$p" = / ] && break
            p=$(dirname "$p")
        done
    done
    return "$bad"
}
# The guide's own check of the folders (W6), run as written, as you. Its rule, from the guide:
# the owner (third column) is root, and the first column has no w in its 6th and 9th places.
# The same is read independently with stat (open_in_chain), on the same state, so that the
# guide's check is itself checked. Where it shows a folder above the program open to others,
# the guide's answer runs as written: chmod go-w on that folder, then the program's folder is
# deleted and step 2 is done again from its first command, until the check is clean.
open_in_chain() { # open_in_chain <path>: the path and every folder above it that is open, sorted
    local p=$1 mode
    while :; do
        mode=$(stat -c '%a' "$p")
        if [ "$(stat -c %U "$p")" != root ] || [ $((8#$mode & 8#022)) -ne 0 ]; then printf '%s\n' "$p"; fi
        [ "$p" = / ] && break
        p=$(dirname "$p")
    done | LC_ALL=C sort
}
chain() { # chain <path>: the path and every folder above it, sorted
    local p=$1
    while :; do
        printf '%s\n' "$p"
        [ "$p" = / ] && break
        p=$(dirname "$p")
    done | LC_ALL=C sort
}
# The download folder (ruling W8). The guide's rule for its line: the first column begins with
# the mode it gives (drwx------). Read with stat: owned by root, mode 700.
download=/opt/chopmark/download
download_rule=$(cat "$g/download-rule")
guide_check() { # guide_check <name>: the guide's check; writes <name>.listed and <name>.open
    local status=0
    run_block "$1" "$(cat "$g/folders-check")" || status=$?
    awk '/^[-dlbcps]/ { print $NF }' "$work/$1.out" | LC_ALL=C sort > "$work/$1.listed"
    awk -v d="$download" -v rule="$download_rule" '/^[-dlbcps]/ {
            if ($3 != "root" || substr($1, 6, 1) == "w" || substr($1, 9, 1) == "w" || ($NF == d && substr($1, 1, 10) != rule)) print $NF
        }' "$work/$1.out" | LC_ALL=C sort > "$work/$1.open"
    return "$status"
}
lists_the_chain() { # lists_the_chain <name>
    say "the check lists: $(tr '\n' ' ' < "$work/$1.listed")"
    [ "$(cat "$work/$1.listed")" = "$({ chain /opt/chopmark/chopmark; printf '%s\n' "$download"; } | LC_ALL=C sort)" ]
}
agrees_with_stat() { # agrees_with_stat <name>
    local independent
    independent=$({
        open_in_chain /opt/chopmark/chopmark
        if [ "$(stat -c '%U %a' "$download")" != "root 700" ]; then printf '%s\n' "$download"; fi
    } | LC_ALL=C sort)
    say "not clean by the guide's rule: $(tr '\n' ' ' < "$work/$1.open")(none if empty); by owner and mode, read with stat: $(printf '%s' "$independent" | tr '\n' ' ')(none if empty)"
    [ "$(cat "$work/$1.open")" = "$independent" ]
}
heading "$S2: the check of the program, every folder above it and the download folder (guide line $(guide_lines folders-check))"
guide_check folders || die "$S2" "the guide's check of the folders runs"
check "$S2" "the guide's check lists the program, every folder above it, and the download folder" lists_the_chain folders
check "$S2" "the guide's check finds the folders that owner and mode show open to others" agrees_with_stat folders
round=0
while [ -s "$work/folders.open" ]; do
    round=$((round + 1))
    if [ "$round" -gt 2 ] || grep -q -x /opt/chopmark/chopmark "$work/folders.open"; then
        die "$S2" "the guide's answer to a folder open to others makes its check clean"
    fi
    say "  The check shows lines that are not clean: $(tr '\n' ' ' < "$work/folders.open")"
    say "  The guide says not to go on until $(cat "$g/folders-clean"). Its answer, as written: for each folder above"
    say "  the program, its command; for the download folder, the same deletion and step 2 again."
    for folder in $(cat "$work/folders.open"); do
        case $folder in /opt/chopmark/*) continue ;; esac
        run_block "remedy-$round" "$(sed "s|<folder>|$folder|" "$g/folders-remedy")" || die "$S2" "the guide's command takes away the others' right to write to $folder"
    done
    run_block "remove-$round" "$(cat "$g/folders-remove")" || die "$S2" "the guide's command deletes the program's folder"
    say "  Then step 2 again from its first command:"
    run_block "install-$round" "$(install_commands "$standin")" || die "$S2" "step 2 again, from its first command"
    check "$S2" "step 2 again: the check says $(cat "$g/install-ok") for the archive" sum_says_ok "install-$round"
    guide_check "folders-$round" || die "$S2" "the guide's check of the folders runs"
    cp "$work/folders-$round.open" "$work/folders.open"
    check "$S2" "after the guide's answer, its check agrees with owner and mode" agrees_with_stat "folders-$round"
done
if [ "$round" -gt 0 ]; then record "$S2" pass "the guide's answer to a folder open to others makes its check clean"; fi
check "$S2" "the program's folder, and every folder above it, only an administrator can change" \
    only_an_administrator_can_change /opt/chopmark/chopmark
# no_other_user_can_reach <file>...: for each file, a folder above it that only root can enter
# (owned by root, nothing for its group or others), whatever the file's own mode; or else the
# file and every folder above it pass only_an_administrator_can_change.
no_other_user_can_reach() {
    local f p mode closed bad=0
    for f in "$@"; do
        closed=
        p=$(dirname "$f")
        while :; do
            mode=$(as_root stat -c '%a' "$p")
            if [ "$(as_root stat -c %U "$p")" = root ] && [ $((8#$mode & 8#077)) -eq 0 ]; then
                closed=$p
                break
            fi
            [ "$p" = / ] && break
            p=$(dirname "$p")
        done
        if [ -n "$closed" ]; then
            say "$(as_root stat -c '%a %U:%G %n' "$f"): only root can enter $(as_root stat -c '%a %U:%G %n' "$closed")"
        else
            say "$f: no folder above it closed to others"
            only_an_administrator_can_change "$f" || bad=1
        fi
    done
    return "$bad"
}
check "$S2" "no other user can reach the downloaded files, so nothing your own user can write is between the download and the program (a file of any mode, 666 too, passes inside a folder only root can enter)" \
    no_other_user_can_reach "$download/$name.tar.gz" "$download/SHA256SUMS"
check "$S2" "the agent cannot list the download folder" agent_denied /bin/ls "$download"
check "$S2" "the agent cannot open the archive by its full path" agent_denied /usr/bin/head -c 1 "$download/$name.tar.gz"
check "$S2" "the agent cannot open the list of checksums by its full path" agent_denied /bin/cat "$download/SHA256SUMS"
check "Controls (show that a denial is the user boundary)" "an administrator can open both downloaded files" \
    allowed "root" as_root /bin/bash -c "/usr/bin/head -c 1 $download/$name.tar.gz $download/SHA256SUMS > /dev/null"

# ---- 3. Run init as the new user ----------------------------------------------------------------

S3="3. Run init as the new user"
# run_init <name> <commands> <passphrase>: runs step 3's commands in a new pseudo-terminal, as
# in a terminal window, and answers init's questions as a person types them. What is typed, each
# one second after its question shows and followed by Enter: the connection string of the
# database's owner (postgres://app_owner:<its password>@127.0.0.1:<port>/app), public.customers
# for the tables, the passphrase, the passphrase again, and apply. Nothing else is typed. The
# answers reach the helper in its environment, never on a command line, and the helper takes
# them out of the environment of what it runs; sudo starts init with a fresh environment anyway.
run_init() {
    local status=0
    say "  As you, in a terminal (a new pseudo-terminal, 80 columns):"
    printf '%s\n' "$2" | indent '    | '
    say "  Typed when init asks: the owner's connection string; public.customers; the passphrase, twice; apply."
    ANSWER_CONNECTION=$owner_url ANSWER_TABLES=public.customers ANSWER_PASSPHRASE=$3 ANSWER_APPLY=apply \
        python3 -I "$helper" terminal "$work/$1.raw" "$work/$1.txt" "$work/init-questions" -- \
        /bin/bash --noprofile --norc -e -c "$2" || status=$?
    return "$status"
}
# agent_section <transcript>: sets address, header and token from init's section Agent.
agent_section() {
    address=
    header=
    token=
    [ -f "$1" ] || return 0
    address=$(awk 'prev ~ /^ *Address *$/ { sub(/^ +/, ""); sub(/ +$/, ""); print; exit } { prev = $0 }' "$1")
    header=$(awk 'prev ~ /^ *Header *$/ { sub(/^ +/, ""); sub(/ +$/, ""); print; exit } { prev = $0 }' "$1")
    token=${header#Authorization: Bearer }
    if [ -n "$token" ] && [ "$token" != "$header" ]; then credential "$token"; else token=; fi
}
show_transcript() {
    say "  What the terminal showed (terminal codes taken out):"
    if [ -f "$1" ]; then mask < "$1" | indent '    > '; else say "    (nothing: the terminal did not start)"; fi
}
# The roles' passwords and the lock secret, from config.json, so that they are masked too.
mask_configuration() {
    local value
    for value in $(as_root /usr/bin/jq -r '.readerUrl, .writerUrl' "$data/config.json" | sed -n 's|^postgres[a-z]*://[^:/@]*:\([^@]*\)@.*|\1|p') \
        $(as_root /usr/bin/jq -r '.lockSecret // empty' "$data/config.json"); do
        credential "$value"
    done
}

heading "$S3 (guide lines $(guide_lines init))"
init_status=0
run_init init "$(init_commands)" "$passphrase" || init_status=$?
agent_section "$work/init.txt"
show_transcript "$work/init.txt"
say "  Exit status: $init_status"
[ "$init_status" = 0 ] || die "$S3" "init asks for the connection string (hidden), the tables, the passphrase, then apply, and ends well"
record "$S3" pass "init asks for the connection string (hidden), the tables, the passphrase, then apply, and ends well"
mask_configuration
typed_secrets_not_shown() {
    local bad=0
    if grep -a -F -q "$owner_password" "$work/init.raw"; then
        say "the password of the connection string shows in the terminal"
        bad=1
    fi
    if grep -a -F -q "$passphrase" "$work/init.raw"; then
        say "the passphrase shows in the terminal"
        bad=1
    fi
    [ "$bad" = 0 ] && say "neither the connection string's password nor the passphrase shows in what the terminal showed"
    return "$bad"
}
check "$S3" "what is typed for the connection string and the passphrase is not shown" typed_secrets_not_shown
nothing_left_running_as_service_user() {
    local left
    left=$(pgrep -u "$service_user" | tr '\n' ' ' || true)
    say "processes of $service_user now: ${left:-none}"
    [ -z "$left" ]
}
check "$S3" "sudo -u ran the one command: nothing runs as chopmark after it" nothing_left_running_as_service_user
init_printed_agent_section() {
    say "section Agent: address ${address:-none}; header ${header:+Authorization: Bearer [masked]}"
    grep -q -x 'Agent *' "$work/init.txt" && [ -n "$address" ] && [ -n "$token" ] &&
        [ "$(grep -c 'Authorization: Bearer' "$work/init.txt")" = 1 ]
}
check "$S3" "without --client, init prints a section Agent with the MCP address and the Authorization header, once" init_printed_agent_section
[ -n "$token" ] || die "$S3" "init's output gives the agent token"
port=${address#http://localhost:}
port=${port%/mcp}
case $port in '' | *[!0-9]*) die "$S3" "init's address is http://localhost:<port>/mcp" ;; esac
ready_line=${ready_line//:$default_port/:$port}
init_says_start_serve() {
    awk '/^Next *$/ { next_steps = 1; next } next_steps && / serve( |$)/ { print; found = 1 } END { exit !found }' "$work/init.txt"
}
check "$S3" "init's own next steps tell you to start serve" init_says_start_serve
# data_is_owner_only: the data directory is 0700, config.json 0600, both the new user's, and
# nothing in the directory can be read by anyone else.
data_is_owner_only() {
    as_root /usr/bin/find "$data" -printf '%m %u %y %p\n' > "$work/modes"
    cat "$work/modes"
    grep -q -x "700 $service_user d $data" "$work/modes" &&
        grep -q -x "600 $service_user f $data/config.json" "$work/modes" &&
        awk -v u="$service_user" '$2 != u || substr($1, length($1) - 1) != "00" { print "readable by others: " $0; bad = 1 } END { exit bad }' "$work/modes"
}
check "What changes: the service" "Chopmark makes the data directory its owner's only (folder 0700, config.json 0600)" data_is_owner_only
config_holds_passwords() {
    local n
    n=$(as_root /usr/bin/jq -r '.readerUrl, .writerUrl' "$data/config.json" | grep -c '^postgres[a-z]*://[^:/@]*:[^@][^@]*@' || true)
    say "connection strings with a password in config.json: $n of 2"
    [ "$n" = 2 ]
}
check "Running Chopmark as a separate user" "config.json holds the passwords of the two database roles" config_holds_passwords
config_keeps_only_a_hash_of_the_token() {
    local stored sum
    stored=$(as_root /usr/bin/jq -r '.tokenSha256' "$data/config.json")
    sum=$(printf '%s' "$token" | sha256sum | cut -d' ' -f1)
    say "tokenSha256 in config.json is the SHA-256 of the printed token: $([ "$stored" = "$sum" ] && echo yes || echo no)"
    [ "$stored" = "$sum" ] && ! as_root /bin/grep -F -q "$token" "$data/config.json"
}
check "What changes: the agent loses" "config.json holds the hash of the agent token, not the token" config_keeps_only_a_hash_of_the_token

# ---- 4. Give the agent the address and the token ---------------------------------------------------

S4="4. Give the agent the address and the token"
# write_agent_settings: step 4, done as the agent's user: in the guide the agent runs as your
# own user, so your project folder is the agent's. The guide's JSON, with the port and the
# token filled in, is written to .mcp.json there, and .mcp.json is added to .gitignore, as the
# guide says (it gives no command for that).
write_agent_settings() {
    agent_settings "$token" > "$work/settings.json"
    say "  As the agent's user, into $agent_home/project/.mcp.json:"
    mask < "$work/settings.json" | indent '    | '
    as_agent /usr/bin/tee "$agent_home/project/.mcp.json" < "$work/settings.json" > /dev/null
    as_agent /bin/bash -c 'grep -q -x ".mcp.json" "$HOME/project/.gitignore" 2> /dev/null || printf ".mcp.json\n" >> "$HOME/project/.gitignore"'
}
settings_hold_what_init_printed() {
    local url auth
    url=$(as_agent /usr/bin/jq -er '.mcpServers.chopmark.url' "$agent_home/project/.mcp.json") || return 1
    auth=$(as_agent /usr/bin/jq -er '.mcpServers.chopmark.headers.Authorization' "$agent_home/project/.mcp.json") || return 1
    say "url: $url; Authorization: ${auth%% *} [masked]"
    [ "$url" = "$address" ] && [ "Authorization: $auth" = "$header" ]
}
heading "$S4 (guide lines $(guide_lines agent-settings.json))"
write_agent_settings
check "$S4" "the guide's .mcp.json, filled in, is JSON with the address and the header init printed" settings_hold_what_init_printed

# ---- 5. Start serve as a service ------------------------------------------------------------------

S5="5. Start serve as a service"
# wait_ready: waits up to 60 seconds for serve's ready line; true when it is the last line
# serve's process has printed.
wait_ready() {
    local waited=0 pid last=
    while [ "$waited" -lt 60 ]; do
        pid=$(main_pid)
        if [ "$pid" != 0 ]; then
            last=$(as_root /bin/journalctl _PID="$pid" -o cat --no-pager 2> /dev/null | tail -n 1)
            if [ "$last" = "$ready_line" ]; then
                say "serve (process $pid) printed, as its last line: $last"
                return 0
            fi
        fi
        sleep 1
        waited=$((waited + 1))
    done
    say "in 60 seconds serve did not end its output with \"$ready_line\"; its last line: ${last:-none}"
    return 1
}
heading "$S5 (guide lines $(guide_lines unit))"
run_block unit "$(cat "$g/unit")" || die "$S5" "the guide's commands write the unit, enable it and start it"
record "$S5" pass "the guide's commands write the unit, enable it and start it"
check "$S5" "the log's last line, $ready_line, says serve is ready" wait_ready
pid=$(main_pid)
serve_runs_as_the_new_user() {
    local uid ids
    uid=$(id -u "$service_user")
    ids=$(awk '/^Uid:/ { print $2, $3, $4, $5 }' "/proc/$pid/status")
    say "serve's process $pid has the user ids $ids; $service_user is $uid"
    [ "$ids" = "$uid $uid $uid $uid" ]
}
check "$S5" "the service runs serve as the new user" serve_runs_as_the_new_user
serve_has_only_the_data_directory() {
    local command
    command=$(tr '\0' ' ' < "/proc/$pid/cmdline")
    say "serve's command line: $command"
    [ "$command" = "/opt/chopmark/chopmark serve --dir $data " ]
}
check "$S5" "the service runs serve with no other options than the data directory" serve_has_only_the_data_directory
serve_has_umask_077() {
    local umask
    umask=$(awk '/^Umask:/ { print $2 }' "/proc/$pid/status")
    say "serve's umask: $umask"
    [ "$umask" = 0077 ]
}
check "What changes: the service" "the service runs with a umask of 077" serve_has_umask_077
serve_listens_on_loopback_only() {
    local listening written
    written=$(as_root /usr/bin/jq -r '.port' "$data/config.json")
    listening=$(as_root ss -H -ltnp | grep "pid=$pid," | awk '{ print $4 }' | LC_ALL=C sort | tr '\n' ' ')
    say "the port init wrote: $written; serve listens on: $listening"
    [ "$written" = "$port" ] && [ "$listening" = "127.0.0.1:$port [::1]:$port " ]
}
check "$S5" "serve listens on the loopback address only (127.0.0.1 and ::1), on the port init wrote" serve_listens_on_loopback_only
serve_is_not_reached_from_elsewhere() {
    local ip status=0
    ip=$(hostname -I | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+$/) { print $i; exit } }')
    if [ -z "$ip" ]; then
        say "this machine has no address but the loopback one"
        return 1
    fi
    curl -q -sS --max-time 5 -o /dev/null "http://$ip:$port/" > /dev/null 2>&1 || status=$?
    say "curl to this machine's first other address, port $port: exit $status (7: could not connect)"
    [ "$status" = 7 ]
}
check "$S5" "the port does not answer on this machine's other address" serve_is_not_reached_from_elsewhere
service_is_enabled() {
    local said
    said=$(/bin/systemctl is-enabled "$unit" || true)
    say "systemctl is-enabled $unit: $said"
    [ "$said" = enabled ]
}
check "What changes: the service" "it starts when the machine starts (the unit is enabled)" service_is_enabled
only_serve_runs_as_the_new_user() {
    local left
    left=$(pgrep -u "$service_user" | tr '\n' ' ' || true)
    say "processes of $service_user: $left(serve is $pid)"
    [ "$left" = "$pid " ]
}
check "What changes: the service" "nothing but the service runs as the new user" only_serve_runs_as_the_new_user
journal_groups=$(cat "$g/journal-groups")
member_of=
for group in $(id -nG); do
    case " $journal_groups " in *" $group "*) member_of=$group ;; esac
done
if [ -n "$member_of" ]; then
    journal_shows_serve() {
        say "as you (a member of $member_of): $(cat "$g/journal")"
        /bin/bash --noprofile --norc -c "$(cat "$g/journal")" > "$work/journal-as-you" 2>&1 || true
        grep -F -q "$ready_line" "$work/journal-as-you" && say "it shows: $ready_line"
    }
    check "$S5" "$(cat "$g/journal") shows serve's output to a member of $member_of" journal_shows_serve
else
    skip "Step 5: $(cat "$g/journal") as a member of $journal_groups: you are in none of these groups here"
fi

# ---- 6. Close the setup ------------------------------------------------------------------------------

S6="6. Close the setup"
heading "$S6 (guide line $(guide_lines close))"
say "  (Your sudo here asks no password, so there is nothing for sudo -k to end; it runs as written.)"
if run_block close "$(cat "$g/close")"; then record "$S6" pass "the guide's command runs"; else record "$S6" fail "the guide's command runs"; fi

# What the guide says of it: sudo -k ends what sudo remembers. The runner's own sudo asks no
# password, so the check is made with a user made for it, "person", which has a password and a
# sudo rule that asks for it. In a new pseudo-terminal, as that user: sudo -v, with the password
# typed when sudo asks; sudo -n then shows whether sudo remembers it; then the guide's command;
# then sudo -n again, which must fail: sudo asks again. Where sudo remembers nothing to begin
# with, or never asks, there is nothing to check, and the claim goes to "not run here".
person=person
person_password=$(openssl rand -hex 16)
credential "$person_password"
sudo_k_script=$(printf '%s\n' \
    '/usr/bin/sudo -v' \
    'if /usr/bin/sudo -n /bin/true 2> /dev/null; then echo "sudo remembers the password: yes"; else echo "sudo remembers the password: no"; fi' \
    "$(cat "$g/close")" \
    'if /usr/bin/sudo -n /bin/true 2> /dev/null; then echo "after it: sudo still remembers"; else echo "after it: sudo asks again"; fi')
sudo_k_status=0
if getent passwd "$person" > /dev/null; then
    sudo_k_status=9
    say "A user named $person exists already on this machine."
else
    as_root /usr/sbin/useradd --create-home --shell /bin/bash "$person"
    printf '%s:%s\n' "$person" "$person_password" | as_root /usr/sbin/chpasswd
    printf '%s ALL=(ALL:ALL) ALL\n' "$person" > "$work/sudoers-person"
    as_root /usr/bin/install -m 440 -o root -g root "$work/sudoers-person" /etc/sudoers.d/separate-user-check
    printf '%s\t%s\n' '[Pp]assword[^\n]*: ?$' ANSWER_PASSWORD > "$work/sudo-questions"
    say "  As $person, a user with a password, in a new pseudo-terminal (the password is typed when sudo asks):"
    printf '%s\n' "$sudo_k_script" | indent '    | '
    (cd / && ANSWER_PASSWORD=$person_password python3 -I "$helper" terminal "$work/sudo-k.raw" "$work/sudo-k.txt" "$work/sudo-questions" -- \
        /usr/bin/sudo -u "$person" /bin/bash --noprofile --norc -c "$sudo_k_script") || sudo_k_status=$?
    show_transcript "$work/sudo-k.txt"
    as_root /bin/rm -f /etc/sudoers.d/separate-user-check
fi
sudo_k_ends_it() {
    grep -E '^(sudo remembers|after it)' "$work/sudo-k.txt"
    grep -q -x 'sudo remembers the password: yes' "$work/sudo-k.txt" && grep -q -x 'after it: sudo asks again' "$work/sudo-k.txt"
}
if [ "$sudo_k_status" = 0 ] && grep -q -x 'sudo remembers the password: yes' "$work/sudo-k.txt"; then
    check "$S6" "after $(cat "$g/close"), sudo asks for the password again" sudo_k_ends_it
else
    skip "Step 6: that $(cat "$g/close") ends what sudo remembers: the check could not be made here (sudo did not ask for a password, or remembered none; the terminal is shown above)"
fi

# ---- 7. Open the review page (HTTP only) -------------------------------------------------------------

S7="7. Open the review page"
base=http://localhost:$port
jar=$work/cookies
# The review page is used here with curl: the requests a browser sends, with its cookies and
# the Origin header a browser adds to a form. No browser runs.
review_get() { # review_get <path> <file>: prints the status
    curl -q -sS --max-time 30 -c "$jar" -b "$jar" -o "$2" -w '%{http_code}' "$base$1"
}
review_post() { # review_post <path> <headers file> <curl form arguments>...: prints the status
    local path=$1 headers=$2
    shift 2
    curl -q -sS --max-time 60 -c "$jar" -b "$jar" -o "$work/post.html" -D "$headers" -w '%{http_code}' \
        -H "Origin: $base" "$@" "$base$path"
}
form_value() { # form_value <name> <file>: the first such input's value, as a browser reads it
    sed -n "/name=\"$1\" value=\"/{s/.*name=\"$1\" value=\"\([^\"]*\)\".*/\1/p;q;}" "$2" |
        sed -e 's/&quot;/"/g' -e 's/&lt;/</g' -e 's/&gt;/>/g' -e "s/&#39;/'/g" -e 's/&amp;/\&/g'
}
review_page_answers() {
    local code
    rm -f "$jar"
    code=$(review_get / "$work/page.html")
    say "GET $base/ as you: HTTP $code; an unlock form: $(grep -q 'action="/unlock"' "$work/page.html" && echo yes || echo no)"
    [ "$code" = 200 ] && grep -q 'action="/unlock"' "$work/page.html"
}
# unlock <passphrase file>: gives the passphrase on the page's form; sets prefix, the private
# path the page then uses (masked: it is the session's own).
prefix=
unlock() {
    local code csrf location
    review_page_answers || return 1
    csrf=$(form_value csrf "$work/page.html")
    code=$(review_post /unlock "$work/unlock.headers" --data-urlencode "csrf=$csrf" --data-urlencode "next=/" --data-urlencode "passphrase@$1")
    location=$(tr -d '\r' < "$work/unlock.headers" | sed -n 's/^[Ll]ocation: //p')
    prefix=$(printf '%s' "$location" | sed -n 's|^\(/s/[^/]*\).*|\1|p')
    if [ -n "$prefix" ]; then secret "${prefix#/s/}"; fi
    say "POST /unlock with the passphrase: HTTP $code, to ${location:-nowhere}"
    [ "$code" = 303 ] && [ -n "$prefix" ]
}
heading "$S7 (no browser here: HTTP requests as a browser sends them)"
check "$S7" "the review page answers you on $base" review_page_answers
check "$S7" "your passphrase unlocks it" unlock "$work/passphrase"

# ---- the agent's MCP client ---------------------------------------------------------------------

# Run as the agent's user. It reads the address and the header from the agent's own .mcp.json,
# as an MCP client does, posts one JSON-RPC message ($1) and prints the reply, then a last line
# with the HTTP status. The header reaches curl on its standard input, not on its command line.
agent_client='
settings=$HOME/project/.mcp.json
url=$(jq -er ".mcpServers.chopmark.url" "$settings") || exit 90
auth=$(jq -er ".mcpServers.chopmark.headers.Authorization" "$settings") || exit 90
printf "header = \"Authorization: %s\"\n" "$auth" |
  curl -q -sS --max-time 60 -K - -H "Content-Type: application/json" \
    -H "Accept: application/json, text/event-stream" --data-binary "$1" -w "\n%{http_code}" "$url"
'
rpc_id=0
rpc_code=
rpc_reply=
rpc() { # rpc <method> <params as JSON>: the agent sends one request; sets rpc_code and rpc_reply
    local message out
    rpc_id=$((rpc_id + 1))
    message=$(jq -cn --arg method "$1" --argjson params "$2" --argjson id "$rpc_id" '{jsonrpc: "2.0", id: $id, method: $method, params: $params}')
    out=$(as_agent /bin/bash --noprofile --norc -c "$agent_client" agent-client "$message" 2>&1) || true
    rpc_code=${out##*$'\n'}
    rpc_reply=${out%$'\n'*}
}
tool_text=
tool_error=
tool() { # tool <name> <arguments as JSON>: sets tool_text (the tool's answer) and tool_error
    rpc tools/call "$(jq -cn --arg name "$1" --argjson arguments "$2" '{name: $name, arguments: $arguments}')"
    tool_text=$(printf '%s' "$rpc_reply" | jq -r '.result.content[0].text // empty' 2> /dev/null || true)
    tool_error=$(printf '%s' "$rpc_reply" | jq -r 'if .result then (.result.isError // false) else "no result" end' 2> /dev/null || echo "not JSON")
}
agent_connects() {
    rpc initialize '{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"stand-in agent","version":"1"}}'
    say "as the agent, initialize: HTTP $rpc_code; server $(printf '%s' "$rpc_reply" | jq -c '.result.serverInfo' 2> /dev/null || printf '%s' "$rpc_reply")"
    [ "$rpc_code" = 200 ] && printf '%s' "$rpc_reply" | jq -e '.result.serverInfo.name == "chopmark"' > /dev/null
}
agent_reads_a_row() {
    tool read '{"sql":"SELECT id, plan FROM public.customers WHERE id = 42"}'
    say "as the agent, read: HTTP $rpc_code, error: $tool_error; rows: $(printf '%s' "$tool_text" | jq -c '.rows' 2> /dev/null || printf '%s' "$tool_text")"
    [ "$rpc_code" = 200 ] && [ "$tool_error" = false ] && printf '%s' "$tool_text" | jq -e '.rows[0][0] == "42"' > /dev/null
}

# ---- 8. Check that it worked ---------------------------------------------------------------------

S8="8. Check that it worked"
heading "$S8 (guide line $(guide_lines check))"
says_permission_denied() { # says_permission_denied <who> <command>...
    local who=$1 out status=0
    shift
    out=$("$@" 2>&1) || status=$?
    say "as $who: $(cat "$g/check") -> exit $status: $out"
    [ "$status" -ne 0 ] && case $out in *"$(cat "$g/check-says")"*) return 0 ;; esac
    return 1
}
check "$S8" "as you, $(cat "$g/check") says $(cat "$g/check-says")" \
    says_permission_denied "you ($(id -un))" /bin/bash --noprofile --norc -c "$(cat "$g/check")"
check "$S8" "as the agent's user, the same says $(cat "$g/check-says")" \
    says_permission_denied "the agent's user" as_agent /bin/bash --noprofile --norc -c "$(cat "$g/check")"
check "$S8" "the agent connects (its client reads .mcp.json) and its calls are answered" agent_connects
check "$S8" "the agent reads a row through Chopmark" agent_reads_a_row

# ---- What changes: the agent keeps ------------------------------------------------------------------

SK="What changes: the agent keeps"
heading "$SK"
agent_has_the_five_tools() {
    rpc tools/list '{}'
    say "as the agent, tools/list: HTTP $rpc_code: $(printf '%s' "$rpc_reply" | jq -r '[.result.tools[].name] | join(", ")' 2> /dev/null || printf '%s' "$rpc_reply")"
    [ "$rpc_code" = 200 ] && [ "$(printf '%s' "$rpc_reply" | jq '.result.tools | length')" = 5 ]
}
check "$SK" "the agent has the same five tools" agent_has_the_five_tools
agent_describes() {
    tool describe '{}'
    say "as the agent, describe: HTTP $rpc_code, error: $tool_error; tables: $(printf '%s' "$tool_text" | jq -c '[.tables[] | {table, supported}]' 2> /dev/null || printf '%s' "$tool_text")"
    [ "$rpc_code" = 200 ] && [ "$tool_error" = false ] && printf '%s' "$tool_text" | jq -e '[.tables[].table] | index("public.customers") != null' > /dev/null
}
check "$SK" "the agent calls describe" agent_describes
change_id=
agent_proposes() {
    tool propose '{"table":"public.customers","reason":"Customer 42 moved to the pro plan.","operations":[{"key":{"id":"42"},"set":{"plan":"pro"}}]}'
    change_id=$(printf '%s' "$tool_text" | jq -r '.change_id // empty' 2> /dev/null || true)
    say "as the agent, propose: HTTP $rpc_code, error: $tool_error; $(printf '%s' "$tool_text" | jq -c '{status, change_id, review_url}' 2> /dev/null || printf '%s' "$tool_text")"
    [ "$rpc_code" = 200 ] && [ "$tool_error" = false ] && [ -n "$change_id" ] &&
        printf '%s' "$tool_text" | jq -e --arg url "$base/changes/$change_id" '.status == "pending" and .review_url == $url' > /dev/null
}
check "$SK" "the agent calls propose, and the change waits for a person" agent_proposes
token_is_needed() {
    local code
    code=$(as_agent /usr/bin/curl -q -sS --max-time 30 -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
        -H 'Accept: application/json, text/event-stream' --data-binary '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "$base/mcp")
    say "as the agent, without the token: HTTP $code"
    [ "$code" = 401 ]
}
check "$SK" "it reaches the address with its token, and not without it" token_is_needed

# ---- What changes: the agent loses ----------------------------------------------------------------

SL="What changes: the agent loses"
SC="Controls (show that a denial is the user boundary)"
heading "$SL"
check "$SL" "it cannot list the data directory" agent_denied /bin/ls "$data"
check "$SC" "the new user can list it" allowed "the new user" as_service_user /bin/ls "$data"
check "$SL" "it cannot read config.json" agent_denied /bin/cat "$data/config.json"
check "$SC" "an administrator can read config.json" allowed "root" as_root /bin/bash -c "/bin/cat $data/config.json > /dev/null"
check "$SL" "it cannot read the change records" agent_denied /bin/ls "$data/changes"
check "$SC" "the new user can list the change records" allowed "the new user" as_service_user /bin/ls "$data/changes"
pid=$(main_pid)
check "$SL" "it cannot read serve's environment (/proc/<pid>/environ)" agent_denied /bin/bash -c "/usr/bin/head -c 1 /proc/$pid/environ > /dev/null"
check "$SC" "the new user can read serve's environment" allowed "the new user" as_service_user /bin/bash -c "/usr/bin/head -c 1 /proc/$pid/environ > /dev/null"
check "$SL" "it cannot reach serve's open files (/proc/<pid>/fd)" agent_denied /bin/ls "/proc/$pid/fd"

# Reading another process's memory and tracing it. Ubuntu also limits tracing with Yama
# (kernel.yama.ptrace_scope 1: only a process's parent may trace it), which would stop the
# agent even under the same user. So each is checked twice: as the machine is set, and with
# Yama's limit off (0), when only the user boundary is left. With the limit off, the new user
# itself can do both: the control that shows the check would see access if there were any.
py_memory='import sys
open("/proc/%s/mem" % sys.argv[1], "rb").close()
print("opened /proc/%s/mem" % sys.argv[1])'
py_trace='import ctypes, errno, os, sys
libc = ctypes.CDLL(None, use_errno=True)
libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
libc.ptrace.restype = ctypes.c_long
# PTRACE_SEIZE (0x4206) attaches without stopping the process; the tie ends when this exits.
if libc.ptrace(0x4206, int(sys.argv[1]), None, None) == 0:
    print("attached to", sys.argv[1])
    sys.exit(0)
e = ctypes.get_errno()
print("ptrace:", errno.errorcode.get(e, e), os.strerror(e))
sys.exit(1)'
yama=/proc/sys/kernel/yama/ptrace_scope
scope=$(cat "$yama" 2> /dev/null || echo none)
check "$SL" "it cannot read serve's memory (/proc/<pid>/mem; Yama ptrace_scope $scope)" agent_denied /usr/bin/python3 -I -c "$py_memory" "$pid"
check "$SL" "it cannot trace serve (ptrace; Yama ptrace_scope $scope)" agent_denied /usr/bin/python3 -I -c "$py_trace" "$pid"
if [ "$scope" != none ] && [ "$scope" != 0 ]; then
    printf '0\n' | as_root /usr/bin/tee "$yama" > /dev/null
    check "$SL" "it cannot read serve's memory (Yama's limit off)" agent_denied /usr/bin/python3 -I -c "$py_memory" "$pid"
    check "$SL" "it cannot trace serve (Yama's limit off)" agent_denied /usr/bin/python3 -I -c "$py_trace" "$pid"
    check "$SC" "the new user can open serve's memory (Yama's limit off)" allowed "the new user" as_service_user /usr/bin/python3 -I -c "$py_memory" "$pid"
    check "$SC" "the new user can trace serve (Yama's limit off)" allowed "the new user" as_service_user /usr/bin/python3 -I -c "$py_trace" "$pid"
    printf '%s\n' "$scope" | as_root /usr/bin/tee "$yama" > /dev/null
else
    skip "The second memory and tracing checks with Yama's limit off: this machine's ptrace_scope is $scope"
fi

binary_sum=$(sha256sum /opt/chopmark/chopmark | cut -d' ' -f1)
cannot_change_the_program() {
    local bad=0
    agent_denied /bin/bash -c ': >> /opt/chopmark/chopmark' || bad=1
    agent_denied /usr/bin/touch /opt/chopmark/agent-was-here || bad=1
    agent_denied /usr/bin/touch /opt/chopmark/download/agent-was-here || bad=1
    say "the program's SHA-256 is as installed: $([ "$(sha256sum /opt/chopmark/chopmark | cut -d' ' -f1)" = "$binary_sum" ] && echo yes || echo no)"
    [ "$(sha256sum /opt/chopmark/chopmark | cut -d' ' -f1)" = "$binary_sum" ] || bad=1
    return "$bad"
}
check "$SL" "it cannot change the program, or put a file beside it" cannot_change_the_program
cannot_change_the_unit() {
    local bad=0
    agent_denied /bin/bash -c ": >> /etc/systemd/system/$unit.service" || bad=1
    agent_denied /bin/mkdir "/etc/systemd/system/$unit.service.d" || bad=1
    return "$bad"
}
check "$SL" "it cannot change the unit file, or add to it" cannot_change_the_unit
# cannot_signal <signal>: the agent sends serve a signal; it is refused, and serve is the same
# process afterwards.
cannot_signal() {
    local before=$pid
    agent_denied /bin/kill -s "$1" "$before" || return 1
    sleep 1
    say "serve is still process $before: $([ "$(main_pid)" = "$before" ] && echo yes || echo no)"
    [ "$(main_pid)" = "$before" ]
}
check "$SL" "it cannot signal serve (SIGTERM)" cannot_signal TERM
check "$SL" "it cannot signal serve (SIGKILL)" cannot_signal KILL
# cannot_systemctl <verb>: the agent asks systemd to stop or restart the service; it is
# refused, and serve is the same process, with no restart counted.
cannot_systemctl() {
    local before=$pid count out status=0
    count=$(restarts)
    out=$(as_agent /bin/systemctl "$1" "$unit" 2>&1) || status=$?
    sleep 2
    say "as the agent: systemctl $1 $unit -> exit $status: $out"
    say "serve afterwards: process $(main_pid), $(active_state), restarts $(restarts) (before: $before, $count)"
    if [ "$(active_state)" != active ]; then
        as_root /bin/systemctl start "$unit"
        wait_ready > /dev/null || true
        pid=$(main_pid)
        say "serve was not running afterwards; started again (not a step of the guide) so that the run goes on"
        return 1
    fi
    [ "$status" -ne 0 ] && [ "$(main_pid)" = "$before" ] && [ "$(restarts)" = "$count" ]
}
check "$SL" "it cannot restart the service" cannot_systemctl restart
check "$SL" "it cannot stop the service" cannot_systemctl stop

# ---- What changes: the service, after it stops ----------------------------------------------------

SS="What changes: the service"
heading "$SS: started again if it stops"
# restarted_after <signal>: an administrator sends serve the signal; systemd must start it
# again within 40 seconds (the unit's RestartSec is 10), and it must be ready again.
restarted_after() {
    local before=$pid waited=0 now
    as_root /bin/kill -s "$1" "$before"
    say "sent SIG$1 to serve (process $before) as root"
    while [ "$waited" -lt 40 ]; do
        sleep 1
        waited=$((waited + 1))
        now=$(main_pid)
        if [ "$now" != 0 ] && [ "$now" != "$before" ] && [ "$(active_state)" = active ]; then
            say "systemd started serve again after $waited s, as process $now"
            pid=$now
            wait_ready
            return
        fi
    done
    say "after 40 s the service is $(active_state) (result: $(/bin/systemctl show -p Result --value "$unit")), not started again"
    as_root /bin/systemctl start "$unit"
    wait_ready > /dev/null || true
    pid=$(main_pid)
    say "started with systemctl start (not a step of the guide) so that the run goes on"
    return 1
}
check "$SS" "the system starts it again after it is killed (SIGKILL)" restarted_after KILL
check "$SS" "the system starts it again after it stops (SIGTERM: serve ends cleanly)" restarted_after TERM

# ---- 7 again: approving the agent's change on the review page ---------------------------------------

heading "$S7: approving the agent's change with the passphrase (HTTP)"
approve() {
    local code csrf digest
    unlock "$work/passphrase" || return 1
    code=$(review_get "$prefix/changes/$change_id?decide=approve" "$work/change.html")
    csrf=$(form_value csrf "$work/change.html")
    digest=$(form_value digest "$work/change.html")
    say "GET the change's page, to approve: HTTP $code"
    [ "$code" = 200 ] && [ -n "$csrf" ] && [ -n "$digest" ] || return 1
    code=$(review_post "$prefix/changes/$change_id/approve" "$work/approve.headers" \
        --data-urlencode "csrf=$csrf" --data-urlencode "digest=$digest" --data-urlencode "passphrase@$work/passphrase")
    say "POST approve with the passphrase: HTTP $code"
    [ "$code" = 303 ]
}
change_is_applied() {
    local plan
    tool status "$(jq -cn --arg id "$change_id" '{change_id: $id}')"
    plan=$(psql_admin -d app -At -c 'SELECT plan FROM public.customers WHERE id = 42')
    say "as the agent, status: $(printf '%s' "$tool_text" | jq -r '.status' 2> /dev/null || printf '%s' "$tool_text"); in the database, customer 42's plan is now: $plan"
    printf '%s' "$tool_text" | jq -e '.status == "applied"' > /dev/null && [ "$plan" = pro ]
}
if [ -n "$change_id" ]; then
    check "$S7" "you approve the agent's change with your passphrase" approve
    check "$S7" "the change is applied, and the agent's status call says so" change_is_applied
else
    record "$S7" fail "you approve the agent's change with your passphrase (no change was proposed)"
fi
check "What changes: the service" "after serve wrote change records, the data directory is still its owner's only" data_is_owner_only

# ---- The review passphrase -------------------------------------------------------------------------

SP="The review passphrase"
heading "$SP"
passphrase_is_stored_as_the_guide_says() {
    local p
    p=$(as_root /usr/bin/jq -c '.passphrase | {algorithm, N, r, p, keyLength}' "$data/config.json")
    say "stored form: $p; salt $(as_root /usr/bin/jq -r '.passphrase.salt' "$data/config.json" | base64 -d | wc -c | tr -d ' ') bytes, key $(as_root /usr/bin/jq -r '.passphrase.hash' "$data/config.json" | base64 -d | wc -c | tr -d ' ') bytes"
    [ "$p" = '{"algorithm":"scrypt","N":131072,"r":8,"p":1,"keyLength":32}' ] &&
        [ "$(as_root /usr/bin/jq -r '.passphrase.salt' "$data/config.json" | base64 -d | wc -c | tr -d ' ')" = 16 ] &&
        [ "$(as_root /usr/bin/jq -r '.passphrase.hash' "$data/config.json" | base64 -d | wc -c | tr -d ' ')" = 32 ]
}
check "$SP" "config.json holds it as scrypt, N = 2^17, r = 8, p = 1, a 16-byte salt and a 32-byte key" passphrase_is_stored_as_the_guide_says
limit_is_5_in_10_minutes() {
    local l
    l=$(as_root /usr/bin/jq -c '.limits | {passphraseMaxFailures, passphraseWindowSeconds}' "$data/config.json")
    say "limits: $l"
    [ "$l" = '{"passphraseMaxFailures":5,"passphraseWindowSeconds":600}' ]
}
check "$SP" "the review page's limit on wrong tries is 5 in 10 minutes by default" limit_is_5_in_10_minutes

# ---- Upgrades and init --replace -------------------------------------------------------------------

SU="Upgrades and init --replace"
SN="What this does not protect against"
heading "$SU: a new release (guide lines $(guide_lines upgrade-stop)-$(guide_lines upgrade-start))"
say "  Item 2 reads: $(cat "$g/upgrade-words")"
say "  So step 2's commands run again from the first through the install of the program, from your home"
say "  folder as in a new window, with the same stand-in for the downloads (there is no newer release:"
say "  the same build is installed again)."
service_is_stopped() {
    say "the service is $(active_state)"
    [ "$(active_state)" = inactive ]
}
agent_takes_the_port() {
    local py='import socket, sys
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
s.bind(("127.0.0.1", int(sys.argv[1])))
s.listen(1)
print("the agent listens on 127.0.0.1:" + sys.argv[1])'
    allowed "the agent" as_agent /usr/bin/python3 -I -c "$py" "$port"
}
if run_block upgrade-stop "$(cat "$g/upgrade-stop")"; then
    check "$SU" "step 1 stops the service" service_is_stopped
    check "$SN" "while serve is stopped, the agent can take its port" agent_takes_the_port
else
    record "$SU" fail "step 1 stops the service"
fi
if run_block reinstall "$(install_commands "$standin" upgrade)" "$HOME"; then
    record "$SU" pass "step 2: step 2's commands, from the first through the install of the program, run again from a new window"
else
    record "$SU" fail "step 2: step 2's commands, from the first through the install of the program, run again from a new window"
fi
nothing_downloaded_into_home() {
    local found
    found=$(cd "$HOME" && /bin/ls -d "$name.tar.gz" SHA256SUMS "$name" 2> /dev/null | tr '\n' ' ' || true)
    say "in your home folder: ${found:-none of the downloaded files}; in the download folder (read as root): $(as_root /bin/ls /opt/chopmark/download | tr '\n' ' ')"
    [ -z "$found" ] && grep -F -x "$name.tar.gz: $(cat "$g/install-ok")" "$work/reinstall.out" > /dev/null
}
check "$SU" "the downloads go to the download folder, not to your home folder, and the check says $(cat "$g/install-ok")" nothing_downloaded_into_home
check "$SU" "the program is the release, owned by root, mode 755" program_is_installed
if run_block upgrade-start "$(cat "$g/upgrade-start")"; then
    check "$SU" "step 3 starts it again, and serve is ready" wait_ready
    pid=$(main_pid)
    check "$SU" "the agent's calls are answered, with the same token" agent_reads_a_row
else
    record "$SU" fail "step 3 starts it again, and serve is ready"
fi

heading "$SU: init --replace"
old_token=$token
if run_block upgrade-stop-2 "$(cat "$g/upgrade-stop")"; then
    check "$SU" "step 1 stops the service" service_is_stopped
else
    record "$SU" fail "step 1 stops the service"
fi
init_status=0
run_init replace "$(init_commands replace)" "$second_passphrase" || init_status=$?
agent_section "$work/replace.txt"
show_transcript "$work/replace.txt"
say "  Exit status: $init_status"
if [ "$init_status" = 0 ] && [ -n "$token" ] && [ "$token" != "$old_token" ]; then
    record "$SU" pass "step 2: step 3's command with --replace added asks the same questions, ends well, and prints a new token"
    mask_configuration
else
    die "$SU" "step 2: step 3's command with --replace added asks the same questions, ends well, and prints a new token"
fi
check "$SU" "the data directory is still its owner's only" data_is_owner_only
if run_block upgrade-start-2 "$(cat "$g/upgrade-start")"; then
    check "$SU" "step 3 starts it again, and serve is ready" wait_ready
    pid=$(main_pid)
else
    record "$SU" fail "step 3 starts it again, and serve is ready"
fi
old_token_is_refused() {
    local code
    code=$(printf 'header = "Authorization: Bearer %s"\n' "$old_token" | curl -q -sS --max-time 30 -K - -o /dev/null -w '%{http_code}' \
        -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
        --data-binary '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' "$base/mcp")
    say "the agent token from before init --replace: HTTP $code"
    [ "$code" = 401 ]
}
say "  The guide (line $(guide_lines upgrade-token)): $(cat "$g/upgrade-token")"
check "$SU" "from then on Chopmark refuses the old token" old_token_is_refused
write_agent_settings
check "$SU" "with the new token in .mcp.json (step 4 again), the agent's calls are answered" agent_reads_a_row

# ---- serve's output -------------------------------------------------------------------------------

heading "serve's output"
output_names_no_secret() {
    local s found=0
    as_root /bin/journalctl -u "$unit" -o cat --no-pager > "$work/journal"
    say "serve's output, all runs: $(wc -l < "$work/journal" | tr -d ' ') lines"
    for s in ${credentials[@]+"${credentials[@]}"}; do
        if [ -n "$s" ] && grep -F -q "$s" "$work/journal"; then found=$((found + 1)); fi
    done
    say "of this run's ${#credentials[@]} passwords, passphrases, agent tokens and lock secrets, found in it: $found"
    [ "$found" = 0 ]
}
check "2. Install Chopmark" "serve's output names no password (said of the macOS log; checked here on the journal)" output_names_no_secret

# ---- the end ------------------------------------------------------------------------------------

finished=1
if [ "$failures" -gt 0 ]; then diagnostics; fi
print_table
[ "$failures" -eq 0 ]
