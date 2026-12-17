import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { resolveCliInvocation } from "../apps/cli/src/resolve-cli";
import { upsertCodexMcpServerText } from "../apps/cli/src/setup-codex";
import { getCopilotHome } from "../apps/cli/src/setup-copilot";
import { getDevinConfigDir } from "../apps/cli/src/setup-devin";
import { addOpenCodeServer } from "../apps/cli/src/setup-opencode";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-setup-agents-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(project);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const setups = {
  claude: ["./apps/cli/src/setup-claude.ts", "setupClaude"],
  codex: ["./apps/cli/src/setup-codex.ts", "setupCodex"],
  opencode: ["./apps/cli/src/setup-opencode.ts", "setupOpenCode"],
  devin: ["./apps/cli/src/setup-devin.ts", "setupDevin"],
  gemini: ["./apps/cli/src/setup-gemini.ts", "setupGemini"],
  antigravity: ["./apps/cli/src/setup-antigravity.ts", "setupAntigravity"],
  cursor: ["./apps/cli/src/setup-cursor.ts", "setupCursor"],
  kiro: ["./apps/cli/src/setup-kiro.ts", "setupKiro"],
  copilot: ["./apps/cli/src/setup-copilot.ts", "setupCopilot"],
} as const;

// Runs a setup in a child process so os.homedir() resolves to the sandbox HOME.
async function runSetup(
  agent: keyof typeof setups,
  env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const [modulePath, exported] = setups[agent];
  const script = `const module = await import("${modulePath}"); await module.${exported}(process.argv[1]);`;
  const child = Bun.spawn([Bun.argv[0]!, "-e", script, project], {
    cwd: path.resolve(import.meta.dir, ".."),
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      COPILOT_HOME: "",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await child.exited;
  return {
    exitCode,
    stdout: await new Response(child.stdout).text(),
    stderr: await new Response(child.stderr).text(),
  };
}

async function expectSetupOk(agent: keyof typeof setups, env?: Record<string, string>) {
  const result = await runSetup(agent, env);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf-8"));
}

function expectServeArgs(args: unknown): void {
  expect(Array.isArray(args)).toBe(true);
  expect((args as string[]).slice(-2)).toEqual(["serve", "--mcp"]);
}

describe("openez setup claude", () => {
  const claudeJson = () => path.join(home, ".claude.json");
  const legacySettings = () => path.join(home, ".claude", "settings.json");

  it("writes a user-scope stdio server to ~/.claude.json", async () => {
    await expectSetupOk("claude");

    const entry = readJson(claudeJson()).mcpServers.openez;
    expect(entry.type).toBe("stdio");
    expect(typeof entry.command).toBe("string");
    expectServeArgs(entry.args);
    expect(entry.env).toEqual({});
    // The Codex-style field is not part of Claude Code's server schema.
    expect(entry.startupTimeoutSec).toBeUndefined();
    // ~/.claude/settings.json holds only the allow rules, never an MCP entry.
    expect(readJson(legacySettings()).mcpServers).toBeUndefined();
  });

  it("allows the read-only OpenEZ tools once and keeps the user's own rules", async () => {
    writeJson(legacySettings(), {
      permissions: { allow: ["Bash(ls *)", "mcp__openez__code_query"], deny: ["Read(.env)"] },
    });

    await expectSetupOk("claude");
    const { stdout } = await expectSetupOk("claude");

    const permissions = readJson(legacySettings()).permissions;
    expect(permissions.deny).toEqual(["Read(.env)"]);
    expect(permissions.allow[0]).toBe("Bash(ls *)");
    expect(permissions.allow).toContain("mcp__openez__code_outline");
    expect(permissions.allow).toContain("Bash(openez query *)");
    expect(permissions.allow).not.toContain("mcp__openez__memory_write");
    expect(permissions.allow).not.toContain("mcp__openez__remove_workspace");
    expect(
      permissions.allow.filter((rule: string) => rule === "mcp__openez__code_query"),
    ).toHaveLength(1);
    expect(stdout).toContain("rules already present");
  });

  it("keeps Claude Code's own state and other servers in ~/.claude.json", async () => {
    writeJson(claudeJson(), {
      userID: "abc",
      projects: { "/work/app": { allowedTools: ["Bash"] } },
      mcpServers: { other: { type: "stdio", command: "other-mcp", args: [] } },
    });

    await expectSetupOk("claude");
    await expectSetupOk("claude");

    const saved = readJson(claudeJson());
    expect(saved.userID).toBe("abc");
    expect(saved.projects["/work/app"].allowedTools).toEqual(["Bash"]);
    expect(saved.mcpServers.other.command).toBe("other-mcp");
    expect(Object.keys(saved.mcpServers).sort()).toEqual(["openez", "other"]);
  });

  it("removes the stale entry an earlier setup left in ~/.claude/settings.json", async () => {
    writeJson(legacySettings(), {
      model: "opus",
      mcpServers: { openez: { command: "node", args: ["serve", "--mcp"], startupTimeoutSec: 120 } },
    });

    const { stdout } = await expectSetupOk("claude");

    const settings = readJson(legacySettings());
    expect(settings.model).toBe("opus");
    expect(settings.mcpServers).toBeUndefined();
    expect(stdout).toContain("removed the unused 'openez' entry");
    expect(readJson(claudeJson()).mcpServers.openez).toBeDefined();
  });

  it("leaves other servers in ~/.claude/settings.json alone", async () => {
    writeJson(legacySettings(), {
      mcpServers: { openez: { command: "node" }, mine: { command: "mine" } },
    });

    await expectSetupOk("claude");

    expect(readJson(legacySettings()).mcpServers).toEqual({ mine: { command: "mine" } });
  });

  it("follows CLAUDE_CONFIG_DIR", async () => {
    const configDir = path.join(root, "claude-config");

    await expectSetupOk("claude", { CLAUDE_CONFIG_DIR: configDir });

    expect(readJson(path.join(configDir, ".claude.json")).mcpServers.openez).toBeDefined();
    expect(readJson(path.join(configDir, "settings.json")).permissions.allow).toContain(
      "mcp__openez__code_query",
    );
    expect(fs.existsSync(claudeJson())).toBe(false);
  });

  it("refuses to touch a ~/.claude.json it cannot parse", async () => {
    fs.writeFileSync(claudeJson(), "{ not json");

    const result = await runSetup("claude");

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("Could not parse");
    expect(fs.readFileSync(claudeJson(), "utf-8")).toBe("{ not json");
  });

  it("changes nothing when a later file it edits cannot be parsed", async () => {
    writeJson(claudeJson(), { numStartups: 3 });
    const before = fs.readFileSync(claudeJson(), "utf-8");
    fs.mkdirSync(path.dirname(legacySettings()), { recursive: true });
    fs.writeFileSync(legacySettings(), "{ broken");

    const result = await runSetup("claude");

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(legacySettings());
    expect(fs.readFileSync(claudeJson(), "utf-8")).toBe(before);
    expect(fs.existsSync(path.join(project, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".claude"))).toBe(false);
  });
});

describe("openez setup codex", () => {
  it("writes config.toml and hooks.json under CODEX_HOME", async () => {
    const codexHome = path.join(root, "codex-home");

    await expectSetupOk("codex", { CODEX_HOME: codexHome });

    const config = Bun.TOML.parse(
      fs.readFileSync(path.join(codexHome, "config.toml"), "utf-8"),
    ) as any;
    expectServeArgs(config.mcp_servers.openez.args);
    expect(config.mcp_servers.openez.startup_timeout_sec).toBe(120);
    expect(readJson(path.join(codexHome, "hooks.json")).hooks.SessionStart).toHaveLength(1);
    expect(fs.existsSync(path.join(home, ".codex"))).toBe(false);
  });

  it("keeps the rest of ~/.codex/config.toml", async () => {
    const configPath = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-mcp"\nargs = []\n',
    );

    await expectSetupOk("codex");

    const config = Bun.TOML.parse(fs.readFileSync(configPath, "utf-8")) as any;
    expect(config.model).toBe("gpt-5");
    expect(config.mcp_servers.other.command).toBe("other-mcp");
    expectServeArgs(config.mcp_servers.openez.args);
  });

  it("refuses to touch a config.toml it cannot parse", async () => {
    const configPath = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "model = \n");

    const result = await runSetup("codex");

    expect(result.exitCode).not.toBe(0);
    expect(fs.readFileSync(configPath, "utf-8")).toBe("model = \n");
  });

  it("keeps the comments in config.toml and replaces its own table on a rerun", async () => {
    const configPath = path.join(home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(
      configPath,
      [
        "# my model",
        'model = "gpt-5"',
        "",
        "[mcp_servers.openez]",
        'command = "old"',
        "",
        "[mcp_servers.openez.env]",
        'OLD = "1"',
        "",
        "# the other server",
        "[mcp_servers.other]",
        'command = "other-mcp" # inline note',
        "",
      ].join("\n"),
    );

    await expectSetupOk("codex");
    const first = fs.readFileSync(configPath, "utf-8");
    await expectSetupOk("codex");

    const text = fs.readFileSync(configPath, "utf-8");
    expect(text).toBe(first);
    expect(text).toContain("# my model");
    expect(text).toContain("# the other server\n[mcp_servers.other]");
    expect(text).toContain("# inline note");
    expect(text).not.toContain('"old"');
    const config = Bun.TOML.parse(text) as any;
    expect(config.model).toBe("gpt-5");
    expect(config.mcp_servers.other.command).toBe("other-mcp");
    expect(config.mcp_servers.openez.env).toBeUndefined();
    expectServeArgs(config.mcp_servers.openez.args);
  });

  it("changes nothing when hooks.json cannot be parsed", async () => {
    const codexHome = path.join(home, ".codex");
    const configPath = path.join(codexHome, "config.toml");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(configPath, 'model = "gpt-5"\n');
    fs.writeFileSync(path.join(codexHome, "hooks.json"), "{ broken");

    const result = await runSetup("codex");

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("hooks.json");
    expect(fs.readFileSync(configPath, "utf-8")).toBe('model = "gpt-5"\n');
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
  });

  it("gives up on in-place edits it cannot verify", () => {
    const entry = { command: "bun", args: ["serve", "--mcp"], startup_timeout_sec: 120 };
    // An inline table cannot take a [mcp_servers.openez] table after it.
    expect(
      upsertCodexMcpServerText('mcp_servers = { other = { command = "x" } }\n', "openez", entry),
    ).toBeUndefined();
    // Dotted keys for our own server would survive the cut and clash with the new table.
    expect(
      upsertCodexMcpServerText('[mcp_servers]\nopenez.command = "old"\n', "openez", entry),
    ).toBeUndefined();
    expect(upsertCodexMcpServerText("", "openez", entry)).toBe(
      '[mcp_servers.openez]\ncommand = "bun"\nargs = [ "serve", "--mcp" ]\nstartup_timeout_sec = 120\n',
    );
  });
});

describe("openez setup opencode", () => {
  const configDir = () => path.join(home, ".config", "opencode");

  it("writes the 1.x layout, which OpenCode 1 and 2 both read, to a new config", async () => {
    await expectSetupOk("opencode");

    const entry = readJson(path.join(configDir(), "opencode.json")).mcp.openez;
    expect(entry.type).toBe("local");
    expect(entry.enabled).toBe(true);
    expectServeArgs(entry.command);
  });

  it("keeps an OpenCode 2 mcp.servers layout and drops a 1.x leftover", async () => {
    writeJson(path.join(configDir(), "opencode.json"), {
      theme: "dark",
      mcp: {
        openez: { type: "local", command: ["old"], enabled: true },
        servers: { other: { type: "remote", url: "https://example.com/mcp" } },
      },
    });

    await expectSetupOk("opencode");

    const saved = readJson(path.join(configDir(), "opencode.json"));
    expect(saved.theme).toBe("dark");
    expect(saved.mcp.openez).toBeUndefined();
    expect(saved.mcp.servers.other.url).toBe("https://example.com/mcp");
    expect(saved.mcp.servers.openez.type).toBe("local");
    expect(saved.mcp.servers.openez.enabled).toBeUndefined();
    expectServeArgs(saved.mcp.servers.openez.command);
  });

  it("edits opencode.jsonc when it is the only global config", async () => {
    const jsonc = path.join(configDir(), "opencode.jsonc");
    writeJson(jsonc, { theme: "light" });

    await expectSetupOk("opencode");

    expect(fs.existsSync(path.join(configDir(), "opencode.json"))).toBe(false);
    const saved = readJson(jsonc);
    expect(saved.theme).toBe("light");
    expectServeArgs(saved.mcp.openez.command);
  });

  it("keeps the comments in an opencode.jsonc", async () => {
    const jsonc = path.join(configDir(), "opencode.jsonc");
    fs.mkdirSync(configDir(), { recursive: true });
    fs.writeFileSync(jsonc, '{\n  // my theme\n  "theme": "light",\n}\n');

    await expectSetupOk("opencode");

    const text = fs.readFileSync(jsonc, "utf-8");
    expect(text).toContain("// my theme");
    const saved = Bun.JSONC.parse(text) as any;
    expect(saved.theme).toBe("light");
    expectServeArgs(saved.mcp.openez.command);
  });

  it("replaces a non-object mcp value instead of crashing", () => {
    const config: Record<string, any> = { mcp: "broken" };
    expect(addOpenCodeServer(config, ["node", "cli.cjs", "serve", "--mcp"])).toBe("v1");
    expect(config.mcp.openez.command).toEqual(["node", "cli.cjs", "serve", "--mcp"]);
  });
});

describe("openez setup devin", () => {
  const devinDir = () => path.join(home, ".config", "devin");

  it("writes the server to ~/.config/devin/mcp_config.json", async () => {
    await expectSetupOk("devin");

    const entry = readJson(path.join(devinDir(), "mcp_config.json")).mcpServers.openez;
    expect(typeof entry.command).toBe("string");
    expectServeArgs(entry.args);
    const settings = readJson(path.join(devinDir(), "config.json"));
    expect(settings.mcpServers).toBeUndefined();
    expect(settings.hooks.SessionStart).toHaveLength(1);
  });

  it("moves the entry an earlier setup left in config.json", async () => {
    writeJson(path.join(devinDir(), "config.json"), {
      read_config_from: ["agents_standard"],
      mcpServers: { openez: { command: "node", args: ["serve", "--mcp"] }, mine: { command: "x" } },
    });
    writeJson(path.join(devinDir(), "mcp_config.json"), {
      mcpServers: { linear: { url: "https://example.com/mcp" } },
    });

    const { stdout } = await expectSetupOk("devin");

    const settings = readJson(path.join(devinDir(), "config.json"));
    expect(settings.read_config_from).toEqual(["agents_standard"]);
    expect(settings.mcpServers).toEqual({ mine: { command: "x" } });
    const mcp = readJson(path.join(devinDir(), "mcp_config.json")).mcpServers;
    expect(Object.keys(mcp).sort()).toEqual(["linear", "openez"]);
    expect(stdout).toContain("moved the 'openez' entry");
  });

  it("uses %APPDATA%\\devin on Windows", () => {
    expect(
      getDevinConfigDir("/home/u", "win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }),
    ).toBe(path.join("C:\\Users\\u\\AppData\\Roaming", "devin"));
    expect(getDevinConfigDir("/home/u", "linux", {})).toBe(
      path.join("/home/u", ".config", "devin"),
    );
  });
});

describe("openez setup gemini", () => {
  const settingsPath = () => path.join(home, ".gemini", "settings.json");

  it("writes the server, the GEMINI.md block and a SessionStart hook", async () => {
    await expectSetupOk("gemini");

    const settings = readJson(settingsPath());
    const entry = settings.mcpServers.openez;
    expect(typeof entry.command).toBe("string");
    expectServeArgs(entry.args);
    const [group] = settings.hooks.SessionStart;
    expect(group.hooks[0].type).toBe("command");
    // Gemini CLI hook timeouts are milliseconds.
    expect(group.hooks[0].timeout).toBe(5000);
    expect(fs.readFileSync(path.join(project, "GEMINI.md"), "utf-8")).toContain("openez:start");
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
  });

  it("keeps the rest of ~/.gemini/settings.json and registers the hook once", async () => {
    writeJson(settingsPath(), {
      security: { auth: { selectedType: "oauth-personal" } },
      mcpServers: { other: { command: "other-mcp" } },
      hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mine" }] }] },
    });

    await expectSetupOk("gemini");
    await expectSetupOk("gemini");

    const saved = readJson(settingsPath());
    expect(saved.security.auth.selectedType).toBe("oauth-personal");
    expect(Object.keys(saved.mcpServers).sort()).toEqual(["openez", "other"]);
    expect(saved.hooks.SessionStart).toHaveLength(2);
    expect(saved.hooks.SessionStart[0].hooks[0].command).toBe("echo mine");
  });

  it("keeps the comments in settings.json, which Gemini CLI allows", async () => {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(
      settingsPath(),
      '{\n  // sign-in\n  "security": { "auth": { "selectedType": "oauth-personal" } }\n}\n',
    );

    await expectSetupOk("gemini");

    const text = fs.readFileSync(settingsPath(), "utf-8");
    expect(text).toContain("// sign-in");
    const saved = Bun.JSONC.parse(text) as any;
    expect(saved.security.auth.selectedType).toBe("oauth-personal");
    expectServeArgs(saved.mcpServers.openez.args);
    expect(saved.hooks.SessionStart).toHaveLength(1);
  });

  it("refuses to touch a settings.json it cannot parse", async () => {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), "{ broken");

    const result = await runSetup("gemini");

    expect(result.exitCode).not.toBe(0);
    expect(fs.readFileSync(settingsPath(), "utf-8")).toBe("{ broken");
  });
});

