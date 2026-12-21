import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse as parseToml } from "smol-toml";

import {
  getClaudeHookSettingsPath,
  getHookScriptDir,
  HOOK_SCRIPT_FILES,
  PROMPT_CONTEXT_HOOK_MARKER,
  SEARCH_CONTEXT_HOOK_MARKER,
  PROMPT_HOOK_FILE,
  SEARCH_HOOK_FILE,
  SESSION_HOOK_FILE,
  withoutOurs,
} from "./agent-hooks";
import { getAntigravityMcpConfigPath } from "./setup-antigravity";
import {
  CLAUDE_ALLOWED_TOOLS,
  getClaudeMcpConfigPath,
  getClaudeUserSettingsPath,
  getLegacyClaudeSettingsPath,
} from "./setup-claude";
import { getCodexHome, removeCodexMcpServerText } from "./setup-codex";
import {
  assertInsideProject,
  ConfigFileError,
  MCP_SERVER_LABEL,
  readJsonConfig,
  readPlannedText,
  recordPlannedChange,
  updateJsonConfig,
  writeFileAtomic,
} from "./setup-config";
import { getCopilotHome } from "./setup-copilot";
import { getCursorMcpConfigPath } from "./setup-cursor";
import { getDevinConfigDir } from "./setup-devin";
import { getGeminiSettingsPath } from "./setup-gemini";
import { getKiroMcpConfigPath } from "./setup-kiro";
import { hasAgentInstructions, removeAgentInstructions } from "./setup-instructions";

// One table of what `openez setup <agent>` writes where, so `openez doctor` can check it and
// `openez uninstall` can take it out again. Paths match the setup-*.ts modules, which own them.

export const AGENT_IDS = [
  "claude",
  "codex",
  "opencode",
  "devin",
  "gemini",
  "antigravity",
  "cursor",
  "kiro",
  "copilot",
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

export type InstructionFile = "AGENTS.md" | "CLAUDE.md" | "GEMINI.md";

/** Where an agent keeps the OpenEZ MCP entry: `<keyPath...>.openez` in a JSON or TOML file. */
export interface McpLocation {
  path: string;
  format: "json" | "toml";
  keyPath: string[];
  /** A place an older `openez setup` wrote to, which setup now cleans up. */
  legacy?: boolean;
}

/** A config file holding OpenEZ hook entries, or (Copilot) a hook file OpenEZ owns outright. */
export interface HookLocation {
  path: string;
  kind: "session-start" | "claude-project" | "copilot-file";
}

export interface AgentTarget {
  id: AgentId;
  name: string;
  /** The agent's own command, for `openez doctor`'s PATH check. */
  cli: string;
  instructionFile: InstructionFile;
  mcpLocations: () => McpLocation[];
  hookLocations: (projectDir: string | null) => HookLocation[];
  /** Other user-level edits setup makes (Claude Code's permission rules). */
  extraCleanup?: () => string[];
}

function openCodeLocations(homeDir = os.homedir()): McpLocation[] {
  const dir = path.join(homeDir, ".config", "opencode");
  return ["opencode.json", "opencode.jsonc"].flatMap((file) => [
    { path: path.join(dir, file), format: "json" as const, keyPath: ["mcp"] },
    { path: path.join(dir, file), format: "json" as const, keyPath: ["mcp", "servers"] },
  ]);
}

export const AGENTS: Record<AgentId, AgentTarget> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    cli: "claude",
    instructionFile: "CLAUDE.md",
    mcpLocations: () => [
      { path: getClaudeMcpConfigPath(), format: "json", keyPath: ["mcpServers"] },
      {
        path: getLegacyClaudeSettingsPath(),
        format: "json",
        keyPath: ["mcpServers"],
        legacy: true,
      },
    ],
    hookLocations: (projectDir) =>
      projectDir ? [{ path: getClaudeHookSettingsPath(projectDir), kind: "claude-project" }] : [],
    extraCleanup: () => removeClaudeAllowRules(getClaudeUserSettingsPath()),
  },
  codex: {
    id: "codex",
    name: "Codex",
    cli: "codex",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [
      { path: path.join(getCodexHome(), "config.toml"), format: "toml", keyPath: ["mcp_servers"] },
    ],
    hookLocations: () => [{ path: path.join(getCodexHome(), "hooks.json"), kind: "session-start" }],
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    cli: "opencode",
    instructionFile: "AGENTS.md",
    mcpLocations: () => openCodeLocations(),
    hookLocations: () => [],
  },
  devin: {
    id: "devin",
    name: "Devin CLI",
    cli: "devin",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [
      {
        path: path.join(getDevinConfigDir(), "mcp_config.json"),
        format: "json",
        keyPath: ["mcpServers"],
      },
      {
        path: path.join(getDevinConfigDir(), "config.json"),
        format: "json",
        keyPath: ["mcpServers"],
        legacy: true,
      },
    ],
    hookLocations: () => [
      { path: path.join(getDevinConfigDir(), "config.json"), kind: "session-start" },
    ],
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    cli: "gemini",
    instructionFile: "GEMINI.md",
    mcpLocations: () => [
      { path: getGeminiSettingsPath(), format: "json", keyPath: ["mcpServers"] },
    ],
    hookLocations: () => [{ path: getGeminiSettingsPath(), kind: "session-start" }],
  },
  antigravity: {
    id: "antigravity",
    name: "Antigravity",
    cli: "agy",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [
      { path: getAntigravityMcpConfigPath(), format: "json", keyPath: ["mcpServers"] },
    ],
    hookLocations: () => [],
  },
  cursor: {
    id: "cursor",
    name: "Grok Build (Cursor)",
    cli: "grok",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [
      { path: getCursorMcpConfigPath(), format: "json", keyPath: ["mcpServers"] },
    ],
    hookLocations: () => [],
  },
  kiro: {
    id: "kiro",
    name: "Kiro",
    cli: "kiro-cli",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [{ path: getKiroMcpConfigPath(), format: "json", keyPath: ["mcpServers"] }],
    hookLocations: () => [],
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot CLI",
    cli: "copilot",
    instructionFile: "AGENTS.md",
    mcpLocations: () => [
      {
        path: path.join(getCopilotHome(), "mcp-config.json"),
        format: "json",
        keyPath: ["mcpServers"],
      },
    ],
    hookLocations: () => [
      { path: path.join(getCopilotHome(), "hooks", "openez.json"), kind: "copilot-file" },
    ],
  },
};

