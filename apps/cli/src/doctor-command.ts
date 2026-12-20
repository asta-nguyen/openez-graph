import fs from "node:fs";
import path from "node:path";

import type { Command } from "commander";

import { isStandaloneExecutable } from "@openez-graph/config";
import {
  createRegistryRepository,
  findRegisteredWorkspace,
  getWorkspaceIndexPath,
  resolveRegistryDbPath,
} from "@openez-graph/db";

import {
  AGENT_IDS,
  AGENTS,
  isAgentId,
  readMcpEntry,
  readOurHookCommands,
  type AgentId,
  type AgentTarget,
} from "./agents";
import { describeIndexVersion, indexVersionStatus } from "./index-version";
import { currentInstall } from "./install-channel";
import { displayPath } from "./plan-output";
import { resolveCliInvocation } from "./resolve-cli";
import { setupProjectRoot } from "./setup-config";
import { hasAgentInstructions } from "./setup-instructions";
import { checkForUpdate, type UpdateStatus } from "./update-check";

// ── openez doctor ──
// Checks the install, the runtime, the registry and index of the current project, and what
// `openez setup` wrote for each agent. Changes nothing.

export type CheckLevel = "ok" | "warn" | "fail" | "info";

export interface DoctorCheck {
  section: "openez" | "index" | "agents";
  level: CheckLevel;
  message: string;
  /** What to run or change to fix a warning or failure. */
  fix?: string;
  agent?: AgentId;
}

/** Whether `command` names an existing file, either as a path or through PATH. */
export function commandExists(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (command.includes("/") || command.includes("\\") || path.isAbsolute(command)) {
    return fs.existsSync(command);
  }
  const extensions =
    process.platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").map((ext) => ext.toLowerCase())]
      : [""];
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      if (fs.existsSync(path.join(dir, command + ext))) return true;
    }
  }
  return false;
}

/** The command line an MCP entry starts, in any agent's shape. */
export function entryArgv(entry: Record<string, unknown>): string[] | null {
  const command = entry.command;
  if (Array.isArray(command)) return command.map(String);
  if (typeof command !== "string") return null;
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  return [command, ...args];
}

