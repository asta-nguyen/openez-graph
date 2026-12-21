import os from "node:os";
import path from "node:path";

import {
  getClaudeHookSettingsPath,
  installClaudeSearchHook,
  setPromptContextHook,
  setSearchContextHook,
  type PromptContextChoice,
  type SearchContextChoice,
} from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  assertInsideProject,
  assertJsonConfigsReadable,
  removeJsonMcpServer,
  resolveProjectDir,
  updateJsonConfig,
  upsertJsonMcpServer,
  isPlanningChanges,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/**
 * Claude Code keeps user-scoped MCP servers (the ones `claude mcp add --scope user` writes) under
 * `mcpServers` in `~/.claude.json`, or in `$CLAUDE_CONFIG_DIR/.claude.json` when that variable is
 * set. `~/.claude/settings.json` has no `mcpServers` field, so servers listed there never load.
 */
export function getClaudeMcpConfigPath(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return configDir ? path.join(configDir, ".claude.json") : path.join(homeDir, ".claude.json");
}

/** Claude Code's user settings file, which holds permission rules for every project. */
export function getClaudeUserSettingsPath(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  return configDir
    ? path.join(configDir, "settings.json")
    : path.join(homeDir, ".claude", "settings.json");
}

/**
 * Read-only OpenEZ tools and CLI fallbacks that run without a permission prompt. Tools that
 * write (memory_write, index_workspace) or delete (remove_workspace) still ask.
 */
export const CLAUDE_ALLOWED_TOOLS = [
  ...[
    "code_query",
    "code_outline",
    "code_context",
    "code_routes",
    "graph_neighbors",
    "diff_context",
    "code_impact",
    "affected_tests",
    "call_path",
    "architecture_report",
    "memory_recall",
    "list_workspaces",
  ].map((tool) => `mcp__${MCP_SERVER_LABEL}__${tool}`),
  "Bash(openez query *)",
  "Bash(openez callers *)",
  "Bash(openez callees *)",
  "Bash(openez outline *)",
  "Bash(openez context *)",
  "Bash(openez impact *)",
  "Bash(openez tests *)",
  "Bash(openez path *)",
  "Bash(openez report)",
  "Bash(openez report *)",
  "Bash(openez routes *)",
];

/** Adds the OpenEZ allow rules to `permissions.allow`, keeping every other rule. */
export function allowClaudeTools(settingsPath: string): string[] {
  const added: string[] = [];
  updateJsonConfig(settingsPath, (settings) => {
    if (!settings.permissions || typeof settings.permissions !== "object")
      settings.permissions = {};
    const current: unknown[] = Array.isArray(settings.permissions.allow)
      ? settings.permissions.allow
      : [];
    for (const rule of CLAUDE_ALLOWED_TOOLS) {
      if (!current.includes(rule)) {
        current.push(rule);
        added.push(rule);
      }
    }
    settings.permissions.allow = current;
  });
  return added;
}

/** Where `openez setup claude` wrote the MCP entry before it moved to `~/.claude.json`. */
export function getLegacyClaudeSettingsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".claude", "settings.json");
}

export async function setupClaude(
  rootPath: string,
  promptContext?: PromptContextChoice,
  searchContext?: SearchContextChoice,
): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  // Same shape `claude mcp add --scope user` writes. Claude Code has no per-server startup
  // timeout field; slow starts are tuned with the MCP_TIMEOUT environment variable instead.
  const configPath = getClaudeMcpConfigPath();
  const legacyPath = getLegacyClaudeSettingsPath();
  // Check every file setup will edit before changing any of them.
  const userSettingsPath = getClaudeUserSettingsPath();
  assertJsonConfigsReadable(
    configPath,
    legacyPath,
    userSettingsPath,
    getClaudeHookSettingsPath(resolvedPath),
  );
  assertInsideProject(resolvedPath, getClaudeHookSettingsPath(resolvedPath));
  upsertJsonMcpServer(configPath, "mcpServers", { type: "stdio", command, args, env: {} }, label);

  const removedLegacy = removeJsonMcpServer(legacyPath, "mcpServers", label);

  const instructionsPath = installAgentInstructions(resolvedPath, "CLAUDE.md");
  const hookSettingsPath = installClaudeSearchHook(resolvedPath);
  // Claude Code hook timeouts are in seconds; the hook itself gives up after 3.
  const contextHook = setPromptContextHook(
    hookSettingsPath,
    "claude",
    promptContext,
    { command, args },
    5,
  );
  const searchHook = setSearchContextHook(
    hookSettingsPath,
    "claude",
    searchContext,
    { command, args },
    5,
  );
  const addedRules = allowClaudeTools(userSettingsPath);

  if (isPlanningChanges()) return;

  console.log(`Claude Code MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user scope)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath}`);
  if (removedLegacy) {
    console.log(`  Cleanup: removed the unused '${label}' entry from ${legacyPath}`);
  }
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(
    `  Hooks:   ${hookSettingsPath} (code_query reminder before each prompt and before grep)`,
  );
  console.log(
    contextHook
      ? "  Context: on, index lookups for the symbols and files a prompt names (--no-prompt-context turns it off)"
      : "  Context: off (--prompt-context adds index lookups for the names in each prompt)",
  );
  console.log(
    searchHook
      ? "  Search:  on, the definition, callers and callees of a name before Grep, grep or rg looks for it (--no-search-context turns it off)"
      : "  Search:  off (--search-context adds them before a search for a name)",
  );
  console.log(
    `  Allow:   ${userSettingsPath} (${addedRules.length > 0 ? `added ${addedRules.length} rules` : "rules already present"}: read-only OpenEZ tools, openez query/callers/callees/outline/context)`,
  );
  console.log("");
  console.log("Restart Claude Code or open a new session for the changes to take effect.");
  console.log("Check with: claude mcp list");
}
