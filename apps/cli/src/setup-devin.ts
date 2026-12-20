import os from "node:os";
import path from "node:path";

import { installSessionStartHook } from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  assertJsonConfigsReadable,
  removeJsonMcpServer,
  resolveProjectDir,
  upsertJsonMcpServer,
  isPlanningChanges,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/** Devin CLI's user config directory: `~/.config/devin`, or `%APPDATA%\devin` on Windows. */
export function getDevinConfigDir(
  homeDir = os.homedir(),
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "devin");
  }
  return path.join(homeDir, ".config", "devin");
}

export async function setupDevin(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configDir = getDevinConfigDir();
  // User-scoped MCP servers live in mcp_config.json. Releases before v3000.3 read `mcpServers`
  // from config.json and newer ones move such entries over on startup; hooks stay in config.json.
  const mcpConfigPath = path.join(configDir, "mcp_config.json");
  const settingsPath = path.join(configDir, "config.json");

  // Check every file setup will edit before changing any of them.
  assertJsonConfigsReadable(mcpConfigPath, settingsPath);
  upsertJsonMcpServer(mcpConfigPath, "mcpServers", { command, args }, label);
  const removedLegacy = removeJsonMcpServer(settingsPath, "mcpServers", label);

  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");
  installSessionStartHook(settingsPath);

  if (isPlanningChanges()) return;

  console.log(`Devin CLI MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user scope)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${mcpConfigPath}`);
  if (removedLegacy) {
    console.log(`  Cleanup: moved the '${label}' entry out of ${settingsPath}`);
  }
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${settingsPath} (code_query reminder at session start)`);
  console.log("");
  console.log("Restart Devin CLI or open a new session for the changes to take effect.");
}