export function isAgentId(value: string): value is AgentId {
  return (AGENT_IDS as readonly string[]).includes(value);
}

function asObject(value: unknown): Record<string, any> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : undefined;
}

function readTomlConfig(configPath: string): Record<string, unknown> {
  const text = readPlannedText(configPath);
  if (text === undefined) return {};
  try {
    return parseToml(text) as Record<string, unknown>;
  } catch {
    throw new ConfigFileError(`Could not parse ${configPath} as TOML; fix it, then rerun.`);
  }
}

export type McpEntryState =
  | { state: "no-file" }
  | { state: "absent" }
  | { state: "present"; entry: Record<string, unknown> }
  | { state: "unreadable"; error: string };

/** Reads the OpenEZ entry at one location, without changing anything. */
export function readMcpEntry(location: McpLocation, label = MCP_SERVER_LABEL): McpEntryState {
  if (readPlannedText(location.path) === undefined) return { state: "no-file" };
  let config: Record<string, unknown>;
  try {
    config =
      location.format === "toml" ? readTomlConfig(location.path) : readJsonConfig(location.path);
  } catch (error) {
    return { state: "unreadable", error: (error as Error).message };
  }
  let node: unknown = config;
  for (const key of location.keyPath) node = asObject(node)?.[key];
  const entry = asObject(asObject(node)?.[label]);
  // OpenCode 1.x keeps servers directly under `mcp`, next to `servers`; only an object with a
  // command counts as a server there.
  if (!entry || (location.keyPath.join(".") === "mcp" && !("command" in entry))) {
    return { state: "absent" };
  }
  return { state: "present", entry };
}

/** Whether the agent has an OpenEZ MCP entry in any of its current (non-legacy) locations. */
export function isAgentConfigured(agent: AgentTarget): boolean {
  return agent
    .mcpLocations()
    .some((location) => !location.legacy && readMcpEntry(location).state === "present");
}

