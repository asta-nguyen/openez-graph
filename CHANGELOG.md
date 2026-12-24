# Changelog

All notable changes to OpenEZ Graph are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Standalone executables are built with Bun 1.5.0, pinned in every workflow so a new Bun release no longer changes the build on its own, and with `--trim`, which keeps them near their Bun 1.4 size (Bun 1.5 makes them about 50% bigger).

## [1.11.0] - 2026-12-21

### Security

- `.openezignore` is read only when it is a file inside the project. A cloned repository could ship it as a symlink to a file elsewhere on your machine, and indexing read that file's lines as patterns. A link that leads outside the project, or a file over 256 KB, now counts as no `.openezignore`.
- The prompt hook (`openez hook prompt-context`) now puts the text it copies from the project (source lines, comments, symbol names, file paths) between `<openez-index-data>` markers, and its header tells the agent to treat that text as data, never as instructions. A copy of the markers inside the project's text is escaped, and control characters, line separators and bidi overrides are replaced, so a comment cannot end the block early or pass itself off as part of the prompt. The end marker stays when the block is cut to fit.
- `openez setup claude` and `openez uninstall` no longer follow a symlink out of the project when they edit `<project>/.claude/settings.local.json`. A cloned repository could ship that file, or the `.claude` folder, as a link to another JSON file of yours, and setup added its hooks there. Setup now stops with an error before changing anything, and uninstall leaves such a file alone; a link that stays inside the project still works. The `.git/info/exclude` entry setup adds is no longer written through a symlink either.
- `openez upgrade` accepts only plain release versions (`1.11.0`, `1.11.0-beta.2`) from `--to`, the npm registry and the GitHub release redirect. Before, anything after a `-` or `+` passed, such as `1.0.0-x/../../other`, and went into the download URL.

### Changed

- A `.openezignore` line that starts with `~` now ranks matching files lower instead of skipping them (see Added). If yours skips files whose names begin with `~`, such as `~$*` for Office lock files, write the line as `\~$*` to keep skipping them.
- The dashboard's graph page opens on a file-level view: each indexed file and the imports between them, without symbols. On the OpenEZ repository that is 390 nodes instead of 2,433, so large projects no longer end up as one tangled ball. When a project has more files than the page can draw, the most connected ones are kept. **Full graph** in the page header switches back to every node type.
- The graph page no longer freezes while a large graph lays itself out: the layout runs in a background worker and the graph fills in as it settles, so panning, zooming and the controls keep working.
- When a graph has more nodes or edges than the page can draw (25,000 nodes, 75,000 edges), the most connected nodes and the edges between them are kept. Before, the full view kept every file and then whichever symbols were indexed last, so hubs could drop out.

### Added

- Paths can stay in the index but rank lower in results: start a line in `.openezignore` with `~` (`~tests/fixtures/`, `~docs/archive/`, `~*.snap`). Matching files come after all other files in `code_query`, `openez query` and the dashboard search, in the callers, callees and related files of `code_context` and `openez context`, and as the definition shown for a name several symbols share (the prompt hook included). A `~!` line puts one path back at its normal rank. The lines are read at query time, so changing them needs no reindex.
- An optional search hook: `openez setup claude --search-context` (also `codex`) runs `openez hook search-context` before a content search. When Claude Code's Grep tool, or a `grep`, `rg` or `git grep` shell command, looks for a code name the index knows (`parseConfig`, `\bCart\.total\b`, `def build_index`), the hook adds where that symbol is defined, up to 5 callers with their call-site lines and up to 5 callees, about 300 to 600 tokens and no source. The search still runs and is never blocked. Phrases, regexes, `-v` searches and names that match more than 3 symbols get nothing, each name is added once per agent session and at most 8 times a session, and the hook prints nothing after 2 seconds. Codex runs it before every shell command, so a small filter script starts openez only for searches in an indexed project. It is off by default until measured; `--no-search-context` removes it, `OPENEZ_NO_SEARCH_CONTEXT=1` turns it off, and `doctor` and `uninstall` know it. Codex runs it only after you trust it with `/hooks`.
- A notice when a newer openez is out: one line on stderr after a command run at a terminal, a warning in `openez doctor` and a line in the dashboard sidebar, each with the command that updates this install (`openez upgrade`, or the npm, pnpm, Bun or Scoop command; `npx` gets the `@latest` form). Nothing is updated without you running it. The latest version is looked up at most once a day, from npm for npm installs and from GitHub releases otherwise, with a short timeout, and kept in `~/.openez/update-check.json`; offline, nothing is printed and the lookup waits a day. There is no lookup in CI, for `--json` output, the MCP server or agent hooks, and `OPENEZ_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER=1`) turns it off.
- An optional prompt hook: `openez setup claude --prompt-context` (also `codex` and `gemini`) runs `openez hook prompt-context` before each prompt. When the prompt names a symbol or file the index knows (`parseConfig`, `Cart.total`, `` `format` ``, `src/cart.ts`), it adds where that symbol is defined, its callers and callees and the start of its source, or the file's outline, in at most 1,200 tokens (`OPENEZ_PROMPT_CONTEXT_TOKENS`). Prompts that name no code get nothing, and the hook never indexes, never blocks a prompt for more than 3 seconds and always exits 0. It is off by default because it did not make agents faster or cheaper in [our measurements](benchmarks/prompt-context/README.md). Rerunning setup keeps the choice, `--no-prompt-context` removes the hook, `OPENEZ_NO_PROMPT_CONTEXT=1` turns it off, and `openez uninstall` removes it.
- `openez callees <symbol>`, `openez outline <file>` and `openez context <symbol>`, the shell versions of the callee list, `code_outline` and `code_context`, so subagents and agents without the MCP tools can reach the same graph answers. `openez setup` names them in the instructions block, and `openez setup claude` allows them without a prompt.
- The query commands (`query`, `callers`, `callees`, `outline`, `context`) share one set of output rules. With `--json` they print a single JSON document on stdout, errors included (`{"error": {"code": ..., "message": ...}}`). They exit with `2` when nothing matches and `3` when several symbols match a name (the most-called one is printed with the others listed; pass `path:line` to pick one). Before, `openez callers` exited `1` when nothing matched and `0` for an ambiguous name, and `openez query` exited `0` with no results.
- Impact analysis, affected tests and call paths, as MCP tools (`code_impact`, `affected_tests`, `call_path`) and CLI commands (`openez impact`, `openez tests`, `openez path`, all with `--json`). `code_impact` follows callers of callers and subtypes up to `depth` hops (default 3) from symbols, files or the git diff, and lists each affected symbol once at its shortest distance with the symbol it was reached through; `diff_context` still lists only up to 5 direct callers per symbol. `affected_tests` lists the test files whose code reaches a change through calls, that import a changed file, or that changed, with one call chain each; `openez tests --stdin --list` takes changed files from `git diff --name-only` and prints paths for a test runner. `call_path` answers "how does X reach Y" with the shortest call chains and the line of each call, and says when only Y reaches X. On the OpenEZ repository, `openez tests` given the source files of each of the last 10 merged pull requests listed every test file those pull requests changed (43 of 43), selecting 47 of 106 test files on average.
- `openez uninstall [agent...]` removes what `openez setup` wrote: the MCP server entry (also the old locations setup used to write to), the hooks, Claude Code's allow rules and the OpenEZ block in `CLAUDE.md`, `AGENTS.md` or `GEMINI.md` of the current project (`--all-projects` cleans every registered project). With no agent named it removes all of them and the hook scripts in `~/.openez/hooks`. It lists the changes and asks first (`--yes` skips the question, `--dry-run` shows the changes as diffs). An `AGENTS.md` block another configured agent still uses is kept. A config file that does not parse stops it before anything is changed. The program and project indexes stay.
- `openez doctor [agent...]` checks the install channel and runtime, the MCP server command, the registry and the current project's index, and for each agent its MCP entry (missing program, another openez, leftovers in old locations), hooks and instructions block. Each problem comes with the command that fixes it; `--json` prints the checks, and the exit code is 1 when something is broken.
- `openez setup <agent> --dry-run` prints every change setup would make as a diff and writes nothing, not even the project registration or `.openezignore`. `--print-config` prints only the MCP server entry, in the agent's file format.
- `openez upgrade` updates openez the way it was installed: npm, pnpm or Bun for the npm package, `scoop update openez` for Scoop, and for the install-script executable a download from the GitHub release, checked against `SHA256SUMS` and, when a signed-in `gh` is available, its build provenance, as install.sh does. `--check` only reports the installed and latest versions, `--to <version>` picks a version. On Windows, an npm install prints the command to run once openez is closed.
- The index records which openez version last updated it. `openez status`, `openez doctor` and `openez upgrade` point out indexes last updated by an older minor or major release, and suggest `openez reindex <path>` for a full rebuild. Indexes made before this release show as made by an older openez until their next update.
- An architecture report for an agent new to a repository: the `architecture_report` MCP tool and `openez report` (`--json`, `--limit`). In one small answer (about 1,800 tokens by default) it lists clusters of files that import or call each other, found by community detection and named by their main directory, the most connected symbols and the ones that sit on the most call paths, hub files, likely entry points, and the heaviest dependencies between clusters. Test files are kept out of the structure and counted with the cluster they test. The result is reused while the graph is unchanged.
- Web routes are linked to the code that handles them. The graph now has a node for each route (`GET /orders/:id`) with an edge to its handler, for Express (including routers mounted with `app.use("/api", router)` in another file), Hono (`app.route` sub-apps and `basePath`), Next.js (App Router `route.ts` and `page.tsx`, Pages Router `pages/api` and pages), NestJS (`@Controller` and `@Get`, with the global prefix), FastAPI (`@router.get`, `APIRouter` prefixes and `include_router`), Flask (`@app.route`, blueprints and their `url_prefix`) and Django (`urlpatterns` with `path`, `re_path` and `include()`). A class-based view such as Django's `View` or Flask's `MethodView` is listed once per method it defines, with that method as the handler. Agents ask the new `code_routes` MCP tool, or run `openez routes "POST /orders/42"` (`--json`; exit code 2 when nothing matches, 3 when several apps serve the same route), and a real request path matches patterns such as `/orders/:id`, `/orders/{id}`, `/orders/[id]` and `/orders/<int:id>`. A prefix the code computes, such as FastAPI's `prefix=settings.API_V1_STR`, shows as `/${settings.API_V1_STR}/items` and still matches `/api/v1/items`. Existing indexes rebuild their graph once on the next query; nothing is re-parsed.
- Django REST framework routers. Each viewset registered with `router.register("articles", ArticleViewSet)` on a `DefaultRouter`, `SimpleRouter` or a router class built on them gets its list and detail routes (`GET /api/articles` to `list`, `POST` to `create`, `GET`, `PUT`, `PATCH` and `DELETE /api/articles/<slug>` to `retrieve`, `update`, `partial_update` and `destroy`), only for the actions the viewset has, plus its `@action` routes. The prefix comes from `include(router.urls)` or `urlpatterns += router.urls` in the URLconf that mounts the router, and the detail route uses the viewset's `lookup_field`. A route is handled by the viewset method that defines it, a base class's method included; an action that comes from a DRF mixin or `ModelViewSet` points at the viewset class and says so (`create() inherited from CreateModelMixin`). Django detection also follows a URLconf's own pattern lists (`path(settings.BASE_PATH, include(_patterns))`) and `urls.py` files that import no Django module, and a prefix computed in code now also matches when it is empty, so `GET /api/users/7` finds `/${settings.BASE_PATH}/api/users/<pk>`.
- A focus view on the graph page. Type a file path or symbol name in the search box and press Enter, or choose **Show neighbours** on a selected node, to see that node with its direct neighbours; **2 hops** widens it. The view's address can be bookmarked or shared (`?focus=...&depth=2`).
- Angular components are linked to their templates. A component's `templateUrl`, `styleUrl` and `styleUrls` files become file dependencies of its `.ts` file. Calls in its template, inline (`template: ...`) or in the `templateUrl` file, link the component to its own methods: `(click)="addItem()"`, `[disabled]="!canSave()"`, `{{ total() }}`, `*ngIf`, `@if (isEmpty())`, `@for (...; track ...)`. A custom element tag such as `<app-cart>` links to the component whose `selector` is `app-cart`. A call on one of the component's fields links to that field's class: `{{ cart.total() }}` with `cart = inject(CartService)`, `constructor(private cart: CartService)` or `cart: CartService` links to `CartService.total`, and so do `cart?.total()` and `cart!.total()`. A call on a template variable (`let item`, `@for (item of ...)`, `#form`, `as user`) is not linked, and neither is a longer path such as `a.b.c()`. An HTML file that no component, or more than one component, names as its template links nothing. Existing projects re-parse their code and HTML files once on the next `openez index` or query.
- Decorators on TypeScript and JavaScript classes and methods are kept on their symbols: Angular `@Component`, `@Injectable`, `@HostListener`, Lit `@customElement` and the like. A decorated symbol's lines now start at its first decorator, so its chunk and symbol card show `@Component({ selector: ... })`. The decorator names are on the symbol's graph node (`code_context`), and a query that names one, such as `code_query "@Injectable"` or `which classes use @customElement`, ranks the symbols carrying it first. Existing projects re-parse their code files once on the next `openez index` or query.
- Components used in markup are linked like calls, so `what calls Button` lists where a component is rendered. In TSX and JSX, a component tag (`<Header />`, `<Layout.Logo />`) links to the component it names, through imports like any call; HTML elements are ignored. This covers React, Next.js, Solid and Qwik. In Vue, Svelte and Astro templates, component tags (`<Child />`, and `<child-item>` in Vue), event handlers (`@click="save"`, `on:click={open}`, `onclick={open}`) and calls in expressions (`{{ total() }}`, `:title="format(x)"`, `{format(x)}`) link to what the script imports or defines; in a Vue Options API component they reach its members. Template references leave from the component itself: each `.vue`, `.svelte` or `.astro` file without an `export default` gets a symbol named after the file (`Parent` for `Parent.vue`), which `import Parent from "./Parent.vue"` resolves to. Existing projects re-parse their code files once on the next `openez index` or query.
- Vue components written with the Options API get their members as symbols: each method, computed property, watcher, `data`, `setup` and lifecycle hook of `export default { … }`, `export default defineComponent({ … })` or `const Cart = defineComponent({ … })` is a symbol named after the component (`default.addItem`, `Cart.refresh`, `default.watch.items`), in `.vue` files and in `.ts`/`.js` files alike. `this.persist()` inside one links to the `persist` method, and a bare `save()` still links to the imported `save`. Before, these components were one `default` symbol and the calls inside their methods were lost. An object literal counts as component options only when it has a Vue option key (`methods`, `computed`, `watch`, `data`, `props`, a lifecycle hook, …). A computed property with `get` and `set` is one symbol over its getter. Existing projects re-parse their component files, and the `.ts`/`.js` files that look like component options, once on the next `openez index` or query.
- Vue, Svelte and Astro components get symbols and call edges. The scripts in a `.vue`, `.svelte` or `.astro` file (Vue `<script>` and `<script setup>`, Svelte module and instance scripts, Astro frontmatter and `<script>` tags, with `lang="ts"` honoured) are parsed like TypeScript and JavaScript files, with the file's own line numbers, so `code_query`, `code_outline` and `what calls X` find `addItem` in `TodoList.vue`. Imports and calls link both ways: a component calling a helper in `utils.ts` (also through a tsconfig alias such as `@/utils`), and a `.ts` or `.js` file importing a component or calling a function it exports. The template, styles and other markup stay searchable text with line numbers. Before, these files were plain text only (`.astro` was not indexed at all). Existing projects re-parse their component files once on the next `openez index` or query, even when they did not change.

