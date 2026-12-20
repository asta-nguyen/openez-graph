import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { removeHooks } from "../apps/cli/src/agents";
import {
  installClaudeSearchHook,
  installCopilotSessionStartHook,
  installSessionStartHook,
} from "../apps/cli/src/agent-hooks";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "openez-claude-hook-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, ".openez"), { recursive: true });
  fs.writeFileSync(path.join(project, ".openez", "workspace.json"), "{}\n");
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function settings() {
  return JSON.parse(fs.readFileSync(path.join(project, ".claude", "settings.local.json"), "utf8"));
}

// Runs the installed hook the way Claude Code does: event JSON on stdin, JSON (or nothing) on stdout.
function runHook(event: Record<string, unknown>): { stdout: string; exitCode: number } {
  const { command } = settings().hooks.PreToolUse.at(-1).hooks[0];
  const result = Bun.spawnSync(["sh", "-c", command], {
    stdin: new TextEncoder().encode(JSON.stringify(event)),
    env: { ...process.env, TMPDIR: root },
  });
  return { stdout: result.stdout.toString(), exitCode: result.exitCode };
}

const grep = (session: string, cwd = project) => ({
  session_id: session,
  cwd,
  hook_event_name: "PreToolUse",
  tool_name: "Grep",
  tool_input: { pattern: "foo" },
});

describe("Claude search reminder hook", () => {
  it("reminds once per session before a content search, without blocking", () => {
    installClaudeSearchHook(project, home);

    const first = runHook(grep("s1"));
    expect(first.exitCode).toBe(0);
    const output = JSON.parse(first.stdout);
    expect(output.hookSpecificOutput.hookEventName).toBe("PreToolUse");
    expect(output.hookSpecificOutput.additionalContext).toContain("code_query");
    expect(output.hookSpecificOutput.permissionDecision).toBeUndefined();

    expect(runHook(grep("s1")).stdout).toBe("");
    expect(runHook(grep("s2")).stdout).not.toBe("");
  });

  it("covers grep and rg through Bash but not other commands", () => {
    installClaudeSearchHook(project, home);
    const bash = (session: string, command: string) =>
      runHook({ ...grep(session), tool_name: "Bash", tool_input: { command } });

    expect(bash("b1", "rg -n codeQuery packages").stdout).not.toBe("");
    expect(bash("b2", "  grep -rn foo .").stdout).not.toBe("");
    expect(bash("b3", "bun test").stdout).toBe("");
  });

  it("stays silent outside an indexed project and on malformed input", () => {
    installClaudeSearchHook(project, home);
    const elsewhere = path.join(root, "not-indexed");
    fs.mkdirSync(elsewhere);

    expect(runHook(grep("n1", elsewhere)).stdout).toBe("");
    const { command } = settings().hooks.PreToolUse.at(-1).hooks[0];
    const garbage = Bun.spawnSync(["sh", "-c", command], { stdin: new TextEncoder().encode("{") });
    expect(garbage.exitCode).toBe(0);
    expect(garbage.stdout.toString()).toBe("");
  });

  it("registers once and keeps the user's other hooks", () => {
    fs.mkdirSync(path.join(project, ".claude"));
    const own = { matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] };
    fs.writeFileSync(
      path.join(project, ".claude", "settings.local.json"),
      JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { PreToolUse: [own] } }),
    );

    installClaudeSearchHook(project, home);
    installClaudeSearchHook(project, home);

    const saved = settings();
    expect(saved.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(saved.hooks.PreToolUse).toHaveLength(3);
    expect(saved.hooks.PreToolUse[0]).toEqual(own);
    expect(saved.hooks.PreToolUse.slice(1).map((entry: any) => entry.matcher)).toEqual([
      "Grep",
      "Bash",
    ]);
    // Other Bash commands never start the hook process.
    expect(saved.hooks.PreToolUse[2].hooks.map((hook: any) => hook.if)).toEqual([
      "Bash(grep *)",
      "Bash(rg *)",
    ]);
  });
});

