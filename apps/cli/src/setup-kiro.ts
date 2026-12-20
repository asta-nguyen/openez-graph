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

/** Kiro CLI (`kiro-cli`) reads user-level MCP servers from `~/.kiro/settings/mcp.json`; the Kiro IDE shares it. */
export function getKiroMcpConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".kiro", "settings", "mcp.json");
}

export async function setupKiro(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getKiroMcpConfigPath();
  // `timeout` (milliseconds) is read by Kiro CLI only; it matches the startup allowance Codex gets
  // so a first index does not time out the connection.
  upsertJsonMcpServer(configPath, "mcpServers", { command, args, timeout: 120000 }, label);
  // Kiro picks up AGENTS.md in the workspace root as an always-included steering file.
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  if (isPlanningChanges()) return;

  console.log(`Kiro MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user level)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart kiro-cli or open a new session for the changes to take effect.");
  console.log("Check with: kiro-cli mcp list");
}
