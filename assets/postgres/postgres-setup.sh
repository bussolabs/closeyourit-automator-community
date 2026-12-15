#!/bin/sh
# CloseYourIt Automator — PostgreSQL 17 + pgvector for Rails projects (CYAU-366).
#
# A fixed job: no arguments, no setting read from the environment. Only Debian 13, only the official Debian
# archive already configured on the machine, only PostgreSQL 17 and pgvector. It creates what is missing — the
# packages, the 17 cluster, the role automator with CREATEDB, the extension vector in template1 — and never
# deletes or changes what exists. Run it again as many times as you like.
#
# Manual way: sudo sh <this file>.
# Automatic way, only if an administrator grants it: install this file as root:root 0755 in
# /opt/closeyourit-automator/postgres-setup and allow it in /etc/sudoers.d/closeyourit-automator-postgres
# (see the project README). The program never writes either of them.
set -eu

if [ "$#" -ne 0 ]; then
  echo "postgres-setup: this script accepts no arguments" >&2
  exit 64
fi

# Nothing from the caller's environment decides what runs.
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
LANG=C
DEBIAN_FRONTEND=noninteractive
export PATH LC_ALL LANG DEBIAN_FRONTEND
unset PGHOST PGHOSTADDR PGPORT PGUSER PGDATABASE PGPASSWORD PGPASSFILE PGSERVICE PGSERVICEFILE PGSYSCONFDIR \
  PGOPTIONS PSQLRC APT_CONFIG LD_PRELOAD LD_LIBRARY_PATH ENV BASH_ENV 2>/dev/null || true
umask 022
cd /

MAJOR=17
ROLE=automator
PACKAGES="postgresql-$MAJOR postgresql-$MAJOR-pgvector"

say() { echo "postgres-setup: $*"; }
fail() { echo "postgres-setup: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || fail "must run as root (sudo)"

# Only Debian 13: on another system stop at once and say which one was found.
[ -r /etc/os-release ] || fail "unsupported system: /etc/os-release missing; only Debian 13 is supported"
OS_ID=$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')
OS_VERSION=$(sed -n 's/^VERSION_ID=//p' /etc/os-release | tr -d '"')
if [ "$OS_ID" != "debian" ] || [ "$OS_VERSION" != "13" ]; then
  fail "unsupported system: found ${OS_ID:-unknown} ${OS_VERSION:-unknown}, only Debian 13 is supported"
fi

missing_packages=""
for package in $PACKAGES; do
  if ! dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed'; then
    missing_packages="$missing_packages $package"
  fi
done
if [ -n "$missing_packages" ]; then
  say "installing$missing_packages from the Debian archive"
  timeout 300 apt-get update
  # shellcheck disable=SC2086 # one word per package
  timeout 900 apt-get install -y --no-install-recommends $missing_packages
else
  say "packages already installed"
fi

if ! pg_lsclusters -h 2>/dev/null | awk -v major="$MAJOR" '$1 == major { found = 1 } END { exit !found }'; then
  say "creating the PostgreSQL $MAJOR cluster"
  pg_createcluster "$MAJOR" main --start
fi
CLUSTER=$(pg_lsclusters -h | awk -v major="$MAJOR" '$1 == major { print $2; exit }')
PORT=$(pg_lsclusters -h | awk -v major="$MAJOR" '$1 == major { print $3; exit }')
if ! pg_lsclusters -h | awk -v major="$MAJOR" '$1 == major && $4 ~ /^online/ { found = 1 } END { exit !found }'; then
  say "starting the PostgreSQL $MAJOR cluster $CLUSTER"
  pg_ctlcluster "$MAJOR" "$CLUSTER" start
fi

tries=0
until runuser -u postgres -- pg_isready -q -p "$PORT"; do
  tries=$((tries + 1))
  [ "$tries" -lt 30 ] || fail "the PostgreSQL $MAJOR server on port $PORT does not answer"
  sleep 1
done

as_postgres() { runuser -u postgres -- psql -X -q -At -v ON_ERROR_STOP=1 -p "$PORT" "$@"; }

role=$(as_postgres -d postgres -c "select rolcreatedb from pg_roles where rolname = '$ROLE'")
if [ -z "$role" ]; then
  say "creating the role $ROLE with CREATEDB"
  runuser -u postgres -- createuser -p "$PORT" --createdb "$ROLE"
elif [ "$role" != "t" ]; then
  fail "the role $ROLE exists without CREATEDB: this script does not change existing roles, a person must decide"
else
  say "role $ROLE already present with CREATEDB"
fi

vector=$(as_postgres -d template1 -c "select 1 from pg_extension where extname = 'vector'")
if [ -z "$vector" ]; then
  say "creating the extension vector in template1"
  as_postgres -d template1 -c "create extension vector"
else
  say "extension vector already in template1"
fi

say "ready: PostgreSQL $MAJOR on port $PORT, role $ROLE with CREATEDB, vector in template1"
