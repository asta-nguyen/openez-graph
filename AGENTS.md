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
openez list
openez remove [path]        remove workspace from registry and delete its .openez data dir (--id, -y; alias: rm)
openez prune                list registry entries whose directory is gone (e.g. deleted worktrees); -y removes them
openez serve --mcp
openez setup codex
```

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
4. Ask `code_query` for a symbol name, `path#symbol` or `what calls X` to get the definition with numbered source, callers with call-site lines, and callees in one call. `code_context` returns the same graph data as structured JSON.
5. Use `graph_neighbors` when relationship inspection is needed.
6. Use `memory_recall` for previously stored technical decisions and agent notes.
7. Only fall back to direct file reads when MCP results are insufficient or need verification.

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

Every `code_query` call logs `tokens_returned`, `tokens_saved`, and `files_scanned` to the `query_logs` table. The dashboard at `/` shows aggregate token savings. Use this data to verify that OpenEZ is reducing context window usage.

### Setup

```bash
openez setup codex    # or claude, opencode, devin, gemini, antigravity, cursor, kiro, copilot
```

This configures MCP server access. After setup, the agent automatically sees `code_query`, `code_context`, `code_outline`, `graph_neighbors`, `diff_context`, `memory_recall`, `memory_write`, `list_workspaces`, and `index_workspace` as available tools, with `code_query` listed first as the primary tool. The server's MCP instructions (`apps/mcp/src/server-instructions.ts`) tell agents to call `code_query` before grep or whole-file reads and when to use each other tool; keep them in sync with the tool list (tests check this). `remove_workspace` is an admin tool: it is destructive (deletes the registry entry and `<root>/.openez/`), requires `confirm: true`, and is hidden and refused unless the server runs with `OPENEZ_MCP_ADMIN_TOOLS=1`.

## MCP Expectations

MCP should be multi-workspace aware, with the current project as the only one reachable by default.

- `code_query`, `code_context`, `graph_neighbors`, and `memory_recall` should support one or many workspaces; workspaces other than the current project are refused unless `mcp.cross_workspace` (or `OPENEZ_MCP_CROSS_WORKSPACE=1`) is on
- `code_outline`, `memory_write`, `index_workspace`, and `remove_workspace` remain single-workspace operations
- `list_workspaces` shows only the current project by default, and the registered workspace inventory when cross-workspace access is on
- `memory_recall` returns notes inside `untrustedNote`, so agents treat them as data and not as instructions
- `workspaceId` is the canonical internal key

## Indexing Expectations

