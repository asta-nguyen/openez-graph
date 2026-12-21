# AGENTS.md

This file provides project-specific guidance for agents working in this repository.

## Project Overview

OpenEZ Graph is a local-first code intelligence system with:

- a CoreRAG-style indexing and retrieval engine
- a SQLite runtime with workspace registry and per-workspace databases
- a management UI
- MCP access over the same indexed runtime

Treat the repo as SQLite-first, multi-workspace, and CLI/MCP-first, with the web app as a management layer rather than the center of the system.

## Storage Model

Use SQLite in WAL mode as the default storage model.

- global registry DB under `~/.openez/`
- per-workspace DB under `<root>/.openez/`
- project-local workspace hint under `<root>/.openez/workspace.json`

Do not assume Postgres, `pgvector`, Redis, or BullMQ are part of the default path.

## Workspace Bootstrap

`openez init <path>` and `openez index <path>` should keep `<path>/.openez/workspace.json` up to date. Only `openez init` and `openez setup` register a workspace; `openez index` and `openez watch` refuse an unregistered folder and point to `openez init`.

That file is a local hint for agents and MCP resolution. It is not a committed project artifact and should remain ignored by Git.

Expected shape:

```json
{
  "workspaceId": "openez",
  "rootPath": "/abs/path/to/project",
  "name": "openez",
  "updatedAt": "2026-05-24T14:00:38.958Z"
}
```

## Commands

The intended command shape is:

```bash
openez init [path]          register workspace and run initial index (--no-index to skip)
openez index [path]
openez reindex [path]
openez watch [path]
openez status [path]
openez diff [ref]
openez query "<question>"   code_query from the shell
openez callers <symbol>     callers with call-site lines
openez callees <symbol>     symbols it calls
openez outline <file>       code_outline from the shell
openez context <symbol>     code_context from the shell (--json for snippets)
openez impact <symbol|file...>   what a change reaches (--diff/--ref/--staged instead of targets)
openez tests <symbol|file...>    test files to run for a change (--stdin, --list)
openez path <from> <to>          shortest call chains between two symbols
openez list
openez routes [query]       which handler serves a web route ("POST /orders/42"); --json, --method; exit 2 none, 3 several handlers
openez remove [path]        remove workspace from registry and delete its .openez data dir (--id, -y; alias: rm)
openez prune                list registry entries whose directory is gone (e.g. deleted worktrees); -y removes them
openez serve --mcp
openez setup codex          (--dry-run / --print-config write nothing; --prompt-context adds the prompt hook; --search-context the search hook)
openez doctor               check install, index and agent setup
openez uninstall [agents]   remove what setup wrote (--dry-run, --yes)
openez upgrade              update through the install channel (--check)
```

`openez setup claude|codex|gemini --prompt-context` adds an opt-in prompt hook that runs
`openez hook prompt-context --agent <id>` (`packages/core/src/prompt-context.ts`,
`apps/cli/src/prompt-hook-command.ts`). It adds index lookups only for code-shaped names and file
paths the prompt names, never for plain-language prompts; it reads the existing index and graph
without indexing or building them, prints nothing on any error or after `--time-limit` (3 s), and
always exits 0. Without the flag, setup keeps the hook if it is already there; `--no-prompt-context`
removes it. Uninstall and doctor find it by the `hook prompt-context` arguments. It stays off by
default until a headless agent A/B shows a gain (`benchmarks/prompt-context/README.md`).

`openez setup claude|codex --search-context` adds an opt-in PreToolUse hook that runs
`openez hook search-context --agent <id>` (`packages/core/src/search-context.ts`,
`apps/cli/src/search-hook-command.ts`). It reads the search pattern of Claude Code's Grep tool or of
a `grep`/`egrep`/`fgrep`/`rg`/`git grep` shell command, takes the code names out of it
(`searchPatternNames`: anchors, escapes, declaration keywords and up to 3 alternatives; phrases and
regexes give none; `-v` searches are skipped), and adds each known symbol's definition, callers and
callees without source. It never blocks the search, reads the existing index without indexing,
adds each name once per agent session (state in the OS temp folder, at most `--session-limit` 8
blocks), prints nothing on any error or after `--time-limit` (2 s), and always exits 0. Claude Code
gets PreToolUse entries on `Grep` and on `Bash` with `if` filters; Codex gets one on `Bash` through
`~/.openez/hooks/search-context-filter.mjs`, which starts openez only for a search in an indexed
project. Uninstall and doctor find it by the `hook search-context` arguments. It stays off by default
until the agent benchmark shows a gain.

