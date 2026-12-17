#!/usr/bin/env bash
# Suite A, speed and size, for openez and CodeGraph. openez phases:
#   indexMs          cold full index (init; the call graph keeps building in the background)
#   firstAnswerMs    from the start of init until a first query has answered (graph included)
#   firstQueryMs     a graph query right after init (waits for the background graph)
#   updateOneFileMs  index after appending a line to the touched file
#   editLoopMs       that update plus the graph query that follows it
#   seedMs           a new worktree of the repo: init plus its first graph query, the index
#                    starting from the repo's own index
#   sizeMb           index size
# Median of RUNS runs (default 3). The repo must be a clean git checkout.
# Pass "none" as codegraphBin to measure openez only ("codegraph" is then null).
# OPENEZ_CLI=<path to apps/cli/src/cli.ts> measures another checkout of openez (before/after).
#   benchmarks/scripts/run-perf.sh <repoRoot> <fileToTouch> [codegraphBin|none]
set -euo pipefail
repo=$(cd "$1" && pwd)
touch_file=$2
codegraph=${3:-codegraph}
runs=${RUNS:-3}
here=$(cd "$(dirname "$0")/../.." && pwd)
openez=(bun "${OPENEZ_CLI:-$here/apps/cli/src/cli.ts}")
export EMBEDDING_PROVIDER=none CODEGRAPH_TELEMETRY=0
scratch=$(mktemp -d)
export AI_MEMORY_REGISTRY_DB_PATH="$scratch/registry.sqlite"
trap 'git -C "$repo" checkout -q -- "$touch_file"; git -C "$repo" worktree remove --force "$scratch/wt" 2>/dev/null || true; rm -rf "$scratch"' EXIT

ms() { local start end; start=$(date +%s%N); "$@" >/dev/null 2>&1; end=$(date +%s%N); echo $(((end - start) / 1000000)); }
median() { printf '%s\n' "$@" | sort -n | awk '{a[NR]=$1} END {print a[int((NR + 1) / 2)]}'; }
touch_once() { printf '\n# openez benchmark edit\n' >>"$repo/$touch_file"; }

cd "$repo"
oz_index=(); oz_answer=(); oz_first=(); oz_update=(); oz_edit=(); oz_seed=(); cg_index=(); cg_update=()
now() { echo $(($(date +%s%N) / 1000000)); }
for _ in $(seq "$runs"); do
  rm -rf .openez "$AI_MEMORY_REGISTRY_DB_PATH"*
  start=$(now)
  "${openez[@]}" init . >/dev/null 2>&1
  oz_index+=("$(($(now) - start))")
  "${openez[@]}" query benchmark -p . >/dev/null 2>&1
  oz_answer+=("$(($(now) - start))")
  oz_first+=("$(ms "${openez[@]}" callers __benchmark_missing_symbol__ -p .)")
  touch_once
  update=$(ms "${openez[@]}" index .)
  oz_update+=("$update")
  oz_edit+=("$((update + $(ms "${openez[@]}" callers __benchmark_missing_symbol__ -p .)))")
  git checkout -q -- "$touch_file"
  "${openez[@]}" index . >/dev/null 2>&1

  git worktree add -q --detach "$scratch/wt" HEAD
  start=$(now)
  "${openez[@]}" init "$scratch/wt" >/dev/null 2>&1
  "${openez[@]}" callers __benchmark_missing_symbol__ -p "$scratch/wt" >/dev/null 2>&1 || true # exits 1: no such symbol
  oz_seed+=("$(($(now) - start))")
  "${openez[@]}" remove "$scratch/wt" -y >/dev/null 2>&1 || true
  git worktree remove --force "$scratch/wt"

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
  "openez": { "indexMs": $(median "${oz_index[@]}"), "firstAnswerMs": $(median "${oz_answer[@]}"), "firstQueryMs": $(median "${oz_first[@]}"), "updateOneFileMs": $(median "${oz_update[@]}"), "editLoopMs": $(median "${oz_edit[@]}"), "seedMs": $(median "${oz_seed[@]}"), "sizeMb": $(size .openez) },
  "codegraph": $cg_json
}
JSON
