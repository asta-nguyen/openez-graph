# @openez-graph/cli

> Local-first code intelligence engine — index, query, and graph your codebase with zero config.

[![npm version](https://img.shields.io/npm/v/@openez-graph/cli.svg)](https://www.npmjs.com/package/@openez-graph/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OpenEZ Graph indexes your codebase into a local SQLite database, builds a code graph (symbols, files, chunks, edges), and exposes it through MCP tools for AI coding agents like Claude Code, Codex, OpenCode, Windsurf, and Devin.

**Zero config. No Docker. No Postgres. No Redis. Just install and go.**

> **v1.0: Bun-powered, Rust-native parsing.** The CLI now runs exclusively on [Bun](https://bun.sh) 1.1+ with native `bun:sqlite` (no `better-sqlite3` compilation step). TS/JS parsing uses [oxc-parser](https://oxc.rs) (Rust-based, ~13x faster than Babel) instead of `ts-morph`. Python/Go/Rust/Ruby/C++/C#/Java use a bundled Rust extension where available (see [Native acceleration](#native-acceleration)), else tree-sitter (WASM); on parse failure Python/Go/Rust/Ruby fall back to regex while C++/C#/Java degrade to generic text chunks. Requires Bun 1.1+.

## Features

- **Bun-powered** — native `bun:sqlite` driver, no native compilation, near-instant startup
- **Rust-native parsing** — [oxc-parser](https://oxc.rs) for TS/JS (~13x faster than Babel); bundled Rust extension for file scanning and Python/Go/Rust/Ruby/C++/C#/Java parsing on linux-x64, darwin-arm64, and win32-x64, with WASM tree-sitter fallback elsewhere (regex for Python/Go/Rust/Ruby, generic text chunks for C++/C#/Java)
- **Zero-config** — auto-registers workspace, auto-indexes; opt-in auto-sync via `OPENEZ_MCP_WATCH=1`
- **SQLite-first** — all data stored locally in `.openez/` per workspace, no Postgres/Redis
- **FTS5 full-text search** — SQLite FTS5 with BM25 ranking and porter tokenizer
- **Vector search** — optional OpenAI/Ollama/local embeddings with cosine similarity
- **MCP-first** — exposes `code_query`, `code_outline`, `code_context`, `graph_neighbors`, `memory_recall`, `memory_write`, `index_workspace`, `list_workspaces` tools
- **Multi-workspace** — register and query across multiple codebases
- **Code graph** — symbols, files, chunks, and edges (calls, imports, contains)
- **Web dashboard** — built-in graph explorer and workspace management UI
- **Auto-sync** — file watcher re-indexes on changes (2s debounce)

## Install

```bash
npm install -g @openez-graph/cli
openez setup claude    # or: codex, opencode, windsurf, devin, gemini, antigravity, cursor, kiro, copilot
```

Or run without installing:

```bash
npx @openez-graph/cli setup claude    # or: codex, opencode, windsurf, devin, gemini, antigravity, cursor, kiro, copilot
```

Restart your agent. Done.

## Quick start

```bash
# 1. Install
npm install -g @openez-graph/cli

# 2. Wire up your agent
openez setup claude       # Claude Code
openez setup codex        # Codex
openez setup opencode     # OpenCode
openez setup windsurf     # Windsurf / Devin Desktop
openez setup devin        # Devin CLI
openez setup gemini       # Gemini CLI
openez setup antigravity  # Antigravity CLI (agy)
openez setup cursor       # Grok Build CLI (grok), formerly Cursor
openez setup kiro         # Kiro CLI (kiro-cli)
openez setup copilot      # GitHub Copilot CLI (copilot)

# 3. Restart your agent — it will auto-index (auto-sync opt-in via OPENEZ_MCP_WATCH=1)
```

Every `setup` writes the OpenEZ instructions block into the project's `AGENTS.md`, `CLAUDE.md` (Claude Code) or `GEMINI.md` (Gemini CLI). `openez setup claude` also adds two hooks to the project's `.claude/settings.local.json`: a UserPromptSubmit hook that adds one short line before each prompt in an indexed project (slash commands and replies under four words get nothing), and a PreToolUse hook that, once per session before the agent greps or runs `grep`/`rg`, reminds it to try `code_query` first. Neither blocks anything. It adds allow rules for the read-only OpenEZ tools and for `openez query`/`openez callers` to `~/.claude/settings.json` (or `$CLAUDE_CONFIG_DIR/settings.json`) so they run without a permission prompt; `memory_write`, `index_workspace` and `remove_workspace` still ask. The server marks `code_query` to load upfront, so Claude Code's tool search does not hide it. `openez setup codex` and `openez setup devin` add a SessionStart hook (user-level `~/.codex/hooks.json`, or `$CODEX_HOME/hooks.json` when set, and `~/.config/devin/config.json`) that adds the same reminder when a session starts in an indexed project, because their PreToolUse hooks cannot add context without blocking; Codex runs it only after you trust it with `/hooks`. `openez setup gemini` adds the same SessionStart reminder to `~/.gemini/settings.json`, and `openez setup copilot` adds it as the Copilot CLI user hook file `~/.copilot/hooks/openez.json`. OpenCode, Windsurf, Antigravity CLI, Grok Build CLI and Kiro CLI rely on the instructions block.

## Commands

```bash
openez init [path]              # register + index a workspace
openez index [path]             # incremental index
openez embed [path]             # create configured provider vectors
openez reindex [path]           # full rebuild (removes vectors; run embed after)
openez watch [path]             # watch + auto-reindex on changes
openez serve --mcp              # start MCP server (auto-index; auto-sync opt-in via OPENEZ_MCP_WATCH=1)
openez serve --web              # start web dashboard (default port 17881)
openez serve --web --port 8080  # start web dashboard on custom port
openez status [path]            # show workspace status
openez query "<question>"   # code_query from the shell: snippets with line numbers, symbol card (--json)
openez callers <symbol>     # callers of a symbol with call-site lines (--json, --limit)
openez diff [ref]               # review git diff with affected AST symbols & callers (--staged, --json)
openez list                     # list registered workspaces
openez setup claude             # wire up Claude Code
openez setup codex              # wire up Codex
openez setup opencode           # wire up OpenCode
openez setup windsurf           # wire up Windsurf / Devin Desktop
openez setup devin              # wire up Devin CLI
openez setup gemini             # wire up Gemini CLI
openez setup antigravity        # wire up Antigravity CLI (agy)
openez setup cursor             # wire up Grok Build CLI (grok), formerly Cursor
openez setup kiro               # wire up Kiro CLI (kiro-cli)
openez setup copilot            # wire up GitHub Copilot CLI
openez config get [key]         # show embedding config (all if no key)
openez config set <key> <value> # set embedding config value
openez config list              # list all DB-stored config overrides
```

### Diff scopes

```bash
openez diff          # tracked staged + unstaged changes
git diff HEAD        # equivalent Git default: tracked staged + unstaged changes
openez diff --staged # staged changes only
openez diff HEAD~1   # diff against the supplied Git ref
```

For the `diff_context` MCP tool, `path`/`paths` select registered workspace
roots, not changed files. Untracked files are not included in this Git-diff
phase. When a blob parser is provided, `diff_context` also returns
`oldSymbols` and `deletedSymbols` for modified and deleted files. Old source
is loaded with `git show <rev>:<path>` and parsed in memory — historical blobs
are never written to the workspace DB. Caller/callee edges for historical
symbols use the current graph only (a historical graph is not reconstructed).

Valid config keys: `embedding.provider`, `embedding.openai_api_key`, `embedding.openai_base_url`, `embedding.openai_model`, `embedding.ollama_base_url`, `embedding.ollama_model`, `embedding.local_model`. API keys are encrypted at rest with AES-256-GCM.

## MCP Tools

| Tool              | Description                                                                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code_query`      | Primary tool: hybrid FTS/vector search + exact symbol-name matching + graph expansion; symbol queries add a card with definition, callers (call-site lines) and callees |
| `code_outline`    | Inspect file AST structure, functions, classes, and exported symbols with line numbers (~50 tokens)                                                                     |
| `list_workspaces` | List all registered workspaces                                                                                                                                          |
| `code_context`    | Get budgeted symbol context with callers, callees, and related files (limit: 50/workspace, max 200)                                                                     |
| `diff_context`    | Analyze git diff changes and retrieve affected AST symbols & caller/callee dependencies                                                                                 |
| `graph_neighbors` | Traverse graph edges from a node or label                                                                                                                               |
| `memory_recall`   | Recall active memory entries and technical decisions                                                                                                                    |
| `memory_write`    | Write a memory entry (notes, decisions, patterns)                                                                                                                       |
| `index_workspace` | Trigger indexing for a workspace                                                                                                                                        |

`memory_query` is accepted as a deprecated compatibility alias for `code_query`, but is not advertised to new clients.

The server sends MCP server instructions telling agents to call `code_query` first and to fall back to their normal tools when a project is not indexed. `remove_workspace` is hidden from agents and refused unless the server runs with `OPENEZ_MCP_ADMIN_TOOLS=1`; use `openez remove` instead.

## How it works

1. **`openez setup <agent>`** writes MCP server config to the file each agent reads at user scope (`~/.claude.json` for Claude Code, `~/.codex/config.toml` for Codex, `~/.config/opencode/opencode.json` for OpenCode, `~/.config/devin/mcp_config.json` for Devin CLI, `~/.codeium/windsurf/mcp_config.json` for Windsurf, `~/.gemini/settings.json` for Gemini CLI, `~/.gemini/config/mcp_config.json` for Antigravity CLI, `~/.cursor/mcp.json` for Grok Build CLI (formerly Cursor), `~/.kiro/settings/mcp.json` for Kiro CLI, `~/.copilot/mcp-config.json` for GitHub Copilot CLI) and installs agent instructions (`AGENTS.md`, `CLAUDE.md` or `GEMINI.md`) in the project root. These instruction files tell the agent to prefer OpenEZ MCP tools over grep/ripgrep. They are safe to commit or gitignore — `openez setup` will update them idempotently if already present.
2. When Claude Code starts, it launches the MCP server via `openez serve --mcp`
3. The MCP server auto-registers the current project as a workspace
4. It auto-indexes if the workspace has no documents yet
5. Live file watching is opt-in via `OPENEZ_MCP_WATCH=1` (2s debounce); without it, read tools run throttled incremental catch-up before querying
6. All data is stored in `<project>/.openez/index.sqlite` — local, portable, gitignored

## Supported languages

| Language                                                        | Parser                       | Indexing depth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript / JavaScript                                         | [oxc-parser](https://oxc.rs) | Richest — symbol extraction, imports, calls (~13x faster than Babel). Call edges resolve through static ESM imports and CommonJS `require`/`exports` bindings to unique workspace exports; TypeScript additionally resolves `tsconfig` `baseUrl`/`paths` aliases, `.js`→`.ts` substitution, and honors `import type`/`export type` (no call edges). Dynamic imports and external packages produce no call edges                                                                                                                                                                                                                                                                                                                                                   |
| Python                                                          | native or tree-sitter (WASM) | Symbol extraction, decorators, imports, calls. Call edges resolve through static bindings only — relative imports and `src/` layouts, aliases and re-exports, enclosing-scope then module-scope lookup, `self`/`cls`/`Class` receivers, and function-local shadowing; unresolved, ambiguous, or external calls produce no edges; no Python symbol/call cap                                                                                                                                                                                                                                                                                                                                                                                                        |
| Go                                                              | native or tree-sitter (WASM) | Symbol extraction (functions, methods, types, consts, vars incl. grouped declarations), receiver-qualified methods, package-aware calls resolved through `go.mod` modules and declared package names (unique in-workspace targets only; function-granular shadowing; `vendor/` files text-indexed but excluded from the graph; no Go symbol/call cap)                                                                                                                                                                                                                                                                                                                                                                                                             |
| Rust                                                            | native or tree-sitter (WASM) | Symbol extraction, impl blocks, calls. Call edges resolve through Cargo crate roots and module paths — `crate`/`self`/`super` paths, `use` bindings (groups, `self`, `as`, `pub use` re-exports), and the crate's own library name bind to unique in-crate symbols; `Type::f`, `Self::f`, and `self.m()` resolve for statically known types. External crates, glob imports, unknown receivers, shadowed locals, and ambiguous or unresolved paths produce no edge; no Rust symbol/call cap                                                                                                                                                                                                                                                                        |
| Ruby                                                            | native or tree-sitter (WASM) | Symbol extraction (classes, modules, instance + singleton methods, `class << self`, lambda/proc assignments), scope-aware call edges — `self.foo` and constant receivers (`Invoice.build`, `Billing::Invoice.build`) bind to a unique method of the caller's own or lexically-enclosing class/module (reopened classes included), bare calls bind to the caller's class/module then unique top-level methods; ordinary receivers (`other.tax`, `@client.get`, `user&.name`) and dynamic calls (`send`, `eval`, …) produce no edge; inherited/mixin dispatch is not resolved; `require_relative` resolves literal `.rb` paths only; no Ruby symbol/call cap                                                                                                        |
| C / C++ headers (`.cpp/.cc/.cxx/.c++/.hpp/.hh/.hxx/.h++/.h/.C`) | native or tree-sitter (WASM) | Symbol extraction (namespaces, classes, structs, unions, enums, aliases, functions, methods, constructors/destructors, templates, out-of-line `A::f` definitions, prototypes). Call edges are translation-unit aware: quoted `#include` paths resolve importer-dir → workspace-root → unique suffix (never outside the workspace, cycles safe), declarations and definitions pair by qualified name, and only unique visible targets edge — receiver-variable types, inheritance, overload choice, template specialization, macros, and using-directives are not resolved; angle/system includes produce no edges; a `.h` file with a syntax error gets generic chunks and no graph records; lowercase `.c` is not indexed; no C++ symbol/call cap                |
| C# (`.cs` / `.csx`)                                             | native or tree-sitter (WASM) | Symbol extraction (namespaces, classes, structs, interfaces, records, enums, delegates, fields, properties, methods, constructors, destructors, nested types, partial types merged per project root via nearest `*.csproj`), usings (ordinary/alias/global/static). Call edges resolve through the C# lookup order — enclosing member types, enclosing namespaces innermost→global, then usings + the project root's global usings — to unique targets only: same-type/`this` calls, type-qualified calls, and uniquely bound using-static calls; overloads, variable receivers, inherited members, external names, and cross-root duplicates produce no edge; no C# symbol/call cap. No regex fallback — a missing grammar yields searchable text chunks         |
| Java                                                            | native or tree-sitter (WASM) | Symbol extraction (package, classes, interfaces, enums, records, fields, methods, constructors — nested types as `Outer::Inner::m`). Call edges resolve through a package/type/member index only: bare and `this` calls bind to a unique method of the innermost enclosing type, `Type.m()` resolves through enclosing member types, the file's own types, explicit single-type imports, then same-package types, dotted receivers must equal the package-qualified type name, and bare calls may bind a single static import. Variable receivers, overloads, inherited members, wildcards, external imports, and anonymous-class unqualified calls produce no edge; no Java symbol/call cap. No regex fallback — a missing grammar yields searchable text chunks |
| CoffeeScript / Slim / CSS / SCSS / SASS / LESS / Haml           | Fallback parser              | Scanned and chunked (no symbol extraction)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| YAML / JSON / TOML                                              | Structure-aware              | Structure-aware chunking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Markdown                                                        | Section-oriented             | Section-oriented chunking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Native acceleration

The CLI bundles a small Rust extension (N-API) that accelerates file scanning
and Python/Go/Rust/Ruby/C++/C#/Java parsing. It ships prebuilt binaries for **linux-x64 (glibc),
darwin-arm64, and win32-x64 (MSVC)**.

On every other platform — macOS x64, Linux arm64, musl-based Linux (e.g.
Alpine), Windows arm64 — the CLI automatically uses the fallback path: fast-glob
scanning plus WASM tree-sitter parsing — on failure, Python/Go/Rust/Ruby fall
back to regex while C++/C#/Java degrade to generic text chunks. Everything
works the same, just slower.

Set `OPENEZ_NATIVE=0` to force the fallback path even when a native binary is
present (useful for debugging or comparing output).

Native and fallback extraction are not guaranteed to produce byte-identical
output. The known differences are pinned by the native/WASM parity test suite
and tracked in [issue #39](https://github.com/asta-nguyen/openez-graph/issues/39).

## Retrieval quality

| Corpus                 | Suite       | OpenEZ      | Graphify    |
| ---------------------- | ----------- | ----------- | ----------- |
| Rust + TS desktop app  | concept     | .40 / .37   | .53 / .27   |
|                        | identifiers | 1.00 / 1.00 | 1.00 / 1.00 |
|                        | relations   | 1.00 / .94  | .50 / .16   |
| Python FastAPI service | concept     | .91 / .71   | .45 / .31   |
|                        | identifiers | 1.00 / 1.00 | .80 / .80   |
|                        | relations   | .75 / .75   | .50 / .28   |
| TS Next.js frontend    | concept     | .89 / .69   | .78 / .37   |
|                        | identifiers | 1.00 / 1.00 | .89 / .89   |
|                        | relations   | .75 / .75   | .75 / .25   |

Recall@5 / MRR, measured 2026-11-06 with no embeddings against Graphify 0.9.103 `--code-only`
(no LLM calls). The Python and Next.js numbers are optimistic: OpenEZ's ranking was improved using
those questions. The desktop app's concept suite is the fairest row, because it was written first
and never tuned against; both tools miss most questions phrased differently from the code. Suites
are small (4 to 15 questions), and warm query latency is comparable.

FTS-only remains the default. Embedding comparison is opt-in and is not claimed by this benchmark.

```bash
# Enable Ollama embeddings (bge-m3 recommended for code search)
openez config set embedding.provider ollama
openez config set embedding.ollama_model bge-m3
openez embed .
pnpm benchmark:retrieval:embeddings

# Or use the public pinned local code model
openez config set embedding.provider local
openez config set embedding.local_model jina-code-static-256
openez embed .
```

See [BENCHMARK.md](https://github.com/asta-nguyen/openez-graph/blob/main/BENCHMARK.md) for full analysis.

## Web dashboard

```bash
openez serve --web
```

Opens a full web dashboard at `http://localhost:17881` with:

- Workspace overview (documents, chunks, nodes, edges)
- Graph explorer with force-directed layout
- Query interface for memory retrieval
- Indexing control and run history

## Requirements

- [Bun](https://bun.sh) 1.1+ (single-binary install: `curl -fsSL https://bun.sh/install | bash`)
- No external services needed

## Changelog

See [CHANGELOG.md](https://github.com/asta-nguyen/openez-graph/blob/main/CHANGELOG.md) for release history.

## License

MIT © [Asta Nguyen](https://github.com/asta-nguyen)
