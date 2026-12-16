# Vendored grammars

Grammars whose npm package ships no usable WASM build are compiled here and committed.

| File                     | Source                                                                                                                                                 | Rebuild                          |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------- |
| `tree-sitter-swift.wasm` | [alex-pinkus/tree-sitter-swift](https://github.com/alex-pinkus/tree-sitter-swift) tag `0.7.4-with-generated-files`, built with tree-sitter CLI 0.26.13 | `scripts/build-swift-grammar.sh` |
