#!/usr/bin/env bash
# The MySQL conformance suite (conformance/test/mysql) in CI, on a GitHub-hosted Ubuntu 26.04
# runner: the job "MySQL conformance" of .github/workflows/ci.yml. Two parts, a step each:
#
#   tools/ci-mysql.sh install
#       Puts MySQL 26.10 on the runner from MySQL's own apt repository: the server's binaries
#       only (mysqld, mysqlbinlog), with no service, no configuration and no AppArmor profile,
#       after the MySQL that the runner image comes with is stopped and removed. The suite starts
#       its own throwaway mysqld for each test file. It changes the machine: do not run it on one
#       you keep.
#
#   tools/ci-mysql.sh run
#       Runs the suite as it is run on the laptop: the four heaviest files one after the other,
#       each alone with CHOPMARK_TEST_MYSQL_CONCURRENCY=1, then every other file in one run, three
#       at a time. It needs CHOPMARK_TEST_COMMAND (the release binary, which has MySQL support),
#       CHOPMARK_TEST_POSTGRES_ONLY_COMMAND (a build without the mysql feature, for MY-INIT-06) and
#       CHOPMARK_TEST_EARLIER_COMMAND (release 0.3.0, for MY-INIT-05). A failed run does not stop
#       the next, so one CI run shows every failure. At the end it prints the totals of all runs in
#       one line, and exits 1 when a run failed or printed no totals, or when a case it names
#       (MY-INIT-05 and MY-INIT-06 among them) did not run and pass.
set -euo pipefail
cd "$(dirname "$0")/.."

# docs/NOTES.md: the MySQL build serves MySQL 26.10, the version the tests run (Homebrew's
# 26.10.0 on the laptop). Ubuntu 26.04 has MySQL 8.4 only. MySQL's repository lists 26.10 for
# Ubuntu 26.04 as 26.10.0.1 (component mysql-innovation). The version is pinned, so that a later
# release is never tested in its place: once MySQL's index has moved past it, install fails here.
MYSQL_DEB=26.10.0.1-1ubuntu26.04
MYSQL_SERIES=26.10
# MySQL's signing key, which signs the repository's Release files (fingerprint
# BCA4 3417 C3B4 85DD 128E C6D4 B7B3 B788 A8D3 785C; this copy of it is valid until October 2027).
# The file must match this SHA-256 before apt is told to trust it.
KEY_URL=https://repo.mysql.com/RPM-GPG-KEY-mysql-2025
KEY_SHA256=a4bcd9f16a53cc763f87b9955dbcdced33c7aa90296b157eb6ceef0f156f4327
APPARMOR_PROFILES=/sys/kernel/security/apparmor/profiles

die() {
  echo "tools/ci-mysql.sh: $*" >&2
  exit 1
}

# The AppArmor profiles loaded now that name mysqld, one per line; nothing when there are none,
# or when AppArmor is off.
mysqld_profiles() {
  if sudo test -e "$APPARMOR_PROFILES"; then
    sudo grep mysqld "$APPARMOR_PROFILES" || true
  fi
}