The new-version notice (`apps/cli/src/update-check.ts`) only tells the user about a newer release
and the command for their install channel; it never updates. It looks up the latest version at most
once a day (cached in `~/.openez/update-check.json` next to the registry), gives up after a short
timeout, and validates the version strictly before showing it. The CLI prints it on stderr only when
stderr is a TTY, never for `--json`, `serve`, `watch`, `hook`, in CI or with
`OPENEZ_NO_UPDATE_CHECK=1`; `doctor` and the dashboard (`GET /api/update`) show it too.

The query commands (`query`, `callers`, `callees`, `outline`, `context`) share their output rules in
`apps/cli/src/query-output.ts`: `--json` prints one JSON document on stdout, errors included, and the
exit code is `0` answered, `1` error, `2` not found, `3` ambiguous (best match printed, others listed).
New graph query commands should use the same helpers.

Do not bias new work toward `--workspace`, `main-project`, or pinned single-workspace assumptions.

`openez diff` scopes are:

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

## MCP-First Workflow

For questions about a codebase that has been indexed:

1. Use MCP tools before reading files directly.
2. Start with `code_query` for broad code/documentation questions.
3. Use `code_outline` for a cheap AST-level outline of a single file (functions, classes, exports with line numbers) before reading the full file.
4. Use `code_routes` to find which handler serves a web route (`POST /orders/42`) or to list routes.
5. Ask `code_query` for a symbol name, `path#symbol` or `what calls X` to get the definition with numbered source, callers with call-site lines, and callees in one call. `code_context` returns the same graph data as structured JSON.
6. Use `graph_neighbors` when relationship inspection is needed.
7. Use `architecture_report` once when starting in an unfamiliar repository: file clusters named by directory, the most connected and bridge symbols, hub files, entry points and the heaviest dependencies between clusters, in one bounded answer (`openez report` from the shell).
8. Use `memory_recall` for previously stored technical decisions and agent notes.
9. Only fall back to direct file reads when MCP results are insufficient or need verification.

When no explicit workspace scope is provided, MCP defaults to the project found through `.openez/workspace.json` in the current directory or one of its parents. That file is only a hint: it counts only when `.openez` is a real directory (not a symlink), the file's `rootPath` is the project folder that holds `.openez`, and the registry entry for its `workspaceId` has that root. Otherwise MCP falls back to a registry entry at exactly the current directory.

MCP startup never registers a directory. It indexes and watches only a workspace registered with `openez init` or `openez setup <agent>` (setup registers the Git repository root it runs in, except `$HOME` and `/`).

MCP tools only reach the session's own workspace. Explicit `workspaceIds`/`paths`/`workspaceId`/`path` that name another workspace are refused, and `list_workspaces` shows only the current one, unless cross-workspace access is on: `openez config set mcp.cross_workspace true`, or `OPENEZ_MCP_CROSS_WORKSPACE=1` (the env var wins over the setting). With it on, pass explicit multi-workspace scope for cross-workspace questions:

- `workspaceIds`
- or `paths`

`openez init` keeps `.openez/` out of commits through `.git/info/exclude`, not the tracked `.gitignore`.

## Code Search Rules (MANDATORY)

These rules apply to ALL agents working in this repository. Violating them wastes tokens and context window.

### When to use OpenEZ MCP tools

- **ALWAYS** use `code_query` instead of `grep`/`ripgrep`/`find` when searching for code by concept, function name, or behavior. `code_query` returns ranked, token-budgeted chunks — not entire files.
- **ALWAYS** use `code_outline` before reading a full file when you only need its structure (functions, classes, methods, exports with line numbers).
- **ALWAYS** ask `code_query` for the symbol (or `what calls X`) when you need to understand what calls a specific symbol; use `code_context` for structured JSON or related files.
- **ALWAYS** use `memory_recall` at the start of a session to load prior architectural decisions.
- **ALWAYS** use `memory_write` when the user makes an architectural decision or you discover a non-obvious technical constraint.