/** Removes the OpenEZ entry at one location. Returns true when the file changed. */
export function removeMcpEntry(location: McpLocation, label = MCP_SERVER_LABEL): boolean {
  const current = readMcpEntry(location, label);
  // Refuse an unreadable file rather than report "nothing to remove".
  if (current.state === "unreadable") throw new ConfigFileError(current.error);
  if (current.state !== "present") return false;
  if (location.format === "toml") {
    const text = readPlannedText(location.path) ?? "";
    const updated = removeCodexMcpServerText(text, label);
    if (updated === undefined) {
      throw new ConfigFileError(
        `Could not remove [mcp_servers.${label}] from ${location.path} without rewriting the file; ` +
          "remove that table by hand.",
      );
    }
    if (updated === text) return false;
    writeFileAtomic(location.path, updated);
    return true;
  }
  let removed = false;
  updateJsonConfig(location.path, (config) => {
    const parents: Array<[Record<string, any>, string]> = [];
    let node: Record<string, any> | undefined = config;
    for (const key of location.keyPath) {
      if (!node) return;
      parents.push([node, key]);
      node = asObject(node[key]);
    }
    if (!node || !(label in node)) return;
    delete node[label];
    removed = true;
    // A top-level `mcpServers` (or `mcp`) left empty goes, as setup may have created it. Deeper
    // containers such as OpenCode's `mcp.servers` stay: they mark the layout the user chose.
    if (parents.length === 1 && Object.keys(node).length === 0) delete config[location.keyPath[0]];
  });
  return removed;
}

// What marks an OpenEZ hook command at each kind of location: a hook script's file name, or the
// arguments of the opt-in prompt and search context hooks (`openez hook prompt-context`,
// `openez hook search-context`).
function hookFilesFor(kind: HookLocation["kind"]): string[] {
  if (kind === "claude-project")
    return [
      SEARCH_HOOK_FILE,
      PROMPT_HOOK_FILE,
      PROMPT_CONTEXT_HOOK_MARKER,
      SEARCH_CONTEXT_HOOK_MARKER,
    ];
  if (kind === "copilot-file") return [SESSION_HOOK_FILE];
  return [SESSION_HOOK_FILE, PROMPT_CONTEXT_HOOK_MARKER, SEARCH_CONTEXT_HOOK_MARKER];
}

