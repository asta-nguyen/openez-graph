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
# Env: RUNS (default 1), MODEL (passed to --model when set), MAX_TURNS (30),
#      SETUPS (default "none openez codegraph"). The setup openez-search is OpenEZ plus the
#      opt-in search context hook (openez setup claude --search-context); compare it with openez:
#        SETUPS="openez openez-search" benchmarks/agent/run-agents.sh <reposDir>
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
cp "$configs/openez.json" "$configs/openez-search.json"
# The hooks `openez setup claude --search-context` writes, pointed at this checkout.
hook="\"bun\" \"$here/apps/cli/src/cli.ts\" hook search-context --agent claude"
jq -n --arg hook "$hook" '{hooks:{PreToolUse:[
  {matcher:"Grep",hooks:[{type:"command",command:$hook,timeout:5}]},
  {matcher:"Bash",hooks:[
    {type:"command",command:$hook,timeout:5,if:"Bash(grep *)"},
    {type:"command",command:$hook,timeout:5,if:"Bash(rg *)"},
    {type:"command",command:$hook,timeout:5,if:"Bash(git grep *)"}]}]}}' >"$configs/openez-search.settings.json"
echo '{}' >"$configs/empty.settings.json"
setups=${SETUPS:-none openez codegraph}

model_args=()
[[ -n "${MODEL:-}" ]] && model_args=(--model "$MODEL")

count=$(jq length "$here/benchmarks/agent/questions.json")
for run in $(seq "$runs"); do
  for index in $(seq 0 $((count - 1))); do
    question=$(jq -c ".[$index]" "$here/benchmarks/agent/questions.json")
    id=$(jq -r .id <<<"$question")
    repo=$(jq -r .repo <<<"$question")
    prompt=$(jq -r .prompt <<<"$question")
    for setup in $setups; do
      settings="$configs/empty.settings.json"
      [[ -f "$configs/$setup.settings.json" ]] && settings="$configs/$setup.settings.json"
      file="$out/$id.$setup.$run.json"
      [[ -s "$file" ]] && continue
      echo "run $run: $id with $setup" >&2
      (cd "$repos/$repo" && claude -p "$prompt" \
        --output-format json \
        --max-turns "$max_turns" \
        --mcp-config "$configs/$setup.json" --strict-mcp-config \
        --settings "$settings" \
        --allowedTools "Read" "Grep" "Glob" "Bash(git grep *)" "mcp__openez" "mcp__codegraph" \
        "${model_args[@]}") >"$file" || echo "  failed: $id $setup" >&2
    done
  done
done

bun "$here/benchmarks/agent/score-agents.ts" "$out"
