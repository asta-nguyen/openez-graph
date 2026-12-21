/**
 * How to add the openez MCP server to an agent by hand, as shown on the Settings page. Keep these
 * in step with "Manual configuration" in README.md and with what `openez setup <agent>` writes.
 */
export interface McpSetupGuide {
  name: string;
  /** The `openez setup` command that writes the entry, when setup supports the agent. */
  setupCommand: string | null;
  configPath: string;
  language: "json" | "toml";
  config: string;
}

export const MCP_SETUP_GUIDES: McpSetupGuide[] = [
  {
    name: "Claude Code",
    setupCommand: "openez setup claude .",
    // Claude Code reads user MCP servers from ~/.claude.json; ~/.claude/settings.json has no
    // mcpServers field, so an entry there never loads.
    configPath: "~/.claude.json",
    language: "json",
    config: `{
  "mcpServers": {
    "openez": { "type": "stdio", "command": "openez", "args": ["serve", "--mcp"] }
  }
}`,
  },
  {
    name: "Codex",
    setupCommand: "openez setup codex .",
    configPath: "~/.codex/config.toml",
    language: "toml",
    config: `[mcp_servers.openez]
command = "openez"
args = ["serve", "--mcp"]
startup_timeout_sec = 120`,
  },
  {
    name: "OpenCode",
    setupCommand: "openez setup opencode .",
    configPath: "~/.config/opencode/opencode.json",
    language: "json",
    config: `{
  "mcp": {
    "openez": { "type": "local", "command": ["openez", "serve", "--mcp"], "enabled": true }
  }
}`,
  },
  {
    name: "Claude Desktop",
    setupCommand: null,
    configPath: "claude_desktop_config.json",
    language: "json",
    config: `{
  "mcpServers": {
    "openez": { "command": "openez", "args": ["serve", "--mcp"] }
  }
}`,
  },
  {
    name: "Cline / VS Code",
    setupCommand: null,
    configPath: "VS Code settings or Cline MCP config",
    language: "json",
    config: `{
  "mcpServers": {
    "openez": { "command": "openez", "args": ["serve", "--mcp"] }
  }
}`,
  },
];