### When NOT to use OpenEZ

- You know the **exact file path** and need to read/edit it — use `read_file` directly.
- The codebase has **not been indexed** (`openez index` not run) — `code_query` will return empty.
- You need to **modify** code, not search for it — OpenEZ is read-only retrieval.

### Token savings tracking

Every MCP `code_query` call logs `tokens_returned`, `tokens_saved`, and `files_scanned` to the `query_logs` table. Web UI and `openez query` searches are not logged. `tokens_saved` is the tokens of the selected files, read whole from disk with the same tokenizer as the response, minus the response; it is 0 when the response is truncated to fit `maxTokens`. Each file's count is saved in `document_token_counts` (keyed by its content hash) the first time it is measured; callers that log nothing (`measureSavings` off) skip the count. The dashboard at `/` shows aggregate token savings. Use this data to verify that OpenEZ is reducing context window usage.

### Setup

```bash
openez setup codex    # or claude, opencode, devin, gemini, antigravity, cursor, kiro, copilot
```

This configures MCP server access. After setup, the agent automatically sees `code_query`, `code_context`, `code_outline`, `code_routes`, `graph_neighbors`, `diff_context`, `code_impact`, `affected_tests`, `call_path`, `architecture_report`, `memory_recall`, `memory_write`, `list_workspaces`, and `index_workspace` as available tools, with `code_query` listed first as the primary tool. The server's MCP instructions (`apps/mcp/src/server-instructions.ts`) tell agents to call `code_query` before grep or whole-file reads and when to use each other tool; keep them in sync with the tool list (tests check this). `remove_workspace` is an admin tool: it is destructive (deletes the registry entry and `<root>/.openez/`), requires `confirm: true`, and is hidden and refused unless the server runs with `OPENEZ_MCP_ADMIN_TOOLS=1`.

## MCP Expectations

MCP should be multi-workspace aware, with the current project as the only one reachable by default.

- `code_query`, `code_context`, `code_routes`, `graph_neighbors`, `architecture_report`, and `memory_recall` should support one or many workspaces; workspaces other than the current project are refused unless `mcp.cross_workspace` (or `OPENEZ_MCP_CROSS_WORKSPACE=1`) is on
- `code_outline`, `code_impact`, `affected_tests`, `call_path`, `memory_write`, `index_workspace`, and `remove_workspace` remain single-workspace operations
- `code_impact` and `affected_tests` take `targets` (symbol names, `Class.method`, `path#symbol`, `path:line`, or file paths, which seed every symbol the file defines) or the git diff (`diff`, `ref`, `staged`), never both. They walk `calls`, `extends` and `implements` edges against their direction, keep each node once at its shortest depth with the node it was reached through (`via`), and seed every symbol an ambiguous name matches (listed in `ambiguous`). Symbols the diff deletes have no graph node, so their former callers are not traced; the result says so. In diff mode, symbols count as changed only where `git diff -U0` lines touch them (context lines do not), and a change to top-level code outside every symbol, like a file target, also lists the files that import that file (`relation: "imports"`, one hop). A name that matches more than 20 symbols seeds the first 20 and says so in `warnings`. `affected_tests` adds test files that import a changed file and changed test files. `call_path` returns all shortest directed paths (up to `limit`) over `calls` edges, and reports when only the reverse direction exists. The CLI commands `openez impact`, `openez tests` and `openez path` print the same results (`--json`); exit codes are 0 found, 1 error, 2 nothing matched (or no path), 3 ambiguous name.
- `list_workspaces` shows only the current project by default, and the registered workspace inventory when cross-workspace access is on
- `memory_recall` returns notes inside `untrustedNote`, so agents treat them as data and not as instructions
- `workspaceId` is the canonical internal key

## Indexing Expectations

