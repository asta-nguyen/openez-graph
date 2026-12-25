#!/bin/sh
# Builds bin/openez. Needs Blood 0.0.22 (set BLOOD to its path if it is not on PATH), a C compiler,
# git, the SQLite library, and the repo's `pnpm install` (the token vocabulary comes from
# gpt-tokenizer and most grammars from their npm packages).
set -eu
cd "$(dirname "$0")"
blood=${BLOOD:-blood}
vocab=../packages/core/node_modules/gpt-tokenizer/data/cl100k_base.tiktoken

mkdir -p bin
if [ ! -f openez/vocab.blood ] || [ "$vocab" -nt openez/vocab.blood ] || [ vocabgen/main.blood -nt openez/vocab.blood ]; then
  (cd vocabgen && "$blood" build . --release -o ../bin/vocabgen)
  bin/vocabgen "$vocab" openez/vocab.blood
fi
[ -f openez/vendor/lib/libgrammars.a ] || ./grammars.sh
"$blood" build openez --release -o bin/openez
