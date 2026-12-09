#!/usr/bin/env bash
# Autoresearch entrypoint (locate segment). Primary metric is the phone
# "locate (Denver)" step from web/scripts/benchmark-journeys.ts over emulated
# 4G: tapping Find my location until that search's objects are rendered and
# the basemap is idle. `tsnm benchmark` runs first as the correctness guard: it fails when
# any /objects result set or status differs from .bench/baseline-local.json.
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")"

if [ -z "${IN_NIX_SHELL:-}" ]; then
  exec nix develop --quiet -c bash "$0" "$@"
fi
unset CI

eval "$(scripts/benchmark-env.sh)"

# Rebuild the static export whenever the frontend sources differ from the last build.
state="${TSNM_BENCH_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/tsnm-bench}"
web_stamp="$( { git rev-parse HEAD:web; git diff HEAD -- web; git ls-files --others --exclude-standard web | xargs -r cat; } | shasum | cut -d' ' -f1)"
if [ "$(cat "$state/web-stamp" 2>/dev/null)" != "$web_stamp" ]; then
  (cd web && bun run build >&2)
  printf '%s\n' "$web_stamp" > "$state/web-stamp"
fi

http="$(mktemp)"; journeys="$(mktemp)"
port="${TSNM_BENCH_APP_PORT:-3091}"
server=""
cleanup() { [ -n "$server" ] && kill "$server" 2>/dev/null; rm -f "$http" "$journeys"; }
trap cleanup EXIT

# Guard and byte/latency metrics; exits 1 when an answer differs from the baseline.
tsnm benchmark --iterations="${TSNM_BENCH_ITERATIONS:-20}" --json > "$http"

PORT="$port" HOST=127.0.0.1 ANALYTICS_ENABLED=false bun src/index.ts >&2 &
server=$!
for _ in $(seq 100); do curl -sf "http://127.0.0.1:$port/readyz" >/dev/null && break; sleep 0.1; done
# Let the server finish brotli-compressing the export before timing.
sleep 2

# The locate journey also loads the page first, so it reports the phone first
# visit as well.
(cd web && PLAYWRIGHT_BROWSER_CHANNEL="${PLAYWRIGHT_BROWSER_CHANNEL:-chrome}" bun scripts/benchmark-journeys.ts \
  --base-url="http://127.0.0.1:$port" --runs="${TSNM_JOURNEY_RUNS:-5}" \
  --journey="locate-and-zoom-out" --network=4g --json) > "$journeys"

jq -r '.results[] | select(.journey == "locate-and-zoom-out (mobile)")
  | if .step == "locate (Denver)" then "METRIC locate_ms=\(.medianMs)", "METRIC locate_max_ms=\(.maxMs)"
    elif .step == "load /" then "METRIC first_visit_ms=\(.medianMs)"
    else "METRIC zoom_out_ms=\(.medianMs)" end' "$journeys"
jq -r '.headline
  | "METRIC first_visit_kib=\(.["first visit KiB (document + assets + initial search)"])",
    "METRIC search_p50_ms=\(.["search mix p50 ms (mean over scenarios)"])",
    "METRIC search_p95_ms=\(.["search mix p95 ms (mean over scenarios)"])"' "$http"