install_mysql() {
  . /etc/os-release
  [ "${VERSION_CODENAME:-}" = resolute ] || die "this is for Ubuntu 26.04 (resolute), not ${PRETTY_NAME:-an unknown system}: the pinned packages are built for it"

  # The image's MySQL (Ubuntu's 8.4): its service stopped and disabled first.
  if systemctl cat mysql.service >/dev/null 2>&1; then
    sudo systemctl disable --now mysql.service
  fi
  # AppArmor. Ubuntu's MySQL loads a profile for /usr/sbin/mysqld that lets it write only in the
  # packaged server's folders (/var/lib/mysql and the like) and read MySQL's files only from 8.4's.
  # The suite's servers keep everything in a chopmark-test-* folder of their own, under
  # $RUNNER_TEMP, and 26.10 reads its files from /usr/share/mysql-26.10: under that profile mysqld
  # could not start. A profile stays loaded in the kernel after its package is removed, and it is
  # matched by the program's path, which 26.10's mysqld takes over; so that one profile is unloaded
  # here, before its package goes, and every other profile stays as it is. MySQL's own package of
  # the profile (mysql-community-server) is not installed, so nothing loads one again, and mysqld
  # runs unconfined, as on the laptop where the suite was written. (Keeping it confined, with the
  # scratch folder added in local/usr.sbin.mysqld, would mean installing MySQL's service package
  # too, and any path the profile does not list would stop a test server with no word in the
  # test's output.)
  if [ -n "$(mysqld_profiles)" ]; then
    echo "Unloading the AppArmor profile of /usr/sbin/mysqld:"
    mysqld_profiles
    sudo apparmor_parser --remove /etc/apparmor.d/usr.sbin.mysqld || die "could not unload it with /etc/apparmor.d/usr.sbin.mysqld"
  fi
  # Then every MySQL package on the machine. 26.10's packages take the same paths as 8.4's
  # (/usr/sbin/mysqld, /usr/bin/mysqlbinlog, /usr/lib/mysql/plugin), and they break Ubuntu's
  # mysql-common, which libmysqlclient needs.
  local installed
  installed=$(dpkg-query -W -f='${db:Status-Abbrev} ${Package}\n' 'mysql-*' 'libmysqlclient*' 2>/dev/null | awk '$1 == "ii" { print $2 }' || true)
  if [ -n "$installed" ]; then
    echo "Removing the image's MySQL packages:" $installed
    sudo DEBIAN_FRONTEND=noninteractive apt-get purge -y $installed
  fi
  [ -z "$(mysqld_profiles)" ] || die "an AppArmor profile for mysqld is still loaded: $(mysqld_profiles)"

  # MySQL's own apt repository, trusted with its key alone (Signed-By), for its 26.10 packages.
  local key="$RUNNER_TEMP/mysql-signing-key.asc"
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --output "$key" "$KEY_URL"
  echo "$KEY_SHA256  $key" | sha256sum --check --strict -
  sudo install -D -m 0644 "$key" /etc/apt/keyrings/mysql.asc
  printf '%s\n' \
    'Types: deb' \
    'URIs: https://repo.mysql.com/apt/ubuntu' \
    'Suites: resolute' \
    'Components: mysql-innovation' \
    'Architectures: amd64' \
    'Signed-By: /etc/apt/keyrings/mysql.asc' | sudo tee /etc/apt/sources.list.d/mysql.sources >/dev/null
  sudo apt-get update
  # The server's binaries and the plugins they need, nothing more: mysql-community-server-core
  # holds mysqld and mysqlbinlog and has no service, no configuration and no install scripts;
  # mysql-community-server, which holds the service and the AppArmor profile, is not installed.
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    "mysql-community-server-core=$MYSQL_DEB" "mysql-community-client-plugins=$MYSQL_DEB"

  # What the suite will find.
  local version
  version=$(/usr/sbin/mysqld --version)
  echo "$version"
  /usr/bin/mysqlbinlog --version
  case "$version" in
    *" Ver $MYSQL_SERIES."*) ;;
    *) die "/usr/sbin/mysqld is not MySQL $MYSQL_SERIES" ;;
  esac
  ! systemctl cat mysql.service >/dev/null 2>&1 || die "a mysql.service is installed"
  ! pgrep -a -x mysqld || die "a mysqld is running before the suite starts"
  [ -z "$(mysqld_profiles)" ] || die "an AppArmor profile for mysqld is loaded: $(mysqld_profiles)"

  # The suite's servers listen on ports 33200 to 33299 (conformance/test/mysql/helpers/mysql-server.ts),
  # inside Linux's range for the local ends of connections (32768 to 60999 by default; macOS's
  # starts at 49152). Reserved, the system no longer hands those ports out by itself, so the local
  # end of a connection cannot take one between a server's stop and its restart; a server can still
  # listen on them.
  local reserved
  reserved=$(sysctl -n net.ipv4.ip_local_reserved_ports)
  sudo sysctl -w "net.ipv4.ip_local_reserved_ports=${reserved:+$reserved,}33200-33299"
}

