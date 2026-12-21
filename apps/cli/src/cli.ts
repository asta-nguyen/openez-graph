import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

import chokidar from "chokidar";
import { Command } from "commander";

import { getEmbeddedAssets, setOpenezVersion } from "@openez-graph/config";

import {
  assertSafeLocalDataDir,
  createRegistryRepository,
  createWorkspaceRepository,
  findRegisteredWorkspace,
  findRegisteredWorkspaceAt,
  getLocalWorkspaceDir,
  isFilesystemRoot,
  isSensitiveKey,
  registryWorkspaceMatchesRoot,
  isSharedOpenezDir,
  removeWorkspace,
  resolveRegistryDbPath,
  writeLocalWorkspaceConfig,
  isSameRealPath,
} from "@openez-graph/db";
import {
  createBlobParser,
  createWatchIgnore,
  embedWorkspace,
  detectTranslatedDocs,
  ensureGraphReady,
  ensureOpenezIgnore,
  indexWorkspace,
  indexWorkspaceWithGraph,
  resolveFileSizeLimits,
  resolveMaxFileBytes,
  resolveSerialParseBytes,
} from "@openez-graph/indexer";
import {
  analyzeDiffContext,
  codeQuery,
  createSourceReader,
  symbolCard,
  isLocalEmbeddingModel,
  isValidGitRef,
  LOCAL_EMBEDDING_MODELS,
} from "@openez-graph/core";

import { registerDoctorCommand } from "./doctor-command";
import { registerGraphCommands } from "./graph-commands";
import { describeIndexVersion, indexVersionStatus } from "./index-version";
import { registerMemoryCommands } from "./memory-command";
import { registerGraphAnalysisCommands } from "./graph-analysis-commands";
import { formatMcpEntries, formatPlannedChanges } from "./plan-output";
import { registerReportCommand } from "./report-command";
import {
  failQuery,
  otherDefinitionLines,
  positiveInteger,
  printQueryResult,
  queryAction,
  quietly,
  resolveReadWorkspace,
} from "./query-output";
import {
  finishChangePlan,
  isPlanningChanges,
  setupProjectRoot,
  startChangePlan,
} from "./setup-config";
import { registerPromptHookCommand } from "./prompt-hook-command";
import { registerSearchHookCommand } from "./search-hook-command";
import { registerRouteCommands } from "./route-command";
import { registerUninstallCommand } from "./uninstall-command";
import { registerUpgradeCommand } from "./upgrade-command";
import { checkForUpdate, formatUpdateNotice, wantsUpdateNotice } from "./update-check";
import { currentInstall } from "./install-channel";

let cliDir: string;
try {
  cliDir = path.dirname(fs.realpathSync(process.argv[1]));
} catch {
  // Compiled binary (bun build --compile) — process.argv[1] is virtual
  cliDir = process.cwd();
}
let pkg: { version: string };
try {
  pkg = { version: getEmbeddedAssets()?.version ?? "" };
  if (!pkg.version) {
    pkg = JSON.parse(fs.readFileSync(path.resolve(cliDir, "../package.json"), "utf-8"));
  }
} catch {
  pkg = { version: "0.0.0-compiled" };
}
setOpenezVersion(pkg.version);

const program = new Command();

program
  .name("openez")
  .description("OpenEZ Graph - Local-first knowledge retrieval system")
  .version(pkg.version);

// Setup commands seed a .openezignore with common skip patterns; an existing one is never touched.
function createOpenezIgnore(rootPath: string): void {
  if (isFilesystemRoot(rootPath)) return;
  if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory()) return;
  const ignorePath = path.join(rootPath, ".openezignore");
  const created = ensureOpenezIgnore(rootPath);
  if (created) {
    console.log(`Created ${ignorePath} (edit it to skip more paths)`);
  }
  // Translations are never skipped silently: point them out and let the user decide.
  const found = detectTranslatedDocs(rootPath);
  if (!found) return;
  const existing = created ? "" : fs.readFileSync(ignorePath, "utf8");
  if (!created && found.translations.some((entry) => existing.includes(entry))) return;
  const sample = found.translations.slice(0, 4).join(", ");
  const more = found.translations.length > 4 ? `, and ${found.translations.length - 4} more` : "";
  console.log(
    `Found ${found.translations.length} translated doc folders next to ${found.docsDir}/en/ (${sample}${more}). ` +
      (created
        ? `To index English only, uncomment them at the end of ${ignorePath}.`
        : `To index English only, add them to ${ignorePath}.`),
  );
}

/**
 * `openez setup` registers the Git project it runs in, so the agent's MCP server indexes it on
 * first start. The MCP server itself never registers a folder on its own.
 */
async function registerSetupProject(targetPath: string): Promise<void> {
  const projectRoot = setupProjectRoot(targetPath);
  if (!projectRoot) {
    console.log(
      `${targetPath} is not inside a Git repository, so no project was registered. ` +
        "Run 'openez init' there to index it; until then the agent's OpenEZ tools have no project to search.",
    );
    return;
  }
  // Only a workspace at this exact root counts: in a nested repository, the registered parent
  // project must not stop the Git root itself from being registered.
  const registry = createRegistryRepository();
  const existing =
    (await registry.getWorkspaceByPath(projectRoot)) ??
    (await findRegisteredWorkspace(projectRoot));
  if (registryWorkspaceMatchesRoot(existing, projectRoot)) return;
  // Refuse a planted symlinked .openez before the folder is registered.
  assertSafeLocalDataDir(getLocalWorkspaceDir(projectRoot));
  const workspace = await registry.ensureWorkspace({ rootPath: projectRoot });
  await writeLocalWorkspaceConfig(workspace);
  console.log(
    `Registered workspace '${workspace.name}' (${workspace.id}) at ${projectRoot}. ` +
      "The agent indexes it on first start, or run 'openez index' now.",
  );
}

