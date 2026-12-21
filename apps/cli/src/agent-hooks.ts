import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  appendGitExcludeLine,
  assertInsideProject,
  readJsonConfig,
  readPlannedText,
  recordPlannedChange,
  updateJsonConfig,
  writeJsonConfig,
} from "./setup-config";

export const SEARCH_HOOK_FILE = "claude-search-reminder.mjs";
export const SESSION_HOOK_FILE = "session-start-reminder.mjs";
export const PROMPT_HOOK_FILE = "claude-prompt-reminder.mjs";
/**
 * The arguments after the openez invocation in the opt-in prompt context hook
 * (`openez setup <agent> --prompt-context`). Uninstall and doctor find the hook by them.
 */
export const PROMPT_CONTEXT_HOOK_ARGS = ["hook", "prompt-context"];
export const PROMPT_CONTEXT_HOOK_MARKER = PROMPT_CONTEXT_HOOK_ARGS.join(" ");
/**
 * The arguments after the openez invocation in the opt-in search context hook
 * (`openez setup claude|codex --search-context`). Uninstall and doctor find the hook by them.
 */
export const SEARCH_CONTEXT_HOOK_ARGS = ["hook", "search-context"];
export const SEARCH_CONTEXT_HOOK_MARKER = SEARCH_CONTEXT_HOOK_ARGS.join(" ");
/** Codex's search hook runs on every shell command; this script lets only searches through. */
export const SEARCH_CONTEXT_FILTER_FILE = "search-context-filter.mjs";
/** Every hook script setup writes under ~/.openez/hooks. */
export const HOOK_SCRIPT_FILES = [
  SEARCH_HOOK_FILE,
  SESSION_HOOK_FILE,
  PROMPT_HOOK_FILE,
  SEARCH_CONTEXT_FILTER_FILE,
];

/** The directory that holds the hook scripts: `~/.openez/hooks`. */
export function getHookScriptDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".openez", "hooks");
}

// Shared by both hook scripts. They run inside the agent's tool loop, so they use Node built-ins
// only and start fast, and they never block: unindexed projects and bad input print nothing.
const SCRIPT_PRELUDE = `import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function indexed(dir) {
  for (let current = path.resolve(dir); ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".openez", "workspace.json"))) return true;
    if (path.dirname(current) === current) return false;
  }
}

function remind(hookEventName, additionalContext) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, additionalContext } }));
}
`;

const SEARCH_HOOK_SCRIPT = `// Written by \`openez setup claude\`. Claude Code PreToolUse hook: once per session, before a
// content search in an OpenEZ-indexed project, remind the agent that code_query exists.
${SCRIPT_PRELUDE}
try {
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  const command = String(event.tool_input?.command ?? "");
  const search =
    event.tool_name === "Grep" || (event.tool_name === "Bash" && /^\\s*(grep|rg)\\b/.test(command));
  if (search && indexed(event.cwd ?? process.cwd())) {
    const session = String(event.session_id).replace(/[^\\w-]/g, "_");
    // "wx" fails once this session has been reminded, which ends the hook silently.
    fs.writeFileSync(path.join(os.tmpdir(), "openez-reminded-" + session), "", { flag: "wx" });
    remind(
      "PreToolUse",
      "[OpenEZ] This project is indexed. For questions about concepts or behavior (where is X " +
        "handled, how does Y work), call the openez code_query MCP tool before grepping; it " +
        "also answers 'what calls X' with call-site lines. Grep is still the right tool for exact strings and regex.",
    );
  }
} catch {}
`;

const PROMPT_HOOK_SCRIPT = `// Written by \`openez setup claude\`. Claude Code UserPromptSubmit hook: in an
// OpenEZ-indexed project, add one short line before each prompt so the agent reaches for
// code_query before grep. Slash commands and short replies ("yes", "go on") get nothing.
${SCRIPT_PRELUDE}
try {
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  const prompt = String(event.prompt ?? "").trim();
  if (!prompt.startsWith("/") && prompt.split(/\\s+/).length >= 4 && indexed(event.cwd ?? process.cwd())) {
    remind(
      "UserPromptSubmit",
      "[OpenEZ] Indexed project: for code questions call the openez code_query MCP tool first " +
        "(a symbol name or 'what calls X' returns definition, callers and callees). Without the " +
        "MCP tools, run: openez query \\"<question>\\", openez callers|callees <symbol> or openez outline <file>.",
    );
  }
} catch {}
`;

