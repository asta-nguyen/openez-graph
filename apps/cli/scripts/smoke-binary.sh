#!/usr/bin/env bash
# Smoke test for a standalone openez executable: index a small TypeScript and Python project,
# find callers, set up Claude Code, run a hook script and answer an MCP request, all in a
# temporary HOME. On Linux and macOS, PATH is cut down to /usr/bin:/bin so Bun or Node
# installed elsewhere cannot be used by accident.
#   apps/cli/scripts/smoke-binary.sh <path-to-executable>
set -euo pipefail

binary=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
work=$(mktemp -d)
# On Windows a just-stopped server can still hold files for a moment; leftovers are harmless.
trap 'rm -rf "$work" 2>/dev/null || true' EXIT
project="$work/project"
home="$work/home"
mkdir -p "$project/src" "$project/pkg" "$home"

cat >"$project/src/math.ts" <<'TS'
export function addOne(value: number): number {
  return value + 1;
}
TS
cat >"$project/src/app.ts" <<'TS'
import { addOne } from "./math";

export function run(): number {
  return addOne(41);
}
TS
cat >"$project/pkg/__init__.py" <<'PY'
PY
cat >"$project/pkg/helpers.py" <<'PY'
def scale(value):
    return value * 2
PY
cat >"$project/pkg/main.py" <<'PY'
from pkg.helpers import scale


def main():
    return scale(21)
PY

case "$(uname -s)" in
  MINGW* | MSYS* | CYGWIN*) run_path="$PATH" ;;
  *) run_path="/usr/bin:/bin" ;;
esac
oz() {
  env HOME="$home" USERPROFILE="$home" PATH="$run_path" EMBEDDING_PROVIDER=none \
    AI_MEMORY_REGISTRY_DB_PATH="$home/registry.sqlite" "$binary" "$@"
}
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

echo "version: $(oz --version)"

cd "$project"
oz init . >"$work/init.log" 2>&1 || {
  cat "$work/init.log"
  fail "openez init"
}

# The Python files go through the embedded native addon, which logs its batch.
grep -q "native-batch" "$work/init.log" || fail "native addon not used: $(cat "$work/init.log")"

ts_callers=$(oz callers addOne -p . 2>/dev/null)
echo "$ts_callers" | grep -q "1 caller" || fail "TypeScript callers: $ts_callers"
echo "$ts_callers" | grep -q "app.ts:4 run" || fail "TypeScript call site: $ts_callers"

py_callers=$(oz callers scale -p . 2>/dev/null)
echo "$py_callers" | grep -q "1 caller" || fail "Python callers: $py_callers"

oz setup claude . >"$work/setup.log" 2>&1 || {
  cat "$work/setup.log"
  fail "openez setup claude"
}
grep -q "serve" "$home/.claude.json" || fail "no MCP server in .claude.json"

hook=$(ls "$home"/.openez/hooks/claude-prompt-reminder.mjs)
# The agent sends the working directory as a native path; Git Bash on Windows would send
# /tmp/..., which a Windows program cannot resolve.
hook_cwd=$project
if command -v cygpath >/dev/null 2>&1; then hook_cwd=$(cygpath -m "$project"); fi
hook_out=$(printf '{"session_id":"s","cwd":"%s","hook_event_name":"UserPromptSubmit","prompt":"where is the scale helper defined in this project?"}' "$hook_cwd" |
  oz "$hook")
echo "$hook_out" | grep -q "OpenEZ" || fail "hook printed: $hook_out"

mcp_out=$(printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}' |
  oz serve --mcp 2>/dev/null | head -n 1)
echo "$mcp_out" | grep -q '"serverInfo"' || fail "MCP initialize: $mcp_out"

# The web dashboard is served from files embedded in the executable.
port=$((20000 + RANDOM % 20000))
oz serve --web --port "$port" >"$work/web.log" 2>&1 &
web_pid=$!
page=""
for _ in $(seq 1 30); do
  page=$(curl -fsS "http://127.0.0.1:$port/" 2>/dev/null) && break
  sleep 1
done
# Every /api request needs the per-run token that the server puts in the page.
token=$(echo "$page" | grep -o '<meta name="openez-token" content="[0-9a-f]*"' | sed 's/.*content="//; s/"$//' || true)
api=$(curl -fsS -H "X-Openez-Token: $token" "http://127.0.0.1:$port/api/workspaces" 2>/dev/null || true)
script=$(echo "$page" | grep -o '/assets/[^"]*\.js' | head -n 1 || true)
script_status=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:$port$script" || true)
kill "$web_pid" 2>/dev/null || true
wait "$web_pid" 2>/dev/null || true
echo "$page" | grep -q '<div id="root">' || fail "web page: $page $(cat "$work/web.log")"
[ -n "$script" ] && [ "$script_status" = 200 ] || fail "web script $script: $script_status"
[ -n "$token" ] || fail "web page has no openez-token meta tag"
echo "$api" | grep -q '"ok":true' || fail "web API: $api"

echo "OK: init, callers (TypeScript and Python), setup claude, hook, MCP and web dashboard all work"