/** What `registerSetupProject` and the .openezignore seeding would do, for `setup --dry-run`. */
async function describeSetupProject(targetPath: string): Promise<void> {
  const projectRoot = setupProjectRoot(targetPath);
  const ignoreRoot = projectRoot ?? targetPath;
  if (!isFilesystemRoot(ignoreRoot) && !fs.existsSync(path.join(ignoreRoot, ".openezignore"))) {
    console.log(`Would create ${path.join(ignoreRoot, ".openezignore")}`);
  }
  if (!projectRoot) {
    console.log(`${targetPath} is not inside a Git repository, so no project would be registered.`);
    return;
  }
  // Read the registry only when it exists, so a dry run creates nothing.
  const existing = fs.existsSync(resolveRegistryDbPath())
    ? ((await createRegistryRepository().getWorkspaceByPath(projectRoot)) ??
      (await findRegisteredWorkspace(projectRoot)))
    : null;
  if (!registryWorkspaceMatchesRoot(existing, projectRoot)) {
    console.log(`Would register ${projectRoot} as an OpenEZ project.`);
  }
}

// ── openez init [path] ──

program
  .command("init")
  .description("Initialize a workspace at the given path and run initial index")
  .argument("[path]", "path to the project directory", process.cwd())
  .option("--no-index", "skip initial indexing")
  .action(async (targetPath, options) => {
    const resolvedPath = path.resolve(targetPath);

    if (!fs.existsSync(resolvedPath)) {
      console.error(`Error: path does not exist: ${resolvedPath}`);
      process.exit(1);
    }

    if (!fs.statSync(resolvedPath).isDirectory()) {
      console.error(`Error: path is not a directory: ${resolvedPath}`);
      process.exit(1);
    }

    if (isFilesystemRoot(resolvedPath)) {
      console.error(`Error: the filesystem root cannot be a workspace: ${resolvedPath}`);
      process.exit(1);
    }

    createOpenezIgnore(resolvedPath);
    const registry = createRegistryRepository();
    const existing = await registry.getWorkspaceByPath(resolvedPath);

    if (existing) {
      await writeLocalWorkspaceConfig(existing);
      console.log(
        `Workspace '${existing.name}' (${existing.id}) already registered at ${resolvedPath}`,
      );
      if (options.index !== false) {
        console.log("Running initial index...");
        const summary = await indexWorkspaceWithGraph({
          rootPath: resolvedPath,
          mode: "incremental",
        });
        console.log(JSON.stringify(summary, null, 2));
        warnSkippedLargeFiles(summary);
      }
      return;
    }

    // Refuse a planted symlinked .openez before the folder is registered.
    assertSafeLocalDataDir(getLocalWorkspaceDir(resolvedPath));
    const workspace = await registry.ensureWorkspace({
      rootPath: resolvedPath,
    });
    await writeLocalWorkspaceConfig(workspace);

    console.log(`Workspace '${workspace.name}' (${workspace.id}) initialized at ${resolvedPath}`);

    if (options.index !== false) {
      console.log("Running initial index...");
      const summary = await indexWorkspaceWithGraph({
        rootPath: resolvedPath,
        mode: "incremental",
      });
      console.log(JSON.stringify(summary, null, 2));
      warnSkippedLargeFiles(summary);
    }
  });

/**
 * The registered workspace that holds `targetPath`, for `openez index` and `openez watch`. These
 * commands never register a folder themselves, like the MCP server: an unregistered folder exits
 * with a hint to run `openez init`, so running them in the wrong directory does not start a new
 * index there. From a subdirectory of a project, they work on that project.
 */
async function requireRegisteredWorkspace(targetPath: string) {
  if (!fs.existsSync(targetPath)) {
    console.error(`Error: path does not exist: ${targetPath}`);
    process.exit(1);
  }
  if (!fs.statSync(targetPath).isDirectory()) {
    console.error(`Error: path is not a directory: ${targetPath}`);
    process.exit(1);
  }
  const workspace = await findRegisteredWorkspace(targetPath);
  if (!workspace) {
    console.error(
      `Error: no workspace registered at ${targetPath}. Run 'openez init' there to register and index it.`,
    );
    process.exit(1);
  }
  if (!isSameRealPath(workspace.rootPath, targetPath)) {
    console.error(`Using workspace '${workspace.name}' at ${workspace.rootPath}.`);
  }
  return workspace;
}

// ── openez index [path] ──

program
  .command("index")
  .description("Index files in a workspace")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .action(async (targetPath) => {
    const resolvedPath = path.resolve(targetPath);

    const workspace = await requireRegisteredWorkspace(resolvedPath);
    await writeLocalWorkspaceConfig(workspace);

    // A quick refresh: the call graph is rebuilt by the next graph query instead of here,
    // so a one-file update stays fast (about 0.3 s instead of 0.95 s on excalidraw).
    const summary = await indexWorkspace({ workspaceId: workspace.id });
    console.log(JSON.stringify(summary, null, 2));
    warnSkippedLargeFiles(summary);
  });

