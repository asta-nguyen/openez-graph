import os from "node:os";
import path from "node:path";

import { resolveCliInvocation } from "./resolve-cli";
import { MCP_SERVER_LABEL, resolveProjectDir, upsertJsonMcpServer } from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/** Cursor (now Grok Build) reads global MCP servers from `~/.cursor/mcp.json`. */
export function getCursorMcpConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".cursor", "mcp.json");
}

export async function setupCursor(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args, repoRoot } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getCursorMcpConfigPath();
  upsertJsonMcpServer(configPath, "mcpServers", { type: "stdio", command, args }, label);
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  console.log(`Cursor MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (global)");
  console.log(`  Repo:    ${repoRoot}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart Cursor or open a new chat for the changes to take effect.");
  console.log("Check with: Customize > MCPs in the app");
}