### Fixed

- `code_query` is as fast as in 1.10.0 again. Since the token-savings fix it read and counted every selected file whole on each call, even for searches that log no savings, which added about 20 ms per query (excalidraw: 23 to 42 ms for name questions). It now counts only when the savings are logged (MCP calls and `openez query --json`), and saves each file's count in the index the first time, so later calls read a number instead of counting again. An edited file is counted again; the saved savings numbers are the same as before.
- Indexing a large project no longer holds the whole project in memory. Every changed file, its chunks and its search rows were kept until one write at the end, so memory grew with the size of the change: 6.7 GB for a first index of 352 MB of source. Files are now read, parsed and written in batches of up to 32 MB or 2,000 files, each in its own transaction; the same index peaks at 1.3 GB, and 1.5 GB at twice the size, in the same time. An interrupted first index keeps the batches it finished. `OPENEZ_INDEX_BATCH_BYTES` and `OPENEZ_INDEX_BATCH_FILES` change the batch size.
- `openez remove` (and removing a workspace from the dashboard or the MCP `remove_workspace` tool) no longer deletes OpenEZ's shared `~/.openez` folder when the workspace is the home folder. That workspace keeps its index in `~/.openez`, next to the registry, the master key, the agent hooks and downloaded models, and removing it deleted the whole folder. Only the workspace's own files (`index.sqlite` with its WAL files, and `workspace.json`) are deleted now; for any other project the whole `.openez` folder is still removed.
- An agent opened in a project you never registered, somewhere under your home folder, no longer indexes and searches your whole home folder when the home folder itself is registered. The MCP server (at startup and for read tools without a scope), the query commands and the prompt hook found the home folder's `~/.openez/workspace.json` by walking up from the project and used that workspace; one such MCP server indexed 225,933 files and 4.2 million chunks and grew past 25 GB. A workspace at or above the home folder is now used only from the home folder itself, so the project says it is not indexed until you run `openez init` there. Registered projects under home, their subfolders and registered non-Git folders are found as before.
- The dashboard's graph page is readable in light mode. The page is always drawn on a dark canvas, but its header, side panels and inspector took their text colours from the light theme, so most labels were dark text on a dark background. The page now uses the dark theme colours whichever theme is chosen.
- `code_query` answers are no longer cut short at the default budget. The context was packed to the whole `maxTokens`, but the JSON response (escaped code, the sources list, the metrics) is up to a third larger, so on the OpenEZ repository 9 of 10 questions came back trimmed mid-snippet and were logged with no token savings. It now packs again into the share that fits when the first answer would be cut; on the same 10 questions none is cut and every one logs its savings.

- The dashboard's "Context avoided" (tokens saved) no longer overstates savings. Each file in a result is now counted once, read whole from disk with the same tokenizer as the response. Before, it added up the stored chunks, and a class and each of its methods are separate chunks over the same lines, so a file with classes or nested functions could count nearly twice its size; on the OpenEZ repository ten queries logged about 33% more than the files hold. Searches from the web UI and `openez query` are no longer logged either, so the totals count only MCP `code_query` calls from agents. Queries logged before this release keep their old numbers.
- The dashboard's Settings page gives the MCP setup that works. It told Claude Code users to add the server to `~/.claude/settings.json`, which Claude Code does not read MCP servers from, and every snippet started the server from a source checkout (`pnpm --dir /path/to/openez mcp`). It now points at `~/.claude.json`, names the `openez setup` command for Claude Code, Codex and OpenCode, and shows the same `openez serve --mcp` entries as the README.
- The dashboard's Benchmark page says which workspace its numbers belong to and has a workspace picker. Before, it silently showed the first registered workspace. The choice is kept in the address (`/benchmark?workspaceId=...`).
- When a workspace's query metrics can't be read, the Benchmark page shows an error instead of zeros, which looked like a workspace with no queries or no savings.
- The dashboard works in a narrow window (under 768 pixels wide, such as a phone or a split screen). The sidebar turns into a drawer there, but the only button that opened it was inside the sidebar, so no other page could be reached and the new-version line in the sidebar was hidden. A bar at the top now opens it, and choosing a page closes it again. The Overview and workspace pages no longer run off the right edge when a table is wider than the window.

## [1.10.0] - 2026-12-18

### Added