// Printed to stderr so the JSON summary on stdout stays parseable.
function warnSkippedLargeFiles(summary: {
  maxFileBytes: number;
  maxCodeFileBytes: number;
  skippedLargeFiles: Array<{ path: string; bytes: number; limit: number }>;
}): void {
  const skipped = summary.skippedLargeFiles;
  if (skipped.length === 0) return;
  const examples = skipped
    .slice(0, 3)
    .map((file) => `${file.path} (${file.bytes} bytes)`)
    .join(", ");
  console.error(
    `Skipped ${skipped.length} file(s) over the size limit ` +
      `(code ${summary.maxCodeFileBytes} bytes, other files ${summary.maxFileBytes} bytes): ${examples}` +
      `${skipped.length > 3 ? ", ..." : ""}\n` +
      "Raise the limits with: openez config set index.max_code_file_bytes <bytes> " +
      "(source code) or index.max_file_bytes <bytes> (all files)",
  );
}

// ── openez embed [path] ──

program
  .command("embed")
  .description("Create embeddings for indexed workspace chunks")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .option("--force", "delete and rebuild vectors for the active provider/model")
  .action(async (targetPath, options) => {
    const resolvedPath = path.resolve(targetPath);
    // The workspace ID in .openez/workspace.json is trusted only when the registry entry with
    // that ID is this same directory, so a cloned repository cannot point embed at another project.
    const registered = await findRegisteredWorkspaceAt(resolvedPath);
    if (!registered) {
      console.error(`Error: no workspace registered at ${resolvedPath}. Run 'openez init' first.`);
      process.exit(1);
    }
    await writeLocalWorkspaceConfig(registered);

    const summary = await embedWorkspace({
      workspaceId: registered.id,
      force: options.force,
      onProgress: (progress) => console.log(`[${progress.progress}%] ${progress.message}`),
    });
    console.log(JSON.stringify(summary, null, 2));
  });

// ── openez reindex [path] ──

program
  .command("reindex")
  .description("Full rebuild of a workspace index")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .action(async (targetPath) => {
    const resolvedPath = path.resolve(targetPath);
    const registry = createRegistryRepository();

    let workspace = await registry.getWorkspaceByPath(resolvedPath);
    if (!workspace) {
      console.error(`Error: no workspace registered at ${resolvedPath}. Run 'openez init' first.`);
      process.exit(1);
    }

    await writeLocalWorkspaceConfig(workspace);

    const summary = await indexWorkspaceWithGraph({
      workspaceId: workspace.id,
      mode: "full",
      onProgress: (p) => console.log(`[${p.progress}%] ${p.message}`),
    });
    console.log(JSON.stringify(summary, null, 2));
    warnSkippedLargeFiles(summary);
  });

// ── openez watch [path] ──

program
  .command("watch")
  .description("Watch files and re-index on changes")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .action(async (targetPath) => {
    const workspace = await requireRegisteredWorkspace(path.resolve(targetPath));
    const resolvedPath = workspace.rootPath;
    await writeLocalWorkspaceConfig(workspace);
    const workspaceId = workspace.id;

    console.log(`Running initial index for ${resolvedPath}...`);
    await indexWorkspaceWithGraph({ workspaceId });

    const watcher = chokidar.watch(resolvedPath, {
      ignored: createWatchIgnore(resolvedPath),
      ignoreInitial: true,
      persistent: true,
    });

    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let isIndexing = false;
    let hasPendingChange = false;

    const runReindex = async () => {
      if (isIndexing) {
        hasPendingChange = true;
        return;
      }

      isIndexing = true;

      do {
        hasPendingChange = false;
        console.log("Change detected, re-indexing...");
        try {
          const summary = await indexWorkspaceWithGraph({ workspaceId });
          console.log(JSON.stringify(summary, null, 2));
        } catch (error) {
          console.error("Re-index failed:");
          console.error(error);
        }
      } while (hasPendingChange);

      isIndexing = false;
    };

    const scheduleReindex = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
      }

      debounceTimer = setTimeout(() => {
        void runReindex();
      }, 250);
    };

    watcher.on("add", scheduleReindex);
    watcher.on("change", scheduleReindex);
    watcher.on("unlink", scheduleReindex);

    console.log(`Watching ${resolvedPath} for changes...`);
  });

// ── openez serve ──

program
  .command("serve")
  .description("Start the web dashboard or MCP server")
  .option("--mcp", "run as MCP server instead of web")
  .option("--web", "start the web dashboard API server")
  .option("-p, --path <path>", "workspace path")
  .option("--port <port>", "API server port (default: 11368)")
  .action(async (options) => {
    if (options.mcp) {
      const { startMcpServer } = await import("./mcp-bridge");
      await startMcpServer(options.path ? path.resolve(options.path) : undefined, pkg.version);
    } else if (options.web) {
      const port = options.port ? Number(options.port) : Number(process.env.API_PORT ?? 11368);
      process.env.API_PORT = String(port);
      const { serve } = await import("@hono/node-server");
      const { createWebServer } = await import("./web-server");
      const install = currentInstall();
      const app = createWebServer({
        port,
        // The dashboard asks once per page load; the lookup itself runs at most once a day.
        updateNotice: async () => {
          const status = await checkForUpdate({ current: pkg.version, install, timeoutMs: 3000 });
          return status.state === "outdated"
            ? { current: status.current, latest: status.latest, command: status.command }
            : null;
        },
      });
      serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info) => {
        console.log(`OpenEZ Graph web dashboard:`);
        console.log(`  http://${info.address}:${info.port}`);
        console.log(`  Press Ctrl+C to stop`);
      });
    } else {
      console.log("Default local workflow:");
      console.log("  1. openez init <path>");
      console.log("  2. openez index <path>");
      console.log("  3. openez serve --mcp     # start MCP server");
      console.log("  4. openez serve --web     # start web dashboard API");
      console.log("");
      console.log("To run the management UI with frontend:");
      console.log("  pnpm dev:web");
    }
  });

