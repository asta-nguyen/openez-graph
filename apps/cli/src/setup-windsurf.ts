import os from "node:os";
import path from "node:path";

import { resolveCliInvocation } from "./resolve-cli";
import { MCP_SERVER_LABEL, resolveProjectDir, upsertJsonMcpServer } from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

function getWindsurfConfigPath(): string {
  return path.join(os.homedir(), ".codeium", "windsurf", "mcp_config.json");
}

export async function setupWindsurf(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args, repoRoot } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getWindsurfConfigPath();
  upsertJsonMcpServer(configPath, "mcpServers", { command, args }, label);
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  console.log(`Windsurf MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP");
  console.log(`  Repo:    ${repoRoot}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart Windsurf or open a new session for the changes to take effect.");
}
