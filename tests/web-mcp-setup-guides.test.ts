import { describe, expect, test } from "bun:test";
import { MCP_SETUP_GUIDES } from "../apps/web/src/lib/mcp-setup";
import { getClaudeMcpConfigPath } from "../apps/cli/src/setup-claude";
import { MCP_SERVER_LABEL } from "../apps/cli/src/setup-config";

const guide = (name: string) => {
  const found = MCP_SETUP_GUIDES.find((g) => g.name === name);
  if (!found) throw new Error(`no guide for ${name}`);
  return found;
};

describe("Settings page MCP setup guides", () => {
  test("Claude Code points at the file Claude Code reads, the one setup writes", () => {
    const claude = guide("Claude Code");
    expect(claude.configPath).toBe(getClaudeMcpConfigPath("~", {}));
    expect(claude.configPath).not.toContain("settings.json");
    expect(claude.setupCommand).toBe("openez setup claude .");
  });

  test("every JSON snippet parses and starts the installed CLI's MCP server", () => {
    for (const g of MCP_SETUP_GUIDES.filter((g) => g.language === "json")) {
      const config = JSON.parse(g.config) as Record<string, any>;
      const entry = config.mcpServers?.[MCP_SERVER_LABEL] ?? config.mcp?.[MCP_SERVER_LABEL];
      expect(entry, g.name).toBeDefined();
      const argv = Array.isArray(entry.command) ? entry.command : [entry.command, ...entry.args];
      expect(argv, g.name).toEqual(["openez", "serve", "--mcp"]);
    }
  });

  test("the Codex snippet uses the server name and command setup writes", () => {
    const codex = guide("Codex");
    expect(codex.language).toBe("toml");
    expect(codex.config).toContain(`[mcp_servers.${MCP_SERVER_LABEL}]`);
    expect(codex.config).toContain('command = "openez"');
    expect(codex.config).toContain('args = ["serve", "--mcp"]');
  });

  test("no snippet points at a source checkout", () => {
    for (const g of MCP_SETUP_GUIDES) expect(g.config, g.name).not.toContain("/path/to/");
  });
});
