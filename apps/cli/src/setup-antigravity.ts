import os from "node:os";
import path from "node:path";

import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  resolveProjectDir,
  upsertJsonMcpServer,
  isPlanningChanges,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/**
 * The Antigravity CLI (`agy`) reads global MCP servers from `~/.gemini/config/mcp_config.json`; the
 * Antigravity app and IDE share the file. It is a separate file from Gemini CLI's settings.json.
 */
export function getAntigravityMcpConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
}

export async function setupAntigravity(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getAntigravityMcpConfigPath();
  upsertJsonMcpServer(configPath, "mcpServers", { command, args }, label);
  // agy loads both AGENTS.md and GEMINI.md from the workspace; AGENTS.md is shared with
  // the other agents.
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  if (isPlanningChanges()) return;

  console.log(`Antigravity MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (global)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart agy or open a new session for the changes to take effect.");
  console.log("Check with: agy mcp list");
}