const SESSION_HOOK_SCRIPT = `// Written by \`openez setup codex|devin|gemini|copilot\`. SessionStart hook: in an
// OpenEZ-indexed project, add a reminder to use the OpenEZ MCP tools before the agent's first
// search. (Codex's PreToolUse hook can add context without blocking; the opt-in search context
// hook uses it.) With --flat it prints \`{ additionalContext }\`, the shape Copilot CLI's sessionStart reads.
${SCRIPT_PRELUDE}
try {
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  if (indexed(event.cwd ?? process.cwd())) {
    const context =
      "[OpenEZ] This project is indexed. Before grepping for concepts or behavior, call the openez " +
      "code_query MCP tool (it also answers 'what calls X') and memory_recall for earlier " +
      "decisions. Grep is still the right tool for exact strings and regex.";
    if (process.argv.includes("--flat")) {
      process.stdout.write(JSON.stringify({ additionalContext: context }));
    } else {
      remind("SessionStart", context);
    }
  }
} catch {}
`;

const SEARCH_CONTEXT_FILTER_SCRIPT = `// Written by \`openez setup codex --search-context\`. Codex PreToolUse hook (matcher Bash):
// Codex runs it before every shell command, so it decides here, with Node built-ins only, whether
// the command is a content search (grep, egrep, fgrep, rg, git grep) in an OpenEZ-indexed project.
// Only then does it start the openez command given after this script's path, passing the event on
// and printing its answer. It never blocks the command and prints nothing on any error.
import { spawnSync } from "node:child_process";
${SCRIPT_PRELUDE}
const SEARCH = /(^|[\\s;&|(])(rg|grep|egrep|fgrep|git(\\s+-[Cc]\\s+\\S+|\\s+--?[\\w-]+(=\\S*)?)*\\s+grep)\\s/;
try {
  const input = fs.readFileSync(0, "utf8");
  const event = JSON.parse(input);
  const command = String(event.tool_input?.command ?? "");
  if (SEARCH.test(command + " ") && indexed(event.cwd ?? process.cwd())) {
    const at = process.argv.findIndex((arg) => arg.endsWith("${SEARCH_CONTEXT_FILTER_FILE}"));
    const [program, ...args] = at === -1 ? [] : process.argv.slice(at + 1);
    if (program) {
      const result = spawnSync(program, args, { input, encoding: "utf8", timeout: 4000 });
      if (result.status === 0 && result.stdout) process.stdout.write(result.stdout);
    }
  }
} catch {}
`;

function writeHookScript(homeDir: string, fileName: string, script: string): string {
  const scriptPath = path.join(getHookScriptDir(homeDir), fileName);
  if (recordPlannedChange(scriptPath, script)) return scriptPath;
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, script, "utf-8");
  return scriptPath;
}

// The config's `hooks` object, created (or replacing a value that is not an object) when needed.
function hooksObject(config: Record<string, any>): Record<string, unknown> {
  if (!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks)) {
    config.hooks = {};
  }
  return config.hooks;
}

// The event's hook groups without the ones OpenEZ wrote before, so re-running setup replaces them.
export function withoutOurs(groups: unknown, fileName: string): unknown[] {
  return (Array.isArray(groups) ? groups : []).filter(
    (group: any) =>
      !(
        Array.isArray(group?.hooks) &&
        group.hooks.some((hook: any) => String(hook?.command ?? "").includes(fileName))
      ),
  );
}

/**
 * Installs the reminders for one project: the scripts under ~/.openez/hooks, a PreToolUse entry
 * (before grep) and a UserPromptSubmit entry (before each prompt) in
 * <project>/.claude/settings.local.json, which is personal and kept out of Git because it
 * holds this machine's absolute paths. Re-running replaces the previous OpenEZ entry.
 */
/** The project settings file that holds the Claude Code search hook. */
export function getClaudeHookSettingsPath(projectPath: string): string {
  return path.join(projectPath, ".claude", "settings.local.json");
}

export function installClaudeSearchHook(
  projectPath: string,
  homeDir = os.homedir(),
  runtime = process.execPath,
): string {
  const settingsPath = getClaudeHookSettingsPath(projectPath);
  assertInsideProject(projectPath, settingsPath);
  const scriptPath = writeHookScript(homeDir, SEARCH_HOOK_FILE, SEARCH_HOOK_SCRIPT);
  const promptScriptPath = writeHookScript(homeDir, PROMPT_HOOK_FILE, PROMPT_HOOK_SCRIPT);
  const handler = { type: "command", command: `"${runtime}" "${scriptPath}"`, timeout: 5 };
  updateJsonConfig(settingsPath, (settings) => {
    const hooks = hooksObject(settings);
    // Runs before every prompt, so it reads no index and prints one line at most.
    hooks.UserPromptSubmit = [
      ...withoutOurs(hooks.UserPromptSubmit, PROMPT_HOOK_FILE),
      { hooks: [{ type: "command", command: `"${runtime}" "${promptScriptPath}"`, timeout: 5 }] },
    ];
    hooks.PreToolUse = [
      ...withoutOurs(hooks.PreToolUse, SEARCH_HOOK_FILE),
      { matcher: "Grep", hooks: [handler] },
      // `if` (permission-rule syntax) keeps Claude Code from starting the hook for other Bash
      // commands; versions without `if` still start it, and the script filters the command itself.
      {
        matcher: "Bash",
        hooks: [
          { ...handler, if: "Bash(grep *)" },
          { ...handler, if: "Bash(rg *)" },
        ],
      },
    ];
  });

  // Keep the machine-specific file out of commits without editing the tracked .gitignore.
  appendGitExcludeLine(projectPath, ".claude/settings.local.json");
  return settingsPath;
}

