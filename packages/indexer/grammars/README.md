# Vendored grammars

Grammars whose npm package has no WASM build that loads in web-tree-sitter 0.26 are compiled
here and committed. `scripts/build-grammars.sh` rebuilds them; it is the only place their
upstream revisions are pinned.

| File                     | Source                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `tree-sitter-swift.wasm` | [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift) tag `0.7.4-with-generated-files` |
| `tree-sitter-dart.wasm`  | [UserNobody14/tree-sitter-dart](https://github.com/UserNobody14/tree-sitter-dart) commit `0038280`                 |

Both are built with tree-sitter CLI 0.26.13. The CLI copies them to `dist/grammars` and the
standalone executable embeds them.
