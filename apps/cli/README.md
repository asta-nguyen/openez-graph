# @openez-graph/cli

> Local-first code intelligence engine — index, query, and graph your codebase with zero config.

[![npm version](https://img.shields.io/npm/v/@openez-graph/cli.svg)](https://www.npmjs.com/package/@openez-graph/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

OpenEZ Graph indexes your codebase into a local SQLite database, builds a code graph (symbols, files, chunks, edges), and exposes it through MCP tools for terminal coding agents like Claude Code, Codex, OpenCode, Gemini CLI and Devin CLI.

**Zero config. No Docker. No Postgres. No Redis. Just install and go.**

This package installs one self-contained `openez` executable for your platform through an optional per-platform package (`@openez-graph/cli-linux-x64`, `-linux-arm64`, `-darwin-arm64`, `-darwin-x64`, `-win32-x64`). It needs only Node 18+ to start; Bun is used only as a fallback on other platforms.

## Features

- **Self-contained executable**: SQLite, the Rust parsing extension and the web dashboard are built in
- **Rust-native parsing**: [oxc-parser](https://oxc.rs) for TS/JS (~13x faster than Babel), a Rust extension for file scanning and Python/Go/Rust/Ruby/C++/C#/Java, tree-sitter (WASM) for Zig, PHP, C, Kotlin, Swift and Dart
- **Little setup**: inside a Git repository, `openez setup <agent>` registers the project and the MCP server indexes it (not in your home directory or the filesystem root); opt-in auto-sync via `OPENEZ_MCP_WATCH=1`
- **SQLite-first**: all data stored locally in `.openez/` per workspace, no Postgres/Redis
- **FTS5 full-text search**: SQLite FTS5 with BM25 ranking and porter tokenizer
- **Vector search**: optional OpenAI/Ollama/local embeddings with cosine similarity
- **MCP-first**: `code_query` first, plus `code_outline`, `code_context`, `code_routes`, `diff_context`, `graph_neighbors`, `memory_recall`, `memory_write`, `index_workspace`, `list_workspaces`
- **Multi-workspace**: register many codebases; tools reach only the current one unless `mcp.cross_workspace` is on
- **Code graph**: symbols, files, chunks, and edges (calls, imports, contains)
- **Web dashboard**: built-in graph explorer and workspace management UI

## Install

```bash
npm install -g @openez-graph/cli
openez setup claude    # or: codex, opencode, gemini, devin, copilot, antigravity, cursor, kiro
```

Or run without installing:

```bash
npx @openez-graph/cli setup claude    # or: codex, opencode, gemini, devin, copilot, antigravity, cursor, kiro
```

Restart your agent. Done.

Without Node, install the same executable with a script. It checks the SHA-256 of the download
(and, for releases after v1.8.0, its build provenance when the GitHub CLI is signed in), and
configures no agent until you run `openez setup <agent>`:

```bash
curl -fsSL https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.sh | sh   # macOS, Linux
irm https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.ps1 | iex       # Windows PowerShell
scoop install https://github.com/asta-nguyen/openez-graph/releases/latest/download/openez.json
```

## Agent setup

Install openez once (above), then run `openez setup <agent>` from the project you want indexed. Setup
registers the MCP server at user level, so it works in every project, and writes the OpenEZ
instructions block into the project's instructions file. Restart the agent afterwards.

| Agent              | Command                      | MCP config it writes                                             | Instructions | Check                 |
| ------------------ | ---------------------------- | ---------------------------------------------------------------- | ------------ | --------------------- |
| Claude Code        | `openez setup claude .`      | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json` if set)      | `CLAUDE.md`  | `claude mcp list`     |
| Codex              | `openez setup codex .`       | `~/.codex/config.toml` (`$CODEX_HOME/config.toml` if set)        | `AGENTS.md`  | `codex mcp list`      |
| OpenCode           | `openez setup opencode .`    | `~/.config/opencode/opencode.json` (or `opencode.jsonc`)         | `AGENTS.md`  | `opencode mcp list`   |
| Gemini CLI         | `openez setup gemini .`      | `~/.gemini/settings.json`                                        | `GEMINI.md`  | `gemini mcp list`     |
| Devin CLI          | `openez setup devin .`       | `~/.config/devin/mcp_config.json` (`%APPDATA%\devin` on Windows) | `AGENTS.md`  | ask for the MCP tools |
| GitHub Copilot CLI | `openez setup copilot .`     | `~/.copilot/mcp-config.json` (`$COPILOT_HOME` if set)            | `AGENTS.md`  | `copilot mcp list`    |
| Antigravity CLI    | `openez setup antigravity .` | `~/.gemini/config/mcp_config.json`                               | `AGENTS.md`  | `agy mcp list`        |
| Grok Build CLI     | `openez setup cursor .`      | `~/.cursor/mcp.json`                                             | `AGENTS.md`  | `grok mcp list`       |
| Kiro CLI           | `openez setup kiro .`        | `~/.kiro/settings/mcp.json`                                      | `AGENTS.md`  | `kiro-cli mcp list`   |

In every agent, the check lists a server named `openez`. Then ask the agent something like "where
is the config loaded?" in an indexed project: it should call `code_query`. The first index is
created when the server first starts in a project; `openez status .` shows it.

Setup records the full path of the `openez` executable. If you move or reinstall openez somewhere
else, run setup again.

`openez setup <agent> --dry-run` shows every change setup would make, file by file, and writes
nothing; `--print-config` prints only the MCP server entry, for adding it by hand. `openez doctor`
checks the install, the current project's index and each agent's entry, hooks and instructions
block, and says what to run for anything wrong. `openez uninstall [agent...]` removes what setup
wrote (all agents when none is named) after showing the list; it keeps an `AGENTS.md` block that
another configured agent still uses, and like setup it changes nothing when a config file does not
parse. The program and the indexes stay: `openez remove <path>` deletes a project's index.

### What each setup adds besides the MCP server

- **Claude Code**: a UserPromptSubmit hook and a once-per-session PreToolUse reminder (before grep)
  in the project's `.claude/settings.local.json`, and allow rules for the read-only OpenEZ tools and
  `openez query`/`callers`/`callees`/`outline`/`context`/`impact`/`tests`/`path` in
  `~/.claude/settings.json`. `memory_write`, `index_workspace`
  and `remove_workspace` still ask for permission.
- **Codex**: a SessionStart reminder in `~/.codex/hooks.json`. Codex runs it only after you trust it:
  open Codex and run `/hooks`.
- **Devin CLI**: a SessionStart reminder in `~/.config/devin/config.json`.
- **Gemini CLI**: a SessionStart reminder in `~/.gemini/settings.json`.
- **GitHub Copilot CLI**: a SessionStart reminder in `~/.copilot/hooks/openez.json`.
- **OpenCode, Antigravity CLI, Grok Build CLI, Kiro CLI**: the instructions block only.

The instructions files are safe to commit or to ignore; setup updates its own block and leaves the
rest of the file alone.

### Manual configuration

If you prefer not to run setup, add a server named `openez` that starts `openez serve --mcp`. Use
the full path from `which openez` (`where openez` on Windows) if the agent does not see your shell's
`PATH`.

Claude Code (or `claude mcp add --scope user openez -- openez serve --mcp`):

```json
{ "mcpServers": { "openez": { "type": "stdio", "command": "openez", "args": ["serve", "--mcp"] } } }
```

Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.openez]
command = "openez"
args = ["serve", "--mcp"]
startup_timeout_sec = 120
```

OpenCode, in `~/.config/opencode/opencode.json`:

```json
{
  "mcp": { "openez": { "type": "local", "command": ["openez", "serve", "--mcp"], "enabled": true } }
}
```

GitHub Copilot CLI, in `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "openez": { "type": "local", "command": "openez", "args": ["serve", "--mcp"], "tools": ["*"] }
  }
}
```

Gemini CLI, Devin CLI, Antigravity CLI, Grok Build CLI and Kiro CLI use the same `mcpServers` shape
in the files in the table above:

```json
{ "mcpServers": { "openez": { "command": "openez", "args": ["serve", "--mcp"] } } }
```

Kiro CLI also takes `"timeout": 120000`, which setup adds so the first index has time to finish.

## Commands

```bash
openez init [path]              # register + index a workspace
openez index [path]             # incremental index
openez embed [path]             # create configured provider vectors
openez reindex [path]           # full rebuild (removes vectors; run embed after)
openez watch [path]             # watch + auto-reindex on changes
openez serve --mcp              # start MCP server (auto-index; auto-sync opt-in via OPENEZ_MCP_WATCH=1)
openez serve --web              # start web dashboard (default port 11368)
openez serve --web --port 8080  # start web dashboard on custom port
openez status [path]            # show workspace status
openez query "<question>"       # code_query from the shell: snippets with line numbers, symbol card (--json)
openez callers <symbol>         # callers of a symbol with call-site lines (--json, --limit)
openez callees <symbol>         # symbols a symbol calls, with where each is defined (--json, --limit)
openez outline <file>           # code_outline from the shell: a file's functions, classes, exports (--json)
openez context <symbol>         # code_context from the shell: callers, callees, related files (--json for snippets)
openez routes [query]           # which handler serves a web route, e.g. "POST /orders/42" (--json, --method)
openez diff [ref]               # review git diff with affected AST symbols & callers (--staged, --json)
openez impact <symbol|file...>  # what a change reaches, by depth (--diff, --ref, --staged, --depth, --json)
openez tests <symbol|file...>   # test files to run for a change (--diff, --stdin, --list, --json)
openez path <from> <to>     # shortest call chains between two symbols (--max-depth, --json)
openez list                     # list registered workspaces
openez setup claude             # wire up Claude Code
openez setup codex              # wire up Codex
openez setup opencode           # wire up OpenCode
openez setup devin              # wire up Devin CLI
openez setup gemini             # wire up Gemini CLI
openez setup antigravity        # wire up Antigravity CLI (agy)
openez setup cursor             # wire up Grok Build CLI (grok), formerly Cursor
openez setup kiro               # wire up Kiro CLI (kiro-cli)
openez setup copilot            # wire up GitHub Copilot CLI
openez setup <agent> --dry-run  # show what setup would change, write nothing (--print-config: entry only)
openez doctor                   # check the install, the project's index and agent setup (--json)
openez uninstall [agent...]     # remove what setup wrote (--dry-run, --all-projects, --yes)
openez upgrade                  # update openez through npm, Scoop or the install script (--check, --to)
openez config get [key]         # show embedding config (all if no key)
openez config set <key> <value> # set embedding config value
openez config list              # list all DB-stored config overrides
```

The read-only query commands (`query`, `callers`, `callees`, `outline`, `context`) are the shell
fallback for agents and subagents without the MCP tools. With `--json` they print one JSON document
on stdout, errors included (`{"error": {"code": ..., "message": ...}}`). Exit codes: `0` answered,
`1` bad argument or no workspace, `2` nothing matched, `3` several symbols matched (the most-called
one is shown and the others are listed; pass `path:line` to pick one).

When a newer release is out, openez says so in one line on stderr after a command run at a
terminal, in `openez doctor` and in the dashboard sidebar, with the command that updates this
install (`openez upgrade`, or the npm, pnpm, Bun or Scoop command). It never updates by itself. The
latest version is looked up at most once a day (from npm for npm installs, from GitHub releases
otherwise) and kept in `~/.openez/update-check.json`. There is no lookup in CI, for `--json` output,
the MCP server or agent hooks, and `OPENEZ_NO_UPDATE_CHECK=1` turns it off.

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

Valid config keys: `embedding.provider`, `embedding.openai_api_key`, `embedding.openai_base_url`, `embedding.openai_model`, `embedding.ollama_base_url`, `embedding.ollama_model`, `embedding.local_model`, `mcp.cross_workspace`, `index.max_file_bytes`, `index.max_code_file_bytes`, `index.serial_parse_bytes`. `index.max_file_bytes` applies to every file, and source code uses the lower of it and `index.max_code_file_bytes`, so raising the code limit above the all-files limit needs both. API keys are encrypted at rest with AES-256-GCM.

## MCP Tools

| Tool              | Description                                                                                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code_query`      | Primary tool: hybrid FTS/vector search + exact symbol-name matching + graph expansion; symbol queries add a card with definition, callers (call-site lines) and callees |
| `code_outline`    | Inspect file AST structure, functions, classes, and exported symbols with line numbers (~50 tokens)                                                                     |
| `list_workspaces` | List all registered workspaces                                                                                                                                          |
| `code_context`    | Get budgeted symbol context with callers, callees, and related files (limit: 50/workspace, max 200)                                                                     |
| `diff_context`    | Analyze git diff changes and retrieve affected AST symbols & caller/callee dependencies                                                                                 |
| `code_routes`     | Which handler serves a web route (`POST /orders/42`), or every route: Express, Hono, Next.js, NestJS, FastAPI, Flask, Django                                            |
| `graph_neighbors` | Traverse graph edges from a node or label                                                                                                                               |
| `code_impact`     | What a change reaches: callers of callers and subtypes of the given symbols, files or git diff, each once at its shortest distance                                      |
| `affected_tests`  | Test files to run for a change: tests that call into it, import a changed file, or changed themselves                                                                   |
| `call_path`       | How one symbol reaches another: shortest call chains with the line of each call                                                                                         |
| `memory_recall`   | Recall active memory entries and technical decisions                                                                                                                    |
| `memory_write`    | Write a memory entry (notes, decisions, patterns)                                                                                                                       |
| `index_workspace` | Trigger indexing for a workspace                                                                                                                                        |

`memory_query` is accepted as a deprecated compatibility alias for `code_query`, but is not advertised to new clients.

The server sends MCP server instructions telling agents to call `code_query` first and to fall back to their normal tools when a project is not indexed. `remove_workspace` is hidden from agents and refused unless the server runs with `OPENEZ_MCP_ADMIN_TOOLS=1`; use `openez remove` instead.

## How it works

1. **`openez setup <agent>`** writes MCP server config to the file each agent reads at user scope (`~/.claude.json` for Claude Code, `~/.codex/config.toml` for Codex, `~/.config/opencode/opencode.json` for OpenCode, `~/.config/devin/mcp_config.json` for Devin CLI, `~/.gemini/settings.json` for Gemini CLI, `~/.gemini/config/mcp_config.json` for Antigravity CLI, `~/.cursor/mcp.json` for Grok Build CLI (formerly Cursor), `~/.kiro/settings/mcp.json` for Kiro CLI, `~/.copilot/mcp-config.json` for GitHub Copilot CLI) and installs agent instructions (`AGENTS.md`, `CLAUDE.md` or `GEMINI.md`) in the project root. These instruction files tell the agent to prefer OpenEZ MCP tools over grep/ripgrep. They are safe to commit or gitignore — `openez setup` will update them idempotently if already present.
2. When Claude Code starts, it launches the MCP server via `openez serve --mcp`
3. The MCP server finds the project that `openez setup` or `openez init` registered; it never registers a folder on its own
4. It indexes the project if it has no documents yet, skipping common secret files and very large files
5. Live file watching is opt-in via `OPENEZ_MCP_WATCH=1` (2s debounce); without it, read tools run throttled incremental catch-up before querying
6. All data is stored in `<project>/.openez/index.sqlite` — local and portable; `openez init` adds `.openez/` to `.git/info/exclude`

## Supported languages

| Language                                                        | Parser                       | Indexing depth                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript / JavaScript                                         | [oxc-parser](https://oxc.rs) | Richest — symbol extraction, imports, calls (~13x faster than Babel). Call edges resolve through static ESM imports and CommonJS `require`/`exports` bindings to unique workspace exports; TypeScript additionally resolves `tsconfig` `baseUrl`/`paths` aliases, `.js`→`.ts` substitution, and honors `import type`/`export type` (no call edges). Dynamic imports and external packages produce no call edges                                                                                                                                                                                                                                                                                                                                                   |
| Python                                                          | native or tree-sitter (WASM) | Symbol extraction, decorators, imports, calls. Call edges resolve through static bindings only — relative imports and `src/` layouts, aliases and re-exports, enclosing-scope then module-scope lookup, `self`/`cls`/`Class` receivers, and function-local shadowing; unresolved, ambiguous, or external calls produce no edges; no Python symbol/call cap                                                                                                                                                                                                                                                                                                                                                                                                        |
| Go                                                              | native or tree-sitter (WASM) | Symbol extraction (functions, methods, types, consts, vars incl. grouped declarations), receiver-qualified methods, package-aware calls resolved through `go.mod` modules and declared package names (unique in-workspace targets only; function-granular shadowing; `vendor/` files text-indexed but excluded from the graph; no Go symbol/call cap)                                                                                                                                                                                                                                                                                                                                                                                                             |
| Rust                                                            | native or tree-sitter (WASM) | Symbol extraction, impl blocks, calls. Call edges resolve through Cargo crate roots and module paths — `crate`/`self`/`super` paths, `use` bindings (groups, `self`, `as`, `pub use` re-exports), and the crate's own library name bind to unique in-crate symbols; `Type::f`, `Self::f`, and `self.m()` resolve for statically known types. External crates, glob imports, unknown receivers, shadowed locals, and ambiguous or unresolved paths produce no edge; no Rust symbol/call cap                                                                                                                                                                                                                                                                        |
| Ruby                                                            | native or tree-sitter (WASM) | Symbol extraction (classes, modules, instance + singleton methods, `class << self`, lambda/proc assignments), scope-aware call edges — `self.foo` and constant receivers (`Invoice.build`, `Billing::Invoice.build`) bind to a unique method of the caller's own or lexically-enclosing class/module (reopened classes included), bare calls bind to the caller's class/module then unique top-level methods; ordinary receivers (`other.tax`, `@client.get`, `user&.name`) and dynamic calls (`send`, `eval`, …) produce no edge; inherited/mixin dispatch is not resolved; `require_relative` resolves literal `.rb` paths only; no Ruby symbol/call cap                                                                                                        |
| C / C++ headers (`.cpp/.cc/.cxx/.c++/.hpp/.hh/.hxx/.h++/.h/.C`) | native or tree-sitter (WASM) | Symbol extraction (namespaces, classes, structs, unions, enums, aliases, functions, methods, constructors/destructors, templates, out-of-line `A::f` definitions, prototypes). Call edges are translation-unit aware: quoted `#include` paths resolve importer-dir → workspace-root → unique suffix (never outside the workspace, cycles safe), declarations and definitions pair by qualified name, and only unique visible targets edge — receiver-variable types, inheritance, overload choice, template specialization, macros, and using-directives are not resolved; angle/system includes produce no edges; a `.h` file with a syntax error gets generic chunks and no graph records; no C++ symbol/call cap                                               |
| C# (`.cs` / `.csx`)                                             | native or tree-sitter (WASM) | Symbol extraction (namespaces, classes, structs, interfaces, records, enums, delegates, fields, properties, methods, constructors, destructors, nested types, partial types merged per project root via nearest `*.csproj`), usings (ordinary/alias/global/static). Call edges resolve through the C# lookup order — enclosing member types, enclosing namespaces innermost→global, then usings + the project root's global usings — to unique targets only: same-type/`this` calls, type-qualified calls, and uniquely bound using-static calls; overloads, variable receivers, inherited members, external names, and cross-root duplicates produce no edge; no C# symbol/call cap. No regex fallback — a missing grammar yields searchable text chunks         |
| Java                                                            | native or tree-sitter (WASM) | Symbol extraction (package, classes, interfaces, enums, records, fields, methods, constructors — nested types as `Outer::Inner::m`). Call edges resolve through a package/type/member index only: bare and `this` calls bind to a unique method of the innermost enclosing type, `Type.m()` resolves through enclosing member types, the file's own types, explicit single-type imports, then same-package types, dotted receivers must equal the package-qualified type name, and bare calls may bind a single static import. Variable receivers, overloads, inherited members, wildcards, external imports, and anonymous-class unqualified calls produce no edge; no Java symbol/call cap. No regex fallback — a missing grammar yields searchable text chunks |
| C (`.c`)                                                        | tree-sitter (WASM)           | Symbols, `#include "..."` import edges, unique in-workspace call resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Zig                                                             | tree-sitter (WASM)           | Symbols, `@import` edges, unique in-workspace call resolution (calls through `std` are never linked)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| PHP                                                             | tree-sitter (WASM)           | Symbols, `require`/`include` edges, unique in-workspace call resolution                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Kotlin                                                          | tree-sitter (WASM)           | Symbols, `import pkg.Name` file edges, unique in-workspace call resolution including `val c = Cart(); c.add()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Swift                                                           | tree-sitter (WASM)           | Symbols and unique in-workspace call resolution (imports are modules and add no edges)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Dart                                                            | tree-sitter (WASM)           | Symbols, `import`/`part` edges (`package:<name>/...` resolves to that package's `lib/`), call resolution limited to what the file imports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| CoffeeScript / Slim / CSS / SCSS / SASS / LESS / Haml           | Fallback parser              | Scanned and chunked (no symbol extraction)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| YAML / JSON / TOML                                              | Structure-aware              | Structure-aware chunking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Markdown                                                        | Section-oriented             | Section-oriented chunking                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

## Native acceleration

Every platform package's executable has the Rust extension (N-API) built in, which accelerates file
scanning and Python/Go/Rust/Ruby/C++/C#/Java parsing.

On a platform without a package (for example musl-based Linux such as Alpine, or Windows arm64), the
CLI runs on Bun and uses the fallback path: fast-glob scanning plus WASM tree-sitter parsing. On
failure, Python/Go/Rust/Ruby fall back to regex while C++/C#/Java degrade to generic text chunks.
Everything works the same, just slower.

Set `OPENEZ_NATIVE=0` to force the fallback path (useful for debugging or comparing output).
An index run that parses at least 64 files outside the native parser (everything except Python, Go, Rust, Ruby, C#, C++ and Java, such as TS/JS, Markdown, config, CSS or PHP files) spreads them over worker threads; smaller runs parse on the main thread. Set `OPENEZ_PARSE_WORKERS=<n>` to choose how many workers such runs use (`0` or `1` disables workers). In such runs, files larger than `index.serial_parse_bytes` (default 512 KB) are parsed by one worker at a time while the other workers keep parsing smaller files, because parsing a large generated file builds an AST of a few hundred times its size in memory. Change it with `openez config set index.serial_parse_bytes <bytes>`.
Native and fallback extraction are not guaranteed to produce byte-identical output; the known
differences are tracked in [issue #39](https://github.com/asta-nguyen/openez-graph/issues/39).

## Benchmark

OpenEZ, [CodeGraph](https://github.com/colbymchenry/codegraph) and
[Graphify](https://pypi.org/project/graphifyy/) on four pinned public repositories, December 2026,
no embeddings and no LLM calls.

**Who calls a function** (recall / caller precision):

| Repo                   | OpenEZ      | CodeGraph   | Graphify    |
| ---------------------- | ----------- | ----------- | ----------- |
| excalidraw (TS)        | .994 / .996 | .999 / .670 | .590 / .984 |
| fastapi (Python)       | 1.00 / 1.00 | 1.00 / .741 | .961 / .978 |
| zed (Rust, 1.7M lines) | .995 / 1.00 | .995 / .984 | .762 / 1.00 |
| prometheus (Go)        | .985 / 1.00 | 1.00 / 1.00 | .734 / 1.00 |

**Full index time**: OpenEZ is fastest on all four (zed: 28 s, CodeGraph 90 s, Graphify 105 s).

Where OpenEZ does worse: the index is the largest on three of the four repos (fastapi: 85 MB
against 36 to 37 MB), and answers cost more tokens because they include line-numbered source.
OpenEZ's authors picked the symbols and wrote the questions. Method, caveats and commands to rerun
it are in [benchmarks/README.md](https://github.com/asta-nguyen/openez-graph/blob/main/benchmarks/README.md)
and on the [benchmark page](https://openez.astalife.co/benchmark).

FTS-only is the default; embeddings are opt-in and not part of this benchmark:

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

An earlier run on private codebases is in [BENCHMARK.md](https://github.com/asta-nguyen/openez-graph/blob/main/BENCHMARK.md).

## Web dashboard

```bash
openez serve --web
```

Opens a full web dashboard at `http://localhost:11368` with:

- Workspace overview (documents, chunks, nodes, edges)
- Graph explorer with force-directed layout
- Query interface for memory retrieval
- Indexing control and run history

## Security

- MCP tools reach only the project the agent runs in. Turn on cross-project access with
  `openez config set mcp.cross_workspace true` or `OPENEZ_MCP_CROSS_WORKSPACE=1`.
- Indexing skips common secret files (`.env`, keys and certificates, `.npmrc`, cloud and framework
  credential files, config files named like passwords, tokens or keys), source code files over 2 MB
  and other files over 4 MB (code files use the lower of the two limits, so code above 4 MB needs
  both raised). A `!name` line in `.openezignore` indexes a secret-pattern file again, but not a
  file over its size limit. The
  [README on GitHub](https://github.com/asta-nguyen/openez-graph#ignoring-files) lists every
  pattern.
- `memory_recall` returns saved notes inside `untrustedNote`, so agents treat them as data.
- The web dashboard answers only its own page on 127.0.0.1, accepts writes only with its own
  `Origin` or `Referer`, and needs the per-run `X-Openez-Token` header on every `/api` request
  except a CORS preflight.

Report a vulnerability as described in
[SECURITY.md](https://github.com/asta-nguyen/openez-graph/blob/main/SECURITY.md).

## Requirements

- Node 18+ to start the `openez` command (the executable itself needs nothing else), on Linux x64/arm64 (glibc), macOS Apple Silicon/Intel, or Windows x64
- Other platforms: [Bun](https://bun.sh) 1.1+
- No external services needed

## Changelog

See [CHANGELOG.md](https://github.com/asta-nguyen/openez-graph/blob/main/CHANGELOG.md) for release history.

## License

MIT © [Asta Nguyen](https://github.com/asta-nguyen)
