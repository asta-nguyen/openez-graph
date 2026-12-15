import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { installSessionStartHook } from "./agent-hooks";
import { resolveCliInvocation } from "./resolve-cli";
import { MCP_SERVER_LABEL, resolveProjectDir } from "./setup-config";
import { installAgentInstructions } from "./setup-instructions";
import { parse, stringify } from "smol-toml";

/** Codex reads `config.toml` and `hooks.json` from `$CODEX_HOME`, which defaults to `~/.codex`. */
export function getCodexHome(homeDir = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim();
  return codexHome ? path.resolve(codexHome) : path.join(homeDir, ".codex");
}

export async function setupCodex(rootPath: string): Promise<void> {
  const resolvedPath = resolveProjectDir(rootPath);
  const { command, args, repoRoot } = resolveCliInvocation();
  const label = MCP_SERVER_LABEL;

  const codexHome = getCodexHome();
  const configPath = path.join(codexHome, "config.toml");
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o755 });

  let config: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    try {
      config = parse(fs.readFileSync(configPath, "utf-8")) as Record<string, unknown>;
    } catch {
      // Never replace a config we cannot read: it holds the user's models, profiles and auth.
      throw new Error(`Could not parse ${configPath} as TOML; fix it, then rerun setup.`);
    }
  }

  if (!config.mcp_servers || typeof config.mcp_servers !== "object") {
    config.mcp_servers = {};
  }

  const mcpServers = config.mcp_servers as Record<string, unknown>;

  mcpServers[label] = {
    command,
    args,
    startup_timeout_sec: 120,
  };

  // Owner-only when created; an existing file keeps the permissions its owner chose.
  fs.writeFileSync(configPath, stringify(config), { encoding: "utf-8", mode: 0o600 });
  const instructionsPath = installAgentInstructions(resolvedPath, "AGENTS.md");
  const hooksPath = installSessionStartHook(path.join(codexHome, "hooks.json"));

  console.log(`Codex MCP server configured: '${label}'`);
  console.log("  Mode:    shared multi-workspace MCP");
  console.log(`  Repo:    ${repoRoot}`);
  console.log(`  Config:  ${configPath}`);
  console.log(`  Rules:   ${instructionsPath}`);
  console.log(`  Hook:    ${hooksPath} (code_query reminder at session start)`);
  console.log("           Codex runs it only after you trust it: open Codex and run /hooks.");
  console.log("");
  console.log("Restart Codex or open a new session for the changes to take effect.");
  console.log("Check with: codex mcp list");
}
