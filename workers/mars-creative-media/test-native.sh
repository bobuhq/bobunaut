#!/bin/sh
# Standalone disposable integration run. Never uses an existing database.
set -eu
repo=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
work=$(mktemp -d /private/tmp/bobu-v3h-native.XXXXXX)
cleanup() {
  if [ -f "$work/data/postmaster.pid" ]; then
    pg_ctl -D "$work/data" -m immediate -w stop >/dev/null
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
initdb -D "$work/data" -A trust --no-locale --encoding=UTF8 >/dev/null
pg_ctl -D "$work/data" -l "$work/postgres.log" -o "-h '' -k $work" -w start >/dev/null
cd "$repo"
env -u PGSERVICE -u PGSERVICEFILE -u PGHOSTADDR -u PGOPTIONS -u PGPASSWORD \
  BOBU_MEDIA_NATIVE_TEST=1 PGHOST="$work" PGPORT=5432 PGDATABASE=postgres PGUSER="$(id -un)" TMPDIR="$work" \
  node --test workers/mars-creative-media/trusted-runtime.test.mjs
