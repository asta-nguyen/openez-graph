import os from "node:os";
import path from "node:path";

import { resolveCliInvocation } from "./resolve-cli";
import { MCP_SERVER_LABEL, resolveProjectDir, upsertJsonMcpServer } from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/**
 * Antigravity (the app, the IDE and the `agy` CLI) reads global MCP servers from
 * `~/.gemini/config/mcp_config.json`. It is a separate file from Gemini CLI's settings.json.
 */
export function getAntigravityMcpConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
}

export async function setupAntigravity(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args, repoRoot } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getAntigravityMcpConfigPath();
  upsertJsonMcpServer(configPath, "mcpServers", { command, args }, label);
  // Antigravity loads both AGENTS.md and GEMINI.md from the workspace; AGENTS.md is shared with
  // the other agents.
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  console.log(`Antigravity MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (global)");
  console.log(`  Repo:    ${repoRoot}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart Antigravity or open a new conversation for the changes to take effect.");
  console.log("Check with: agy mcp list (or /mcp in the agent panel)");
}
