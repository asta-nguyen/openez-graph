#!/usr/bin/env bash
# Rebuilds the vendored grammars in grammars/ (see grammars/README.md): grammars whose npm
# package has no WASM build that loads in web-tree-sitter 0.26. Each is compiled from a
# pinned upstream revision with the tree-sitter CLI, which downloads wasi-sdk on first use.
#
#   scripts/build-grammars.sh            # all
#   scripts/build-grammars.sh swift      # one
set -euo pipefail

CLI_VERSION="0.26.13"
here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

npm install --no-save --prefix "$work/cli" "tree-sitter-cli@${CLI_VERSION}" >/dev/null
tree_sitter="$work/cli/node_modules/.bin/tree-sitter"

# fetch <dir> <repository> <revision>
fetch() {
  git init --quiet "$1"
  git -C "$1" fetch --quiet --depth 1 "$2" "$3"
  git -C "$1" checkout --quiet FETCH_HEAD
}

build_swift() {
  # npm tree-sitter-swift 0.7.1 has no WASM, and its scanner misparses every file after the
  # first; the upstream 0.7.4 tag is fixed.
  fetch "$work/swift" https://github.com/alex-pinkus/tree-sitter-swift.git \
    refs/tags/0.7.4-with-generated-files
  # The scanner reports an out-of-memory allocation with fprintf(stderr)/exit, which WASM
  # grammars cannot link. Return NULL instead, as the tree-sitter runtime allows.
  python3 - "$work/swift/src/scanner.c" <<'PY'
import sys
path = sys.argv[1]
source = open(path).read()
old = '''        fprintf(stderr, "tree-sitter-swift: out of memory allocating scanner state\\n");
        exit(1);'''
if old not in source:
    sys.exit("scanner.c changed upstream: update the patch in build-grammars.sh")
open(path, "w").write(source.replace(old, "        return NULL;"))
PY
  (cd "$work/swift" && "$tree_sitter" build --wasm -o "$here/grammars/tree-sitter-swift.wasm" .)
}

build_dart() {
  # npm tree-sitter-dart 1.0.0 ships a WASM built for an older runtime that web-tree-sitter
  # 0.26 cannot load. Upstream has no tags, so the revision is pinned.
  fetch "$work/dart" https://github.com/UserNobody14/tree-sitter-dart.git \
    0038280b774b65c1b89ba7fec50624d8baed9fe1
  (cd "$work/dart" && "$tree_sitter" build --wasm -o "$here/grammars/tree-sitter-dart.wasm" .)
}

for grammar in "${@:-swift dart}"; do
  for name in $grammar; do
    "build_${name}"
    echo "Wrote $here/grammars/tree-sitter-${name}.wasm"
  done
done
