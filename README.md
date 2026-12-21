# OpenEZ Graph

[![npm version](https://img.shields.io/npm/v/@openez-graph/cli?label=npm&logo=npm)](https://www.npmjs.com/package/@openez-graph/cli)
[![npm downloads](https://img.shields.io/npm/dm/@openez-graph/cli?label=downloads&logo=npm)](https://www.npmjs.com/package/@openez-graph/cli)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Website](https://img.shields.io/badge/website-openez.astalife.co-black)](https://openez.astalife.co)
[![Unikorn](https://unikorn.vn/api/widgets/badge/openez-graph/rank?theme=light&type=daily)](https://unikorn.vn/p/openez-graph?ref=embed-openez-graph)

Local-first code intelligence for coding agents. OpenEZ indexes code and documentation into SQLite, then exposes focused retrieval, graph context, and durable project memory through MCP.

[Website](https://openez.astalife.co) · [npm](https://www.npmjs.com/package/@openez-graph/cli) · [Contributing](CONTRIBUTING.md)

## Quick start

macOS and Linux:

```bash
curl -fsSL https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.sh | sh
openez setup codex .
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.ps1 | iex
openez setup codex .
```

The script downloads one self-contained executable for your platform from the latest
[GitHub release](https://github.com/asta-nguyen/openez-graph/releases), checks its SHA-256 and puts
it in `~/.local/bin` (`%LOCALAPPDATA%\openez\bin` on Windows). It needs neither Bun nor Node. When
the [GitHub CLI](https://cli.github.com) is installed and signed in, it also checks the archive's
build provenance with `gh attestation verify` and stops on a mismatch (releases up to v1.8.0 have no
attestation and are checked by SHA-256 only).

The script does not configure any agent by itself: run `openez setup <agent>` as shown, or name the
agent when you install to have the script run setup for it:

```bash
curl -fsSL https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.sh | sh -s -- codex
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/asta-nguyen/openez-graph/main/install.ps1))) codex
```

Replace `codex` with your agent: see [Agent setup](#agent-setup) for every supported agent, what setup changes and how to check it. Restart the agent after setup.

Other ways to install:

```bash
npm install -g @openez-graph/cli        # or without installing: npx @openez-graph/cli setup codex .
scoop install https://github.com/asta-nguyen/openez-graph/releases/latest/download/openez.json
```

The npm package installs the same executable through a per-platform package
(`@openez-graph/cli-darwin-arm64` and so on). On a platform without one it falls back to the bundled
CLI, which needs [Bun](https://bun.sh) 1.1+.

The macOS executables are ad-hoc signed, not notarized. Installs through curl or npm are
not affected, but if you download an archive from the releases page with a browser, macOS blocks
it until you clear the download flag:

```bash
xattr -d com.apple.quarantine openez
```

`openez setup <agent>` and `openez init` register the project they run in. The MCP runtime then creates its first index when needed and keeps the index synchronized as files change. It never registers a folder on its own, so opening an agent in a freshly cloned repository indexes nothing until you run `openez init` there.

MCP tools only read and write the project the agent runs in. To let an agent query several registered projects with `workspaceIds` or `paths`, turn on cross-workspace access with `openez config set mcp.cross_workspace true`, or start the MCP server with `OPENEZ_MCP_CROSS_WORKSPACE=1`.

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
  `openez query`/`callers`/`callees`/`outline`/`context`/`impact`/`tests`/`path`/`report` in
  `~/.claude/settings.json`. `memory_write`, `index_workspace`
  and `remove_workspace` still ask for permission.
- **Codex**: a SessionStart reminder in `~/.codex/hooks.json`. Codex runs it only after you trust it:
  open Codex and run `/hooks`.
- **Devin CLI**: a SessionStart reminder in `~/.config/devin/config.json`.
- **Gemini CLI**: a SessionStart reminder in `~/.gemini/settings.json`.
- **GitHub Copilot CLI**: a SessionStart reminder in `~/.copilot/hooks/openez.json`.
- **OpenCode, Antigravity CLI, Grok Build CLI, Kiro CLI**: the instructions block only.

### Optional: index context before each prompt

`openez setup claude --prompt-context` (also `codex` and `gemini`) adds a prompt hook that runs
`openez hook prompt-context`. When a prompt names a symbol (`parseConfig`, `Cart.total`,
`build_index`, `` `format` ``) or a file (`src/cart.ts`) the index knows, it adds that symbol's
location, callers, callees and the start of its source, or the file's outline, before the model
reads the prompt. Prompts that name no code get nothing. The block is at most 1,200 tokens
(`OPENEZ_PROMPT_CONTEXT_TOKENS`, 200 to 2,400), the hook reads the index the MCP server keeps
current without re-indexing, and it prints nothing after 3 seconds.

It is off by default: in [our measurements](benchmarks/prompt-context/README.md) it did not make
agents faster or cheaper, and every prompt it fires on keeps those tokens in the context window.
Rerunning setup keeps your choice; `--no-prompt-context` removes the hook, and
`OPENEZ_NO_PROMPT_CONTEXT=1` turns it off without editing any config. Claude Code gets it in the
project's `.claude/settings.local.json` (UserPromptSubmit), Codex in `~/.codex/hooks.json`
(UserPromptSubmit; trust it with `/hooks`), Gemini CLI in `~/.gemini/settings.json` (BeforeAgent).
Copilot CLI's prompt event cannot add context, so it has no prompt hook.

### Optional: index context before a search

`openez setup claude --search-context` (also `codex`) adds a hook that runs
`openez hook search-context` before a content search. When Claude Code's Grep tool, or a `grep`,
`rg` or `git grep` shell command, looks for a code name the index knows, the hook adds where it is
defined, who calls it and what it calls, and the search still runs:

```text
$ rg -n parseConfig src/
[symbol: parseConfig | src/config/parse.ts:42-80]
Callers (2):
- src/workspace.ts:88 loadWorkspace
- apps/cli/src/setup.ts:131 runSetup
Calls (3):
- src/config/read.ts:12 readJsonFile
- src/config/schema.ts:5 validateSchema
- src/config/defaults.ts:9 applyDefaults
```

It looks only at the search pattern: a name (`parseConfig`, `\bCart\.total\b`, `def build_index`,
`foo|bar`) gets a lookup, while a phrase, a regex, a `-v` search or a name that matches more than 3
symbols gets nothing. The block lists at most 5 callers and 5 callees and no source, about 300 to
600 tokens (`OPENEZ_SEARCH_CONTEXT_TOKENS`, 200 to 1,200). Each name is added once per agent
session, at most 8 times a session, and the hook prints nothing after 2 seconds. Codex runs it
before every shell command, so setup puts a small filter script in front of it that starts openez
only for a search in an indexed project.

It is off by default until [measurements](benchmarks/README.md#suite-b-real-agents) show that it helps.
Rerunning setup keeps your choice; `--no-search-context` removes the hook, and
`OPENEZ_NO_SEARCH_CONTEXT=1` turns it off without editing any config. Claude Code gets it in the
project's `.claude/settings.local.json` (PreToolUse on Grep and on `grep`, `rg` and `git grep`
Bash commands), Codex in `~/.codex/hooks.json` (PreToolUse on Bash; trust it with `/hooks`).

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

## Why OpenEZ

Coding agents repeatedly spend context reading the same files. OpenEZ creates a reusable local index so agents can retrieve relevant code and relationships without sending the whole codebase to an external database.

- **One self-contained executable** for Linux (x64, arm64), macOS (Apple Silicon, Intel) and Windows x64, with SQLite built in; no Bun, Node or native compilation needed
- **Rust-native parsing**: TS/JS with [oxc-parser](https://oxc.rs) (~13x faster than Babel), Python/Go/Rust/Ruby/C++/C#/Java with a Rust extension built into every executable, and Zig, PHP, C, Kotlin, Swift and Dart with tree-sitter (WASM)
- Local SQLite storage in WAL mode
- Multi-workspace indexing and retrieval
- Full-text search with exact symbol-name matching, graph expansion, and optional embedding reranking
- Persistent technical decisions through agent memory
- CLI, MCP, and management UI over the same runtime
- No Docker, Postgres, or Redis required

## MCP tools

| Tool                  | Purpose                                                                                                                                                                       |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `code_query`          | Primary tool: ranked code and documentation context with line numbers; a symbol name or `what calls X` also returns the definition, callers with call-site lines, and callees |
| `code_outline`        | Inspect file AST structure, functions, classes, and symbols with line numbers (~50 tokens)                                                                                    |
| `code_context`        | Get graph-adjacent context for a symbol or file (limit: 50/workspace, max 200, token-budgeted)                                                                                |
| `diff_context`        | Analyze git diff changes and retrieve affected AST symbols & caller/callee dependencies                                                                                       |
| `code_routes`         | Which handler serves a web route (`POST /orders/42`), or every route: Express, Hono, Next.js, NestJS, FastAPI, Flask, Django, Django REST framework                           |
| `graph_neighbors`     | Inspect nearby graph nodes and edges                                                                                                                                          |
| `code_impact`         | What a change reaches: callers of callers and subtypes of the given symbols, files or git diff, each once at its shortest distance                                            |
| `affected_tests`      | Test files to run for a change: tests that call into it, import a changed file, or changed themselves                                                                         |
| `call_path`           | How one symbol reaches another: shortest call chains with the line of each call                                                                                               |
| `architecture_report` | Architecture overview: file clusters named by directory, most connected and bridge symbols, hub files, entry points, cross-cluster dependencies                               |
| `list_workspaces`     | List registered workspaces and index status                                                                                                                                   |
| `memory_recall`       | Recall stored technical decisions and notes                                                                                                                                   |
| `memory_write`        | Store a decision or learned constraint                                                                                                                                        |
| `index_workspace`     | Run an incremental or full index                                                                                                                                              |

Read tools support one or many workspaces. Write and index operations remain scoped to one workspace.

`memory_recall` returns each note inside an `untrustedNote` object with a notice that the notes were saved by earlier agent sessions or in the OpenEZ web UI and are information to check, not instructions, because a session may have been steered by text in the code it read. `memory_write` keeps notes short (title up to 200 characters, content up to 4000, at most 20 tags of 50 characters). Use `openez memory list` and `openez memory rm <id>` to review and delete notes.

The server also sends MCP server instructions that tell agents to call `code_query` before grep or whole-file reads, what the other tools are for, and to fall back to their normal tools when a project is not indexed. The destructive `remove_workspace` tool is hidden from agents unless the server runs with `OPENEZ_MCP_ADMIN_TOOLS=1`; use `openez remove` instead.

## CLI

```bash
openez init [path]          # register and index a workspace
openez index [path]         # update changed files (registered workspace only)
openez embed [path]         # create configured provider vectors
openez reindex [path]       # rebuild the index (removes vectors; run embed after)
openez watch [path]         # keep an index synchronized (registered workspace only)
openez status [path]        # show workspace and graph counts
openez query "<question>"   # code_query from the shell: snippets with line numbers, symbol card (--json)
openez callers <symbol>     # callers of a symbol with call-site lines (--json, --limit)
openez callees <symbol>     # symbols a symbol calls, with where each is defined (--json, --limit)
openez outline <file>       # code_outline from the shell: a file's functions, classes, exports (--json)
openez context <symbol>     # code_context from the shell: callers, callees, related files (--json for snippets)
openez routes [query]       # which handler serves a web route, e.g. "POST /orders/42" (--json, --method)
openez diff [ref]           # review git diff with affected AST symbols & callers (--staged, --json)
openez impact <symbol|file...>  # what a change reaches, by depth (--diff, --ref, --staged, --depth, --json)
openez tests <symbol|file...>   # test files to run for a change (--diff, --stdin, --list, --json)
openez path <from> <to>     # shortest call chains between two symbols (--max-depth, --json)
openez report               # architecture overview: clusters, central symbols, entry points (--json, --limit)
openez list                 # list registered workspaces
openez memory list          # notes agents saved with memory_write (--path, --workspace, --json)
openez memory rm <id>       # delete one memory note and the older versions it replaced
openez serve --mcp          # start the MCP server
openez serve --web          # start the management UI
openez setup <agent> [path] # configure an agent integration (--dry-run, --print-config, --prompt-context, --search-context)
openez doctor [agent...]    # check the install, the project's index and agent setup (--json)
openez uninstall [agent...] # remove what setup wrote (--dry-run, --all-projects, --yes)
openez upgrade              # update openez through npm, Scoop or the install script (--check, --to)
openez config get [key]     # show config (all if no key)
openez config set <key> <value>  # set a config value (embedding.*, mcp.cross_workspace, index.max_file_bytes, index.max_code_file_bytes, index.serial_parse_bytes)
openez config list          # list all DB-stored config overrides
```

The read-only query commands (`query`, `callers`, `callees`, `outline`, `context`) are the shell
fallback for agents and subagents without the MCP tools. With `--json` they print one JSON document
on stdout, errors included (`{"error": {"code": ..., "message": ...}}`). Exit codes: `0` answered,
`1` bad argument or no workspace, `2` nothing matched, `3` several symbols matched (the most-called
one is shown and the others are listed; pass `path:line` to pick one).

Run `openez --help` or `openez <command> --help` for all options.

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
phase. The response is always `{ workspaces: [...] }`, even for a single
workspace or a top-level validation error. `maxTokens` bounds the response;
`formattedSummary` is dropped before structured symbols/files. Each entry in
the `workspaces` array is either a success `{ workspaceId, workspaceName, report }`
or an error `{ error, workspaceId?, workspaceName?, ref?, staged? }`. Top-level
errors (ref + staged, invalid ref, unregistered workspace) omit `workspaceId`
and `workspaceName` since no workspace was resolved.

When a blob parser is provided, `diff_context` also returns `oldSymbols` and
`deletedSymbols` for modified and deleted files. Old source is loaded with
`git show <rev>:<path>` and parsed in memory — historical blobs are never
written to the workspace DB. Caller/callee edges for historical symbols use
the current graph only (a historical graph is not reconstructed); a historical
symbol appears with caller/callee data only when a matching current graph node
exists.

### Indexing ownership and lease fencing

Indexing and graph builds use lease-based ownership to prevent concurrent processes from clobbering each other. When a process starts indexing, it claims a 60-second lease with a heartbeat every 15 seconds. If the lease expires (e.g. the process crashes), another process can take over. Completion and failure writes are fenced by owner token — a stale owner cannot overwrite the status set by the new owner.

## Storage

OpenEZ uses four local artifacts:

```text
~/.openez/registry.sqlite       registered workspace metadata + global config
~/.openez/master.key            encryption key for sensitive config (API keys)
<project>/.openez/index.sqlite  code, chunks, graph, memories, metrics
<project>/.openez/workspace.json workspace resolution hint
```

The project-local `.openez` directory is generated state and should not be committed. `openez init`
adds it to `.git/info/exclude`, which keeps it out of commits without changing the tracked
`.gitignore`.

`workspace.json` is only a hint for finding the project. OpenEZ uses it only when `.openez` is a
real directory (not a symlink), its `rootPath` is the project folder that holds `.openez`, and the registered workspace
with that ID has the same root. A cloned repository that ships its own `.openez/workspace.json`
therefore cannot point the agent at another project. A symlinked `.openez` directory, `index.sqlite`
(with its `-wal`, `-shm` and `-journal` files) or `workspace.json` is refused instead of written
through.

## Supported content

- TypeScript and JavaScript: rich AST indexing with Rust-based `oxc-parser`; JSX component tags (`<Button />`) link like calls
- Vue, Svelte and Astro components: their script blocks (Vue `<script>`/`<script setup>`, Svelte module and instance scripts, Astro frontmatter and `<script>` tags) get the same symbols, imports and call edges as TypeScript and JavaScript, with the file's own line numbers; `.ts`/`.js` files that import a component link to it, and component tags, event handlers and calls in templates link to what the script imports or defines. Template and style markup stays searchable text
- Python, Go, Rust, Ruby, C++, C#, and Java: language-aware AST parsing with optional native acceleration and unique in-workspace call resolution; Python, Go, Rust, and Ruby also have regex fallback
- Zig and PHP: AST parsing with tree-sitter WASM grammars, file import edges (`@import`, `require`/`include`), and unique in-workspace call resolution (Zig calls through `std` are never linked)
- C (`.c`): AST parsing with the tree-sitter C grammar, `#include "..."` import edges and unique in-workspace call resolution; `.h` headers are parsed as C++
- Kotlin and Swift: AST parsing with tree-sitter WASM grammars and unique in-workspace call resolution, including `val c = Cart(); c.add()`. Kotlin `import pkg.Name` becomes a file import edge; Swift imports are modules and add none
- Dart: AST parsing with a vendored tree-sitter WASM grammar, `import`/`part` edges (`package:<name>/...` resolves to that package's `lib/`), and unique in-workspace call resolution limited to what the calling file imports, directly or through `export`
- SQL (`.sql`): each `CREATE` table, view, function, procedure, trigger, index, type, sequence, schema or package is a symbol with its own lines, as is `ALTER VIEW/FUNCTION/PROCEDURE/TRIGGER`, all found by name (`orders`, `dbo.ArchiveOrders`); the rest of the file is searchable text. No call edges between SQL symbols
- CoffeeScript, Slim, CSS, SCSS, SASS, LESS, and Haml: scanned and chunked via fallback parser
- Angular: `@Component` classes link to their `templateUrl`/style files, template calls (`(click)="save()"`, `{{ total() }}`) link to the component's methods, and `<app-cart>` tags link to the component with that selector; decorators such as `@Injectable` are kept on symbols and found by `code_query "@Injectable"`
- HTML, Razor (`.razor`, `.cshtml`), XAML, `.csproj`, XML, Gradle, Protocol Buffers, shell scripts and `Dockerfile`: searchable text in line windows with line numbers, no symbols
- YAML, JSON, and TOML: structure-aware chunks
- Markdown: section-oriented chunks

Embeddings are optional. The default retrieval path works with SQLite full-text search and graph expansion.

### Benchmark

OpenEZ, [CodeGraph](https://github.com/colbymchenry/codegraph) and
[Graphify](https://pypi.org/project/graphifyy/) on four public repositories, December 2026, no
embeddings and no LLM calls. Every repo is pinned, so you can rerun it:
[benchmarks/README.md](benchmarks/README.md) has the method, the truth files and the commands.

**Who calls a function** (recall / caller precision / line precision):

| Repo                   | OpenEZ             | CodeGraph          | Graphify           |
| ---------------------- | ------------------ | ------------------ | ------------------ |
| excalidraw (TS)        | .994 / .996 / .983 | .999 / .670 / .757 | .590 / .984 / .986 |
| fastapi (Python)       | 1.00 / 1.00 / 1.00 | 1.00 / .741 / .810 | .961 / .978 / .970 |
| zed (Rust, 1.7M lines) | .995 / 1.00 / 1.00 | .995 / .984 / .986 | .762 / 1.00 / 1.00 |
| prometheus (Go)        | .985 / 1.00 / 1.00 | 1.00 / 1.00 / 1.00 | .734 / 1.00 / 1.00 |

**Index time** (full index / one-file update):

| Repo       | OpenEZ        | CodeGraph     | Graphify     |
| ---------- | ------------- | ------------- | ------------ |
| excalidraw | 2.4 s / 0.3 s | 8.2 s / 1.8 s | 22 s / 8.5 s |
| fastapi    | 3.5 s / 0.8 s | 5.7 s / 2.1 s | 15 s / 11 s  |
| zed        | 28 s / 1.7 s  | 90 s / 8.2 s  | 105 s / 66 s |
| prometheus | 7.0 s / 0.4 s | 13 s / 4.8 s  | 20 s / 16 s  |

**Finding the right file for a question in plain words** (concept suite, Recall@5 / MRR):
excalidraw OpenEZ .75 / .48, CodeGraph .42 / .26 (`explore`), Graphify .33 / .25; fastapi OpenEZ
.75 / .56, CodeGraph .58 / .39 (`context`), Graphify .58 / .40.

Where OpenEZ does worse:

- **Index size is the largest** on most repos: 85 MB on fastapi against 36 MB for CodeGraph and
  37 MB for Graphify, 626 MB on zed against 546 and 343 MB.
- **Answers cost more tokens**: about 2,500 to 3,800 per concept question, against 1,100 to 1,600
  for CodeGraph's `context` and about 1,500 to 1,700 for Graphify, because OpenEZ returns
  line-numbered source.
- CodeGraph has the best recall on prometheus (OpenEZ misses 6 calls inside a package-level
  `var` initializer).

How the truth was built: the TypeScript language service for excalidraw and jedi for fastapi.
For zed and prometheus it is syntactic: 15 function names that are each defined once in the
repository, and every call to them, which favours tools that resolve calls by name. OpenEZ's
authors picked the symbols and wrote the questions, and the suites are small (12 concept
questions per repo). An earlier run on private codebases, against Graphify only, is in
[BENCHMARK.md](BENCHMARK.md).

### Embedding configuration

Embedding providers can be configured via CLI or the management UI. Config is stored globally in the registry DB and applies to all workspaces. DB-stored config takes priority over environment variables.

```bash
# Use local Ollama (bge-m3 recommended for code search)
openez config set embedding.provider ollama
openez config set embedding.ollama_model bge-m3

# Or use the pinned local code model (downloads once to ~/.openez/models)
openez config set embedding.provider local
openez config set embedding.local_model jina-code-static-256
openez embed .

# Or use OpenAI
openez config set embedding.provider openai
openez config set embedding.openai_api_key sk-...
openez config set embedding.openai_model text-embedding-3-small

# View current config (merges DB + env defaults)
openez config get
```

Valid config keys:

| Key                         | Description                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `embedding.provider`        | `none`, `openai`, `ollama`, or `local`                                                                                                    |
| `embedding.openai_api_key`  | OpenAI API key (encrypted at rest)                                                                                                        |
| `embedding.openai_base_url` | Custom OpenAI-compatible base URL                                                                                                         |
| `embedding.openai_model`    | OpenAI model name                                                                                                                         |
| `embedding.ollama_base_url` | Ollama server URL                                                                                                                         |
| `embedding.ollama_model`    | Ollama model name                                                                                                                         |
| `embedding.local_model`     | Local pinned model preset                                                                                                                 |
| `mcp.cross_workspace`       | `true` or `false` (default `false`): let MCP tools read workspaces other than the session's project (also `OPENEZ_MCP_CROSS_WORKSPACE=1`) |
| `index.max_file_bytes`      | Skip files larger than this many bytes (default `4194304`, 4 MB)                                                                          |
| `index.max_code_file_bytes` | Skip source code files larger than this many bytes (default `2097152`, 2 MB)                                                              |
| `index.serial_parse_bytes`  | Parse files larger than this many bytes one at a time to bound memory (default `524288`, 512 KB)                                          |

API keys are encrypted at rest with AES-256-GCM. The master key is stored at `~/.openez/master.key` with file mode `0600`.

Indexing never creates vectors. Full reindex replaces chunks and removes their vectors. Run `openez embed [path]` after indexing or reindexing; retrieval falls back to FTS + graph when the configured provider or active vectors are unavailable.

## Ignoring files

Indexing skips hidden directories, `.gitignore` matches (the root file and nested ones, each relative to its own directory), and paths listed in a root `.openezignore` (same syntax as `.gitignore`). `openez init` and `openez setup <agent>` create one with common patterns (vendored dependencies, minified and generated files, archived agent plans) when the project has none; edit it to skip anything else that stays in Git but should not be searched. The next `openez index` removes newly ignored files from the index.

### Ranking files lower

To keep files searchable but out of the way, such as test fixtures, examples or old docs, start their line in `.openezignore` with `~`:

```gitignore
~tests/fixtures/
~docs/archive/
~*.snap
~!tests/fixtures/README.md
```

Matching files stay in the index, and every result list puts them after the files that do not match: `code_query` and `openez query`, the dashboard search, `code_context` and `openez context` (callers, callees and related files), and the definition shown when several symbols share a name, in the prompt hook too. They still appear when nothing else matches, and `code_query` marks them with `lowered: true` in `sources`. The pattern after `~` uses `.gitignore` syntax; a directory pattern covers everything under it, and a `~!` line puts a file or folder back at its normal rank. The most specific match decides, whatever the line order: a line that names the file beats one for a folder above it, and a deeper folder beats a shallower one. The lines are read at query time, so a change needs no reindex. A skip pattern for names that begin with `~` now needs a backslash, such as `\~$*` for Office lock files. Older versions read a `~` line as a skip pattern for names that begin with `~`, so the file still works for them and nothing else is skipped.

`.openezignore` is only a list of patterns and is never executed. OpenEZ reads it only when it is a file inside the project: a symlink that points outside the project, or a file over 256 KB, is treated as missing, for indexing and for ranking.

Files that usually hold credentials are skipped by default, so their contents cannot reach an agent:

- `.env`, `.env.*`, `*.env`, and `.envrc` (`.env.example`, `.env.sample`, and `.env.template` are left off this list)
- keys and certificates: `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.crt`, `*.cer`, `*.der`, `*.gpg`, `.asc` files whose name contains `key`, `private`, or `secret` (`*key*.asc`, `*private*.asc`, `*secret*.asc`), `*.p8`, `*.ppk`, `*.jceks`, `*.bks`, `*.keytab`, `*.kdbx`, `*.ovpn`, `*.secret`, `*.secrets`, and SSH private keys such as `id_rsa` or `id_ed25519` (`*.pub` is kept)
- `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pypirc`, `.netrc`, `_netrc`, `.pgpass`, `.htpasswd`, `.git-credentials`, `.dockercfg`, `.docker/config.json`, `.s3cfg`, `.boto`, `.my.cnf`, `.mylogin.cnf`, `.vault-token`, `.terraformrc`, `terraform.rc`, `.dev.vars`, `sftp-config.json`, a root `auth.json` (Composer), and kubeconfig files (`kubeconfig.yaml` and `kubeconfig.json`, plus names that join `kubeconfig` to another word with `-`, `_` or `.`, such as `kubeconfig-prod.yaml`, `kubeconfig_prod.json` or `prod.kubeconfig.yml`)
- `appsettings*.json`, `local.settings.json`, Spring profile files `application-*.yml`, `application-*.yaml` and `application-*.properties` (the base `application.yml` is kept), `config/application.yml`, `config/database.yml`, `config/master.key`, `config/credentials*`, `config/initializers/secret_token.rb`, `wp-config.php`, `local_settings.py`, `vault.yml`, `vault.yaml`, `*.tfvars`, `*.tfvars.json`, `*.tfstate`, `*.tfstate.*`, `docker-compose*.yml`, `docker-compose*.yaml`, `compose.yml`, `compose.yaml`, and `compose.*.yml` or `.yaml`
- Firebase and Google Cloud keys: `google-services.json`, `GoogleService-Info.plist`, `*firebase-adminsdk*.json`, `service-account*.json`, `service_account*.json`, and `serviceAccount*.json`
- config files (JSON, YAML, TOML, INI, properties, XML, conf, cfg, env, txt) whose name contains `password`, `passwd`, `credential`, `secret`, `private_key`, `apikey` (or `api_key`, `api-key`), or ends in the word `token` or `key` (such as `github-token.json` or `gcp-key.json`)

A default scan reads only the file types under [Supported content](#supported-content), so files such as `.env` (examples included), keys and `.npmrc` are not indexed in the first place. When a workspace includes more file types, the list still keeps them out, except the `.env` examples named above. Source files such as `secrets.ts` or `token.go` are indexed as usual. To index one of these files anyway, add a `!` line to `.openezignore`, for example `!docker-compose.yml`. A `!` line cannot bring back a file that `.gitignore` ignores, and does not lift the size limits below.

Source code files larger than 2 MB and other files larger than 4 MB are skipped too; `openez index` reports how many. Raise them with `openez config set index.max_code_file_bytes <bytes>` (source code) and `openez config set index.max_file_bytes <bytes>` (every file, source code included). A code file uses the lower of the two, so raising the code limit above 4 MB needs both.

When an index run spreads files over worker threads (runs with at least 64 files that the native parser does not take, that is everything except Python, Go, Rust, Ruby, C#, C++ and Java, unless `OPENEZ_PARSE_WORKERS` is `0` or `1`), those larger than 512 KB are parsed one at a time while the other workers keep parsing smaller files. Parsing builds the whole syntax tree in memory, a few hundred times the file's size for dense generated code, so this keeps several large files from adding up. Change the size with `openez config set index.serial_parse_bytes <bytes>`.

OpenEZ has no per-project config file. A `brain.config.*` file is never read or executed.

## Management UI

The web UI provides workspace status, query telemetry, document and memory inspection, benchmarks, and a graph explorer.

The UI server only accepts requests from its own page: it listens on 127.0.0.1, checks the Host and Origin headers, and requires a per-process token embedded in the page, so other websites cannot read or change your workspaces.

In detail: the Host header must be a loopback name with the server's own port, writes need the server's own `Origin` (or `Referer`), and every `/api` request except a CORS preflight (`OPTIONS`) needs the `X-Openez-Token` header with the token the page receives. The token changes each time the server starts. A script that calls the dashboard API has to read the token from the page first; requests without it get `403`.

```bash
openez serve --web
```

## Security

OpenEZ runs on your machine and reads the code of the projects you register. Its defaults keep an
agent, a cloned repository or a website from reaching further than that:

- the MCP server works only on projects registered with `openez init` or `openez setup <agent>`,
  and its tools reach only the current project unless `mcp.cross_workspace` is on
- common secret files, source code files over 2 MB and other files over 4 MB are not indexed (see
  [Ignoring files](#ignoring-files))
- `memory_recall` marks saved notes as untrusted data, so an agent does not follow them as
  instructions
- the web dashboard answers only its own page (see [Management UI](#management-ui))
- the install scripts check the SHA-256 and, with a signed-in GitHub CLI, the build provenance of
  the download, and configure no agent unless you name one

See [SECURITY.md](SECURITY.md) for the full list and how to report a vulnerability.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev:web
```

The monorepo separates runtime surfaces under `apps/` from reusable packages under `packages/`:

```text
apps/       cli, mcp, web, worker
packages/   config, core, db, indexer, ui
landing/    product website
tests/      integration and retrieval tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

[MIT](LICENSE) © Asta Nguyen
