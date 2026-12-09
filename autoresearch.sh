#!/usr/bin/env bash
# Autoresearch entrypoint: runs `tsnm benchmark` against the disposable local
# target from scripts/benchmark-env.sh and prints its headline as METRIC lines.
# Fails when any /objects result set or status differs from
# .bench/baseline-local.json (the saved baseline).
set -euo pipefail
cd "$(dirname -- "${BASH_SOURCE[0]}")"

if [ -z "${IN_NIX_SHELL:-}" ]; then
  exec nix develop --quiet -c bash "$0" "$@"
fi

eval "$(scripts/benchmark-env.sh)"

# Rebuild the static export whenever the frontend sources differ from the last build.
state="${TSNM_BENCH_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/tsnm-bench}"
web_stamp="$( { git rev-parse HEAD:web; git diff HEAD -- web; git ls-files --others --exclude-standard web | xargs -r cat; } | shasum | cut -d' ' -f1)"
if [ "$(cat "$state/web-stamp" 2>/dev/null)" != "$web_stamp" ]; then
  (cd web && bun run build >&2)
  printf '%s\n' "$web_stamp" > "$state/web-stamp"
fi

out="$(mktemp)"
trap 'rm -f "$out"' EXIT
# --json still exits 1 (reason on stderr) when an answer differs from the baseline.
tsnm benchmark --iterations="${TSNM_BENCH_ITERATIONS:-50}" --json > "$out"

jq -r '
  .headline as $h
  | [
      ["search_p50_ms",        "search mix p50 ms (mean over scenarios)"],
      ["search_p95_ms",        "search mix p95 ms (mean over scenarios)"],
      ["search_kib",           "search mix KiB (mean over scenarios)"],
      ["first_visit_kib",      "first visit KiB (document + assets + initial search)"],
      ["first_visit_requests", "first visit requests"],
      ["repeat_visit_kib",     "repeat visit KiB (document + assets + initial search)"],
      ["repeat_visit_requests","repeat visit requests (incl. revalidations)"],
      ["doc_p50_ms",           "GET / p50 ms"]
    ][]
  | "METRIC \(.[0])=\($h[.[1]])"
' "$out"