- The scanner skips common secret files by default (`DEFAULT_EXCLUDE_LINES`, SSH private keys and config files named like passwords, tokens, keys or secrets in `packages/indexer/src/scanner.ts`; the README lists every pattern), source code files over `index.max_code_file_bytes` (2 MB) and other files over `index.max_file_bytes` (4 MB). Source code files use the lower of the two limits. A `!pattern` line in `.openezignore` re-includes a default-skipped secret file but cannot override `.gitignore` or a size limit. A `~pattern` line keeps matching files indexed but ranks them after the others in every result list (`packages/core/src/rank-rules.ts`, read at query time with the file cached by mtime); `~!pattern` puts a path back at its normal rank. `.openezignore` is read through `readOpenezIgnore` (`packages/core/src/ignore-rules.ts`), which treats a symlink leading out of the root or a file over 256 KB as missing. When you add a skip pattern, add it to the scanner test and the README list too.
- TS/JS: richest indexing path via oxc-parser (Rust-based, 13x faster than Babel). Extracts top-level functions (including ones passed to a wrapper call such as `const Row = memo(function Row() {})`), nested functions, class declarations, and class methods as first-class graph symbols.
- Vue, Svelte and Astro (`componentExtensions`, `parsers/component-parser.ts`): each script block (Vue `<script>`/`<script setup>`, Svelte module and instance scripts, Astro frontmatter and `<script>` tags; `src`, data `type`s and other `lang`s skipped) is parsed by oxc on a same-length copy of the file with everything else blanked, so lines and call offsets match the real file. Their results are merged, the file keeps its own language (`vue`, `svelte`, `astro`), and the markup outside the blocks is chunked as text. These languages are OXC-family in the graph and resolve modules with the TypeScript resolver (tsconfig `paths`); JS/JSX callers may reach component targets. `COMPONENT_PARSER_VERSION` in `index-workspace.ts` makes an older index re-parse component files (and TS/JS files matching `VUE_OPTIONS_HINT`) once; bump it when the component parser's or the Vue options output changes.
- Angular (`angularComponent` in `oxc-parser.ts`, `parsers/angular-template.ts`): an `@Component({...})` class records `component.selector`/`component.templateUrl` on its symbol and adds its template and style files to `importPaths`. Inline template calls become `Class.member` calls and custom tags `<tag>` callees; `.html` files (text parser) keep the same references with an empty caller. The component symbol also records `component.fields` (field → class, from annotations, constructor parameter properties, `new T()` and `inject(T)`); a template call on a field (`cart.total()`, `cart?.total()`) is `ng:cart.total` from an inline template and `cart.total` from HTML. At graph build, `resolveAngularTemplateCall` links `<tag>` to the unique component with that element selector, a bare call to the owning component's member and a field call through `resolveTypedReceiverCall` to `Type.method`; anything else from HTML is dropped. Template variables (`let x`, `@for (x of`, `#x`, `as x`) are never field roots.
- Decorators (`decoratorNames` in `oxc-parser.ts`) on classes and class members are stored in `ExtractedSymbol.decorators` and on the symbol's graph node metadata (`decorators`); a decorated symbol's `startLine` is its first decorator's line. `exactSymbolSearch` in `packages/core/src/retrieval.ts` turns `@Name` in a query into symbols carrying that decorator (bare or qualified, up to 20).
- Markup references link like `calls` edges. JSX: `JSXOpeningElement` tags whose name starts with a capital (`Button`, `UI.Card`) are recorded by `extractCalls` like a call. Vue/Svelte/Astro: `templateReferences` in `component-parser.ts` finds component tags (kebab-case mapped to PascalCase in Vue), event handlers and calls in template expressions, and keeps only names the script imports or defines (Options API: `<component>.<member>` first). They leave from the component symbol: the script's default export, else a `component` symbol named after the file stem with a `default` export binding.
- Vue Options API (`vueOptionsObject`, `extractVueOptionMembers` in `oxc-parser.ts`): `export default {…}`/`defineComponent({…})`/`Vue.extend({…})` options, and `const X = defineComponent({…})`, yield method symbols `<component>.<name>` for methods, computed (getter, else setter), function-valued options and hooks, and `<component>.watch.<key>` for watchers. A plain object literal counts only with a Vue option key. Their owners join the member scopes (`oxcMemberScopesFor` in `index-workspace.ts`), so a bare call inside a member never resolves to a sibling member.
- JavaScript call edges resolve through static module bindings instead of a global name lookup: ESM default/named/aliased/namespace imports and re-exports, and static CommonJS `require`/`exports` forms (`exports.name`, `module.exports.name`, object-literal `module.exports` whose property maps to one local declaration). A call resolves only to a unique exported symbol in the bound workspace module — external packages, computed/dynamic requires, and unresolved or ambiguous exports produce no call edge. The 30-symbol and 20-call graph caps are removed for JavaScript only.
- TypeScript/TSX call edges use the same binding-based resolution with TypeScript-aware module lookup: relative specifiers, `paths` mappings and `baseUrl` from the nearest workspace `tsconfig.json` (one relative `extends` hop, JSONC tolerated), and `.js`→`.ts/.tsx/.d.ts` extension substitution, then workspace packages for bare specifiers that `paths`/`baseUrl` miss (a `package.json` in the workspace whose `name` matches; entry from `exports` with every condition tried and source paths before `dist/`/`build/`, then `source`/`module`/`main`/`types`, then `src/index`/`index`; a name declared twice resolves to nothing). Inside a class method a bare call never resolves to a member of that class (that needs `this.`). `import type`/`export type` specifiers never produce `calls` edges (they still join file-level `imports` edges), a local parameter or variable shadows an imported name, and TS callers may resolve exports in any TS/JS module — while JS/JSX callers still drop targets outside `javascript`/`jsx`. The 30-symbol and 20-call graph caps are removed for TypeScript as well.
- Binding metadata rides in the `parsed_documents.imports` JSON payload under `oxc-v8`; a parser-version mismatch triggers reparse during graph construction, so run `openez reindex <path>` after upgrading to rebuild stale rows and graph artifacts (a no-op `openez index` is not sufficient).
- Python/Go/Rust/Ruby/C++/C#/Java: tree-sitter AST symbol extraction with optional Rust-native parsing (`native-v9` rows) and WASM/regex fallback (`fallback-v9` rows). Ruby: `class << self` context-only nesting, `self.foo` qualified to the enclosing class/module, constant receivers (`Invoice.build`, `Billing::Invoice.build`) recorded as `Scope::method`, ordinary receivers whose class is not certain (`other.tax`, `@client.get`, `user&.name`) and dynamic calls (`send`, `public_send`, `method_missing`, `eval`, `const_get`, `respond_to?`) produce no edge. Call edges are scope-aware and unique-only: bare calls resolve to the caller's own class/module (reopened classes across files included) then top-level methods, `::`-qualified callees walk the caller's lexical scopes; ambiguous labels resolve to nothing. `require_relative` resolves literal `.rb` paths only — a same-stem `.md` never captures the edge. No Ruby symbol/call graph caps. Inherited, mixin, and dynamic dispatch are not resolved.
- Python: call edges resolve through static bindings, never a global name lookup. `import m`, `import m.n as a`, `from m import n`, and relative `from .`/`from ..` forms bind names to workspace modules resolved through source roots (workspace root plus each non-package ancestor of the importer; a root holding both `a.py` and `a/__init__.py` is ambiguous). Bare calls walk enclosing function scopes (class scopes skipped), then module scope, then a unique import binding; `pkg.f()`/`m.n()` walk dotted paths from a bound root; `self`/`cls` resolve to methods on the enclosing class; `Class.f()` resolves only for statically bound classes. Named re-exports are followed up to three modules deep with a cycle guard; star imports never expand. Function-local imports apply only inside their scope and conflict with any other binding of the same name. Local shadowing (params, assignments, loop/`with`/`except`/walrus targets, nested defs) drops the call, as do unresolved, external, or ambiguous targets. Python files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Go: package-level functions, methods, types, consts, and vars (including grouped declarations) are symbols. Calls resolve only to unique in-workspace targets via `go.mod` module paths and declared package names — `pkg.F()` binds through the file's import mapping, bare `f()` resolves inside the caller's own package only, and receiver-qualified `Type::method` names keep the same-file lookup. Unresolved, ambiguous, unexported, and shadowed calls produce no edge; shadowing is function-granular (receivers, params, results, `:=`/`var`/`const`). Files under `vendor/` are text-indexed but excluded from the graph, and Go files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Rust: call edges resolve through crate module paths instead of a global name lookup, so same-named functions in unrelated modules never link. Crates are discovered from each file's nearest `Cargo.toml` (roots: `src/lib.rs`, `src/main.rs`, `src/bin/*.rs`, `src/bin/*/main.rs`); modules follow Rust's file rules (`mod x;` → `x.rs` or `x/mod.rs`, both-or-neither unresolved; inline `mod` blocks stay file-local). Callee paths keep qualifiers and turbofish is stripped (`parse::<u8>` → `parse`). `crate`/`self`/repeated `super` paths, child-module paths, explicit `use` bindings (groups, `self`, `as`, `pub use` re-export forwarding up to three hops), and the crate's own package-library name resolve to a unique in-crate symbol; `Type::f`, `Self::f`, and `self.m()` resolve for statically known types. External crates, glob imports, unknown receivers (`x.m()`, chained calls), shadowed locals (params, `let`/`for`/`if let`/`match`/closure bindings), and ambiguous or unresolved paths produce no edge. Rust files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- C++ (`.cpp/.cc/.cxx/.c++/.hpp/.hh/.hxx/.h++/.h`, uppercase `.C`; lowercase `.c` is not indexed): tree-sitter AST extraction for namespaces, classes, structs, unions, enums, aliases, functions, methods, constructors/destructors, templates, and out-of-line qualified definitions. Call edges are translation-unit aware — a file sees itself plus its recursively reachable literal quoted includes (importer directory → workspace root → unique path suffix, workspace-contained, cycle-safe); declarations and definitions pair by qualified name and only unique visible targets resolve. Receivers whose type is not certain in the same file, inheritance, template specialization, macro-generated declarations, and using-directives are not resolved; angle/system includes produce no edges. A `.h` file with any syntax error gets generic text chunks and no graph records; other C++ extensions keep partial trees. No C++ symbol/call graph caps. `native-v9`/`fallback-v9` rows rebuild via `openez reindex <path>`.
- C# (`.cs`/`.csx`): tree-sitter AST symbol extraction with optional Rust-native parsing (`native-v9` rows) and WASM/generic-text fallback (`fallback-v9` rows — C# has no regex parser, so a missing grammar yields searchable chunks with no symbols). Namespaces (file-scoped and block), classes, structs, interfaces, records, enums, delegates, fields, properties, methods, constructors, destructors, and nested types are symbols under the `Owner::member` convention; partial parts merge across files inside one project root (nearest ancestor containing a `*.csproj`, else workspace root — project files are listed, never read or evaluated). `#if`/`#elif`/`#else`/`#endif` directive lines are blanked before parsing so both branch bodies index at their original offsets — a member declared in both branches is a duplicate and resolves to nothing. Call edges resolve through the C# lookup order — member types of enclosing types, then per enclosing namespace level innermost→global (that level's declared types, then that level's alias/ordinary/using-static bindings) — and only after all levels the compilation-unit usings plus the global usings of the caller's project root. Usings inside a block namespace (or after a file-scoped namespace) apply only within that declaration and its nested namespaces — same-named sibling declarations sharing a start line keep separate scopes via a `#<ordinal>` scope-key suffix, and each symbol's `receiver` carries its innermost enclosing declaration's scope key so same-line nesting resolves true ancestry — to unique targets only: same-type bare/`this` calls across all partial parts, explicitly type-qualified calls (`Type.M`, `Ns.Type.M`, `Alias.M`), and uniquely bound using-static calls — which bind `static` methods only, never instance members. Aliases bind only their own name and an external alias target reserves it; ordinary usings of undeclared namespaces are ignored; imports edges emit only when a using resolves to exactly one in-workspace file. Receivers whose type is not certain in the same file, inherited members, external names, and cross-root duplicate identities produce no edge. An extension method links only in its static form (`Ext.M(x, a)`); `x.M(a)` produces no edge. C# files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Java: tree-sitter AST extraction with optional Rust-native parsing (`native-v9` rows) and WASM/fallback-chunk path (`fallback-v9` rows); a failed parse keeps text chunks with no symbols/calls rather than regex guessing. Symbols cover package, top-level and nested classes/interfaces/enums/records, fields, methods, and constructors, named `Owner::member` (nested `Outer::Inner::run`, local classes `Outer::m::Local`, anonymous classes `Outer::m::<anonymous>::run`). Imports persist as raw specifiers (single-type, `static`, wildcard) and emit `imports` edges only for explicit single-type/static imports that map to one workspace file — external and wildcard imports produce no edge. Calls keep receiver text and resolve unique workspace targets only: bare/`this` calls bind inside the innermost enclosing type (nested types never walk outward; a member declared in any enclosing type blocks a static import), `Type.m()` resolves the qualifier through member types, the file's own types, single-type imports, then same-package types, dotted receivers must equal the package-qualified type name, and bare calls may bind a single static import — which targets methods declared `static` only, never instance members. Chained calls, `super`, constructors, method references, inherited members, receivers whose type is not certain in the same file, external/wildcard imports, and bare/`this` calls inside anonymous or enum-constant class bodies produce no edge — no inheritance resolution is attempted. No Java symbol/call graph caps. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Typed receivers and overloads (all languages with classes): a call through a field, property, parameter or local (`this.store.save()`, `self.store.save()`, `@store.save`, `_store.Save()`, `$this->store->save()`, `store->save()`, `s.flush()` after `s = new Store()`, Java record components) links to that type's method when the receiver's type is certain from the same file; inherited fields, generics, factory results and untyped parameters stay unlinked. In Java, C# and C++, a call links to every overload whose parameter count fits its arguments (varargs, `params`, defaults and C++ `...` counted); a caller that fits several is marked `(fits N overloads)`.

