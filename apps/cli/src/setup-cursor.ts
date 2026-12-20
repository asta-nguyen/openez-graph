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
 * Cursor is now Grok Build. Its terminal agent, the Grok Build CLI (`grok`), keeps its own servers
 * in `~/.grok/config.toml` and also loads the Cursor-format `~/.cursor/mcp.json` by default (the
 * `[compat.cursor] mcps` setting). The Grok Build desktop app reads the same file.
 */
export function getCursorMcpConfigPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".cursor", "mcp.json");
}

export async function setupCursor(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getCursorMcpConfigPath();
  upsertJsonMcpServer(configPath, "mcpServers", { type: "stdio", command, args }, label);
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  if (isPlanningChanges()) return;

  console.log(`Grok Build (Cursor) MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (global)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart grok or open a new session for the changes to take effect.");
  console.log("Check with: grok mcp list (grok inspect shows it comes from [cursor])");
  console.log(
    "If grok does not list it, check that [compat.cursor] mcps is not false in ~/.grok/config.toml.",
  );
}