/**
 * Installs the SessionStart reminder into a user-level hooks config shared by every project:
 * `~/.codex/hooks.json` for Codex, `~/.config/devin/config.json` for Devin CLI and
 * `~/.gemini/settings.json` for Gemini CLI. All use
 * `{ hooks: { SessionStart: [{ hooks: [handler] }] } }`; `timeout` is in the agent's unit
 * (seconds for Codex and Devin, milliseconds for Gemini CLI). The script stays silent outside
 * indexed projects. Re-running replaces the previous OpenEZ entry.
 */
export function installSessionStartHook(
  configPath: string,
  homeDir = os.homedir(),
  runtime = process.execPath,
  timeout = 5,
): string {
  const scriptPath = writeHookScript(homeDir, SESSION_HOOK_FILE, SESSION_HOOK_SCRIPT);
  updateJsonConfig(configPath, (config) => {
    const hooks = hooksObject(config);
    hooks.SessionStart = [
      ...withoutOurs(hooks.SessionStart, SESSION_HOOK_FILE),
      { hooks: [{ type: "command", command: `"${runtime}" "${scriptPath}"`, timeout }] },
    ];
  });
  return configPath;
}

/**
 * Installs the SessionStart reminder as a Copilot CLI user hook file, `<hooksDir>/openez.json`
 * (`~/.copilot/hooks/` by default). Copilot reads every `*.json` file in that folder, so OpenEZ
 * owns this file outright and rewrites it on each run. Copilot's camelCase `sessionStart` event
 * consumes only a top-level `additionalContext`, hence `--flat`.
 */
export function installCopilotSessionStartHook(
  hooksDir: string,
  homeDir = os.homedir(),
  runtime = process.execPath,
): string {
  const scriptPath = writeHookScript(homeDir, SESSION_HOOK_FILE, SESSION_HOOK_SCRIPT);
  const hookPath = path.join(hooksDir, "openez.json");
  writeJsonConfig(hookPath, {
    version: 1,
    hooks: {
      sessionStart: [
        {
          type: "command",
          bash: `"${runtime}" "${scriptPath}" --flat`,
          powershell: `& "${runtime}" "${scriptPath}" --flat`,
          timeoutSec: 5,
        },
      ],
    },
  });
  return hookPath;
}

/** Agents with a prompt event whose hook output can add context, and that event's name. */
export const PROMPT_CONTEXT_AGENTS = {
  claude: "UserPromptSubmit",
  codex: "UserPromptSubmit",
  gemini: "BeforeAgent",
} as const;
export type PromptContextAgent = keyof typeof PROMPT_CONTEXT_AGENTS;

/**
 * `--prompt-context` (true), `--no-prompt-context` (false), or neither (undefined: keep the hook
 * if it is already there, refreshed to this openez, and add nothing otherwise).
 */
export type PromptContextChoice = boolean | undefined;

/** The shell command the prompt hook runs: this openez with `hook prompt-context --agent <id>`. */
export function promptContextHookCommand(
  agent: PromptContextAgent,
  invocation: { command: string; args: string[] },
): string {
  // The MCP invocation ends with `serve --mcp`; the hook runs the same program and script.
  const base = invocation.args.slice(0, Math.max(0, invocation.args.length - 2));
  const quoted = [invocation.command, ...base].map((part) => `"${part}"`);
  return [...quoted, ...PROMPT_CONTEXT_HOOK_ARGS, "--agent", agent].join(" ");
}

/** Whether a hooks config already holds an OpenEZ hook marked by `marker` for `event`. */
function hasHookWithMarker(configPath: string, event: string, marker: string): boolean {
  if (readPlannedText(configPath) === undefined) return false;
  const hooks = readJsonConfig(configPath).hooks;
  const groups = hooks && typeof hooks === "object" ? hooks[event] : undefined;
  return withoutOurs(groups, marker).length !== (Array.isArray(groups) ? groups.length : 0);
}