describe("openez setup antigravity", () => {
  const configPath = () => path.join(home, ".gemini", "config", "mcp_config.json");

  it("writes ~/.gemini/config/mcp_config.json and leaves Gemini CLI settings alone", async () => {
    writeJson(configPath(), { mcpServers: { github: { serverUrl: "https://example.com/mcp" } } });

    await expectSetupOk("antigravity");

    const servers = readJson(configPath()).mcpServers;
    expect(servers.github.serverUrl).toBe("https://example.com/mcp");
    expect(typeof servers.openez.command).toBe("string");
    expectServeArgs(servers.openez.args);
    expect(fs.existsSync(path.join(home, ".gemini", "settings.json"))).toBe(false);
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf-8")).toContain("openez:start");
  });
});

describe("openez setup cursor", () => {
  it("writes a stdio server to ~/.cursor/mcp.json", async () => {
    const configPath = path.join(home, ".cursor", "mcp.json");
    writeJson(configPath, { mcpServers: { other: { url: "https://example.com/mcp" } } });

    await expectSetupOk("cursor");

    const servers = readJson(configPath).mcpServers;
    expect(servers.other.url).toBe("https://example.com/mcp");
    expect(servers.openez.type).toBe("stdio");
    expectServeArgs(servers.openez.args);
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf-8")).toContain("openez:start");
  });
});

