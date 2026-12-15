#!/usr/bin/env bash
# Suite A, speed and size: full index, first query (openez builds its graph
# then), single-file update, and index size, for openez and CodeGraph.
# Median of RUNS runs (default 3). The repo must be a clean git checkout.
# Pass "none" as codegraphBin to measure openez only ("codegraph" is then null).
#   benchmarks/scripts/run-perf.sh <repoRoot> <fileToTouch> [codegraphBin|none]
set -euo pipefail
repo=$(cd "$1" && pwd)
touch_file=$2
codegraph=${3:-codegraph}
runs=${RUNS:-3}
here=$(cd "$(dirname "$0")/../.." && pwd)
openez=(bun "$here/apps/cli/src/cli.ts")
export EMBEDDING_PROVIDER=none CODEGRAPH_TELEMETRY=0
scratch=$(mktemp -d)
export AI_MEMORY_REGISTRY_DB_PATH="$scratch/registry.sqlite"
trap 'git -C "$repo" checkout -q -- "$touch_file"; rm -rf "$scratch"' EXIT

ms() { local start end; start=$(date +%s%N); "$@" >/dev/null 2>&1; end=$(date +%s%N); echo $(((end - start) / 1000000)); }
median() { printf '%s\n' "$@" | sort -n | awk '{a[NR]=$1} END {print a[int((NR + 1) / 2)]}'; }
touch_once() { printf '\n# openez benchmark edit\n' >>"$repo/$touch_file"; }

cd "$repo"
oz_index=(); oz_first=(); oz_update=(); cg_index=(); cg_update=()
for _ in $(seq "$runs"); do
  rm -rf .openez "$AI_MEMORY_REGISTRY_DB_PATH"*
  oz_index+=("$(ms "${openez[@]}" init .)")
  oz_first+=("$(ms "${openez[@]}" callers __benchmark_missing_symbol__ -p .)")
  touch_once
  oz_update+=("$(ms "${openez[@]}" index .)")
  git checkout -q -- "$touch_file"
  "${openez[@]}" index . >/dev/null 2>&1

  [ "$codegraph" = none ] && continue
  rm -rf .codegraph
  cg_index+=("$(ms "$codegraph" init .)")
  touch_once
  cg_update+=("$(ms "$codegraph" sync .)")
  git checkout -q -- "$touch_file"
  "$codegraph" sync . >/dev/null 2>&1
done

size() { du -sm "$1" | cut -f1; }
if [ "$codegraph" = none ]; then
  cg_json=null
else
  cg_json="{ \"indexMs\": $(median "${cg_index[@]}"), \"updateOneFileMs\": $(median "${cg_update[@]}"), \"sizeMb\": $(size .codegraph) }"
fi
cat <<JSON
{
  "repo": "$(basename "$repo")",
  "runs": $runs,
  "openez": { "indexMs": $(median "${oz_index[@]}"), "firstQueryMs": $(median "${oz_first[@]}"), "updateOneFileMs": $(median "${oz_update[@]}"), "sizeMb": $(size .openez) },
  "codegraph": $cg_json
}
JSON