describe("Claude project settings and symlinks", () => {
  const outside = () => path.join(root, "outside.json");

  it("refuses a settings.local.json that links out of the project", () => {
    fs.writeFileSync(outside(), '{"keep": true}\n');
    fs.mkdirSync(path.join(project, ".claude"));
    fs.symlinkSync(outside(), path.join(project, ".claude", "settings.local.json"));

    expect(() => installClaudeSearchHook(project, home)).toThrow(/outside the project/);
    expect(fs.readFileSync(outside(), "utf8")).toBe('{"keep": true}\n');
    expect(fs.existsSync(path.join(home, ".openez"))).toBe(false);
  });

  it("refuses a .claude directory that links out of the project, also when the file is missing", () => {
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(project, ".claude"));

    expect(() => installClaudeSearchHook(project, home)).toThrow(/outside the project/);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  it("refuses a dangling link that points out of the project", () => {
    fs.mkdirSync(path.join(project, ".claude"));
    fs.symlinkSync(outside(), path.join(project, ".claude", "settings.local.json"));

    expect(() => installClaudeSearchHook(project, home)).toThrow(/outside the project/);
    expect(fs.existsSync(outside())).toBe(false);
  });

  it("follows a link that stays inside the project", () => {
    fs.mkdirSync(path.join(project, "config", "claude"), { recursive: true });
    fs.symlinkSync(path.join(project, "config", "claude"), path.join(project, ".claude"));

    installClaudeSearchHook(project, home);
    const saved = JSON.parse(
      fs.readFileSync(path.join(project, "config", "claude", "settings.local.json"), "utf8"),
    );
    expect(saved.hooks.PreToolUse).toHaveLength(2);
  });

  it("writes .git/info/exclude only when no part of it is a symlink", () => {
    fs.mkdirSync(path.join(project, ".git", "info"), { recursive: true });
    installClaudeSearchHook(project, home);
    installClaudeSearchHook(project, home);
    expect(fs.readFileSync(path.join(project, ".git", "info", "exclude"), "utf8")).toBe(
      ".claude/settings.local.json\n",
    );

    const other = path.join(root, "other-project");
    fs.mkdirSync(path.join(other, ".openez"), { recursive: true });
    fs.mkdirSync(path.join(other, ".git", "info"), { recursive: true });
    const target = path.join(root, "not-an-exclude-file");
    fs.writeFileSync(target, "keep\n");
    fs.symlinkSync(target, path.join(other, ".git", "info", "exclude"));
    installClaudeSearchHook(other, home);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });

  it("uninstall leaves a linked file outside the project alone", () => {
    const command = `node ${path.join(home, ".openez", "hooks", "claude-search-reminder.mjs")}`;
    const text = JSON.stringify({
      hooks: { PreToolUse: [{ hooks: [{ type: "command", command }] }] },
    });
    fs.writeFileSync(outside(), text);
    fs.mkdirSync(path.join(project, ".claude"));
    const link = path.join(project, ".claude", "settings.local.json");
    fs.symlinkSync(outside(), link);

    expect(removeHooks({ path: link, kind: "claude-project" })).toBe(false);
    expect(fs.readFileSync(outside(), "utf8")).toBe(text);
  });
});

describe("SessionStart reminder hook (Codex, Devin, Gemini CLI)", () => {
  const configPath = () => path.join(home, ".config", "devin", "config.json");
  const sessionStart = (cwd: string) => {
    const { command } = JSON.parse(fs.readFileSync(configPath(), "utf8")).hooks.SessionStart.at(-1)
      .hooks[0];
    const result = Bun.spawnSync(["sh", "-c", command], {
      stdin: new TextEncoder().encode(JSON.stringify({ hook_event_name: "SessionStart", cwd })),
    });
    return { stdout: result.stdout.toString(), exitCode: result.exitCode };
  };

  it("adds the reminder at session start in an indexed project only", () => {
    installSessionStartHook(configPath(), home);

    const inside = sessionStart(path.join(project, ".openez"));
    expect(inside.exitCode).toBe(0);
    const output = JSON.parse(inside.stdout);
    expect(output.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(output.hookSpecificOutput.additionalContext).toContain("code_query");

    const elsewhere = path.join(root, "not-indexed");
    fs.mkdirSync(elsewhere);
    expect(sessionStart(elsewhere).stdout).toBe("");
  });

  it("registers once and keeps the rest of the config", () => {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    const own = { hooks: [{ type: "command", command: "echo mine" }] };
    fs.writeFileSync(
      configPath(),
      JSON.stringify({ mcpServers: { openez: { command: "x" } }, hooks: { SessionStart: [own] } }),
    );

    installSessionStartHook(configPath(), home);
    installSessionStartHook(configPath(), home);

    const saved = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(saved.mcpServers).toEqual({ openez: { command: "x" } });
    expect(saved.hooks.SessionStart).toHaveLength(2);
    expect(saved.hooks.SessionStart[0]).toEqual(own);
  });

  it("writes the timeout in the unit the agent expects", () => {
    installSessionStartHook(configPath(), home, process.execPath, 5000);

    const saved = JSON.parse(fs.readFileSync(configPath(), "utf8"));
    expect(saved.hooks.SessionStart.at(-1).hooks[0].timeout).toBe(5000);
  });
});

describe("SessionStart reminder hook (Copilot CLI)", () => {
  const hooksDir = () => path.join(home, ".copilot", "hooks");
  const hookFile = () => JSON.parse(fs.readFileSync(path.join(hooksDir(), "openez.json"), "utf8"));
  const sessionStart = (cwd: string) => {
    const { bash } = hookFile().hooks.sessionStart[0];
    const result = Bun.spawnSync(["sh", "-c", bash], {
      stdin: new TextEncoder().encode(JSON.stringify({ sessionId: "s1", source: "new", cwd })),
    });
    return { stdout: result.stdout.toString(), exitCode: result.exitCode };
  };

  it("writes a version 1 hook file with bash and powershell commands", () => {
    installCopilotSessionStartHook(hooksDir(), home);

    const saved = hookFile();
    expect(saved.version).toBe(1);
    const [hook] = saved.hooks.sessionStart;
    expect(hook.type).toBe("command");
    expect(hook.bash).toContain("--flat");
    expect(hook.powershell).toStartWith("& ");
    expect(hook.timeoutSec).toBe(5);
  });

  it("prints a top-level additionalContext in an indexed project only", () => {
    installCopilotSessionStartHook(hooksDir(), home);

    const inside = sessionStart(project);
    expect(inside.exitCode).toBe(0);
    const output = JSON.parse(inside.stdout);
    expect(output.additionalContext).toContain("code_query");
    expect(output.hookSpecificOutput).toBeUndefined();

    const elsewhere = path.join(root, "not-indexed");
    fs.mkdirSync(elsewhere);
    expect(sessionStart(elsewhere).stdout).toBe("");
  });

  it("rewrites its own file without touching other hook files", () => {
    fs.mkdirSync(hooksDir(), { recursive: true });
    fs.writeFileSync(path.join(hooksDir(), "mine.json"), '{"version":1,"hooks":{}}');

    installCopilotSessionStartHook(hooksDir(), home);
    installCopilotSessionStartHook(hooksDir(), home);

    expect(hookFile().hooks.sessionStart).toHaveLength(1);
    expect(fs.readFileSync(path.join(hooksDir(), "mine.json"), "utf8")).toBe(
      '{"version":1,"hooks":{}}',
    );
  });
});

function runPromptHook(prompt: string, cwd = project) {
  const { command } = settings().hooks.UserPromptSubmit.at(-1).hooks[0];
  const started = performance.now();
  const result = Bun.spawnSync(["sh", "-c", command], {
    stdin: new TextEncoder().encode(
      JSON.stringify({ session_id: "s", cwd, hook_event_name: "UserPromptSubmit", prompt }),
    ),
  });
  return {
    stdout: result.stdout.toString(),
    exitCode: result.exitCode,
    ms: performance.now() - started,
  };
}

describe("Claude prompt reminder hook", () => {
  it("adds one short line before a real prompt in an indexed project", () => {
    installClaudeSearchHook(project, home);

    const result = runPromptHook("where do we validate the upload size?");
    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    expect(output.hookEventName).toBe("UserPromptSubmit");
    expect(output.additionalContext).toContain("code_query");
    expect(output.additionalContext).toContain('openez query "<question>"');
    expect(output.additionalContext.length).toBeLessThan(400);
  });

  it("stays silent for slash commands, short replies and unindexed folders", () => {
    installClaudeSearchHook(project, home);
    const elsewhere = path.join(root, "elsewhere");
    fs.mkdirSync(elsewhere);

    expect(runPromptHook("/compact").stdout).toBe("");
    expect(runPromptHook("yes go on").stdout).toBe("");
    expect(runPromptHook("where do we validate the upload size?", elsewhere).stdout).toBe("");
  });

  it("is replaced, not duplicated, when setup runs again", () => {
    installClaudeSearchHook(project, home);
    installClaudeSearchHook(project, home);

    expect(settings().hooks.UserPromptSubmit).toHaveLength(1);
  });
});