describe("openez setup kiro", () => {
  it("writes ~/.kiro/settings/mcp.json with a connection timeout", async () => {
    const configPath = path.join(home, ".kiro", "settings", "mcp.json");
    writeJson(configPath, {
      mcpServers: { fetch: { command: "uvx", args: ["mcp-server-fetch"] } },
    });

    await expectSetupOk("kiro");

    const servers = readJson(configPath).mcpServers;
    expect(servers.fetch.command).toBe("uvx");
    expectServeArgs(servers.openez.args);
    expect(servers.openez.timeout).toBe(120000);
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf-8")).toContain("openez:start");
  });
});

describe("openez setup copilot", () => {
  it("writes ~/.copilot/mcp-config.json and a user hook file", async () => {
    await expectSetupOk("copilot");

    const entry = readJson(path.join(home, ".copilot", "mcp-config.json")).mcpServers.openez;
    expect(entry.type).toBe("local");
    expect(entry.tools).toEqual(["*"]);
    expectServeArgs(entry.args);
    const hook = readJson(path.join(home, ".copilot", "hooks", "openez.json"));
    expect(hook.version).toBe(1);
    expect(hook.hooks.sessionStart).toHaveLength(1);
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf-8")).toContain("openez:start");
  });

  it("follows COPILOT_HOME", async () => {
    const copilotHome = path.join(root, "copilot-home");

    await expectSetupOk("copilot", { COPILOT_HOME: copilotHome });

    expect(readJson(path.join(copilotHome, "mcp-config.json")).mcpServers.openez).toBeDefined();
    expect(fs.existsSync(path.join(copilotHome, "hooks", "openez.json"))).toBe(true);
    expect(fs.existsSync(path.join(home, ".copilot"))).toBe(false);
  });

  it("resolves the config directory", () => {
    expect(getCopilotHome("/home/u", {})).toBe(path.join("/home/u", ".copilot"));
    expect(getCopilotHome("/home/u", { COPILOT_HOME: "/opt/copilot" })).toBe(
      path.resolve("/opt/copilot"),
    );
  });
});