# The four heaviest files; each is run alone, with CHOPMARK_TEST_MYSQL_CONCURRENCY=1.
HEAVY=(round5-write-cost.test.ts round5-write-generated.test.ts round6-audit.test.ts round6-audit-rows.test.ts)
DIR=conformance/test/mysql

LOGS=""
failed=()
runs=0
total_tests=0 total_pass=0 total_fail=0 total_skipped=0 total_todo=0 total_cancelled=0

# One run of conformance/run.mjs with CHOPMARK_TEST_ENGINE=mysql: a label, the concurrency (empty
# for the runner's default of 3), and the file names.
one_run() {
  local label=$1 concurrency=$2
  shift 2
  local log="$LOGS/$label.log" started=$SECONDS status line
  runs=$((runs + 1))
  echo "== MySQL run '$label': test files $#, CHOPMARK_TEST_MYSQL_CONCURRENCY=${concurrency:-3, the default}"
  if [ -n "$concurrency" ]; then
    export CHOPMARK_TEST_MYSQL_CONCURRENCY=$concurrency
  else
    unset CHOPMARK_TEST_MYSQL_CONCURRENCY
  fi
  set +e
  node conformance/run.mjs "$@" 2>&1 | tee "$log"
  status=${PIPESTATUS[0]}
  set -e
  echo "== MySQL run '$label': exit $status after $((SECONDS - started)) s"
  [ "$status" -eq 0 ] || failed+=("run '$label' ended with exit $status")
  line=$(grep -E '^# summary: tests [0-9]+, pass [0-9]+, fail [0-9]+, skipped [0-9]+, todo [0-9]+, cancelled [0-9]+;' "$log" | tail -n 1 || true)
  if [ -z "$line" ]; then
    failed+=("run '$label' printed no summary line")
    return 0
  fi
  local n
  read -r -a n <<<"$(sed -E 's/^# summary: tests ([0-9]+), pass ([0-9]+), fail ([0-9]+), skipped ([0-9]+), todo ([0-9]+), cancelled ([0-9]+);.*/\1 \2 \3 \4 \5 \6/' <<<"$line")"
  total_tests=$((total_tests + n[0]))
  total_pass=$((total_pass + n[1]))
  total_fail=$((total_fail + n[2]))
  total_skipped=$((total_skipped + n[3]))
  total_todo=$((total_todo + n[4]))
  total_cancelled=$((total_cancelled + n[5]))
}

# How many of the folder's test files a name picks: run-mysql.mjs runs every file whose name
# contains one of its arguments.
picks() {
  local name=$1 file count=0
  for file in "$DIR"/*.test.ts; do
    case "${file##*/}" in *"$name"*) count=$((count + 1)) ;; esac
  done
  echo "$count"
}