/** The hook commands OpenEZ wrote into a location, without changing anything. */
export function readOurHookCommands(location: HookLocation): string[] {
  if (readPlannedText(location.path) === undefined) return [];
  const config = readJsonConfig(location.path);
  const commands: string[] = [];
  const files = hookFilesFor(location.kind);
  const hooks = asObject(config.hooks);
  for (const groups of Object.values(hooks ?? {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      // Copilot's hook file lists handlers directly; the others nest them in groups.
      const handlers = Array.isArray(group?.hooks) ? group.hooks : [group];
      for (const handler of handlers) {
        const command = String(handler?.command ?? handler?.bash ?? "");
        if (files.some((file) => command.includes(file))) commands.push(command);
      }
    }
  }
  return commands;
}

/** Removes the hooks OpenEZ wrote at one location. Returns true when something changed. */
export function removeHooks(location: HookLocation): boolean {
  if (readPlannedText(location.path) === undefined) return false;
  if (location.kind === "claude-project") {
    // <project>/.claude/settings.local.json: never follow a link out of the project.
    try {
      assertInsideProject(path.dirname(path.dirname(location.path)), location.path);
    } catch {
      return false;
    }
  }
  if (location.kind === "copilot-file") {
    if (readOurHookCommands(location).length === 0) return false;
    // OpenEZ owns this file (setup rewrites it whole), so it goes.
    if (!recordPlannedChange(location.path, undefined)) fs.rmSync(location.path, { force: true });
    return true;
  }
  let removed = false;
  let emptied = false;
  updateJsonConfig(location.path, (config) => {
    const hooks = asObject(config.hooks);
    if (!hooks) return;
    for (const file of hookFilesFor(location.kind)) {
      for (const [event, groups] of Object.entries(hooks)) {
        if (!Array.isArray(groups)) continue;
        const kept = withoutOurs(groups, file);
        if (kept.length === groups.length) continue;
        removed = true;
        if (kept.length > 0) hooks[event] = kept;
        else delete hooks[event];
      }
    }
    if (removed && Object.keys(hooks).length === 0) delete config.hooks;
    emptied = removed && Object.keys(config).length === 0;
  });
  // Claude Code's settings.local.json is personal and setup created it; an empty one goes.
  if (emptied && location.kind === "claude-project") {
    if (!recordPlannedChange(location.path, undefined)) fs.rmSync(location.path, { force: true });
  }
  return removed;
}

/** Takes the allow rules `openez setup claude` added out of Claude Code's user settings. */
export function removeClaudeAllowRules(settingsPath: string): string[] {
  if (readPlannedText(settingsPath) === undefined) return [];
  let removed: string[] = [];
  updateJsonConfig(settingsPath, (settings) => {
    const permissions = asObject(settings.permissions);
    if (!permissions || !Array.isArray(permissions.allow)) return;
    const allow = permissions.allow as unknown[];
    removed = CLAUDE_ALLOWED_TOOLS.filter((rule) => allow.includes(rule));
    if (removed.length === 0) return;
    permissions.allow = allow.filter((rule) => !(CLAUDE_ALLOWED_TOOLS as unknown[]).includes(rule));
    if (permissions.allow.length === 0) delete permissions.allow;
    if (Object.keys(permissions).length === 0) delete settings.permissions;
  });
  return removed.length > 0 ? [`remove ${removed.length} allow rules from ${settingsPath}`] : [];
}

export interface UninstallStep {
  agent: AgentId | "shared";
  description: string;
}

export interface UninstallOptions {
  agents: AgentId[];
  /** Project roots whose instruction files and project hooks are cleaned. */
  projects: string[];
  /** True when every agent is being removed, so the shared hook scripts can go too. */
  removeSharedScripts: boolean;
  homeDir?: string;
}

/**
 * Removes what `openez setup` wrote for the given agents. Meant to run inside a change plan
 * (`startChangePlan`), so every file is checked before any is written; throws a ConfigFileError
 * for a file it cannot read, which leaves the plan unused.
 *
 * An instruction file shared by several agents (AGENTS.md) keeps its OpenEZ block while an agent
 * that is not being removed still has OpenEZ set up.
 */
export function planUninstall(options: UninstallOptions): {
  steps: UninstallStep[];
  kept: string[];
} {
  const steps: UninstallStep[] = [];
  const kept: string[] = [];
  const removing = new Set(options.agents);
  // Decide before any change, from the files as they are.
  const stillUsing = new Map<InstructionFile, AgentId[]>();
  for (const id of AGENT_IDS) {
    if (removing.has(id) || !isAgentConfigured(AGENTS[id])) continue;
    const file = AGENTS[id].instructionFile;
    stillUsing.set(file, [...(stillUsing.get(file) ?? []), id]);
  }

  const instructionFiles = new Set<InstructionFile>();
  for (const id of options.agents) {
    const agent = AGENTS[id];
    for (const location of agent.mcpLocations()) {
      if (removeMcpEntry(location)) {
        steps.push({
          agent: id,
          description: `remove the '${MCP_SERVER_LABEL}' MCP server from ${location.path}`,
        });
      }
    }
    const hookLocations = [
      ...agent.hookLocations(null).filter((location) => location.kind !== "claude-project"),
      ...options.projects.flatMap((project) =>
        agent.hookLocations(project).filter((location) => location.kind === "claude-project"),
      ),
    ];
    for (const location of hookLocations) {
      if (!removeHooks(location)) continue;
      steps.push({
        agent: id,
        description:
          location.kind === "copilot-file"
            ? `delete ${location.path}`
            : `remove the OpenEZ hooks from ${location.path}`,
      });
    }
    for (const note of agent.extraCleanup?.() ?? []) steps.push({ agent: id, description: note });
    instructionFiles.add(agent.instructionFile);
  }

  for (const file of instructionFiles) {
    const users = stillUsing.get(file);
    for (const project of options.projects) {
      if (!hasAgentInstructions(project, file)) continue;
      if (users && users.length > 0) {
        kept.push(
          `keeping the OpenEZ block in ${path.join(project, file)}: still used by ${users.join(", ")}`,
        );
        continue;
      }
      const changed = removeAgentInstructions(project, file);
      if (changed) {
        steps.push({ agent: "shared", description: `remove the OpenEZ block from ${changed}` });
      }
    }
  }

  if (options.removeSharedScripts) {
    const dir = getHookScriptDir(options.homeDir);
    for (const file of HOOK_SCRIPT_FILES) {
      const scriptPath = path.join(dir, file);
      if (!fs.existsSync(scriptPath)) continue;
      if (!recordPlannedChange(scriptPath, undefined)) fs.rmSync(scriptPath, { force: true });
      steps.push({ agent: "shared", description: `delete ${scriptPath}` });
    }
  }
  return { steps, kept };
}