// ── openez status [path] ──

program
  .command("status")
  .description("Show workspace status")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .action(async (targetPath) => {
    const resolvedPath = path.resolve(targetPath);
    const registry = createRegistryRepository();

    const workspace = await registry.getWorkspaceByPath(resolvedPath);
    if (!workspace) {
      console.log(`No workspace registered at ${resolvedPath}`);
      console.log("Run 'openez init <path>' to create one.");
      return;
    }

    const repo = createWorkspaceRepository(workspace.rootPath);
    const docCount = await repo.getDocumentCount();
    const chunkCountResult = await repo.getChunkCount();
    const nodeCount = await repo.getNodeCount();
    const edgeCount = await repo.getEdgeCount();

    console.log(`Workspace: ${workspace.name} (${workspace.id})`);
    console.log(`  Path:      ${workspace.rootPath}`);
    console.log(`  Status:    ${workspace.status}`);
    console.log(`  Index:     ${workspace.indexingStatus}`);
    console.log(`  Documents: ${docCount}`);
    console.log(`  Chunks:    ${chunkCountResult}`);
    console.log(`  Nodes:     ${nodeCount}`);
    console.log(`  Edges:     ${edgeCount}`);
    const sizeLimits = await resolveFileSizeLimits(registry);
    console.log(`  Max file:  ${sizeLimits.maxFileBytes} bytes (index.max_file_bytes)`);
    console.log(
      `  Max code:  ${Math.min(sizeLimits.maxCodeFileBytes, sizeLimits.maxFileBytes)} bytes (index.max_code_file_bytes)`,
    );
    console.log(
      `  Serial parse: ${await resolveSerialParseBytes(registry)} bytes (index.serial_parse_bytes)`,
    );
    if (workspace.lastIndexedAt) {
      console.log(`  Last indexed: ${workspace.lastIndexedAt}`);
    }
    const indexVersion = indexVersionStatus(workspace.rootPath, pkg.version);
    if (indexVersion.indexed) {
      console.log(`  Indexed by:   ${describeIndexVersion(indexVersion)}`);
      if (indexVersion.stale) {
        console.log(
          `  Note: this index was last updated by an older release; 'openez reindex ${workspace.rootPath}' rebuilds it with ${pkg.version}.`,
        );
      }
    }
    if (workspace.lastError) {
      console.log(`  Last error: ${workspace.lastError}`);
    }
  });

// ── openez diff [ref] ──

program
  .command("diff")
  .description("Analyze git diff and extract affected AST symbols and caller graph context")
  .argument("[ref]", "Git ref or commit range (e.g. HEAD~1, origin/main)")
  .option("-s, --staged", "Inspect staged git changes")
  .option("-j, --json", "Output JSON review context bundle")
  .option("-l, --limit <number>", "Maximum callers and callees to display per symbol", "5")
  .action(async (ref, options) => {
    const parsedLimit = Number(options.limit);
    if (!Number.isInteger(parsedLimit) || parsedLimit <= 0) {
      console.error(`Error: --limit must be a positive integer, got '${options.limit}'`);
      process.exit(1);
    }

    if (ref && !isValidGitRef(ref)) {
      console.error(
        `Error: invalid git ref '${ref}'. Ref must not start with '-', must not contain shell metacharacters or control characters, and must be a valid rev expression (e.g. HEAD, HEAD~1, main, origin/main, main..HEAD).`,
      );
      process.exit(1);
    }

    const workspace = await findRegisteredWorkspace(process.cwd());
    if (!workspace) {
      console.error(`Error: no workspace registered at ${process.cwd()}. Run 'openez init' first.`);
      process.exit(1);
    }

    await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    await ensureGraphReady(workspace.id);
    const report = await analyzeDiffContext(workspace.rootPath, {
      ref,
      staged: Boolean(options.staged),
      limit: parsedLimit,
      parseBlob: createBlobParser(),
    });

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    console.log(report.formattedSummary);
  });

// ── openez impact / openez tests / openez path ──

registerGraphAnalysisCommands(program);

// ── openez query / callers / callees / outline / context ──
// Shell fallbacks for agents whose MCP server is not loaded. Each brings the index up to date
// first, like the MCP tools do, and prints only the answer on stdout. Output, --json and exit
// codes follow query-output.ts; callees, outline and context live in graph-commands.ts.

program
  .command("query")
  .description(
    "Search the index like the code_query MCP tool: ranked snippets with line numbers, and a symbol card for a symbol name or 'what calls X'",
  )
  .argument("<question...>", "plain-language question or symbol name")
  .option("-p, --path <path>", "project directory (default: current directory)")
  .option("-t, --max-tokens <number>", "token budget for the answer", "4000")
  .option("-j, --json", "print the full result as JSON")
  .option("-v, --verbose", "show indexing and retrieval logs")
  .action(
    queryAction(async (questionParts: string[], options) => {
      const maxTokens = positiveInteger(options.maxTokens, "--max-tokens", options);
      const workspace = await resolveReadWorkspace(options.path, options);
      const result = await quietly(Boolean(options.verbose), async () => {
        await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
        return codeQuery({
          workspaceId: workspace.id,
          query: questionParts.join(" "),
          maxTokens,
          // Only --json prints the metrics, so only then count the selected files' tokens.
          measureSavings: Boolean(options.json),
          ensureGraph: ensureGraphReady,
        });
      });
      if (!result.answerContext && result.sources.length === 0) {
        failQuery(options, "not_found", "No results. Try other words, or grep for exact strings.", {
          query: questionParts.join(" "),
        });
      }
      printQueryResult(options, result, result.answerContext);
    }),
  );