describe("setup with an MCP config it cannot parse", () => {
  const configs = {
    antigravity: [".gemini", "config", "mcp_config.json"],
    cursor: [".cursor", "mcp.json"],
    kiro: [".kiro", "settings", "mcp.json"],
    copilot: [".copilot", "mcp-config.json"],
  } as const;

  for (const [agent, parts] of Object.entries(configs)) {
    it(`leaves ${parts.join("/")} and the project alone for ${agent}`, async () => {
      const configPath = path.join(home, ...parts);
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, "{ broken");

      const result = await runSetup(agent as keyof typeof setups);

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Could not parse");
      expect(fs.readFileSync(configPath, "utf-8")).toBe("{ broken");
      expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
    });
  }
});

describe("configured MCP server command", () => {
  it("runs under Bun, because the server opens SQLite through bun:sqlite", () => {
    const { command, args } = resolveCliInvocation();
    expect(command).toBe(process.execPath);
    expect(args[0]).toMatch(/cli\.(ts|cjs)$/);
    expect(args.slice(-2)).toEqual(["serve", "--mcp"]);
  });

  it("answers an MCP initialize request the way an agent sends it", async () => {
    const { command, args } = resolveCliInvocation();
    const child = Bun.spawn([command, ...args], {
      cwd: project,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    const request = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "setup-test", version: "1" },
      },
    };
    child.stdin.write(JSON.stringify(request) + "\n");
    await child.stdin.flush();

    const reader = child.stdout.getReader();
    let output = "";
    const deadline = Date.now() + 30_000;
    try {
      while (!output.includes("\n") && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        output += new TextDecoder().decode(value);
      }
    } finally {
      child.kill();
    }

    const response = JSON.parse(output.split("\n")[0]!);
    expect(response.id).toBe(1);
    expect(response.result.serverInfo.name).toBe("openez-graph");
  }, 60_000);
});

// The changelog asks users to run `openez setup <agent>` again after upgrading, so a rerun must
// leave every file it wrote byte for byte as it was: no second server entry, hook or block.
describe("running setup twice", () => {
  function snapshot(dir: string): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      files[path.relative(root, file)] = fs.readFileSync(file, "utf-8");
    }
    return files;
  }

  for (const agent of Object.keys(setups) as Array<keyof typeof setups>) {
    it(`changes nothing on the second run of ${agent}`, async () => {
      await expectSetupOk(agent);
      const first = snapshot(root);
      expect(Object.keys(first).length).toBeGreaterThan(0);

      await expectSetupOk(agent);
      expect(snapshot(root)).toEqual(first);
    });
  }
});