/** The quoted paths in a hook command such as `"/usr/bin/bun" "/home/me/.openez/hooks/x.mjs"`. */
export function quotedPaths(command: string): string[] {
  return [...command.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

function sameArgv(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function checkAgent(
  agent: AgentTarget,
  projectDir: string | null,
  expected: string[],
): DoctorCheck[] | null {
  const checks: DoctorCheck[] = [];
  const base = { section: "agents" as const, agent: agent.id };
  let configured: { path: string; entry: Record<string, unknown> } | undefined;

  for (const location of agent.mcpLocations()) {
    const state = readMcpEntry(location);
    if (state.state === "unreadable") {
      checks.push({ ...base, level: "fail", message: `${agent.name}: ${state.error}` });
    } else if (state.state === "present" && location.legacy) {
      checks.push({
        ...base,
        level: "warn",
        message: `${agent.name}: an old OpenEZ entry is left in ${displayPath(location.path)}`,
        fix: `openez setup ${agent.id} (moves it to the current location)`,
      });
    } else if (state.state === "present" && !configured) {
      configured = { path: location.path, entry: state.entry };
    }
  }
  if (!configured) return checks.length > 0 ? checks : null;

  const argv = entryArgv(configured.entry);
  const where = displayPath(configured.path);
  if (!argv || argv.length === 0) {
    checks.push({
      ...base,
      level: "fail",
      message: `${agent.name}: the MCP entry in ${where} has no command`,
      fix: `openez setup ${agent.id}`,
    });
  } else if (
    !commandExists(argv[0]) ||
    (argv[1] && /[\\/]/.test(argv[1]) && !fs.existsSync(argv[1]))
  ) {
    checks.push({
      ...base,
      level: "fail",
      message: `${agent.name}: the MCP entry in ${where} starts a program that is gone (${argv.slice(0, 2).join(" ")})`,
      fix: `openez setup ${agent.id}`,
    });
  } else if (!sameArgv(argv, expected)) {
    checks.push({
      ...base,
      level: "warn",
      message: `${agent.name}: the MCP entry in ${where} starts another openez (${argv.join(" ")})`,
      fix: `openez setup ${agent.id} (to use this one: ${expected.join(" ")})`,
    });
  } else {
    checks.push({ ...base, level: "ok", message: `${agent.name}: MCP server set up in ${where}` });
  }

  if (!commandExists(agent.cli)) {
    checks.push({
      ...base,
      level: "warn",
      message: `${agent.name}: '${agent.cli}' is not on PATH`,
    });
  }

  if (projectDir && !hasAgentInstructions(projectDir, agent.instructionFile)) {
    checks.push({
      ...base,
      level: "warn",
      message: `${agent.name}: ${path.join(projectDir, agent.instructionFile)} has no OpenEZ block`,
      fix: `openez setup ${agent.id} ${projectDir}`,
    });
  }

  for (const location of agent.hookLocations(projectDir)) {
    let commands: string[];
    try {
      commands = readOurHookCommands(location);
    } catch (error) {
      checks.push({
        ...base,
        level: "fail",
        message: `${agent.name}: ${(error as Error).message}`,
      });
      continue;
    }
    if (commands.length === 0) {
      checks.push({
        ...base,
        level: "warn",
        message: `${agent.name}: no OpenEZ hook in ${displayPath(location.path)}`,
        fix: `openez setup ${agent.id}${projectDir ? ` ${projectDir}` : ""}`,
      });
      continue;
    }
    const missing = [...new Set(commands.flatMap(quotedPaths))].filter(
      (file) => !fs.existsSync(file),
    );
    if (missing.length > 0) {
      checks.push({
        ...base,
        level: "fail",
        message: `${agent.name}: the hook in ${displayPath(location.path)} runs a file that is gone (${missing.join(", ")})`,
        fix: `openez setup ${agent.id}${projectDir ? ` ${projectDir}` : ""}`,
      });
    }
  }
  return checks;
}

export interface DoctorOptions {
  path?: string;
  agents?: AgentId[];
  version: string;
  /** Looks up whether a newer release is out; defaults to the once-a-day check. */
  checkUpdate?: () => Promise<UpdateStatus>;
}

/** The doctor line for the new-version check, or null when there is nothing to compare. */
export function updateCheckLine(status: UpdateStatus): DoctorCheck | null {
  switch (status.state) {
    case "outdated":
      return {
        section: "openez",
        level: "warn",
        message: `openez ${status.latest} is available (you have ${status.current})`,
        fix: status.command,
      };
    case "current":
      return {
        section: "openez",
        level: "ok",
        message: `up to date (latest release: ${status.latest})`,
      };
    case "unknown":
      return {
        section: "openez",
        level: "info",
        message: "could not look up the latest release (offline?); tried at most once a day",
      };
    case "disabled":
      return {
        section: "openez",
        level: "info",
        message: `new-version check off: ${status.reason}`,
      };
    case "unsupported":
      return null;
  }
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const install = currentInstall();
  checks.push({
    section: "openez",
    level: "ok",
    message: `openez ${options.version} (${install.channel}${install.packageManager && install.packageManager !== "npm" ? ` via ${install.packageManager}` : ""}): ${displayPath(install.location)}`,
  });
  const update = updateCheckLine(
    await (
      options.checkUpdate ??
      (() => checkForUpdate({ current: options.version, install, timeoutMs: 3000 }))
    )(),
  );
  if (update) checks.push(update);

  if (isStandaloneExecutable()) {
    checks.push({ section: "openez", level: "ok", message: "runtime: standalone executable" });
  } else if (process.versions.bun) {
    checks.push({
      section: "openez",
      level: "ok",
      message: `runtime: Bun ${process.versions.bun}`,
    });
  } else {
    checks.push({
      section: "openez",
      level: "fail",
      message: "runtime: not Bun; OpenEZ opens its index through bun:sqlite",
      fix: "install Bun (https://bun.sh), or the standalone executable",
    });
  }

  const invocation = resolveCliInvocation();
  const expected = [invocation.command, ...invocation.args];
  if (commandExists(invocation.command)) {
    checks.push({
      section: "openez",
      level: "ok",
      message: `MCP server command: ${expected.join(" ")}`,
    });
  } else {
    checks.push({
      section: "openez",
      level: "fail",
      message: `MCP server command: '${invocation.command}' was not found, so agents cannot start OpenEZ`,
      fix: "install Bun (https://bun.sh) or use the standalone executable",
    });
  }

  // Index: the registry and the current project.
  const registryPath = resolveRegistryDbPath();
  const targetPath = path.resolve(options.path ?? process.cwd());
  const projectDir = fs.existsSync(targetPath)
    ? (setupProjectRoot(targetPath) ?? targetPath)
    : null;
  if (!fs.existsSync(registryPath)) {
    checks.push({
      section: "index",
      level: "info",
      message: `no registry yet at ${displayPath(registryPath)}: no project is registered`,
      fix: "openez init <path>, or openez setup <agent> in a Git project",
    });
  } else {
    try {
      const registry = createRegistryRepository();
      const workspaces = await registry.listWorkspaces();
      checks.push({
        section: "index",
        level: "ok",
        message: `registry: ${displayPath(registryPath)} (${workspaces.length} project${workspaces.length === 1 ? "" : "s"})`,
      });
      const workspace = await findRegisteredWorkspace(targetPath);
      if (!workspace) {
        checks.push({
          section: "index",
          level: "warn",
          message: `${targetPath} is not inside a registered project`,
          fix: `openez init ${projectDir ?? targetPath}`,
        });
      } else {
        checks.push({
          section: "index",
          level: "ok",
          message: `project: '${workspace.name}' at ${workspace.rootPath}`,
        });
        if (workspace.indexingStatus === "failed" || workspace.lastError) {
          checks.push({
            section: "index",
            level: "warn",
            message: `last indexing failed: ${workspace.lastError ?? "unknown error"}`,
            fix: `openez index ${workspace.rootPath}`,
          });
        }
        const status = indexVersionStatus(workspace.rootPath, options.version);
        if (!status.indexed) {
          checks.push({
            section: "index",
            level: "warn",
            message: `no index at ${getWorkspaceIndexPath(workspace.rootPath)} yet`,
            fix: `openez index ${workspace.rootPath} (agents also index it on first start)`,
          });
        } else if (status.stale) {
          checks.push({
            section: "index",
            level: "warn",
            message: `index last updated by ${describeIndexVersion(status)}`,
            fix: `openez reindex ${workspace.rootPath} for a full rebuild with this version (an agent session or openez index only updates changed files)`,
          });
        } else {
          checks.push({
            section: "index",
            level: "ok",
            message: `index: ${getWorkspaceIndexPath(workspace.rootPath)}${status.version ? ` (last updated by openez ${status.version})` : ""}`,
          });
        }
      }
    } catch (error) {
      checks.push({
        section: "index",
        level: "fail",
        message: `registry ${displayPath(registryPath)} could not be read: ${(error as Error).message}`,
      });
    }
  }

  const notSetUp: string[] = [];
  for (const id of options.agents ?? AGENT_IDS) {
    const agentChecks = checkAgent(AGENTS[id], projectDir, expected);
    if (agentChecks) checks.push(...agentChecks);
    else notSetUp.push(id);
  }
  if (notSetUp.length > 0) {
    checks.push({
      section: "agents",
      level: "info",
      message: `not set up: ${notSetUp.join(", ")}`,
    });
  }
  return checks;
}

const SYMBOL: Record<CheckLevel, string> = { ok: "✓", warn: "!", fail: "✗", info: "-" };
const SECTION_TITLE = { openez: "OpenEZ", index: "Index", agents: "Agents" } as const;

export function formatDoctorReport(checks: DoctorCheck[]): string[] {
  const out: string[] = [];
  for (const section of ["openez", "index", "agents"] as const) {
    const inSection = checks.filter((check) => check.section === section);
    if (inSection.length === 0) continue;
    out.push(SECTION_TITLE[section]);
    for (const check of inSection) {
      out.push(`  ${SYMBOL[check.level]} ${check.message}`);
      if (check.fix && check.level !== "ok") out.push(`      fix: ${check.fix}`);
    }
    out.push("");
  }
  const failures = checks.filter((check) => check.level === "fail").length;
  const warnings = checks.filter((check) => check.level === "warn").length;
  if (failures + warnings === 0) out.push("Everything looks fine.");
  else {
    out.push(
      [
        failures > 0 ? `${failures} problem${failures === 1 ? "" : "s"}` : "",
        warnings > 0 ? `${warnings} warning${warnings === 1 ? "" : "s"}` : "",
      ]
        .filter(Boolean)
        .join(", ") + ".",
    );
  }
  return out;
}

export function registerDoctorCommand(program: Command, version: string): void {
  program
    .command("doctor")
    .description("Check the install, the current project's index and each agent's OpenEZ setup")
    .argument("[agents...]", `agents to check: ${AGENT_IDS.join(", ")} (default: all)`)
    .option("-p, --path <path>", "project to check (default: current directory)")
    .option("-j, --json", "print the checks as JSON")
    .action(async (agentArgs: string[], options: { path?: string; json?: boolean }) => {
      const unknown = agentArgs.filter((agent) => !isAgentId(agent));
      if (unknown.length > 0) {
        console.error(
          `Error: unknown agent ${unknown.join(", ")}. Supported: ${AGENT_IDS.join(", ")}.`,
        );
        process.exit(1);
      }
      const checks = await runDoctor({
        path: options.path,
        agents: agentArgs.length > 0 ? (agentArgs as AgentId[]) : undefined,
        version,
      });
      const ok = !checks.some((check) => check.level === "fail");
      if (options.json) {
        console.log(JSON.stringify({ ok, checks }, null, 2));
      } else {
        for (const line of formatDoctorReport(checks)) console.log(line);
      }
      if (!ok) process.exitCode = 1;
    });
}
