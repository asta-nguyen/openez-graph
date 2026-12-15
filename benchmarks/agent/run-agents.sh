#!/usr/bin/env bash
# Suite B: the same questions answered by Claude Code with no code tool, with the
# OpenEZ MCP server, and with the CodeGraph MCP server. Uses your own Claude
# Code login and spends tokens: about 10 questions x 3 setups x RUNS runs.
#
#   benchmarks/agent/run-agents.sh <reposDir> [outDir]
#
# <reposDir> holds clean checkouts named as in benchmarks/repos.json
# (excalidraw, fastapi), each already indexed by both tools:
#   openez init <repo>   and   codegraph init <repo>
# Needs: claude, jq, bun, codegraph on PATH.
# Env: RUNS (default 1), MODEL (passed to --model when set), MAX_TURNS (30).
set -euo pipefail
repos=$(cd "$1" && pwd)
out=${2:-benchmarks/agent/results}
here=$(cd "$(dirname "$0")/../.." && pwd)
runs=${RUNS:-1}
max_turns=${MAX_TURNS:-30}
mkdir -p "$out"
export CODEGRAPH_TELEMETRY=0 EMBEDDING_PROVIDER=none

configs="$out/configs"
mkdir -p "$configs"
echo '{"mcpServers":{}}' >"$configs/none.json"
jq -n --arg cli "$here/apps/cli/src/cli.ts" \
  '{mcpServers:{openez:{command:"bun",args:[$cli,"serve","--mcp"]}}}' >"$configs/openez.json"
jq -n '{mcpServers:{codegraph:{command:"codegraph",args:["serve","--mcp"]}}}' >"$configs/codegraph.json"

model_args=()
[[ -n "${MODEL:-}" ]] && model_args=(--model "$MODEL")

count=$(jq length "$here/benchmarks/agent/questions.json")
for run in $(seq "$runs"); do
  for index in $(seq 0 $((count - 1))); do
    question=$(jq -c ".[$index]" "$here/benchmarks/agent/questions.json")
    id=$(jq -r .id <<<"$question")
    repo=$(jq -r .repo <<<"$question")
    prompt=$(jq -r .prompt <<<"$question")
    for setup in none openez codegraph; do
      file="$out/$id.$setup.$run.json"
      [[ -s "$file" ]] && continue
      echo "run $run: $id with $setup" >&2
      (cd "$repos/$repo" && claude -p "$prompt" \
        --output-format json \
        --max-turns "$max_turns" \
        --mcp-config "$configs/$setup.json" --strict-mcp-config \
        --allowedTools "Read" "Grep" "Glob" "Bash(git grep *)" "mcp__openez" "mcp__codegraph" \
        "${model_args[@]}") >"$file" || echo "  failed: $id $setup" >&2
    done
  done
done

bun "$here/benchmarks/agent/score-agents.ts" "$out"
