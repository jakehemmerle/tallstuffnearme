#!/usr/bin/env bash
# Prepares a disposable local target for `tsnm benchmark`: a PostgreSQL 17
# cluster seeded with the bundled FAA obstacle file, and the static export
# linked where the in-process app serves it. Run inside `nix develop`.
#
#   eval "$(scripts/benchmark-env.sh)"   # starts or reuses it, exports env
#   tsnm benchmark --save                 # record a baseline
#   tsnm benchmark                        # compare after each change
#   scripts/benchmark-env.sh stop
set -euo pipefail

checkout="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
# Outside $TMPDIR, which `nix develop` replaces with a per-shell directory.
state="${TSNM_BENCH_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/tsnm-bench}"
port="${TSNM_BENCH_PG_PORT:-54329}"
url="postgresql://postgres@127.0.0.1:$port/tallshit_dev"

if [ "${1:-}" = stop ]; then
  pg_ctl -D "$state/pg" stop -m fast >&2 || true
  exit 0
fi

if [ ! -f "$state/pg/PG_VERSION" ]; then
  mkdir -p "$state"
  initdb -D "$state/pg" -U postgres -A trust >&2
fi
if ! pg_ctl -D "$state/pg" status >/dev/null 2>&1; then
  pg_ctl -D "$state/pg" -l "$state/postgres.log" -w \
    -o "-p $port -k $state -c listen_addresses=127.0.0.1" start >&2
fi

export DATABASE_URL="$url" TALLSTUFF_ENV=dev
psql "postgresql://postgres@127.0.0.1:$port/postgres" -tAc \
  "SELECT 1 FROM pg_database WHERE datname = 'tallshit_dev'" | grep -q 1 \
  || createdb -h 127.0.0.1 -p "$port" -U postgres tallshit_dev
(cd "$checkout" && bunx --no-install --bun prisma migrate deploy >&2)

rows="$(psql "$url" -tAc 'SELECT count(*) FROM "FAAObject"')"
if [ "$rows" = 0 ]; then
  rm -rf "$state/dof"
  mkdir -p "$state/dof"
  unzip -q "$checkout"/faa-data/DOF_*.zip -d "$state/dof"
  (cd "$checkout" && bun scripts/seedDB.ts "$state/dof" >&2)
fi

if [ ! -f "$checkout/web/out/index.html" ]; then
  (cd "$checkout/web" && bun run build >&2)
fi
ln -sfn web/out "$checkout/public"

printf 'export DATABASE_URL=%q TALLSTUFF_ENV=dev ANALYTICS_ENABLED=false\n' "$url"