program
  .command("callers")
  .description("List the callers of a symbol with the line of each call (name or path#name)")
  .argument("<symbol>", "symbol name, qualified name (Class.method), path#name or path:line")
  .option("-p, --path <path>", "project directory (default: current directory)")
  .option("-l, --limit <number>", "most callers to list (max 200)", "200")
  .option("-j, --json", "print JSON")
  .option("-v, --verbose", "show indexing logs")
  .action(
    queryAction(async (symbol: string, options) => {
      const limit = Math.min(200, positiveInteger(options.limit, "--limit", options));
      const workspace = await resolveReadWorkspace(options.path, options);
      const card = await quietly(Boolean(options.verbose), async () => {
        await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
        await ensureGraphReady(workspace.id);
        return symbolCard({
          workspaceId: workspace.id,
          reference: symbol,
          maxTokens: 0,
          listLimit: limit,
          readLines: createSourceReader(workspace.rootPath, await resolveMaxFileBytes()),
        });
      });
      if (!card) {
        failQuery(
          options,
          "not_found",
          `No symbol '${symbol}' in the index. Try 'openez query ${symbol}'.`,
          { symbol },
        );
      }
      // Top-level code that calls several times is listed once per call site.
      const callers = card.callers.flatMap((caller) =>
        (caller.callLines && caller.callLines.length > 0
          ? caller.callLines
          : [caller.callLine ?? caller.startLine]
        ).map((line) => ({
          label: caller.label,
          path: caller.path,
          line,
          // The call's argument count fits this many overloads (Java, C#, C++).
          ...(caller.overloads ? { overloads: caller.overloads } : {}),
        })),
      );
      // Several symbols share the name: the most-called one is shown, the rest are listed, and
      // the exit code is 3 so a script never takes the one listed for the only one.
      const ambiguous = card.otherDefinitions.length > 0;
      printQueryResult(
        options,
        {
          symbol: card.symbol.label,
          definition: card.definition,
          total: card.totalCallers,
          callers,
          ...(ambiguous
            ? {
                ambiguous: true,
                definitionCount: card.definitionCount,
                otherDefinitions: card.otherDefinitions,
              }
            : {}),
        },
        () => {
          const where = `${card.definition.path}:${card.definition.startLine ?? "?"}`;
          const shown =
            card.callers.length < card.totalCallers
              ? `${card.callers.length} of ${card.totalCallers}`
              : `${card.totalCallers}`;
          const lines = [
            `${card.symbol.label} (${where}): ${shown} caller${card.totalCallers === 1 ? "" : "s"}, ${callers.length} call site${callers.length === 1 ? "" : "s"}`,
            ...callers.map(
              (caller) =>
                `${caller.path ?? "?"}:${caller.line ?? "?"} ${caller.label}${caller.overloads ? ` (fits ${caller.overloads} overloads)` : ""}`,
            ),
          ];
          if (ambiguous) {
            lines.push(
              "",
              ...otherDefinitionLines(symbol, card.definitionCount, card.otherDefinitions),
            );
          }
          return lines.join("\n");
        },
        { ambiguous },
      );
    }),
  );

registerGraphCommands(program);

// ── openez memory list / rm ──

registerMemoryCommands(program);
registerDoctorCommand(program, pkg.version);
registerUninstallCommand(program);
registerSearchHookCommand(registerPromptHookCommand(program));
registerUpgradeCommand(program, pkg.version);
registerReportCommand(program);
registerRouteCommands(program);

// ── openez list ──

program
  .command("list")
  .description("List all registered workspaces")
  .action(async () => {
    const registry = createRegistryRepository();
    const workspaces = await registry.listWorkspaces();

    if (workspaces.length === 0) {
      console.log("No workspaces registered.");
      console.log("Run 'openez init <path>' to create one.");
      return;
    }

    console.log("Registered workspaces:");
    for (const workspace of workspaces) {
      const statusIcon =
        workspace.status === "indexed" ? "✓" : workspace.status === "error" ? "✗" : "○";
      const pinMarker = workspace.pinnedAt ? " 📌" : "";
      console.log(`  ${statusIcon}${pinMarker} ${workspace.name} (${workspace.id})`);
      console.log(`       ${workspace.rootPath}`);
    }
  });

// ── openez remove [path] ──