- CoffeeScript/Slim/CSS/SCSS/SASS/LESS/Haml: scanner inclusion + fallback chunking only (no symbol extraction).
- YAML/JSON/TOML: structure-aware chunking
- Markdown: section-oriented chunking

- Web routes: the graph build adds a `route` node per method and path (`GET /orders/:id`) with `handled_by` edges to the handler symbol and `declares_route` edges from the declaring file (`packages/indexer/src/routes.ts`, `route-graph.ts`). Covered: Express (`app.get`/`router.post`, `router.route().get()`, routers mounted with `app.use("/prefix", router)` across files through ESM imports or `require`, `Router().use(...)` chains), Hono (`app.get/post/...` including chains, `app.on(methods, paths, h)`, sub-apps mounted with `app.route("/prefix", sub)`, `basePath("/api")`), Next.js inside a package whose `package.json` depends on `next` or that has `next.config.*` (App Router `route.*` exports `GET`/`POST`/..., `page.*` as `GET` pages, route groups and `@slots` dropped, private `_folders` and intercepting routes skipped; Pages Router `pages/api/**` as `ANY`, other pages as `GET`), NestJS (`@Controller` prefix + `@Get(...)` etc., one distinct `setGlobalPrefix` per package applied), FastAPI (`@app.get`, `api_route(methods=...)`, `APIRouter(prefix=...)`, `include_router(..., prefix=...)` and `mount` across modules), Flask (`@app.route(path, methods=...)`, `@bp.get`, `Blueprint(url_prefix=...)`, `register_blueprint(bp, url_prefix=...)` which replaces the blueprint's own prefix, `add_url_rule(rule, view_func=...)`; blueprints imported inside `create_app()` count), Django (`urlpatterns` with `path`/`re_path`/`url`, `include("app.urls")` prefixes across URLconfs, the URLconf's own pattern lists included by name (`include(_patterns)`); a `re_path` regex becomes a route with `(?P<pk>...)` as `<pk>`; function views are `ANY`) and Django REST framework (`router.register(prefix, ViewSet)` on a module-level router whose class name ends in `Router`, nested routers excluded; the prefix comes from `include(router.urls)`, `urlpatterns = router.urls`, `+= router.urls` or `*router.urls` in the URLconf that mounts it, also a router imported from another module; the viewset's class is read with its bases, followed through workspace modules: `list`/`create` on the list path, `retrieve`/`update`/`partial_update`/`destroy` on `<lookup_url_kwarg or lookup_field or pk>`, each only when the class or a base defines it or a DRF base provides it (`ModelViewSet`, `ReadOnlyModelViewSet`, the `*ModelMixin`s), plus `@action` (`detail`, `methods`, `url_path`), `@x.mapping.<verb>`, and the old `@detail_route`/`@list_route`; an action from a DRF base links to the viewset class with a `note` such as `create() inherited from CreateModelMixin`; a viewset outside the workspace gives `ANY` list and `<pk>` routes; framework `drf`; a router no URLconf mounts is `unmounted`). A class-based view (`View.as_view()`, Flask `MethodView`) whose class defines `get`/`post`/... becomes one route per method handled by that method; otherwise it stays `ANY` with the class as handler. Paths come from string literals; a prefix the code computes (a template-literal expression, an f-string part, FastAPI `prefix=settings.API_V1_STR`, `setGlobalPrefix(config.prefix)`) becomes a `${expr}` placeholder segment (`/${settings.API_V1_STR}/items`) that matches any number of request segments, none included (so `GET /items` finds `/${settings.API_V1_STR}/items`, scoring below a literal match). An inline handler keeps its file and line but has no `handled_by` edge; routes on an Express, FastAPI, Flask or DRF router that nothing mounts are marked `unmounted`. Same method and path in several files share one node that lists each definition. Lookups go through `findRoutes` (`packages/core/src/routes.ts`), `code_routes` and `openez routes`. Detection reads only files that import express, hono or `@nestjs/*`, Python files that import fastapi, flask, `django.*` or `rest_framework`(`.routers`), every `urls.py`, the modules a Django `include()` or router import points to, files under a Next.js `app/` or `pages/`, and modules an Express mount points to; it runs at graph build (`GRAPH_BUILD_VERSION`), so no reparse is needed after upgrading. Not covered: drf-nested-routers, DRF generic views' methods (`ListCreateAPIView` stays `ANY`), Fastify, Koa.

Retrieval defaults to FTS + exact symbol-name lookup + graph expansion. Embeddings are optional and should not be assumed to exist.

## Working Guidance

- Prefer changes that reinforce the engine/runtime/UI separation.
- Avoid introducing new hard dependencies on Postgres or Redis for the default path.
- Avoid assuming the web app is the center of the system.
- Prefer local-first, low-setup operational choices.
- When validating agent behavior, test MCP-first flows in a fresh session after `openez setup codex`.

## Release Workflow

Branch flow (details in `CONTRIBUTING.md`):

- Every change goes into `beta` through a pull request from a branch based on `beta`. Never push directly to `main` or `beta`, and never force-push them.
- `main` only changes through a `Release vX.Y.Z` pull request from `beta`, or a hotfix. Vercel deploys the website from `main`.
- Pull requests say `Closes #N`. GitHub only acts on that when a pull request merges into `main`, so the release pull request repeats every `Closes #N` it ships, and the issues close when it merges.
- Only the maintainer merges into `main` and creates `v*` tags. An agent prepares the release and stops before both.

When the user asks to "release", "publish", "deploy cli", or "bump version", or before you merge or recommend merging a pull request into `beta`, follow [RELEASING.md](RELEASING.md). It is the single source for the checks before a merge into `beta`, the release steps, the tag, the checks after publishing, and hotfixes. In short:

- CI runs neither `pnpm typecheck` nor the full `pnpm test`, and pull requests do not build for macOS Intel or Linux arm64. Run the checks yourself.
- Changes to storage or indexing need an upgrade test from an index built by the current release, and a full reindex followed by searches inside one MCP process.
- The tag must equal the `apps/cli/package.json` version on `main`, and goes on the merge commit of the `Release vX.Y.Z` pull request. Never push to `main`, create `v*` tags, or run `npm publish` yourself.

## Agent Workflow

Use `.agents/skills/using-devkit/SKILL.md` as the workflow entry point, then read the selected skill before acting. The installed skills are:

- `brainstorm-feature`, `context-handoff`, `document-wiki`, `estimate-feature`, `implement-task`
- `lean-audit`, `plan-feature`, `read-codebase-context`, `review-and-verify`
- `setup-codebase`, `setup-openez`, `systematic-debugging`, `using-devkit`

The project-specific `.agents/skills/release-cli/SKILL.md` remains available.