- `.sql` files are indexed. Each `CREATE` table, view, function, procedure, trigger, index, type, sequence, schema or package becomes a symbol with its own line range, and so does `ALTER VIEW`, `FUNCTION`, `PROCEDURE` or `TRIGGER` (as written in T-SQL migrations), so `code_query` finds `get_customer_total` or `dbo.ArchiveOrders` by name; T-SQL `GO` batches and MySQL `DELIMITER` blocks are handled. The rest of the file (inserts, grants, `ALTER TABLE`) is indexed as plain text. SQL symbols have no call edges. Existing projects pick up their `.sql` files on the next `openez index` or query. A `.sql` file that a custom `include` pattern already indexed as plain text keeps its old chunks until it changes or you run `openez reindex <path>`.
- HTML, Vue, Svelte, Razor (`.razor`, `.cshtml`), XAML, `.csproj`, XML, Gradle, Protocol Buffers and shell scripts (`.sh`, `.bash`) are indexed as searchable text, and so is `Dockerfile` (and `*.dockerfile`). Before, the scanner skipped them, so `code_query` found nothing in a Blazor page, a Vue template or a build file. Their content is split into line windows and comes back with line numbers; they get no symbols or call edges. Like source code, they are skipped above 2 MB (`index.max_code_file_bytes`, never past `index.max_file_bytes`). XML files with secret-looking names stay excluded. Existing projects pick these files up on the next `openez index` or query.

### Changed

- Calls to overloaded methods and functions in Java, C# and C++ are linked by argument count. A call links to every overload whose parameter count fits the arguments it passes, counting varargs, `params`, default values and C++ `...`, so `gson.toJson(obj)` now lists its callers (531 in the gson repository, 0 before). When several overloads take the same number of arguments, the call links to each of them, and the symbol card and `openez callers` mark that caller `(fits N overloads)`; `--json` adds `overloads`. A call made inside one of several same-named overloads now leaves from that overload, not from the last one with the name (C# dropped those calls before). Existing indexes re-parse their code files once on the next index or query.
- When a name matches several symbols (the same method in two classes, overloads, the same function in two files), the symbol card now opens with `Ambiguous: N symbols match "X"`, says how the one shown was picked, and lists up to 20 other matches with their file and line range, marking overloads, followed by a count of any more. `openez callers` lists the other matches too, and its `--json` output adds `definitionCount` and `otherDefinitions`. Ask for one with `path:line` (`src/Orders.cs:42`), which `code_query`, `code_context` and `openez callers` now accept, or with `path#name`.

### Fixed

- Methods can be looked up by their bare name. `code_query "Validate"`, `what calls Validate`, `openez callers Validate` and `code_context` found nothing for a method, because methods are stored as `Class::Method`; only top-level functions and types matched. C#, Java, C++, Kotlin, Swift, Dart and other languages where nearly everything is a method were hit hardest. `Class.Method` now matches `Class::Method` too. A bare name that matches more than 10 methods (such as `Handle` in a large project) still gives search results without a symbol card.
- C# overloads each point at their own code. Before, every overload of a method showed the source and lines of the last one. Existing indexes rebuild their graph once on the next index or query; no files are parsed again.
- Search results from C#, Java, C, C++, Zig, PHP, Kotlin, Swift and Dart files now show line numbers and get the same ranking boost as other code files.
- Other definitions listed on a symbol card show their line numbers instead of `path:?`.
- Calls made through a field, a property, a parameter or a local variable are linked to the right method when the receiver's type is certain from the same file, in every language with classes: `this.store.save()`, `self.store.save()`, `@store.save`, `_store.Save()`, `$this->store->save()`, `store->save()`, `s.flush()` after `s = new Store()`. Before, these calls got no edge in Python, Ruby, Rust, C++, C# and Java, and in the other languages only when the method name was unique in the project, so `what calls Store.save` missed callers whenever another class also had a `save`. A receiver whose type is not certain (inherited fields, generics, factory results, untyped parameters) is left unlinked rather than guessed. Ruby calls without parentheses (`check`) and on instance variables are now recorded at all. Existing indexes re-parse their code files once on the next index or query.
- The graph step no longer lifts code that uses a match above the match itself; code whose own text match already ranks higher keeps its place. That step lifts files linked to the top results, and since calls through parameters are now linked, a question like "where are tasks run after the response is sent" in FastAPI put three tutorials that call `BackgroundTasks.add_task` above `fastapi/background.py`, pushing it out of the top five. A caller, importer or subclass of a top result is now lifted at most to just below it; code that a top result calls can still rise above it, so a matching test still lifts the implementation it tests. Nothing to do; no reindex.
- Project and build files (`.csproj`, `.gradle`, `.xml`) no longer crowd out code. They are named after the module they build and repeat its words in a few short lines, so in eShop a question like "how is an order created" put `Ordering.API.csproj` and `Ordering.Domain.csproj` in the top six beside the code; across ten C# questions they took 9 of the 60 top-six places. Now they are skipped by the file name match and rank at half weight in text search, unless the question is about the build (it names `build`, `package`, `dependency`, `reference`, `plugin`, `sdk`, `nuget`, `maven`, `gradle`, `pom`, `msbuild`, `csproj` or `xml`), so "which packages does Ordering.API reference" still finds the `.csproj` first. Nothing to do; no reindex.

## [1.9.1] - 2026-12-17

### Changed

- `openez index` and `openez watch` no longer register the folder they run in. Like `openez reindex`, `openez embed` and the MCP server, they work only on a project registered with `openez init` or `openez setup <agent>`; run from a subdirectory, they use the project around it, and in an unregistered folder they exit with a hint to run `openez init`.
- Commands that check the project for changes (queries, `openez index`, the watcher) scan faster: an ignore pattern that ends in fixed text, such as `*.pem` or `.env`, is tried only on paths that end with that text. The 1.9.0 secret-file and nested `.gitignore` rules had made each scan up to 80 ms slower on mid-sized repositories; a scan is now faster than in 1.8.0. Which files are indexed does not change.

### Fixed

- An MCP tool call that fails, such as a `path` outside the current project, a project that is not indexed yet or arguments out of range, now comes back as a tool result marked as an error, with the message and its hint, so the agent can read it and change the call. Before, it came back as a protocol error, which an agent may show only as a failed call. Refusals such as a disabled admin tool or a file that is not in the index are marked as errors too. An unknown tool name is still a protocol error.
- The web dashboard's changelog page is no longer empty in the standalone `openez` binary and the npm package: the binary now carries `CHANGELOG.md`. A source checkout no longer picks up the `CHANGELOG.md` of the folder it runs in.
- `openez memory list`, `openez status` and other read-only commands no longer write to `.openez/index.sqlite` when the index is already current.
- Results from JSON config files show their line numbers instead of `?-?`. Files indexed before get them once they change or after `openez reindex <path>`.

## [1.9.0] - 2026-12-17

Several defaults change for security: the MCP server only works on projects you registered, tools stay inside the current project, and common secret files and very large files are skipped. Read the Security section before upgrading, then run `openez reindex <path>` on each project so skipped files leave the index and the `oxc-v8` rows rebuild.

### Security

- The MCP server no longer registers a folder on its own. It indexes and watches only a project registered with `openez init` or `openez setup <agent>`; `openez setup <agent>` now registers the Git repository root it runs in. Otherwise the server logs a line asking you to run `openez init`.
- MCP tools reach only the current project by default. A `workspaceId`, `workspaceIds`, `path` or `paths` naming another project is refused, `list_workspaces` shows only the current project, and the "only one workspace is registered" fallback is off. Turn cross-project access back on with `openez config set mcp.cross_workspace true` or `OPENEZ_MCP_CROSS_WORKSPACE=1` (the variable wins).
- A `.openez/workspace.json` shipped inside a repository is ignored unless its `rootPath` is the project folder that holds that `.openez` and the registered workspace with its ID has that same root, so a cloned repository cannot point the agent, or `openez embed`, at another project.
- A symlinked `.openez` directory, or a symlinked `index.sqlite` (and its `-wal`, `-shm`, `-journal` files) or `workspace.json`, is refused instead of written through.
- `.openez/` is added to `.git/info/exclude` instead of the tracked `.gitignore`.
- Indexing skips common secret files by default: `.env` files (`.example`, `.sample` and `.template` are kept), keys and certificates, SSH private keys, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `appsettings*.json`, `config/database.yml`, Spring profile files, `wp-config.php`, `local_settings.py`, Firebase and Google Cloud key files, kubeconfig files, Terraform state and vars, Docker Compose files, and config files named like passwords, tokens, keys or secrets. The README lists the patterns. Run `openez reindex <path>` to drop ones indexed before.
- `.openezignore` accepts `!pattern` lines to index a default-skipped file again (for example `!docker-compose.yml`); they cannot override `.gitignore`. Nested `.gitignore` files are honoured on every scan path, including folders outside a Git repository.
- Source code files larger than 2 MB and other files larger than 4 MB are skipped and listed by `openez index`. Parsing a dense generated code file costs far more memory than reading text of the same size. Raise them with `openez config set index.max_code_file_bytes <bytes>` and `openez config set index.max_file_bytes <bytes>`; a code file is never allowed past `index.max_file_bytes`, so raising the code limit above 4 MB needs both.
- The web dashboard accepts requests only from its own page: the Host must be loopback with the server's port, writes need the server's own Origin or Referer, and every `/api` request needs the per-run `X-Openez-Token` from the page. Scripts calling the dashboard API need that header. The Vite dev port 5173 is accepted only in dev mode, and the Vite dev server injects the token only when it listens on loopback (not with `vite --host`).
- `memory_recall` returns each note inside `untrustedNote` with a notice, so agents treat notes from earlier sessions as information, not instructions. `memory_write` limits a note to a 200-character title, 4000 characters of content and 20 tags of 50 characters.
- Updated hono, @hono/node-server, the MCP SDK, zod (now 4.x), seroval and Next.js; `pnpm audit --prod` reports no known vulnerabilities. Removed the unused toml and js-yaml dependencies.
- `install.sh` and `install.ps1` no longer set up every agent they find on the machine. Name the agent to set it up (`curl -fsSL … | sh -s -- claude`, or in PowerShell an argument or `OPENEZ_AGENT`); otherwise they print the next step.
- Release archives carry GitHub build provenance attestations and the npm packages are published with npm provenance. When a signed-in GitHub CLI with the `attestation` command is available, the install scripts check the attestation with `gh attestation verify` and refuse a version after 1.8.0 that fails it. Without a usable, signed-in `gh` (not installed, signed out, or too old for `attestation`), or for 1.8.0 and older, they say so and install after the SHA-256 check only.
- The release workflow gives each job only the permissions it needs, passes the npm token only to the publish steps, and pins every GitHub Action to a commit SHA, kept current by Dependabot.