function confirmDestructive(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY)
    return Promise.reject(new Error("Confirmation required; rerun with --yes."));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${prompt} [y/N] `, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === "y" || normalized === "yes");
    });
  });
}

program
  .command("remove")
  .alias("rm")
  .description("Remove a workspace from the registry and delete its .openez data directory")
  .argument("[path]", "path to the workspace directory", process.cwd())
  .option("--id <workspaceId>", "workspace id (takes precedence over path)")
  .option("-y, --yes", "skip confirmation prompt")
  .action(async (targetPath, options) => {
    const registry = createRegistryRepository();
    const resolvedPath = path.resolve(targetPath);
    const workspace = options.id
      ? await registry.getWorkspace(options.id)
      : await registry.getWorkspaceByPath(resolvedPath);

    if (!workspace) {
      console.error(`Error: no registered workspace found for ${options.id ?? resolvedPath}`);
      process.exit(1);
    }

    const dataDir = getLocalWorkspaceDir(workspace.rootPath);
    console.log(`Workspace: ${workspace.name} (${workspace.id})`);
    console.log(`  Path:     ${workspace.rootPath}`);
    console.log(`  Data dir: ${dataDir}`);
    console.log(`  Indexed:  ${workspace.documentCount} docs, ${workspace.chunkCount} chunks`);
    console.log(
      isSharedOpenezDir(dataDir)
        ? `This removes the registry entry and deletes this workspace's index files from ${dataDir}. The folder itself holds OpenEZ's registry and is kept. Source code is not touched.`
        : "This removes the registry entry and deletes the data directory. Source code is not touched.",
    );

    if (!options.yes) {
      const confirmed = await confirmDestructive("Proceed?");
      if (!confirmed) {
        console.log("Aborted.");
        return;
      }
    }

    const report = await removeWorkspace({ id: workspace.id });
    if (!report) {
      console.error(`Error: workspace '${workspace.id}' no longer exists in the registry.`);
      process.exit(1);
    }

    if (report.unregistered) {
      console.log(`✓ Unregistered workspace ${report.workspaceId}`);
    } else {
      console.log(`✗ Workspace ${report.workspaceId} could not be unregistered (see warnings)`);
    }
    if (report.dataDirRemoved) {
      console.log(
        report.sharedDataDirKept
          ? `✓ Deleted this workspace's index files from ${report.dataDirPath} (the folder is kept)`
          : `✓ Deleted ${report.dataDirPath}`,
      );
    }
    for (const warning of report.warnings) {
      console.log(`! ${warning}`);
    }
  });

// ── openez prune ──

program
  .command("prune")
  .description("Remove registry entries whose directory is gone (or is the filesystem root)")
  .option("-y, --yes", "remove them (default: only list)")
  .action(async (options) => {
    const registry = createRegistryRepository();
    const stale = (await registry.listWorkspaces()).filter(
      (w) => isFilesystemRoot(w.rootPath) || !fs.existsSync(w.rootPath),
    );
    if (stale.length === 0) {
      console.log("No workspaces with a missing root.");
      return;
    }

    let pruned = 0;
    for (const workspace of stale) {
      console.log(`  ✗ ${workspace.name} (${workspace.id})\n       ${workspace.rootPath}`);
      if (!options.yes) continue;
      // removeWorkspace only unregisters when the root is confirmed gone (ENOENT), not on EACCES.
      const report = await removeWorkspace({ id: workspace.id });
      if (report?.unregistered) pruned++;
      else for (const warning of report?.warnings ?? []) console.log(`    ! ${warning}`);
    }
    console.log(
      options.yes
        ? `Pruned ${pruned} of ${stale.length} workspace(s).`
        : `${stale.length} workspace(s) with a missing root. Run 'openez prune -y' to remove them.`,
    );
  });

// ── openez config ──

const EMBEDDING_CONFIG_KEYS = [
  "embedding.provider",
  "embedding.openai_api_key",
  "embedding.openai_base_url",
  "embedding.openai_model",
  "embedding.ollama_base_url",
  "embedding.ollama_model",
  "embedding.local_model",
] as const;

/**
 * Non-embedding settings: `mcp.cross_workspace` is read by the MCP server, the `index.*` size
 * settings by the indexer.
 */
const GENERAL_CONFIG_KEYS = [
  "mcp.cross_workspace",
  "index.max_file_bytes",
  "index.max_code_file_bytes",
  "index.serial_parse_bytes",
] as const;
const GENERAL_CONFIG_DEFAULTS: Record<(typeof GENERAL_CONFIG_KEYS)[number], string> = {
  "mcp.cross_workspace": "false",
  "index.max_file_bytes": "4194304",
  "index.max_code_file_bytes": "2097152",
  "index.serial_parse_bytes": "524288",
};
const CONFIG_KEYS = [...EMBEDDING_CONFIG_KEYS, ...GENERAL_CONFIG_KEYS] as const;

function isGeneralConfigKey(key: string): key is (typeof GENERAL_CONFIG_KEYS)[number] {
  return (GENERAL_CONFIG_KEYS as readonly string[]).includes(key);
}

/** Normalized value for a general key, or an error message. */
function parseGeneralConfigValue(
  key: (typeof GENERAL_CONFIG_KEYS)[number],
  value: string,
): { value: string } | { error: string } {
  if (key === "mcp.cross_workspace") {
    const lower = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(lower)) return { value: "true" };
    if (["false", "0", "no", "off"].includes(lower)) return { value: "false" };
    return { error: "mcp.cross_workspace must be true or false" };
  }
  const trimmed = value.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    return { error: `${key} must be a positive whole number of bytes` };
  }
  return { value: trimmed };
}

const configCmd = program
  .command("config")
  .description("Manage configuration stored in the registry DB");

