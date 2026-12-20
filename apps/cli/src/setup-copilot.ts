import os from "node:os";
import path from "node:path";

import { installCopilotSessionStartHook } from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  resolveProjectDir,
  upsertJsonMcpServer,
  isPlanningChanges,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/** Copilot CLI's config directory: `$COPILOT_HOME`, or `~/.copilot` when it is unset. */
export function getCopilotHome(
  homeDir = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const copilotHome = env.COPILOT_HOME?.trim();
  return copilotHome ? path.resolve(copilotHome) : path.join(homeDir, ".copilot");
}

export async function setupCopilot(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const copilotHome = getCopilotHome();
  // Same shape `copilot mcp add` writes. VS Code also discovers this file for Copilot Chat by
  // default, so one entry serves both.
  const configPath = path.join(copilotHome, "mcp-config.json");
  upsertJsonMcpServer(
    configPath,
    "mcpServers",
    { type: "local", command, args, tools: ["*"] },
    label,
  );
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");
  const hookPath = installCopilotSessionStartHook(path.join(copilotHome, "hooks"));

  if (isPlanningChanges()) return;

  console.log(`GitHub Copilot MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user level)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${configPath} (Copilot CLI)`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${hookPath} (code_query reminder at session start, Copilot CLI)`);
  console.log("");
  console.log("Restart Copilot CLI for the changes to take effect.");
  console.log("Check with: copilot mcp list");
}