- The scanner skips common secret files by default (`DEFAULT_EXCLUDE_LINES`, SSH private keys and config files named like passwords, tokens, keys or secrets in `packages/indexer/src/scanner.ts`; the README lists every pattern), source code files over `index.max_code_file_bytes` (2 MB) and other files over `index.max_file_bytes` (4 MB). Source code files use the lower of the two limits. A `!pattern` line in `.openezignore` re-includes a default-skipped secret file but cannot override `.gitignore` or a size limit. When you add a skip pattern, add it to the scanner test and the README list too.
- TS/JS: richest indexing path via oxc-parser (Rust-based, 13x faster than Babel). Extracts top-level functions (including ones passed to a wrapper call such as `const Row = memo(function Row() {})`), nested functions, class declarations, and class methods as first-class graph symbols.
- JavaScript call edges resolve through static module bindings instead of a global name lookup: ESM default/named/aliased/namespace imports and re-exports, and static CommonJS `require`/`exports` forms (`exports.name`, `module.exports.name`, object-literal `module.exports` whose property maps to one local declaration). A call resolves only to a unique exported symbol in the bound workspace module — external packages, computed/dynamic requires, and unresolved or ambiguous exports produce no call edge. The 30-symbol and 20-call graph caps are removed for JavaScript only.
- TypeScript/TSX call edges use the same binding-based resolution with TypeScript-aware module lookup: relative specifiers, `paths` mappings and `baseUrl` from the nearest workspace `tsconfig.json` (one relative `extends` hop, JSONC tolerated), and `.js`→`.ts/.tsx/.d.ts` extension substitution, then workspace packages for bare specifiers that `paths`/`baseUrl` miss (a `package.json` in the workspace whose `name` matches; entry from `exports` with every condition tried and source paths before `dist/`/`build/`, then `source`/`module`/`main`/`types`, then `src/index`/`index`; a name declared twice resolves to nothing). Inside a class method a bare call never resolves to a member of that class (that needs `this.`). `import type`/`export type` specifiers never produce `calls` edges (they still join file-level `imports` edges), a local parameter or variable shadows an imported name, and TS callers may resolve exports in any TS/JS module — while JS/JSX callers still drop targets outside `javascript`/`jsx`. The 30-symbol and 20-call graph caps are removed for TypeScript as well.
- Binding metadata rides in the `parsed_documents.imports` JSON payload under `oxc-v8`; a parser-version mismatch triggers reparse during graph construction, so run `openez reindex <path>` after upgrading to rebuild stale rows and graph artifacts (a no-op `openez index` is not sufficient).
- Python/Go/Rust/Ruby/C++/C#/Java: tree-sitter AST symbol extraction with optional Rust-native parsing (`native-v9` rows) and WASM/regex fallback (`fallback-v9` rows). Ruby: `class << self` context-only nesting, `self.foo` qualified to the enclosing class/module, constant receivers (`Invoice.build`, `Billing::Invoice.build`) recorded as `Scope::method`, ordinary receivers (`other.tax`, `@client.get`, `user&.name`) and dynamic calls (`send`, `public_send`, `method_missing`, `eval`, `const_get`, `respond_to?`) produce no edge. Call edges are scope-aware and unique-only: bare calls resolve to the caller's own class/module (reopened classes across files included) then top-level methods, `::`-qualified callees walk the caller's lexical scopes; ambiguous labels resolve to nothing. `require_relative` resolves literal `.rb` paths only — a same-stem `.md` never captures the edge. No Ruby symbol/call graph caps. Inherited, mixin, and dynamic dispatch are not resolved.
- Python: call edges resolve through static bindings, never a global name lookup. `import m`, `import m.n as a`, `from m import n`, and relative `from .`/`from ..` forms bind names to workspace modules resolved through source roots (workspace root plus each non-package ancestor of the importer; a root holding both `a.py` and `a/__init__.py` is ambiguous). Bare calls walk enclosing function scopes (class scopes skipped), then module scope, then a unique import binding; `pkg.f()`/`m.n()` walk dotted paths from a bound root; `self`/`cls` resolve to methods on the enclosing class; `Class.f()` resolves only for statically bound classes. Named re-exports are followed up to three modules deep with a cycle guard; star imports never expand. Function-local imports apply only inside their scope and conflict with any other binding of the same name. Local shadowing (params, assignments, loop/`with`/`except`/walrus targets, nested defs) drops the call, as do unresolved, external, or ambiguous targets. Python files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Go: package-level functions, methods, types, consts, and vars (including grouped declarations) are symbols. Calls resolve only to unique in-workspace targets via `go.mod` module paths and declared package names — `pkg.F()` binds through the file's import mapping, bare `f()` resolves inside the caller's own package only, and receiver-qualified `Type::method` names keep the same-file lookup. Unresolved, ambiguous, unexported, and shadowed calls produce no edge; shadowing is function-granular (receivers, params, results, `:=`/`var`/`const`). Files under `vendor/` are text-indexed but excluded from the graph, and Go files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Rust: call edges resolve through crate module paths instead of a global name lookup, so same-named functions in unrelated modules never link. Crates are discovered from each file's nearest `Cargo.toml` (roots: `src/lib.rs`, `src/main.rs`, `src/bin/*.rs`, `src/bin/*/main.rs`); modules follow Rust's file rules (`mod x;` → `x.rs` or `x/mod.rs`, both-or-neither unresolved; inline `mod` blocks stay file-local). Callee paths keep qualifiers and turbofish is stripped (`parse::<u8>` → `parse`). `crate`/`self`/repeated `super` paths, child-module paths, explicit `use` bindings (groups, `self`, `as`, `pub use` re-export forwarding up to three hops), and the crate's own package-library name resolve to a unique in-crate symbol; `Type::f`, `Self::f`, and `self.m()` resolve for statically known types. External crates, glob imports, unknown receivers (`x.m()`, chained calls), shadowed locals (params, `let`/`for`/`if let`/`match`/closure bindings), and ambiguous or unresolved paths produce no edge. Rust files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- C++ (`.cpp/.cc/.cxx/.c++/.hpp/.hh/.hxx/.h++/.h`, uppercase `.C`; lowercase `.c` is not indexed): tree-sitter AST extraction for namespaces, classes, structs, unions, enums, aliases, functions, methods, constructors/destructors, templates, and out-of-line qualified definitions. Call edges are translation-unit aware — a file sees itself plus its recursively reachable literal quoted includes (importer directory → workspace root → unique path suffix, workspace-contained, cycle-safe); declarations and definitions pair by qualified name and only unique visible targets resolve. Receiver-variable types, inheritance, overload choice, template specialization, macro-generated declarations, and using-directives are not resolved; angle/system includes produce no edges. A `.h` file with any syntax error gets generic text chunks and no graph records; other C++ extensions keep partial trees. No C++ symbol/call graph caps. `native-v9`/`fallback-v9` rows rebuild via `openez reindex <path>`.
- C# (`.cs`/`.csx`): tree-sitter AST symbol extraction with optional Rust-native parsing (`native-v9` rows) and WASM/generic-text fallback (`fallback-v9` rows — C# has no regex parser, so a missing grammar yields searchable chunks with no symbols). Namespaces (file-scoped and block), classes, structs, interfaces, records, enums, delegates, fields, properties, methods, constructors, destructors, and nested types are symbols under the `Owner::member` convention; partial parts merge across files inside one project root (nearest ancestor containing a `*.csproj`, else workspace root — project files are listed, never read or evaluated). `#if`/`#elif`/`#else`/`#endif` directive lines are blanked before parsing so both branch bodies index at their original offsets — a member declared in both branches is a duplicate and resolves to nothing. Call edges resolve through the C# lookup order — member types of enclosing types, then per enclosing namespace level innermost→global (that level's declared types, then that level's alias/ordinary/using-static bindings) — and only after all levels the compilation-unit usings plus the global usings of the caller's project root. Usings inside a block namespace (or after a file-scoped namespace) apply only within that declaration and its nested namespaces — same-named sibling declarations sharing a start line keep separate scopes via a `#<ordinal>` scope-key suffix, and each symbol's `receiver` carries its innermost enclosing declaration's scope key so same-line nesting resolves true ancestry — to unique targets only: same-type bare/`this` calls across all partial parts, explicitly type-qualified calls (`Type.M`, `Ns.Type.M`, `Alias.M`), and uniquely bound using-static calls — which bind `static` methods only, never instance members. Aliases bind only their own name and an external alias target reserves it; ordinary usings of undeclared namespaces are ignored; imports edges emit only when a using resolves to exactly one in-workspace file. Overloads, variable receivers, inherited members, extension methods, external names, and cross-root duplicate identities produce no edge. C# files are exempt from the 30-symbol/20-call graph limits. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.
- Java: tree-sitter AST extraction with optional Rust-native parsing (`native-v9` rows) and WASM/fallback-chunk path (`fallback-v9` rows); a failed parse keeps text chunks with no symbols/calls rather than regex guessing. Symbols cover package, top-level and nested classes/interfaces/enums/records, fields, methods, and constructors, named `Owner::member` (nested `Outer::Inner::run`, local classes `Outer::m::Local`, anonymous classes `Outer::m::<anonymous>::run`). Imports persist as raw specifiers (single-type, `static`, wildcard) and emit `imports` edges only for explicit single-type/static imports that map to one workspace file — external and wildcard imports produce no edge. Calls keep receiver text and resolve unique workspace targets only: bare/`this` calls bind inside the innermost enclosing type (nested types never walk outward; a member declared in any enclosing type blocks a static import), `Type.m()` resolves the qualifier through member types, the file's own types, single-type imports, then same-package types, dotted receivers must equal the package-qualified type name, and bare calls may bind a single static import — which targets methods declared `static` only, never instance members. Variable receivers, chained calls, `super`, constructors, method references, overloads, inherited members, unknown receivers, external/wildcard imports, and bare/`this` calls inside anonymous or enum-constant class bodies produce no edge — no overload, inheritance, or type-inference resolution is attempted. No Java symbol/call graph caps. Run `openez reindex <path>` after upgrading so `native-v9`/`fallback-v9` rows rebuild.