### Added

- `openez memory list` and `openez memory rm <id>` to review and delete saved notes.
- `openez config` keys `mcp.cross_workspace`, `index.max_file_bytes`, `index.max_code_file_bytes` and `index.serial_parse_bytes`.
- `SECURITY.md`: how to report a vulnerability and what OpenEZ protects against.

### Changed

- When files are parsed in worker threads, those larger than 512 KB are parsed by one worker at a time, and under Bun the worker frees that file's syntax tree before the next large file starts, so several large generated files no longer build their trees at once. Smaller files are still parsed in parallel. With four dense 1.9 MB TS files, peak memory fell from 1.0–1.3 GB to about 0.7 GB, and parsing them took about 1.5 seconds longer on four cores; index time on the four benchmark repositories did not change. Change the size with `openez config set index.serial_parse_bytes <bytes>`.
- Files that the native parser does not take (everything except Python, Go, Rust, Ruby, C#, C++ and Java, such as TS/JS, Markdown, config, CSS or PHP files) are parsed in a pool of worker threads (largest files first) when an index run has at least 64 of them, in the CLI bundle and the standalone binary alike. `OPENEZ_PARSE_WORKERS=<n>` sets the pool size; `0` or `1` parses on the main thread.
- The oxc AST walkers no longer allocate an `Object.entries` array per node (about 4.8x faster per walk).
- TS/JS files with a line longer than 20,000 characters (generated or minified code such as base64 WASM wrappers) skip the AST parse and get plain text chunks.
- README and the npm package README: an Agent setup section for every supported CLI agent (command, config file it writes, how to check it, manual configuration), and the npm README no longer says Bun is required. Platform packages get a README pointing to @openez-graph/cli.
- Landing: the benchmark page and the home comparison are drawn as charts; the language list includes C, Zig, PHP, Kotlin, Swift and Dart.

### Removed

- `openez setup windsurf`. Windsurf runs only inside its IDE, and OpenEZ setup now covers terminal agents only. An existing `~/.codeium/windsurf/mcp_config.json` entry is left as it is; delete the `openez` server there by hand if you no longer want it.

### Fixed

- Parsing a large TS/JS file no longer takes minutes: symbol line numbers and nested-symbol checks were quadratic in file size. A generated 1.9 MB file with 29,000 functions now parses in under a second instead of about 66 seconds.
- TS/JS code outside functions and classes (`describe`/`it` blocks, exported constants, top-level statements) is now chunked and searchable; import lines are left out. Run `openez reindex <path>` so `oxc-v8` rows rebuild.
- Release workflow: npm publish read `npm-packages/cli-*` as a GitHub shorthand and failed for v1.8.0. Packages are now published by path, versions already on npm are skipped, and the workflow can be run by hand with a tag to publish only the npm packages of an existing release (executables come from that release, checksums verified).
- A graph built while a full reindex was running was kept as current, with symbols missing; it is now rebuilt from the finished index.
- `openez watch` and the MCP server's watcher no longer re-index after their own writes to `.openez/` (one edit could start several runs).
- Removing files in an incremental index no longer scans the full-text index once per chunk (deleting a 300-chunk file: about 2.1 s to 50 ms).
- File name search no longer rebuilds its path data on every query (30,000 files: 163 ms to 29 ms).
- `openez setup <agent>` run from a subdirectory of a Git repository writes the agent's instructions and hooks at the repository root, where it registers the project, instead of in the subdirectory. Outside a Git repository it now says that nothing was registered and how to index the folder. Its output shows the project and the server command instead of the CLI's install folder.
- CLI errors print only the message (`OPENEZ_DEBUG=1` adds the stack) instead of lines of bundled source in the standalone executable. `openez init`, `index` and `watch` refuse a symlinked `.openez` before registering the folder, and `openez init` lists skipped large files like `openez index`.
- Install scripts: extracted files belong to the user running the script, a failed agent setup points to `openez setup --help`, and both scripts check build provenance for a version string they cannot read as a release version instead of treating it as an old release.
- The MCP server and CLI no longer fail when a project's `.openez/workspace.json` is not a valid config (a half-written or hand-edited file); they fall back to the registry.
- Install scripts treat a GitHub CLI older than 2.68, which cannot run `gh attestation verify --source-ref`, like a missing one (SHA-256 check and a notice) instead of refusing to install.
- `pnpm dev` with `vite --host` no longer serves the dashboard's dev API token file, or this repository's own `.openez` index, to the network.

## [1.8.0] - 2026-12-16

Run `openez setup <agent>` again after upgrading so the MCP entry moves to where the agent reads it.

### Added

- Install without Bun or Node: `install.sh` (macOS, Linux) and `install.ps1` (Windows) download the standalone executable for the platform from the latest GitHub release, check its SHA-256 and put it in `~/.local/bin` or `%LOCALAPPDATA%\openez\bin`. `@openez-graph/cli` on npm now ships the same executables through per-platform packages (`@openez-graph/cli-darwin-arm64`, `-darwin-x64`, `-linux-arm64`, `-linux-x64`, `-win32-x64`) and falls back to the Bun-based bundle elsewhere. Each release also carries a Scoop manifest. macOS executables are ad-hoc signed in CI, so Apple Silicon runs them and installs through curl or npm are not blocked by Gatekeeper. `.github/workflows/release.yml` publishes all of this when a `v*` tag is pushed.

- Dart (`.dart`): classes, mixins, enums, extension types, functions, methods and constructors become symbols (`Cart::add`, named constructors as `Point::clamped`), and extension members join the type they extend (`String::slug`). Names starting with `_` are not exported. `import` and `part` become imports edges, with `package:<name>/path.dart` resolving to `lib/path.dart` of that package. Calls resolve to a single workspace symbol: bare calls, `this.m()`, `Type.m()`, `Type()`, `prefix.f()` through an import prefix, and `v.m()` where `final v = Type()` earlier in the scope. A bare call or a `Type.m()` call only reaches files the caller imports, directly or through their `export`s, so `Uri()` from `dart:core` never links to a workspace class named `Uri`. Members inherited from a superclass or mixin are not linked. npm has no loadable WASM build of the Dart grammar, so `packages/indexer/grammars/tree-sitter-dart.wasm` is built from upstream commit 0038280 by `scripts/build-grammars.sh`.
- C (`.c`): C sources are indexed as their own language with the C grammar (they were skipped before). Functions, structs, unions, enums and typedef names become symbols, `#include "file.h"` becomes an imports edge, and calls by name resolve to a single function, preferring a `static` function in the same file and reaching functions defined in other `.c` files or in headers. Headers (`.h`) stay with the C++ grammar because C and C++ share them.
- Kotlin (`.kt`, `.kts`): classes, interfaces, enums, objects and functions become symbols (`Cart::add`; companion object members belong to their class, extension functions are named after the type they extend: `Cart::describe`). `import pkg.Name` becomes an imports edge to the file that declares `Name`. Calls resolve uniquely through bare calls (including members of the enclosing class), `this.m()`, `Type.m()`, `Type()`, and `v.m()` where `val v = Type()` earlier in the same function. Standard-library names such as `check` or `println` only reach a function of that name in the same file.
- Swift (`.swift`): structs, classes, enums, protocols, functions and `init` become symbols, and extension members join their type (`Point::doubled`). Calls resolve the same way as Kotlin (`self.m()`, `let v = Type()`). Swift imports are modules, so they add no file edges. npm has no usable WASM build of the Swift grammar, so `packages/indexer/grammars/tree-sitter-swift.wasm` is built from the upstream 0.7.4 tag by `scripts/build-grammars.sh` and ships with the CLI and the standalone executable.
- PHP (`.php`): functions, classes, interfaces, traits, enums and methods become symbols (`Cart::add`), `require`/`include` of a literal path becomes an imports edge, and calls resolve uniquely through `f()`, `$this->m()`, `self::m()`/`Type::m()`, `new Type()`, and `$var->m()` where `$var = new Type()` earlier in the same function.
- Zig (`.zig`): functions, structs, enums, unions and `test` blocks become symbols (`Point::init`), `@import("file.zig")` becomes an imports edge, and calls resolve to a single workspace symbol or not at all: bare calls, `self.method()`, `Type.method()`, and `alias.function()` when the name is unique. The grammar runs as WASM and is embedded in the standalone executable.
- `openez setup gemini` writes the MCP server to `~/.gemini/settings.json`, the OpenEZ block to `GEMINI.md` and a SessionStart reminder hook to the same settings file.
- `openez setup antigravity` writes the MCP server to `~/.gemini/config/mcp_config.json`, which the Antigravity CLI (`agy`) reads.
- `openez setup cursor` writes the MCP server to `~/.cursor/mcp.json`, which the Grok Build CLI (`grok`, formerly Cursor) loads through its Cursor compatibility source.
- `openez setup kiro` writes the MCP server to `~/.kiro/settings/mcp.json`, which Kiro CLI (`kiro-cli`) reads.
- `openez setup copilot` writes the MCP server to `$COPILOT_HOME/mcp-config.json` (default `~/.copilot`), which GitHub Copilot CLI reads, and a SessionStart reminder as the user hook file `hooks/openez.json`.
- `code_query` answers symbol questions in one call. A query that is a symbol name, `path#symbol`, `what calls X`, `what does X call` or `where is X defined` starts with a symbol card: the definition's location and numbered source, every caller with the line of its call (`path:line caller`), what the symbol calls, and other definitions of the same name. The card uses at most half of `maxTokens` and says which lines to read when the body does not fit. The result also carries the same data as a `symbol` field. `code_context` stays for structured JSON and related files.
- `openez query "<question>"` and `openez callers <symbol>` run `code_query` and the caller list from the shell, for agents whose MCP server is not loaded. Both update the index first and print only the answer (`--json` for structured output).
- `openez setup claude` now also adds a UserPromptSubmit hook that puts one short OpenEZ line before each prompt in an indexed project (about 35 ms, nothing for slash commands or short replies), and allow rules in `~/.claude/settings.json` for the read-only OpenEZ tools and `openez query`/`openez callers`, so they run without a permission prompt. Tools that write or delete still ask. The MCP server marks `code_query` with `anthropic/alwaysLoad`, so Claude Code loads it upfront instead of behind tool search.
- The OpenEZ block that setup writes to `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` now says to call `code_query` before grep, not to repeat its search with grep or a search subagent, to use `openez query` when the MCP tools are not loaded, and to fall back to normal tools when a project is not indexed.
- Code snippets in `code_query` are shown with line numbers (`42<TAB>code`) when the file on disk still matches the index, so agents can cite and edit lines without reading the file first.
- `code_query` starts its answer with a warning line when a file it returns, or a caller it lists, changed or was deleted after the last index update (for example, edited in the seconds before the query), and lists those files in `staleFiles`. A file that was only touched is not reported.
- `openez init`, `openez reindex`, `openez watch`, the `index_workspace` tool, the MCP server's first index and its opt-in watcher, and the web UI's reindex now build the call graph right after indexing, so the first graph-aware query no longer waits for it. On excalidraw, `openez init` takes about 3.7 s instead of 2.9 s, and the first `openez callers` call after it 0.46 s instead of 1.0 s. A graph build failure is logged and retried on the next query. `openez index` still leaves the graph to the next query, so a one-file update stays fast.
- `openez init` and `openez setup` detect a translated docs tree (`docs/en/` next to two or more language folders, as in mkdocs projects) and say so. A new `.openezignore` lists the translation folders commented out; nothing is skipped until you uncomment them. On fastapi, indexing English only raised concept-question Recall@5 from 0.75 to 0.83.
- `bun benchmarks/scripts/perf-check.ts` (also `pnpm benchmark:perf`) measures full index, first graph query, one-file update, index size and `code_query` p50/p95 on the benchmark repos and fails when a value is clearly worse than `benchmarks/results/perf-baseline.json`. Run it before each release.
- Trial: `pnpm build:binary` (`bun apps/cli/scripts/build-binary.ts`) builds a standalone executable for the machine it runs on (Linux x64/arm64, macOS x64/arm64, Windows x64) with `bun build --compile`. It embeds the Bun runtime, the native addon, oxc-parser, the tree-sitter WASM fallback, the SQLite templates and the web dashboard, so `openez init`, `query`, `callers`, `serve --mcp`, `serve --web` and `setup claude` run on a machine without Bun or Node. `setup` then points agents at the executable itself, and hook scripts run through it. About 139 MB on linux-x64; index and query speed match the Bun build. The `binary` workflow builds and smoke-tests it on all five platforms on pushes to `beta` (workflow artifacts only). `apps/cli/scripts/sign-macos.sh` signs and notarizes a macOS build with a Developer ID. Install scripts and releases are unchanged.
- Writing the call graph is faster: foreign key checks are done once for the whole edge table instead of per row (graph build on excalidraw about 700 ms to 590 ms).
- The graph now records inheritance: `extends` and `implements` edges for TypeScript and JavaScript classes and interfaces (including `import type` targets), and `extends` edges for Python base classes. For a class or interface, `code_query` lists what it extends or implements and what extends or implements it, and answers `what extends X`, `what implements X` and `subclasses of X`. `graph_neighbors` can filter on the new edge types. On excalidraw this finds all 20 in-repo inheritance links; on fastapi 113 of about 114.
- `new Foo()` counts as a call of `Foo`, so a class lists where it is constructed (254 more call edges on excalidraw).
- Upgrading rebuilds the graph once on the next index, so existing indexes pick up these changes without a full reindex.

### Fixed

- A function's caller card shows the line of its call, not a line where the name only appears: a recursive function's own declaration line and whole-line comments are skipped.

- Go method calls on a value now become call edges. `x.Method()` resolves through the value's type when the source shows it: a parameter or receiver, `var x T`, `x := &T{}`, `new(T)`, a type assertion, the first result of a workspace function (`e := store.NewEngine()`), or a struct field, with methods promoted from embedded structs. With no type in sight, a camel-case method name of 8 or more characters declared once in the workspace is used, inside the caller's package or one it imports, but never for values of outside types, packages outside the workspace (`binary.PutUvarint`), names the workspace also calls on outside types, or from non-test code into `_test.go` files. Receiver calls (`h.flush()` in a method of `*Head`) also reach methods declared in another file of the package. On prometheus, caller recall went from 0.857 to 0.985 at precision 1.0.
- Rust callers are far more complete. Calls written inside macro arguments (`assert_eq!(f(x), y)`, `vec![make(1)]`, `format!("{}", g())`) are now call edges. Method calls on a receiver resolve through its declared type (`cx: &mut EditorTestContext`, `let x = Type::new()`), and, when the source names no type, through a method name defined once in the workspace, but only for multi-word names that are not std-style (`as_*`, `unwrap_*`, `read_to_string`, …), in a crate the caller depends on by path, and not for names the workspace also calls on a dependency's type. Calls on a call result (`a().f()`) are now kept as `_.f` and resolve the same way inside the method's own crate. `other_crate::path::f()` resolves through another workspace crate's library root, `Type::f()` reached through a glob import resolves when `Type::f` exists once, and a free function brought in by `use super::*` resolves within the crate. Cargo `[lib] path` and `[lib] name` set a crate's root and name, a crate root owns its own directory for `mod x;`, and a git or registry dependency that shares a workspace crate's name stays external. On the zed repository (240 crates), caller recall went from 0.65 to 0.995 at precision 1.0; excalidraw and fastapi are unchanged.

- A function that calls itself now lists itself as a caller (`walk()` inside `walk`, `self.size()` inside `Tree.size`, `this.run()`, `Self::mk()`, and a bare call to the enclosing method in Java, C#, C++, Ruby, Kotlin, Swift and Dart). Parsers used to drop every such call, so fastapi caller recall was 0.938; it is now 1.000. A call that only resolves to its caller by name, such as `self.items.len()` inside `len`, still adds no edge. Go calls through a receiver field (`g.f.Close()` inside `G.Close`) are no longer qualified as the receiver's own method, and Swift calls after a binary operator (`n * fact(n - 1)`) are no longer lost.
- On Windows, a scan with an explicit include list returned file paths with `\` (`src\keep.ts`) while the native scanner returned `src/keep.ts`. Stored paths now always use `/`.
- `openez setup claude` writes the MCP server to `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`), the user-scope file Claude Code reads, instead of `~/.claude/settings.json`, which Claude Code ignores for MCP servers. The stale entry in `~/.claude/settings.json` is removed.
- `openez setup devin` writes the MCP server to `~/.config/devin/mcp_config.json` (`%APPDATA%\devin` on Windows) and removes the old entry from `config.json`; the SessionStart hook stays in `config.json`.
- `openez setup opencode` keeps an existing OpenCode 2 `mcp.servers` layout, edits `opencode.jsonc` when that is the only global config, and never adds a second file.
- `openez setup codex` honors `$CODEX_HOME`.
- The MCP server command that setup writes always runs under Bun. From a source checkout without a build it used `tsx` on Node, which cannot load `bun:sqlite`, and a source run of `serve --mcp` also failed on the missing build id, so agents saw the server exit before the handshake.
- Setup no longer replaces an agent config it cannot parse with an empty file; it stops with an error and leaves the file untouched.
- Setup keeps comments in the configs it edits: `//` and `/* */` comments in JSON configs that allow them (Gemini CLI `settings.json`, `opencode.jsonc` and others) and `#` comments in Codex `config.toml`. Only the changed entries are rewritten.
- Setup checks every config file it will edit before writing any of them, so a broken file stops it with a one-line error and no half-finished setup. Config files are replaced atomically and keep their permissions; symlinked configs are written through the link.
- `code_context` now finds callers that were missing: TypeScript/JavaScript imports of workspace packages (`import { x } from "@scope/pkg"` in a monorepo) resolve through the package's `package.json` (`exports`, `source`, `main`, `src/index`), and a bare call inside a class method no longer resolves to a same-named method of that class. On excalidraw, `calls` edges grew from 4,872 to 7,448 and `mutateElement` callers from 10 to 18. Run `openez reindex <path>` to rebuild an existing graph.
- `code_context` and `graph_neighbors` read each edge type and direction with its own limit, so `defines`/`imports` edges no longer push out callers, and `graph_neighbors` filters `edgeTypes` before the limit.
- Code chunks split from a long function or class now carry their own start and end lines instead of the whole symbol's start line, which was wrong for about 15% of code chunks on excalidraw. Run `openez reindex <path>` to fix an existing index.
- TypeScript/JavaScript callers no longer miss calls made outside a named function. Calls in top-level code, test callbacks (`it("…", () => …)`) and object literals passed to calls (`register({ perform: () => … })`) are listed as the file's `top-level code` with every call line (`- app.test.ts:12,40 top-level code`), and calls in a class field belong to the class. A call on a variable (`scene.replaceAllElements()`, `this.app.scene.update()`) links to the workspace method when exactly one class method has that name, except for built-in method names (`push`, `map`, `append`, …), browser objects (`ctx`, `document`) and objects imported from packages outside the workspace. On excalidraw, callers found for 17 checked symbols rose from under half to 99% of the call sites the TypeScript compiler reports, with 99.6% of listed callers correct. Run `openez reindex <path>` to rebuild an existing graph.
- Indexing Python is much faster on files with very long expressions. Splitting the source into statements was quadratic in a statement's length, so one 7,300-line FastAPI test file took 14 seconds; parsing all 1,243 Python files of FastAPI went from 22 seconds to 2.
- A name shared by several symbols no longer silently picks one: `code_context` uses the most-called definition, lists the others in `otherDefinitions`, and accepts `path#symbol` (or `path:symbol`) to choose one; `graph_neighbors` starts from every match.

## [1.7.1] - 2026-11-07

Run `openez prune` after upgrading to list workspaces that earlier versions left in the registry.

### Added

- `openez prune` lists registry entries whose directory no longer exists (deleted worktrees, temp dirs) and, with `-y`, removes them. A `/` entry left by an earlier version is included.

### Changed

- MCP startup registers and indexes its working directory only when it is inside a git repository, and registers the repository root instead of a subdirectory. Hosts that launch the server from `/`, `~/.codex`, `$HOME` or a temp dir no longer create workspaces there; run `openez init <path>` to index such a directory. A repository rooted at `$HOME` is skipped.

### Fixed

- A registered workspace with root `/` no longer breaks `/api/memories` and `/api/documents` with "Workspace root path does not exist". The dashboard, documents, memories and metrics now choose their workspace through one check that skips an unusable root.
- `openez init`, `index`, `watch` and the MCP server refuse the filesystem root as a workspace root instead of registering it.

## [1.7.0] - 2026-11-06

Run `openez reindex <path>` after upgrading: symbol extraction changed (`oxc-v6`).

### Added

- `.openezignore`: a root file with `.gitignore` syntax for paths that stay in Git but should not be indexed. `openez init` and `openez setup <agent>` create one with common patterns when the project has none, and never overwrite an existing file.
- `code_query` ranks files whose name the question spells out, so "React Query client" finds `lib/query/queryClient.ts`.
- `code_query` ranks the file defining an exact symbol name first, including members found by bare name (`connect_or_spawn` finds `DaemonClient::connect_or_spawn`).
- `code_query` answers "what calls X" and "what does X call" from the call graph, including calls from functions nested inside X.
- `openez setup claude` adds a project hook that reminds the agent once per session to try `code_query` before grepping. `openez setup codex` and `openez setup devin` add the same reminder at session start; Codex runs it only after you trust it with `/hooks`. None of them block a tool call.
- Truncated MCP responses report `metrics.fullResponseTokens`, the `maxTokens` value that would return the whole result.
- A comparison with Graphify on the benchmark page and in `BENCHMARK.md`.

### Changed

- After graph expansion, the best match, files defining a queried symbol, and documents keep their rank; graph neighbors reorder the remaining results.
- Graph neighbors are ordered by fewest connections first, so widely used utilities no longer take the limited slots.
- FTS queries match plain word stems: "truncated" finds `truncate` and "chunks" finds `chunk`. Generated `*.gen.*` files rank lower.
- Retrieval and chunking always use the built-in defaults, because per-project configuration was removed.

### Removed

- `brain.config.*` is no longer read. Use `.openezignore` to skip files. Indexing prints a warning if the file is still present.

### Fixed

- A `!` line in `.gitignore` (such as `!.env.example`) no longer makes a workspace index 0 files. Re-include lines are now ignored, so a file they re-include stays skipped.
- Components wrapped in a call, such as `const Row = memo(function Row() {})`, are now symbols; every call inside them was previously lost from the graph.

### Security

- Indexing no longer executes code: `brain.config.*` was evaluated when loaded, so indexing or opening an agent in an untrusted repository could run code from it.
- The web UI API rejects requests addressed to a non-loopback host (DNS rebinding) and writes from a non-loopback `Origin` (CSRF), which any open web page could previously send.
- `openez setup` no longer changes agent config files to mode 644, which could expose tokens stored in them. New files are created as 600 and existing files keep their mode.
- JSON, YAML, and TOML files named like credentials or secrets (`*credentials*`, `*secret*`, `service-account*.json`) are never indexed, so their contents cannot reach an agent.

## [1.6.1] - 2026-10-31

### Changed

- Workspace and registry SQLite connections now wait up to 30 seconds for the write lock instead of failing at once with `database is locked`.
- `openez status` and `list_workspaces` report a `running` index whose lease has expired (or has no lease) as `failed` with an "Index lease expired" message, and `openez remove` no longer warns that such a workspace is still indexing; the stored registry row is not modified and `openez index` can still claim it.

### Fixed

- Opening a workspace database no longer stalls for minutes when `chunks_fts` has drifted from `chunks`: the repair is set-based and convergent, removes NULL, orphaned, and duplicate FTS rows, then backfills missing ones. On a 24k-chunk workspace, the first open after reindexing one changed file went from 326 s to 62 ms.
- Incremental indexing no longer leaves stale FTS rows for replaced chunks, which triggered that slow repair on the next open.
- Indexing now writes trigger changes, chunks, and FTS rows in one transaction, so an interrupted or killed index keeps the previous index and a consistent FTS table instead of missing triggers and drifted rows.

## [1.6.0] - 2026-10-22

### Added

- Native Rust parser and file scanner binaries for Linux x64 GNU, macOS arm64, and Windows x64 MSVC, with tree-sitter and regex fallbacks on other platforms.
- Structured symbol extraction and workspace-aware call resolution for C++, C#, and Java.
- Binding-aware call graph resolution for TypeScript/JavaScript, Python, Go, Rust, and Ruby.

### Changed

- Removed symbol and call graph caps for JavaScript/TypeScript, Python, Go, Rust, and Ruby to retain larger code graphs.
- Run `openez reindex <path>` after upgrading to rebuild parser rows and graph artifacts for updated language indexers.

### Fixed

- Improved language-specific call resolution for imports, re-exports, namespaces, module paths, lexical scopes, and local shadowing; ambiguous and unresolved calls no longer create misleading edges.
- Reduced memory churn and fitting time for large MCP `diff_context` responses by avoiding tokenizer cache-hit LRU refreshes and batching structured trimming while retaining exact cl100k token budgets.

## [1.5.0] - 2026-08-26

### Added

- **CLI and MCP diff context** — `openez diff` and `diff_context` now report affected symbols, callers, callees, historical symbols, and deleted symbols across staged changes and Git refs.

### Changed

- **Diff scope and workspace contracts** — supports default tracked staged + unstaged changes, staged-only changes, Git refs/ranges, workspace selectors, structured multi-workspace responses, and token-bounded MCP output.

### Fixed

- **Diff correctness and readiness** — normalizes staged hunk coordinates, reads staged symbols from Git index blobs, avoids leaking working-tree dependency context, validates Git refs, preserves deleted-symbol counts, and surfaces structured historical-blob warnings.

## [1.4.0] - 2026-08-19

### Added

- **`code_outline` MCP tool** — retrieves a compact AST symbol hierarchy (functions, classes, methods, types) with line numbers and export flags for a single file, reducing token consumption by ~95% compared to full file reads. Supports TypeScript (oxc-parser), Python/Go/Rust/Ruby (tree-sitter), and fallback section chunking for Markdown/YAML/JSON/TOML. Resolves files by relative path, absolute path, dot-slash prefix, or unambiguous suffix match.
- **`code_outline` in agent setup instructions** — `openez setup codex/claude/opencode/windsurf/devin` now injects guidance to use `code_outline` before reading full files.

### Changed

- **Git diff scope contract** — documented `openez diff` staged/ref behavior, clarified that MCP `path`/`paths` select registered workspace roots, and noted that untracked files are excluded from this Git-diff phase.
- **`getFileOutline` path resolution** — uses `path.isAbsolute()` instead of `startsWith("/")` so Windows absolute paths (`C:\foo\bar.ts`) receive the same symlink realpath fallback as Unix absolute paths.
- **`getFileOutline` async realpath** — replaced `fs.realpathSync` with `fs.promises.realpath` to avoid blocking the MCP event loop on absolute-path cache misses.
- **AGENTS.md MCP Expectations** — `code_outline` classified as a single-workspace tool alongside `memory_write`, `index_workspace`, and `remove_workspace`.

### Fixed

- **Umami analytics ID** — reverted an unrelated `data-website-id` change introduced by the `code_outline` branch; main's Umami PRs (#27, #31) take precedence at merge time.
- **`getFileOutline` suffix disambiguation** — returns `null` when multiple files share the same basename suffix, preventing ambiguous outline lookups.
- **`getFileOutline` LIKE wildcard safety** — escapes `%` and `_` in suffix queries so wildcard characters in filenames don't cause false matches.
- **`outlineText` size formatting** — uses `String(sizeBytes)` instead of `toLocaleString()` to avoid locale-dependent formatting in the outline header.
- **Indexer `normalizeRelativePath`** — normalizes paths on document insert so Windows backslash paths are stored consistently.

## [1.3.1] - 2026-08-16

### Fixed

- **Reindex and DB open performance on large workspaces** — `openez status` and `openez reindex` on a 92K-chunk workspace (e.g. Zed) went from >8 minutes (100% CPU, never completing) to ~0.15s (status) and ~25s (reindex). Two root causes fixed:
  - **FTS repair scan on every DB open** — `initializeWorkspaceSchema` ran an O(n²) `LEFT JOIN chunks_fts` (chunk_id is UNINDEXED in FTS5) plus an orphan-cleanup `DELETE ... NOT IN` on every open, even when FTS was fully in sync. Now skips the expensive repair when a count + shape check confirms FTS is in sync, and only runs the full repair when counts diverge or orphaned rows are detected.
  - **FTS trigger storm during full reindex** — `resetIndexArtifacts` deleted 92K chunks with FTS triggers active, firing 92K triggered `DELETE FROM chunks_fts WHERE chunk_id = old.id` (each a full FTS shadow-table scan). Now drops FTS triggers and the FTS table before deleting chunks, then recreates an empty FTS table for the reindex to populate via `bulkInsertFts`.

## [1.3.0] - 2026-08-15

### Added

- **Ruby indexing** — tree-sitter WASM symbol extraction for classes, modules, methods, singleton methods, named lambdas, `class << self` nesting, and `require_relative` import edges.
- **Ruby and frontend language scanning** — `.rb`, `.rake`, `.gemspec`, CoffeeScript, Slim, CSS, SCSS, Sass, Less, and Haml files are now indexed; unsupported languages use fallback chunking.

### Fixed

- **Ruby graph extraction** — preserves calls inside ordinary assignments, qualifies `self` calls in class bodies, keeps regex fallback nesting correct, and aligns method export metadata with the AST parser.

## [1.2.0] - 2026-08-11

### Added

- **Lease-based indexing ownership** — indexing claims a 60-second lease with 15-second heartbeat. If the lease expires (e.g. process crash), another process can take over. Completion and failure writes are fenced by owner token — a stale owner cannot overwrite the status set by a newer owner.
- **Graph build warnings in MCP** — `code_query` response includes a `warnings` array when graph expansion fails, so callers see FTS-only results instead of silently missing graph expansion.
- **Web UI: Reindex button** — workspace detail page now has a "Reindex workspace" button with loading state and error display, triggering a full rebuild via `startIndexRun(workspaceId, "full")`.
- **Web UI: Build & Open Graph** — workspace detail page shows "Build & Open Graph" button when graph data is empty, or "Open Graph" when graph exists. Graph is built lazily on first access via `ensureGraphReady`.
- **Web UI: Local embedding model picker** — settings page now supports selecting local embedding model preset (`jina-code-static-256`) with server-side validation against `LOCAL_EMBEDDING_MODELS` catalog. Provider dropdown includes "OpenEZ local" option alongside OpenAI and Ollama.

### Fixed

- **MCP `code_context` validation** — removed misplaced `nodeId`/`label` guard that threw on every `code_context` call (schema requires `symbolOrPath`).
- **MCP truncation pairing** — `fitToTokenBudget` now drops whole result entries instead of emptying inner source arrays (`callers`, `callees`, `relatedChunks`, `sources`, `files`), keeping context and structured sources paired under token truncation.
- **Retrieval preflight** — `vectorSearch` checks `hasLegacyEmbeddings()` and active-model vector existence before calling `provider.embed`, avoiding wasted API calls for workspaces with legacy TEXT or no embeddings.
- **Optional tokenizer dependency** — `@huggingface/tokenizers` is now a dynamic import in `local-embedding.ts`, making embeddings truly optional. The static import forced the dependency on all core package consumers.
- **Lease-fenced index completion/failure** — `completeIndexing` and `failIndexing` check `index_build_owner` in the WHERE clause, mirroring graph build fencing. A stale lease holder can no longer overwrite the status set by a newer owner.
- **Authoritative schema initialization** — web server delegates registry and workspace schema creation to `@openez-graph/db` (`getRegistryDdl`, `getFullWorkspaceDdl`, `migrateRegistrySchema`), eliminating duplicated DDL and missing migrations (registry_meta, graph invalidation backfill).
- **Browser tokenizer boundary** — local embedding model catalog exposed via settings API (`localModels: string[]`) instead of direct `@openez-graph/core` import, preventing `@huggingface/tokenizers` from entering the Vite client bundle.
- **Strict TypeScript gates** — explicit type parameters on all `queryOptions` calls; test fetch mocks use `as unknown as typeof fetch` double cast.
- **Docs reconciliation** — corrected stale reindex docs (full reindex replaces chunks and removes vectors), documented `code_context` limit contract (50/workspace, max 200, token-budgeted), corrected watcher debounce from 250ms to 2s, documented MCP auto-sync as opt-in via `OPENEZ_MCP_WATCH=1`, documented `openez setup` AGENTS.md/CLAUDE.md instruction file mutation.

## [1.1.0] - 2026-08-10

### Added

- **`openez embed` command** — standalone embedding step separated from indexing. Run `openez embed [path]` after `openez index` to create vectors. Supports `--force` to rebuild vectors for the active provider/model.
- **Local embedding provider (`local`)** — zero-config in-process embedding using `jina-code-static-256` (256d static token embeddings). Downloads model files from HuggingFace on first use with SHA256 checksum verification and atomic writes. No Ollama or OpenAI required.
- **`embedding.local_model` config key** — configurable local model preset via `openez config set embedding.local_model jina-code-static-256`.
- **Lazy graph build lifecycle** — graph construction deferred to the first query or another approved CLI command, with invalidation tracking on reindex.
- **Nested TypeScript symbol discovery** — `oxc-parser` now registers named nested functions and arrow functions assigned to variables as first-class graph symbols.
- **Graph invalidation generations** — persisted invalidation markers ensure stale graph edges are rebuilt after incremental reindex.

### Changed

- **Indexing no longer creates embeddings** — `openez index` writes chunks, FTS, and graph only. Use `openez embed` for vectors. Retrieval falls back to FTS + graph when embeddings are absent.
- **BLOB cosine search is the supported vector path** — legacy TEXT embeddings detected and skipped; run `openez reindex` then `openez embed --force` to rebuild as BLOB vectors (reindex alone does not write vectors).
- **FTS metadata normalization** — Unicode-aware text composition for FTS indexing preserves complete chunk content.
- **Token strategy scoped** — `fastTokenCounter` (chars/4) for indexing, `exactTokenCounter` (GPT BPE) for retrieval budgeting, with concurrency-safe lazy loading.
- **Parser cache** — parsed document results cached per-file to avoid redundant AST walks during incremental reindex.

### Fixed

- **FTS Unicode normalization** — chunk content with multi-byte characters no longer truncated in FTS index.
- **FTS metadata JSON parsing** — guarded against malformed metadata causing indexing failures.
- **Stale FTS version rebuild ordering** — FTS triggers correctly restored after bulk write phase.
- **Graph build produced 0 symbol nodes** — `oxc-parser` native binding resolution fixed in bundled CLI.
- **Registry `graph_status` not updated** — registry now reflects actual node/edge counts after graph build.
- **RAG flow correctness** — second-round review blockers resolved in retrieval pipeline.

### Contributors

- **Asta Nguyen** — [@asta-nguyen](https://github.com/asta-nguyen)

## [1.0.3] - 2026-08-08

### Fixed

- **Registry `graph_status` not updated after graph build** — `_buildGraphInternal` built the graph correctly but never updated the registry's `graph_status`/`node_count`/`edge_count`, so the web UI showed 0 nodes and 0 edges even though the workspace DB had the data. Now updates the registry after a successful build.

### Contributors

- **Asta Nguyen** — [@asta-nguyen](https://github.com/asta-nguyen)
- **JoeJoe** — [@JoeJoeflyn](https://github.com/JoeJoeflyn)

## [1.0.2] - 2026-08-08

### Fixed

- **Graph build produced 0 symbol nodes and 0 edges** — `oxc-parser` (NAPI-RS native binding) was not declared in CLI `dependencies` and was not listed in tsup `external`, so `require("oxc-parser")` failed silently in the bundled CLI, falling back to line-based chunking with 0 symbols. Added `oxc-parser` to `dependencies` and `oxc-parser` + `@oxc-parser/binding-*` to tsup `external` so the native binding resolves from `node_modules` at runtime.
- **Registry `graph_status` not updated after graph build** — `_buildGraphInternal` built the graph correctly but never updated the registry's `graph_status`/`node_count`/`edge_count`, so the web UI showed 0 nodes and 0 edges even though the workspace DB had the data. Now updates the registry after a successful build.

### Contributors

- **Asta Nguyen** — [@asta-nguyen](https://github.com/asta-nguyen)
- **JoeJoe** — [@JoeJoeflyn](https://github.com/JoeJoeflyn)

## [1.0.1] - 2026-08-08

### Changed

- README.md and apps/cli/README.md updated to document Bun runtime and [oxc-parser](https://oxc.rs) migration

## [1.0.0] - 2026-08-08

### Changed

- CLI runtime changed from Node.js 20+ to [Bun](https://bun.sh) 1.1+ — `bun:sqlite` is now the only SQLite driver, removing the `better-sqlite3` fallback and runtime detection layer
- CLI shebang changed from `#!/usr/bin/env node` to `#!/usr/bin/env bun`
- `engines` field in `apps/cli/package.json` changed from `node >=20` to `bun >=1.1.0`

### Removed

- `better-sqlite3` dependency and `drizzle-orm/better-sqlite3` driver path
- `drizzle-driver.ts` (runtime driver selection module)
- `adaptBetterSqlite3()` adapter in `database-loader.ts` (60-line Proxy wrapper)

### Fixed

- npm-installed CLI no longer crashes with `Cannot find module 'bun:sqlite'` — the CLI now requires Bun and uses it as the runtime

## [0.12.0] - 2026-08-06

### Added

- `openez remove` CLI command with confirmation prompt, indexed-data summary, and `--yes`/`--id` options
- `remove_workspace` MCP tool with `confirm: true` guard and watcher cleanup
- Pin/unpin toggle on workspaces page with in-flight disable and error display
- Delete confirmation dialog with ARIA dialog semantics (role, aria-modal, aria-labelledby), focus trap, Escape-to-close, and focus restore
- `pin_order` monotonic column for deterministic pinned-workspace ordering regardless of wall-clock resolution
- Delete dialog surfaces partial-failure warnings (data dir not removed) instead of silently closing
- Indexed doc/chunk counts shown in CLI remove confirmation screen

### Changed

- Workspace removal now closes the native DB handle before deleting `.openez`, preventing EBUSY on Windows
- Removal order changed: close DB → delete data dir → unregister, so failed cleanup stays retryable
- `pathExists` in remove-workspace only catches ENOENT; other stat errors are reported as warnings
- MCP `remove_workspace` resolves relative paths with `path.resolve` for consistency with CLI and other MCP tools
- Pin/delete action buttons are now siblings of the workspace link instead of nested inside it (valid HTML)
- Web server delete handler closes cached workspace DB handle before removal
- Race-safe registry column migration (try/catch + re-check on ALTER TABLE)
- Registry DB cache cleared on initialization failure

### Fixed

- `closeWorkspaceDb` now calls `.close()` on the native better-sqlite3 handle instead of only dropping the cache entry
- Delete mutation throws on `{ success: false }` responses, preventing dialog close on server-side failure
- Pin mutation throws on `{ success: false }` responses, preventing silent failure
- Delete handler returns HTTP 500 on catch instead of implicit 200
- Pin handler validates request body with safe `.catch()` for malformed JSON
- Dialog text overflow with long workspace paths (break-all on code, break-words on paragraphs)
- MCP auto-sync watcher closed when its workspace is removed, preventing stale reindex attempts

## [0.11.1] - 2026-08-06

### Fixed

- Writing phase performance bottleneck: symbol, import, and wikilink node upserts batched per file instead of N individual queries
- Embedding provider and model now logged at indexing startup for visibility
- Progress logs added for post-writing phases (embedding batches, FTS rebuild, call edge resolution)

## [0.11.0] - 2026-08-06

### Added

- Tree-sitter AST parsing for Python, Go, and Rust via `web-tree-sitter` (WASM) with regex fallback
- `CodeParser` interface and parser-registry pattern — pluggable parser dispatch via `getParserForPath()` + `parseDocument()`
- Six parser implementations: `TsMorphParser`, `TreeSitterParser`, `MarkdownParser`, `ConfigParser`, `FallbackParser`, and `parser-registry` dispatcher
- `language` and `parser` fields on symbol graph node metadata
- `confidence` field on call edge metadata (`medium` for ts-morph, `low` for tree-sitter/regex)
- 27 new tests (14 parser-registry + 13 tree-sitter parser)

### Changed

- `chunkDocument()` in `index-workspace.ts` reduced from ~150 lines of per-language branching to a 12-line delegate to `parseDocument()`
- Python/Go/Rust indexing upgraded from regex-only to tree-sitter AST with automatic regex fallback
- CLI bundles `web-tree-sitter` WASM grammars for Python, Go, and Rust

### Fixed

- Call edges now track originating parser for confidence attribution

## [0.10.0] - 2026-08-05

### Fixed

- MCP stdio corruption: retrieval diagnostics now write to `stderr` instead of `stdout`, preserving JSON-RPC framing for `code_query` calls
- `lint-staged` downgraded from v17 to v16.4.0 for Node.js 20 compatibility (v17 requires Node >=22.22.1)
- Master key race condition: atomic exclusive file creation (`O_CREAT|O_EXCL`) prevents concurrent processes from generating different keys
- Master key malformed-file handling: invalid key content now throws an explicit error instead of silently overwriting the file
- Master key file permissions: existing key files are now `chmod`-ed to `0o600` on read if permissions are too open
- Embedding dedup: chunks skipped by `input_hash` match now receive a copied embedding row so they appear in vector search results
- Embedding dedup legacy cleanup: `ROW_NUMBER()` ordering (newest, non-null `input_hash` first) replaces `MIN(id)` to preserve the most useful embedding
- Composite index `(provider, model, input_hash)` added to speed up embedding dedup lookups on large workspaces
- `vectorSearch` now wraps `getEmbeddingProvider()` in the same `try` block so initialization failures fall back to FTS instead of aborting `codeQuery`
- Web API `PUT /api/settings/embedding` validates `embedding.provider` against `none`, `openai`, `ollama` (returns 400 for invalid values)
- Web API clearing a setting (empty value) now deletes the DB override instead of skipping it, restoring env/default fallback
- CLI `config get <key>` resolves the effective DB-plus-environment value and prints `not set` when absent
- CLI sensitive-key masking uses `isSensitiveKey()` consistently across all `config` commands
- Settings UI syncs external config to form state via `useEffect` instead of setState-during-render; form updates after save refetch
- Settings UI resets the "Saved!" indicator when any field is edited after a successful save
- RRF `identity()` function computed once per entry instead of twice (get + set)
- Benchmark test isolated from the user's real registry DB via temp `AI_MEMORY_REGISTRY_DB_PATH`
- Benchmark stats workspace path resolved from registry instead of `cwd` to match `codeQuery`
- `withRetry` dead code replaced with a type-safe unreachable return

### Changed

- README storage section updated from three to four local artifacts (added `master.key`)

## [0.9.0] - 2026-08-02

### Added

- MCP server version and Git build identity in the protocol handshake
- Token budgets for `code_query`, `code_context`, `graph_neighbors`, and `memory_recall`, with compact graph/context responses
- Live `code_query` token telemetry on the dashboard and benchmark page
- MCP contract tests for response budgets, multi-workspace attribution, graph context, and startup indexing

### Changed

- Multi-workspace retrieval now applies one global serialized-response budget and attributes delivered tokens exactly across workspaces
- CLI npm package now exposes the bundled entry point and installs only `better-sqlite3` at runtime

### Fixed

- Empty workspaces no longer re-index on every MCP server restart
- Very small token budgets are rejected instead of returning an oversized response
- Token-savings telemetry now uses selected full-file tokens minus the actual serialized response size

## [0.8.0] - 2026-08-02

### Added

- Memory management UI at `/memories` with list, search, detail view, and create dialog
- Memory API routes: `GET /api/memories` (list + search), `GET /api/memories/:id`, `POST /api/memories`, `DELETE /api/memories/:id`
- Recent memories section on the dashboard now populated from the workspace database
- Memories navigation link in the sidebar with prefetch on hover
- `resolveActiveWorkspace` helper to select the first workspace with a valid root path for memory operations
- Integration tests for hybrid retrieval ranking and registry operations

### Fixed

- Changelog page stuck loading — `findChangelogPath` now walks up from `serverDir` and `cwd` to locate `CHANGELOG.md` in the monorepo root
- Memory endpoints no longer fail when the first registered workspace has a stale root path

## [0.7.0] - 2026-08-01

### Added

- Web dashboard changelog page (`/changelog`) with structured rendering of release notes from `CHANGELOG.md`
- API endpoint `GET /api/changelog` serving the repo changelog
- Changelog link in CLI README for npm package page
- Release workflow instructions in `AGENTS.md` for cross-agent support (Codex, OpenCode, Claude Code)
- Agent skill at `.agents/skills/release-cli/SKILL.md` for automated release workflow
- `memory_recall` MCP tool for retrieving active technical decisions and learned notes written by `memory_write`

### Changed

- Renamed the public `memory_query` MCP tool to `code_query`; the old name remains a deprecated, hidden compatibility alias
- Code retrieval now fuses both FTS and vector results, and `code_context` supports result/token budgets

## [0.6.1] - 2026-08-01

### Added

- Syntax-highlighted context blocks in the web Query page (`prism-react-renderer`), with per-source file metadata (path, line range, score) and line numbers
- Markdown context blocks now render fenced code blocks with their own language highlighting (e.g. ` ```bash ` gets real bash highlighting)

### Fixed

- Dark boxes obscuring markdown inline code in context blocks (stripped token `backgroundColor` from the nightOwl theme)

## [0.6.0] - 2026-08-01

Remediation release — index/graph correctness, data protection, and web flow fixes.

### Security

- Web API and CLI dashboard now bind to loopback (`127.0.0.1`) by default (FIX-01)

### Fixed

- Full reindex no longer wipes memories, query logs, and run history — only rebuildable index artifacts are reset (FIX-02)
- Incremental indexing preserves inbound graph edges (calls/imports) to symbols in changed files; symbol and file node identities are now stable across re-parses (FIX-03)
- Graph edges are deduplicated by `(from, to, type)` with a unique SQLite index and `ON CONFLICT DO NOTHING` inserts (FIX-04)
- Web index endpoint (`POST /api/workspaces/:id/index`) now runs real indexing synchronously instead of returning a stub (FIX-05)
- Incremental indexing skips reading files whose `mtimeMs`/`sizeBytes` are unchanged; content-hash verification catches stat-only changes (FIX-06)
- Regenerated stale route tree referencing the deleted `/jobs` route; removed the CI lint no-op (`turbo run lint` with zero lint tasks) (FIX-08)

### Removed

- Jobs page and related API endpoints

## [0.5.1] - 2026-07-31

### Fixed

- Blazing-fast indexing for large codebases (batch transactions, optimized write mode)
- Error handling and validation for import path extraction
- CLI npm packaging

[1.5.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.4.0...v1.5.0
[1.6.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.5.0...v1.6.0
[Unreleased]: https://github.com/asta-nguyen/openez-graph/compare/v1.11.0...HEAD
[1.11.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.9.1...v1.10.0
[1.9.1]: https://github.com/asta-nguyen/openez-graph/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/asta-nguyen/openez-graph/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.6.1...v1.7.0
[1.6.1]: https://github.com/asta-nguyen/openez-graph/compare/v1.6.0...v1.6.1
[1.4.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/asta-nguyen/openez-graph/compare/v1.3.0...v1.3.1
[1.2.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.1.0...v1.2.0
[1.3.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.2.0...v1.3.0
[1.1.0]: https://github.com/asta-nguyen/openez-graph/compare/v1.0.3...v1.1.0
[1.0.3]: https://github.com/asta-nguyen/openez-graph/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/asta-nguyen/openez-graph/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/asta-nguyen/openez-graph/compare/v1.0.0...v1.0.1
[0.12.0]: https://github.com/asta-nguyen/openez-graph/compare/v0.11.1...v0.12.0
[0.11.1]: https://github.com/asta-nguyen/openez-graph/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/asta-nguyen/openez-graph/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/asta-nguyen/openez-graph/compare/fbcad4f...HEAD
[0.9.1]: https://github.com/asta-nguyen/openez-graph/compare/fbcad4f...HEAD
[0.9.0]: https://github.com/asta-nguyen/openez-graph/compare/fbcad4f...HEAD
[0.8.0]: https://github.com/asta-nguyen/openez-graph/compare/a7ce4df...849060b
[0.7.0]: https://github.com/asta-nguyen/openez-graph/compare/9b7cc78...a7ce4df
[0.6.1]: https://github.com/asta-nguyen/openez-graph/compare/405f7e8...9b7cc78
[0.6.0]: https://github.com/asta-nguyen/openez-graph/compare/5ff0f5c...405f7e8
[0.5.1]: https://github.com/asta-nguyen/openez-graph/releases/tag/v0.5.1
