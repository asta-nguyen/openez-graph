import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  resolveProjectDir,
  updateJsonConfig,
  isPlanningChanges,
  recordPlannedMcpEntry,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/**
 * OpenCode reads its global config from `~/.config/opencode/opencode.json` or `opencode.jsonc`.
 * Use the `.jsonc` file only when it is the one that exists, so setup never creates a second file
 * next to the user's own.
 */
export function getOpenCodeConfigPath(homeDir = os.homedir()): string {
  const dir = path.join(homeDir, ".config", "opencode");
  const json = path.join(dir, "opencode.json");
  const jsonc = path.join(dir, "opencode.jsonc");
  return !fs.existsSync(json) && fs.existsSync(jsonc) ? jsonc : json;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Adds the server in whichever MCP layout the config already uses. OpenCode 2 groups servers under
 * `mcp.servers` and still reads the 1.x layout (`mcp.<name>` with `enabled`); OpenCode 1.x reads
 * only the 1.x layout. So a config already on the 2.x layout gets a 2.x entry, and every other
 * config gets the 1.x entry, which both major versions load.
 */
export function addOpenCodeServer(
  config: Record<string, any>,
  command: string[],
  label = MCP_SERVER_LABEL,
): "v1" | "v2" {
  const mcp = asObject(config.mcp) ?? {};
  config.mcp = mcp;
  const servers = asObject(mcp.servers);
  if (servers) {
    // A leftover 1.x entry with the same name would conflict with the 2.x one.
    delete mcp[label];
    servers[label] = { type: "local", command };
    return "v2";
  }
  mcp[label] = { type: "local", command, enabled: true };
  return "v1";
}

export async function setupOpenCode(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const configPath = getOpenCodeConfigPath();
  let layout = "v1" as "v1" | "v2";
  let snippet: Record<string, unknown> = {};
  updateJsonConfig(configPath, (config) => {
    layout = addOpenCodeServer(config, [command, ...args], label);
    const mcp = config.mcp as Record<string, any>;
    snippet =
      layout === "v2"
        ? { mcp: { servers: { [label]: mcp.servers[label] } } }
        : { mcp: { [label]: mcp[label] } };
  });
  recordPlannedMcpEntry({ path: configPath, format: "json", snippet });
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");

  if (isPlanningChanges()) return;

  console.log(`OpenCode MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath} (${layout === "v2" ? "mcp.servers" : "mcp"})`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log("");
  console.log("Restart OpenCode or open a new session for the changes to take effect.");
  console.log("Check with: opencode mcp list");
}
