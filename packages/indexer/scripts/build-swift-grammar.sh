#!/usr/bin/env bash
# Rebuilds grammars/tree-sitter-swift.wasm. The npm package tree-sitter-swift ships no WASM
# build (and its newest npm release, 0.7.1, has a scanner that misparses every file after the
# first), so the grammar is compiled from the upstream tag with the tree-sitter CLI, which
# downloads wasi-sdk on first use.
set -euo pipefail

SWIFT_TAG="0.7.4-with-generated-files"
CLI_VERSION="0.26.13"
here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet --depth 1 --branch "$SWIFT_TAG" \
  https://github.com/alex-pinkus/tree-sitter-swift.git "$work/swift"
# The scanner reports an out-of-memory allocation with fprintf(stderr)/exit, which WASM
# grammars cannot link. Return NULL instead, as the tree-sitter runtime allows.
python3 - "$work/swift/src/scanner.c" <<'PY'
import sys
path = sys.argv[1]
source = open(path).read()
old = '''        fprintf(stderr, "tree-sitter-swift: out of memory allocating scanner state\\n");
        exit(1);'''
if old not in source:
    sys.exit("scanner.c changed upstream: update the patch in build-swift-grammar.sh")
open(path, "w").write(source.replace(old, "        return NULL;"))
PY
npm install --no-save --prefix "$work/cli" "tree-sitter-cli@${CLI_VERSION}" >/dev/null
cd "$work/swift"
"$work/cli/node_modules/.bin/tree-sitter" build --wasm -o "$here/grammars/tree-sitter-swift.wasm" .
echo "Wrote $here/grammars/tree-sitter-swift.wasm"
