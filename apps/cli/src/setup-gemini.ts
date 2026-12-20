import os from "node:os";
import path from "node:path";

import {
  installSessionStartHook,
  setPromptContextHook,
  type PromptContextChoice,
} from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import {
  MCP_SERVER_LABEL,
  resolveProjectDir,
  upsertJsonMcpServer,
  isPlanningChanges,
} from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";

/**
 * Gemini CLI keeps user-scoped MCP servers (the ones `gemini mcp add --scope user` writes) and
 * hooks under `mcpServers` and `hooks` in `~/.gemini/settings.json`.
 */
export function getGeminiSettingsPath(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "settings.json");
}

export async function setupGemini(
  rootPath: string,
  promptContext?: PromptContextChoice,
): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const settingsPath = getGeminiSettingsPath();
  upsertJsonMcpServer(settingsPath, "mcpServers", { command, args }, label);

  // Gemini CLI reads GEMINI.md by default; AGENTS.md only when context.fileName lists it.
  const instructionsPath = installAgentInstructions(resolvedPath, "GEMINI.md");
  // Gemini CLI hook timeouts are in milliseconds.
  installSessionStartHook(settingsPath, os.homedir(), process.execPath, 5000);
  const contextHook = setPromptContextHook(
    settingsPath,
    "gemini",
    promptContext,
    { command, args },
    5000,
  );

  if (isPlanningChanges()) return;

  console.log(`Gemini CLI MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP (user scope)");
  console.log(`  Project: ${resolvedPath}`);
  console.log(`  Server:  ${[command, ...args].join(" ")}`);
  console.log(`  Config:  ${settingsPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${settingsPath} (code_query reminder at session start)`);
  console.log(
    contextHook
      ? "  Context: on, index lookups for the symbols and files a prompt names (--no-prompt-context turns it off)"
      : "  Context: off (--prompt-context adds index lookups for the names in each prompt)",
  );
  console.log("");
  console.log("Restart Gemini CLI or open a new session for the changes to take effect.");
  console.log("Check with: gemini mcp list");
}