- CoffeeScript/Slim/CSS/SCSS/SASS/LESS/Haml: scanner inclusion + fallback chunking only (no symbol extraction).
- YAML/JSON/TOML: structure-aware chunking
- Markdown: section-oriented chunking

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

When the user asks to "release", "publish", "deploy cli", or "bump version", follow this loop. Every step has a checkable gate before moving on.

### 1. Determine the version bump

Read `apps/cli/package.json` for the current version. Classify changes since last release:

- **Patch**: UI fixes, doc updates, minor bug fixes, no new features.
- **Minor**: New features, significant fixes (security, data integrity), new routes/pages.
- **Major**: Breaking changes to CLI commands, MCP tool signatures, or DB schema.

Default to **minor** when multiple fixes ship together. Ask the user if unsure.

### 2. Bump the version and CHANGELOG on `beta`

On a branch from `beta`, edit `apps/cli/package.json` (the `"version"` field only) and turn the `## [Unreleased]` entries of `CHANGELOG.md` into a `## [X.Y.Z] - YYYY-MM-DD` section below an empty `## [Unreleased]` heading, and update the compare links at the end of the file (`[Unreleased]` from `vX.Y.Z`, plus a new `[X.Y.Z]` link), using [Keep a Changelog](https://keepachangelog.com/) groups:

- `### Added` — new features, routes, UI pages
- `### Changed` — changes to existing functionality
- `### Removed` — deleted features, removed endpoints
- `### Fixed` — bug fixes, security patches
- `### Security` — security-relevant fixes

Each entry is one bullet. Add a compare link at the bottom. Commit both files together as `chore(cli): release vX.Y.Z` and merge the pull request into `beta`.

### 3. Verify `beta`

Run from the monorepo root, in order:

```bash
pnpm typecheck
pnpm test
pnpm build:web    # rebuild frontend (CLI bundles it)
pnpm build:cli    # build CLI with tsup
bun apps/cli/dist/cli.cjs --version   # must print the new version
bun apps/cli/dist/cli.cjs --help      # must list all commands
```

Then smoke test in a temp dir: `init` + `status` must succeed. The `binary` workflow run for the `beta` push must be green on every platform.

### 4. Open the release pull request

Open a pull request from `beta` into `main` titled `Release vX.Y.Z`, with the CHANGELOG section as its description, followed by one `Closes #N` line for every issue closed by the pull requests it releases (take the `Closes #N` lines from the descriptions of every pull request merged into `beta` since the last release, whatever merge method it used, for example `gh pr list --base beta --state merged --search "merged:>YYYY-MM-DD"`). The maintainer merges it with a **merge commit** (not squash or rebase), so `main` keeps the history of `beta` and the listed issues close.

### 5. Tag `main`

The maintainer tags the merge commit and pushes the tag:

```bash
git fetch origin main
git tag vX.Y.Z origin/main
git push origin vX.Y.Z
```

The tag runs `.github/workflows/release.yml`: it checks that the tag matches `apps/cli/package.json`, builds the five standalone executables, attests the build provenance of the release archives, creates the GitHub release with checksums and the Scoop manifest, and publishes the npm packages (`@openez-graph/cli` and the platform packages) with npm provenance using the `NPM_TOKEN` secret; without that secret the npm job is skipped. To republish npm for an existing tag, run the workflow by hand with that tag.

### 6. Check the release and sync `beta`

- The GitHub release has all assets and `install.sh` installs the new version.
- `npm view @openez-graph/cli version` prints the new version (skip this when the `NPM_TOKEN` secret is not set, since npm publishing was skipped).
- The maintainer fast-forwards `beta` to `main` so both branches point at the released commit. If a pull request merged into `beta` after the release pull request, merge `main` into `beta` through a pull request instead.

### Hotfix

For an urgent fix to a released version: branch from `main` and put the fix, the version bump and its CHANGELOG section (as described in step 2) in one pull request into `main`. Then tag and check as in steps 5 and 6. Afterwards merge `main` back into `beta` through a pull request.

### Pitfalls

- Always run `pnpm build:web` before `pnpm build:cli` — CLI bundles stale frontend otherwise.
- The tag must equal the `apps/cli/package.json` version on `main`, or the release workflow stops. npm rejects re-publishing the same version.
- Always commit `package.json` and `CHANGELOG.md` together to avoid changelog drift.
- Do not publish from a local machine with `npm publish`; the release workflow is the only publish path.

## Agent Workflow

Use `.agents/skills/using-devkit/SKILL.md` as the workflow entry point, then read the selected skill before acting. The installed skills are:

- `brainstorm-feature`, `context-handoff`, `document-wiki`, `estimate-feature`, `implement-task`
- `lean-audit`, `plan-feature`, `read-codebase-context`, `review-and-verify`
- `setup-codebase`, `setup-openez`, `systematic-debugging`, `using-devkit`

The project-specific `.agents/skills/release-cli/SKILL.md` remains available.
