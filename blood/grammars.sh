#!/bin/sh
# Builds openez/vendor/lib/libgrammars.a: the C tree-sitter library and one grammar per language.
# Most grammars come from the repo's `pnpm install`; the rest are fetched at the revisions that
# packages/indexer/scripts/build-grammars.sh and packages/native use.
set -eu
cd "$(dirname "$0")"
modules=../packages/indexer/node_modules
work=openez/vendor/src
out=openez/vendor/lib
mkdir -p "$work" "$out"

fetch() {
  [ -d "$work/$1/.git" ] && return
  git init --quiet "$work/$1"
  git -C "$work/$1" fetch --quiet --depth 1 "$2" "$3"
  git -C "$work/$1" checkout --quiet FETCH_HEAD
}
fetch core https://github.com/tree-sitter/tree-sitter.git refs/tags/v0.25.10
fetch swift https://github.com/alex-pinkus/tree-sitter-swift.git refs/tags/0.7.4-with-generated-files
fetch dart https://github.com/UserNobody14/tree-sitter-dart.git 0038280b774b65c1b89ba7fec50624d8baed9fe1
fetch rust https://github.com/tree-sitter/tree-sitter-rust.git refs/tags/v0.24.2
fetch javascript https://github.com/tree-sitter/tree-sitter-javascript.git refs/tags/v0.25.0
fetch typescript https://github.com/tree-sitter/tree-sitter-typescript.git refs/tags/v0.23.2

compile() {
  for file in parser scanner; do
    if [ -f "$2/$file.c" ]; then "${CC:-cc}" -O2 -fPIC -w -I "$2" -c "$2/$file.c" -o "$out/$1-$file.o"; fi
  done
}
"${CC:-cc}" -O2 -fPIC -w -I "$work/core/lib/include" -I "$work/core/lib/src" -c "$work/core/lib/src/lib.c" -o "$out/core.o"
for name in c cpp c-sharp go java python ruby; do compile "$name" "$modules/tree-sitter-$name/src" & done
for name in kotlin zig; do compile "$name" "$modules/@tree-sitter-grammars/tree-sitter-$name/src" & done
compile php "$modules/tree-sitter-php/php/src" &
compile swift "$work/swift/src" &
compile dart "$work/dart/src" &
compile rust "$work/rust/src" &
compile javascript "$work/javascript/src" &
for name in tsx typescript; do compile "$name" "$work/typescript/$name/src" & done
wait
rm -f "$out/libgrammars.a"
ar rcs "$out/libgrammars.a" "$out"/*.o
rm "$out"/*.o