run_suite() {
  local command
  for command in "${CHOPMARK_TEST_COMMAND:?}" "${CHOPMARK_TEST_POSTGRES_ONLY_COMMAND:?}" "${CHOPMARK_TEST_EARLIER_COMMAND:?}"; do
    [ -x "$command" ] || die "$command is not a program"
  done
  export CHOPMARK_TEST_ENGINE=mysql
  export CHOPMARK_TEST_MYSQLD=/usr/sbin/mysqld
  export CHOPMARK_TEST_MYSQLBINLOG=/usr/bin/mysqlbinlog
  # Short: the servers' Unix sockets are in folders under it.
  export CHOPMARK_TEST_SCRATCH="$RUNNER_TEMP/m"
  LOGS="$RUNNER_TEMP/mysql-logs"
  mkdir -p "$CHOPMARK_TEST_SCRATCH" "$LOGS"

  node --version
  "$CHOPMARK_TEST_MYSQLD" --version
  echo "Release binary: $("$CHOPMARK_TEST_COMMAND" version) ($("$CHOPMARK_TEST_COMMAND" help 2>&1 | tail -n 1))"
  echo "Build without MySQL support: $("$CHOPMARK_TEST_POSTGRES_ONLY_COMMAND" version) ($("$CHOPMARK_TEST_POSTGRES_ONLY_COMMAND" help 2>&1 | tail -n 1))"
  echo "Earlier release: $("$CHOPMARK_TEST_EARLIER_COMMAND" version)"

  # Each heavy file picks itself alone, and no other file picks a heavy one, so each runs once.
  local name heavy rest=()
  for name in "${HEAVY[@]}"; do
    [ -f "$DIR/$name" ] || die "$DIR/$name is gone: the list of heavy files here must change with the folder"
    [ "$(picks "$name")" -eq 1 ] || die "$name picks more than itself"
  done
  for name in "$DIR"/*.test.ts; do
    name=${name##*/}
    case " ${HEAVY[*]} " in *" $name "*) continue ;; esac
    for heavy in "${HEAVY[@]}"; do
      case "$heavy" in *"$name"*) die "$name would also pick the heavy file $heavy" ;; esac
    done
    rest+=("$name")
  done
  [ "${#rest[@]}" -gt 0 ] || die "no other test files in $DIR"

  for name in "${HEAVY[@]}"; do
    one_run "${name%.test.ts}" 1 "$name"
  done
  one_run rest "" "${rest[@]}"

  # The two cases that need the other builds, the ten that need a second user on
  # the machine, and those of the fixes after 0.4.1, ran and passed, rather than
  # skipped.
  local id
  for id in MY-INIT-05 MY-INIT-06 MY-L4-03 MY-L4-04 MY-L4-05 \
    MY-L4-11 MY-L4-12 MY-L4-13 MY-L4-14 MY-L4-15 MY-L4-16 MY-L4-17 \
    MY-LOCK-04 MY-LOCK-10 MY-LOCK-11 MY-LOCK-12 MY-LOCK-13 UNDO-L10-20 UNDO-L10-21 \
    NAME-L9-01 NAME-L9-02 NAME-L9-03 NAME-L9-04 NAME-L9-05 NAME-L9-06 NAME-L9-07 NAME-L9-08 \
    NAME-R6-01 NAME-R6-02 NAME-R6-03 NAME-R6-04 PROSE-R6-01 PROSE-R6-02 PROSE-R6-03 PROSE-R6-04 PROSE-R6-05 PROSE-R6-06 \
    DIGEST-R6-21 DIGEST-R6-23 DIGEST-R6-24 DIGEST-R6-25 DIGEST-R6-26 \
    UNDO-R7-22 UNDO-R7-23 UNDO-R7-24 UNDO-R7-25 EARLIER-R7-21 EARLIER-R7-22 RECEIPT-R7-21 LISTS-R7-21 \
    PROSE-R7-01 PROSE-R7-02 PROSE-R7-03 NAME-R7-01 NAME-R7-02 NAME-R7-03 \
    MARK-R8-21 MARK-R8-22 \
    NAME-CN-31 NAME-CN-32 NAME-CN-33 NAME-CN-34; do
    if ! grep -Eq "^[[:space:]]*ok [0-9]+ - $id[: ]" "$LOGS/rest.log" || grep -Eq "^[[:space:]]*ok [0-9]+ - $id[: ].*# SKIP" "$LOGS/rest.log"; then
      failed+=("$id did not run and pass")
    fi
  done

  echo "MySQL conformance, all $runs runs: tests $total_tests, pass $total_pass, fail $total_fail, skipped $total_skipped, todo $total_todo, cancelled $total_cancelled ($((SECONDS / 60)) min)"
  if [ "${#failed[@]}" -gt 0 ] || [ "$total_fail" -gt 0 ] || [ "$total_cancelled" -gt 0 ]; then
    echo "FAIL:" >&2
    printf '  %s\n' "${failed[@]}" >&2
    exit 1
  fi
}

case "${1:-}" in
  install) install_mysql ;;
  run) run_suite ;;
  *) die "usage: tools/ci-mysql.sh install | run" ;;
esac