configCmd
  .command("get [key]")
  .description("Get a config value (or all if no key given)")
  .action(async (key?: string) => {
    const registry = createRegistryRepository();
    if (key && isGeneralConfigKey(key)) {
      console.log((await registry.getSetting(key)) ?? GENERAL_CONFIG_DEFAULTS[key]);
      return;
    }
    if (key) {
      const { getEmbeddingConfig } = await import("@openez-graph/core");
      const config = await getEmbeddingConfig();
      const configMap: Record<string, string | undefined> = {
        "embedding.provider": config.provider,
        "embedding.openai_api_key": config.openaiApiKey || undefined,
        "embedding.openai_base_url": config.openaiBaseUrl,
        "embedding.openai_model": config.openaiModel,
        "embedding.ollama_base_url": config.ollamaBaseUrl,
        "embedding.ollama_model": config.ollamaModel,
        "embedding.local_model": config.localModel,
      };
      const value = configMap[key];
      if (value === undefined || value === "") {
        console.log("not set");
      } else if (isSensitiveKey(key)) {
        console.log("****");
      } else {
        console.log(value);
      }
    } else {
      const all = await registry.getAllSettings();
      if (Object.keys(all).length === 0) {
        console.log("No config values set. Showing env defaults:");
      }
      const { getEmbeddingConfig } = await import("@openez-graph/core");
      const config = await getEmbeddingConfig();
      console.log("  Embedding provider:    " + config.provider);
      console.log("  OpenAI API key:        " + (config.openaiApiKey ? "****" : "not set"));
      console.log("  OpenAI base URL:       " + (config.openaiBaseUrl ?? "default"));
      console.log("  OpenAI model:          " + config.openaiModel);
      console.log("  Ollama base URL:       " + config.ollamaBaseUrl);
      console.log("  Ollama model:          " + config.ollamaModel);
      console.log("  Local model:           " + config.localModel);
      for (const generalKey of GENERAL_CONFIG_KEYS) {
        const value = all[generalKey] ?? GENERAL_CONFIG_DEFAULTS[generalKey];
        console.log(`  ${generalKey}: ${value}`);
      }
      if (Object.keys(all).length > 0) {
        console.log("");
        console.log("DB-stored overrides:");
        for (const [k, v] of Object.entries(all)) {
          const display = isSensitiveKey(k) ? "****" : v;
          console.log(`  ${k} = ${display}`);
        }
      }
    }
  });

configCmd
  .command("set <key> <value>")
  .description("Set a config value. Keys: " + CONFIG_KEYS.join(", "))
  .action(async (key: string, value: string) => {
    if (!(CONFIG_KEYS as readonly string[]).includes(key)) {
      console.error(`Error: unknown key '${key}'. Valid keys:`);
      for (const k of CONFIG_KEYS) {
        console.error(`  ${k}`);
      }
      process.exit(1);
    }
    const registry = createRegistryRepository();
    if (isGeneralConfigKey(key)) {
      const parsed = parseGeneralConfigValue(key, value);
      if ("error" in parsed) {
        console.error(`Error: ${parsed.error}`);
        process.exit(1);
      }
      await registry.setSetting(key, parsed.value);
      console.log(`Set ${key} = ${parsed.value}`);
      return;
    }
    if (key === "embedding.provider" && !["none", "openai", "ollama", "local"].includes(value)) {
      console.error("Error: embedding.provider must be one of: none, openai, ollama, local");
      process.exit(1);
    }
    if (key === "embedding.local_model" && !isLocalEmbeddingModel(value)) {
      console.error("Error: embedding.local_model '" + value + "' is not supported.");
      console.error("Supported models: " + Object.keys(LOCAL_EMBEDDING_MODELS).join(", "));
      process.exit(1);
    }
    await registry.setSetting(key, value);
    console.log(`Set ${key} = ${isSensitiveKey(key) ? "****" : value}`);
  });

configCmd
  .command("list")
  .description("List all config values (same as 'config get' without key)")
  .action(async () => {
    const registry = createRegistryRepository();
    const all = await registry.getAllSettings();
    if (Object.keys(all).length === 0) {
      console.log("No DB-stored config values. Using env defaults.");
    } else {
      for (const [k, v] of Object.entries(all)) {
        const display = isSensitiveKey(k) ? "****" : v;
        console.log(`${k} = ${display}`);
      }
    }
  });

// ── openez setup <agent> [path] ──

/** `--prompt-context`, `--no-prompt-context`, or undefined when neither was given. */
function promptContextChoice(): boolean | undefined {
  return setup.getOptionValueSource("promptContext") === "cli"
    ? Boolean(setup.opts().promptContext)
    : undefined;
}

/** `--search-context`, `--no-search-context`, or undefined when neither was given. */
function searchContextChoice(): boolean | undefined {
  return setup.getOptionValueSource("searchContext") === "cli"
    ? Boolean(setup.opts().searchContext)
    : undefined;
}

