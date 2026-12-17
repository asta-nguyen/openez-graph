#!/usr/bin/env bash
# Indexing performance across benchmarks/perf-repos.json: one public repository per supported
# language, small to large, each pinned to a commit. Clones each into PERF_CACHE (default
# ~/.cache/openez-perf) once, then prints run-perf.sh's openez phases for every repo as one JSON
# array (median of RUNS runs, default 3). Pass repo names to run only those.
#   benchmarks/scripts/run-perf-all.sh [name...]
set -euo pipefail
here=$(cd "$(dirname "$0")/../.." && pwd)
cache=${PERF_CACHE:-$HOME/.cache/openez-perf}
list="$here/benchmarks/perf-repos.json"
names=("$@")
[ ${#names[@]} -eq 0 ] && mapfile -t names < <(bun -e "console.log(Object.keys(require('$list')).join('\n'))")
mkdir -p "$cache"
echo "["
first=1
for name in "${names[@]}"; do
  read -r url commit touch < <(bun -e "const r = require('$list')['$name']; if (!r) process.exit(1); console.log(r.url, r.commit, r.touchFile)") \
    || { echo "unknown repo: $name" >&2; exit 1; }
  dir="$cache/$name"
  if [ "$(git -C "$dir" rev-parse HEAD 2>/dev/null)" != "$commit" ]; then
    rm -rf "$dir" && git init -q "$dir"
    git -C "$dir" fetch -q --depth 1 "$url" "$commit"
    git -C "$dir" checkout -q --detach FETCH_HEAD
  fi
  [ $first -eq 1 ] || echo ","
  first=0
  "$here/benchmarks/scripts/run-perf.sh" "$dir" "$touch" none
done
echo "]"