/**
 * Adds, refreshes or removes the opt-in prompt context hook under `hooks[event]` in a JSON hooks
 * config (Claude Code's project settings.local.json, Codex's hooks.json, Gemini CLI's
 * settings.json). `timeout` is in the agent's unit. Returns whether the hook is on afterwards.
 */
export function setPromptContextHook(
  configPath: string,
  agent: PromptContextAgent,
  choice: PromptContextChoice,
  invocation: { command: string; args: string[] },
  timeout: number,
): boolean {
  const event = PROMPT_CONTEXT_AGENTS[agent];
  const present = hasHookWithMarker(configPath, event, PROMPT_CONTEXT_HOOK_MARKER);
  const enable = choice ?? present;
  if (!enable && !present) return false;
  updateJsonConfig(configPath, (config) => {
    const hooks = hooksObject(config);
    const kept = withoutOurs(hooks[event], PROMPT_CONTEXT_HOOK_MARKER);
    const entry = {
      hooks: [{ type: "command", command: promptContextHookCommand(agent, invocation), timeout }],
    };
    if (enable) hooks[event] = [...kept, entry];
    else if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
    if (Object.keys(hooks).length === 0) delete config.hooks;
  });
  return enable;
}

/** Agents whose PreToolUse hook can add context to a search without blocking it. */
export const SEARCH_CONTEXT_AGENTS = ["claude", "codex"] as const;
export type SearchContextAgent = (typeof SEARCH_CONTEXT_AGENTS)[number];

/**
 * `--search-context` (true), `--no-search-context` (false), or neither (undefined: keep the hook
 * if it is already there, refreshed to this openez, and add nothing otherwise).
 */
export type SearchContextChoice = boolean | undefined;

/** The shell command the search hook runs: this openez with `hook search-context --agent <id>`. */
export function searchContextHookCommand(
  agent: SearchContextAgent,
  invocation: { command: string; args: string[] },
): string {
  // The MCP invocation ends with `serve --mcp`; the hook runs the same program and script.
  const base = invocation.args.slice(0, Math.max(0, invocation.args.length - 2));
  const quoted = [invocation.command, ...base].map((part) => `"${part}"`);
  return [...quoted, ...SEARCH_CONTEXT_HOOK_ARGS, "--agent", agent].join(" ");
}

/**
 * Adds, refreshes or removes the opt-in search context hook under `hooks.PreToolUse` in a JSON
 * hooks config: Claude Code's project settings.local.json (the Grep tool, and Bash commands that
 * start with grep, rg or git grep) or Codex's hooks.json (every Bash command, through a filter
 * script so only searches start openez). `timeout` is in seconds for both. Returns whether the
 * hook is on afterwards.
 */
export function setSearchContextHook(
  configPath: string,
  agent: SearchContextAgent,
  choice: SearchContextChoice,
  invocation: { command: string; args: string[] },
  timeout: number,
  homeDir = os.homedir(),
  runtime = process.execPath,
): boolean {
  const present = hasHookWithMarker(configPath, "PreToolUse", SEARCH_CONTEXT_HOOK_MARKER);
  const enable = choice ?? present;
  if (!enable && !present) return false;
  const command = searchContextHookCommand(agent, invocation);
  let entries: unknown[] = [];
  if (enable && agent === "claude") {
    const handler = { type: "command", command, timeout };
    entries = [
      { matcher: "Grep", hooks: [handler] },
      // `if` keeps Claude Code from starting openez for other Bash commands; versions without
      // `if` still start it, and the command finds no search pattern and prints nothing.
      {
        matcher: "Bash",
        hooks: [
          { ...handler, if: "Bash(grep *)" },
          { ...handler, if: "Bash(rg *)" },
          { ...handler, if: "Bash(git grep *)" },
        ],
      },
    ];
  } else if (enable) {
    const scriptPath = writeHookScript(
      homeDir,
      SEARCH_CONTEXT_FILTER_FILE,
      SEARCH_CONTEXT_FILTER_SCRIPT,
    );
    entries = [
      {
        matcher: "Bash",
        hooks: [{ type: "command", command: `"${runtime}" "${scriptPath}" ${command}`, timeout }],
      },
    ];
  }
  updateJsonConfig(configPath, (config) => {
    const hooks = hooksObject(config);
    const kept = withoutOurs(hooks.PreToolUse, SEARCH_CONTEXT_HOOK_MARKER);
    if (enable) hooks.PreToolUse = [...kept, ...entries];
    else if (kept.length > 0) hooks.PreToolUse = kept;
    else delete hooks.PreToolUse;
    if (Object.keys(hooks).length === 0) delete config.hooks;
  });
  return enable;
}