const setup = program
  .command("setup")
  .description(
    "Configure terminal agent integrations (codex, claude, opencode, devin, gemini, antigravity, cursor, kiro, copilot)",
  )
  .option("--dry-run", "show the changes setup would make, and write nothing")
  .option("--print-config", "print the MCP server entry for the agent's config, and write nothing")
  .option(
    "--prompt-context",
    "claude, codex, gemini: add a prompt hook that looks up the symbols and files each prompt names (off by default)",
  )
  .option("--no-prompt-context", "remove that prompt hook")
  .option(
    "--search-context",
    "claude, codex: add a search hook that looks up the name a grep or rg search looks for (off by default)",
  )
  .option("--no-search-context", "remove that search hook")
  .hook("preAction", async (setupCommand, action) => {
    if (
      promptContextChoice() !== undefined &&
      !["claude", "codex", "gemini"].includes(action.name())
    ) {
      console.warn(
        `Note: --prompt-context is for claude, codex and gemini; ${action.name()} has no prompt hook that can add context, so it is ignored.`,
      );
    }
    if (searchContextChoice() !== undefined && !["claude", "codex"].includes(action.name())) {
      console.warn(
        `Note: --search-context is for claude and codex; ${action.name()} has no search hook that can add context, so it is ignored.`,
      );
    }
    const targetPath = path.resolve(String(action.processedArgs[0] ?? process.cwd()));
    const { dryRun, printConfig } = setupCommand.opts<{
      dryRun?: boolean;
      printConfig?: boolean;
    }>();
    if (dryRun || printConfig) {
      // Record every write instead of making it; postAction prints the result.
      startChangePlan();
      if (dryRun) await describeSetupProject(targetPath);
      return;
    }
    // Seed .openezignore where the indexer reads it: the registered project root.
    createOpenezIgnore(setupProjectRoot(targetPath) ?? targetPath);
    await registerSetupProject(targetPath);
  })
  .hook("postAction", (setupCommand, action) => {
    if (!isPlanningChanges()) return;
    const { printConfig } = setupCommand.opts<{ printConfig?: boolean }>();
    const { changes, entries } = finishChangePlan();
    if (printConfig) {
      for (const line of formatMcpEntries(entries)) console.log(line);
      console.log(
        `'openez setup ${action.name()}' also adds the OpenEZ block to the project's instruction file` +
          " and, for some agents, hooks; --dry-run shows every change.",
      );
      return;
    }
    console.log("");
    if (changes.length === 0) {
      console.log(`Dry run: openez setup ${action.name()} would change nothing.`);
      return;
    }
    console.log(
      `Dry run: openez setup ${action.name()} would make these changes (nothing was written).`,
    );
    console.log("");
    for (const line of formatPlannedChanges(changes)) console.log(line);
  });

setup
  .command("codex")
  .description(
    "Add or update the shared OpenEZ MCP server entry in $CODEX_HOME/config.toml (default ~/.codex)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupCodex } = await import("./setup-codex");
    await setupCodex(targetPath, promptContextChoice(), searchContextChoice());
  });

setup
  .command("claude")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.claude.json (Claude Code user scope)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupClaude } = await import("./setup-claude");
    await setupClaude(targetPath, promptContextChoice(), searchContextChoice());
  });

setup
  .command("opencode")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.config/opencode/opencode.json(c)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupOpenCode } = await import("./setup-opencode");
    await setupOpenCode(targetPath);
  });

setup
  .command("devin")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.config/devin/mcp_config.json",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupDevin } = await import("./setup-devin");
    await setupDevin(targetPath);
  });

setup
  .command("gemini")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.gemini/settings.json (Gemini CLI, `gemini`)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupGemini } = await import("./setup-gemini");
    await setupGemini(targetPath, promptContextChoice());
  });

setup
  .command("antigravity")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.gemini/config/mcp_config.json (Antigravity CLI, `agy`)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupAntigravity } = await import("./setup-antigravity");
    await setupAntigravity(targetPath);
  });

setup
  .command("cursor")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.cursor/mcp.json (Grok Build CLI, `grok`, formerly Cursor)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupCursor } = await import("./setup-cursor");
    await setupCursor(targetPath);
  });

setup
  .command("kiro")
  .description(
    "Add or update the shared OpenEZ MCP server entry in ~/.kiro/settings/mcp.json (Kiro CLI, `kiro-cli`)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupKiro } = await import("./setup-kiro");
    await setupKiro(targetPath);
  });

setup
  .command("copilot")
  .description(
    "Add or update the shared OpenEZ MCP server entry in $COPILOT_HOME/mcp-config.json (default ~/.copilot; GitHub Copilot CLI, `copilot`)",
  )
  .argument("[path]", "path to the project directory", process.cwd())
  .action(async (targetPath) => {
    const { setupCopilot } = await import("./setup-copilot");
    await setupCopilot(targetPath);
  });

// ── New-version notice ──
// A person at a terminal gets one line on stderr after the command when a newer release is out.
// The lookup runs alongside the command, at most once a day (update-check.ts), and is skipped for
// JSON output, servers, agent hooks, CI and OPENEZ_NO_UPDATE_CHECK=1.
let updateNotice: Promise<string | null> | null = null;
program.hook("preAction", (_program, actionCommand) => {
  const commandPath: string[] = [];
  for (let command: Command | null = actionCommand; command && command !== program; ) {
    commandPath.unshift(command.name());
    command = command.parent;
  }
  if (!wantsUpdateNotice(commandPath, actionCommand.opts(), process.stderr.isTTY)) return;
  updateNotice = checkForUpdate({
    current: pkg.version,
    install: currentInstall(),
    timeoutMs: 1200,
  }).then(formatUpdateNotice);
});
program.hook("postAction", async () => {
  const line = await updateNotice;
  // process.stderr.write, not console.error: Bun colors console.error red on a terminal, and this
  // is a notice, not an error.
  if (line) process.stderr.write(`\n${line}\n`);
});

program.parseAsync(process.argv).catch((error) => {
  // Print only the message: the error is usually the user's to fix (a config file setup refused to
  // touch, a refused symlink, no embedding provider), and in the standalone binary Bun would print
  // lines of the bundled source before it. OPENEZ_DEBUG=1 prints the stack as well.
  if (error instanceof Error) {
    console.error(`Error: ${error.message}`);
    if (process.env.OPENEZ_DEBUG === "1") {
      console.error(error.stack);
    }
  } else {
    console.error(error);
  }
  process.exit(1);
});
