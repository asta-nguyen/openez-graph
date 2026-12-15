import os from "node:os";
import path from "node:path";

import { getClaudeHookSettingsPath, installClaudeSearchHook } from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  assertJsonConfigsReadable,
  removeJsonMcpServer,
  resolveProjectDir,
  upsertJsonMcpServer,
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

/** Where `openez setup claude` wrote the MCP entry before it moved to `~/.claude.json`. */
export function getLegacyClaudeSettingsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".claude", "settings.json");
}

export async function setupClaude(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args, repoRoot } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  // Same shape `claude mcp add --scope user` writes. Claude Code has no per-server startup
  // timeout field; slow starts are tuned with the MCP_TIMEOUT environment variable instead.
  const configPath = getClaudeMcpConfigPath();
  const legacyPath = getLegacyClaudeSettingsPath();
  // Check every file setup will edit before changing any of them.
  assertJsonConfigsReadable(configPath, legacyPath, getClaudeHookSettingsPath(resolvedPath));
  upsertJsonMcpServer(configPath, "mcpServers", { type: "stdio", command, args, env: {} }, label);

  const removedLegacy = removeJsonMcpServer(legacyPath, "mcpServers", label);

  const instructionsPath = installAgentInstructions(resolvedPath, "CLAUDE.md");
  const hookSettingsPath = installClaudeSearchHook(resolvedPath);

  console.log(`Claude Code MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user scope)");
  console.log(`  Repo:    ${repoRoot}`);
  console.log(`  Config:  ${configPath}`);
  if (removedLegacy) {
    console.log(`  Cleanup: removed the unused '${label}' entry from ${legacyPath}`);
  }
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${hookSettingsPath} (code_query reminder before grep)`);
  console.log("");
  console.log("Restart Claude Code or open a new session for the changes to take effect.");
  console.log("Check with: claude mcp list");
}
