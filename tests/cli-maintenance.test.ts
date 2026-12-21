import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { compareVersions, parseVersion } from "../packages/config/src";
import { entryArgv, quotedPaths } from "../apps/cli/src/doctor-command";
import { indexVersionStatus } from "../apps/cli/src/index-version";
import {
  detectInstallChannel,
  packageManagerInstallCommand,
} from "../apps/cli/src/install-channel";
import { diffLines } from "../apps/cli/src/plan-output";
import { removeCodexMcpServerText, upsertCodexMcpServerText } from "../apps/cli/src/setup-codex";
import {
  installAgentInstructions,
  removeAgentInstructions,
} from "../apps/cli/src/setup-instructions";
import {
  parseSha256Sums,
  isUpgradeVersion,
  releaseArchiveName,
  replaceExecutable,
  upgradePlan,
} from "../apps/cli/src/upgrade-command";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");
const AGENTS = [
  "claude",
  "codex",
  "opencode",
  "devin",
  "gemini",
  "antigravity",
  "cursor",
  "kiro",
  "copilot",
];

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-maintenance-")));
  home = path.join(root, "home");
  project = path.join(root, "project");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(project, ".git"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function cli(args: string[], cwd = project) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
      COPILOT_HOME: "",
      AI_MEMORY_REGISTRY_DB_PATH: path.join(root, "registry.sqlite"),
    },
  });
}

function expectOk(result: ReturnType<typeof cli>) {
  if (result.status !== 0) throw new Error(`${result.stdout}\n${result.stderr}`);
  return result;
}

/** Every file under `dir` with its content, to compare a tree before and after a command. */
function snapshot(dir: string): Record<string, string> {
  const files: Record<string, string> = {};
  const walk = (current: string) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      // Bun keeps its own install cache under HOME.
      if (entry.isDirectory()) {
        if (entry.name !== ".bun") walk(full);
      } else files[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
    }
  };
  walk(dir);
  return files;
}

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Config files a user already had before running setup: they must come back exactly.
function seedUserConfigs() {
  write(path.join(project, "AGENTS.md"), "# Project rules\n\nUse tabs.\n");
  write(
    path.join(home, ".codex", "config.toml"),
    '# my settings\nmodel = "o3"\n\n[mcp_servers.other]\ncommand = "other"\n',
  );
  write(
    path.join(home, ".claude.json"),
    JSON.stringify({ numStartups: 3, mcpServers: { other: { command: "other" } } }, null, 2) + "\n",
  );
  write(
    path.join(home, ".claude", "settings.json"),
    JSON.stringify({ model: "opus", permissions: { allow: ["Bash(ls)"] } }, null, 2) + "\n",
  );
  write(path.join(home, ".gemini", "settings.json"), '{\n  // my comment\n  "theme": "dark"\n}\n');
}

describe("openez setup --dry-run and --print-config", () => {
  test("--dry-run lists the changes and writes nothing", () => {
    seedUserConfigs();
    const before = { home: snapshot(home), project: snapshot(project) };
    for (const agent of AGENTS) {
      const result = expectOk(cli(["setup", agent, "--dry-run"]));
      expect(result.stdout).toContain(`Dry run: openez setup ${agent} would make these changes`);
    }
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(project)).toEqual(before.project);
    expect(fs.existsSync(path.join(root, "registry.sqlite"))).toBe(false);
  });

  test("--dry-run shows the new MCP entry as added lines", () => {
    seedUserConfigs();
    const result = expectOk(cli(["setup", "codex", "--dry-run"]));
    expect(result.stdout).toContain("update ");
    expect(result.stdout).toContain("+ [mcp_servers.openez]");
    expect(result.stdout).toContain(`Would register ${project} as an OpenEZ project.`);
  });

  test("--print-config prints the entry in the agent's format and writes nothing", () => {
    const toml = expectOk(cli(["setup", "codex", "--print-config"]));
    expect(toml.stdout).toContain("[mcp_servers.openez]");
    expect(toml.stdout).toContain("startup_timeout_sec = 120");
    const json = expectOk(cli(["setup", "claude", "--print-config"]));
    const start = json.stdout.indexOf("{");
    const end = json.stdout.lastIndexOf("}");
    const printed = JSON.parse(json.stdout.slice(start, end + 1));
    expect(printed.mcpServers.openez.type).toBe("stdio");
    expect(fs.readdirSync(home).filter((name) => name !== ".bun")).toEqual([]);
  });
});

describe("openez uninstall", () => {
  test("removes everything setup wrote and restores the user's files", () => {
    seedUserConfigs();
    const before = { home: snapshot(home), project: snapshot(project) };
    for (const agent of AGENTS) expectOk(cli(["setup", agent]));
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toContain("openez:start");

    expectOk(cli(["uninstall", "--yes"]));

    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(
      before.project["AGENTS.md"],
    );
    expect(fs.existsSync(path.join(project, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(project, "GEMINI.md"))).toBe(false);
    expect(fs.existsSync(path.join(project, ".claude", "settings.local.json"))).toBe(false);
    expect(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8")).toBe(
      before.home[path.join(".codex", "config.toml")],
    );
    expect(JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"))).toEqual({
      numStartups: 3,
      mcpServers: { other: { command: "other" } },
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")),
    ).toEqual({ model: "opus", permissions: { allow: ["Bash(ls)"] } });
    const gemini = fs.readFileSync(path.join(home, ".gemini", "settings.json"), "utf8");
    expect(gemini).toContain("// my comment");
    expect(gemini).not.toContain("openez");
    expect(fs.existsSync(path.join(home, ".copilot", "hooks", "openez.json"))).toBe(false);
    expect(fs.readdirSync(path.join(home, ".openez", "hooks"))).toEqual([]);

    // Nothing named openez is left in any config file under HOME.
    for (const [file, content] of Object.entries(snapshot(home))) {
      if (file.startsWith(".openez")) continue;
      expect(`${file}: ${content}`).not.toContain('"openez"');
      expect(`${file}: ${content}`).not.toContain("mcp_servers.openez");
    }

    const again = expectOk(cli(["uninstall", "--yes"]));
    expect(again.stdout).toContain("Nothing to remove");
  });

  test("keeps a shared AGENTS.md block while another agent still uses it", () => {
    expectOk(cli(["setup", "codex"]));
    expectOk(cli(["setup", "opencode"]));
    const result = expectOk(cli(["uninstall", "codex", "--yes"]));
    expect(result.stdout).toContain("still used by opencode");
    expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toContain("openez:start");
    expect(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8")).not.toContain(
      "openez",
    );
    expect(
      fs.readFileSync(path.join(home, ".config", "opencode", "opencode.json"), "utf8"),
    ).toContain("openez");
  });

  test("refuses a config file it cannot parse and changes nothing", () => {
    expectOk(cli(["setup", "codex"]));
    expectOk(cli(["setup", "kiro"]));
    write(path.join(home, ".claude.json"), '{ "mcpServers": { "openez": ');
    const before = { home: snapshot(home), project: snapshot(project) };
    const result = cli(["uninstall", "--yes"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Could not parse");
    expect(result.stderr).toContain("Nothing was changed.");
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(project)).toEqual(before.project);
  });

  test("--dry-run lists the changes and writes nothing", () => {
    expectOk(cli(["setup", "gemini"]));
    const before = { home: snapshot(home), project: snapshot(project) };
    const result = expectOk(cli(["uninstall", "--dry-run"]));
    expect(result.stdout).toContain("Dry run");
    expect(result.stdout).toContain(`delete ${path.join(project, "GEMINI.md")}`);
    expect(snapshot(home)).toEqual(before.home);
    expect(snapshot(project)).toEqual(before.project);
  });

  test("asks for --yes outside a terminal", () => {
    expectOk(cli(["setup", "kiro"]));
    const result = cli(["uninstall"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--yes");
    expect(fs.readFileSync(path.join(home, ".kiro", "settings", "mcp.json"), "utf8")).toContain(
      "openez",
    );
  });

  test("rejects an unknown agent", () => {
    const result = cli(["uninstall", "vscode", "--yes"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown agent vscode");
  });
});

describe("openez setup --prompt-context", () => {
  const hookCommands = (file: string, event: string) =>
    (JSON.parse(fs.readFileSync(file, "utf8")).hooks?.[event] ?? []).flatMap((group: any) =>
      group.hooks.map((hook: any) => String(hook.command)),
    );
  const claudeSettings = () => path.join(project, ".claude", "settings.local.json");
  const codexHooks = () => path.join(home, ".codex", "hooks.json");
  const geminiSettings = () => path.join(home, ".gemini", "settings.json");
  const contextHooks = () => ({
    claude: hookCommands(claudeSettings(), "UserPromptSubmit").filter((c: string) =>
      c.includes("hook prompt-context"),
    ),
    codex: hookCommands(codexHooks(), "UserPromptSubmit").filter((c: string) =>
      c.includes("hook prompt-context"),
    ),
    gemini: hookCommands(geminiSettings(), "BeforeAgent").filter((c: string) =>
      c.includes("hook prompt-context"),
    ),
  });

  test("is off by default, added on request, kept on rerun and removed on request", () => {
    for (const agent of ["claude", "codex", "gemini"]) expectOk(cli(["setup", agent]));
    expect(contextHooks()).toEqual({ claude: [], codex: [], gemini: [] });

    for (const agent of ["claude", "codex", "gemini"]) {
      const result = expectOk(cli(["setup", agent, "--prompt-context"]));
      expect(result.stdout).toContain("Context: on");
    }
    const on = contextHooks();
    expect(on.claude).toHaveLength(1);
    expect(on.claude[0]).toEndWith("hook prompt-context --agent claude");
    expect(on.codex[0]).toEndWith("hook prompt-context --agent codex");
    expect(on.gemini[0]).toEndWith("hook prompt-context --agent gemini");
    // The reminder hook stays next to it.
    expect(hookCommands(claudeSettings(), "UserPromptSubmit")).toHaveLength(2);

    // A plain rerun keeps the choice.
    for (const agent of ["claude", "codex", "gemini"]) expectOk(cli(["setup", agent]));
    expect(contextHooks()).toEqual(on);

    for (const agent of ["claude", "codex", "gemini"]) {
      const result = expectOk(cli(["setup", agent, "--no-prompt-context"]));
      expect(result.stdout).toContain("Context: off");
    }
    expect(contextHooks()).toEqual({ claude: [], codex: [], gemini: [] });
    expect(hookCommands(claudeSettings(), "UserPromptSubmit")).toHaveLength(1);
  });

  test("--dry-run shows the hook and writes nothing", () => {
    const result = expectOk(cli(["setup", "codex", "--dry-run", "--prompt-context"]));
    expect(result.stdout).toContain('"UserPromptSubmit"');
    expect(fs.existsSync(codexHooks())).toBe(false);
  });

  test("says when an agent has no prompt hook for it", () => {
    const result = expectOk(cli(["setup", "copilot", "--prompt-context"]));
    expect(result.stderr).toContain("--prompt-context is for claude, codex and gemini");
  });

  test("uninstall removes it and doctor checks it", () => {
    for (const agent of ["claude", "codex", "gemini"])
      expectOk(cli(["setup", agent, "--prompt-context"]));
    const doctor = cli(["doctor", "--json"]);
    expect(doctor.stdout).not.toContain("runs a file that is gone");

    expectOk(cli(["uninstall", "--yes"]));
    expect(fs.existsSync(claudeSettings())).toBe(false);
    for (const file of [codexHooks(), geminiSettings()]) {
      if (fs.existsSync(file))
        expect(fs.readFileSync(file, "utf8")).not.toContain("prompt-context");
    }
  });
});

describe("openez setup --search-context", () => {
  const hookCommands = (file: string) =>
    (JSON.parse(fs.readFileSync(file, "utf8")).hooks?.PreToolUse ?? []).flatMap((group: any) =>
      group.hooks.map((hook: any) => String(hook.command)),
    );
  const claudeSettings = () => path.join(project, ".claude", "settings.local.json");
  const codexHooks = () => path.join(home, ".codex", "hooks.json");
  const filterScript = () => path.join(home, ".openez", "hooks", "search-context-filter.mjs");
  const searchHooks = () => ({
    claude: hookCommands(claudeSettings()).filter((c: string) => c.includes("hook search-context")),
    codex: fs.existsSync(codexHooks())
      ? hookCommands(codexHooks()).filter((c: string) => c.includes("hook search-context"))
      : [],
  });

  test("is off by default, added on request, kept on rerun and removed on request", () => {
    for (const agent of ["claude", "codex"]) expectOk(cli(["setup", agent]));
    expect(searchHooks()).toEqual({ claude: [], codex: [] });

    for (const agent of ["claude", "codex"]) {
      const result = expectOk(cli(["setup", agent, "--search-context"]));
      expect(result.stdout).toContain("Search:  on");
    }
    const on = searchHooks();
    // Claude Code: the Grep tool and the grep, rg and git grep Bash commands.
    expect(on.claude).toHaveLength(4);
    for (const command of on.claude)
      expect(command).toEndWith("hook search-context --agent claude");
    const groups = JSON.parse(fs.readFileSync(claudeSettings(), "utf8")).hooks.PreToolUse;
    const ours = groups.filter((group: any) =>
      group.hooks.some((hook: any) => String(hook.command).includes("hook search-context")),
    );
    expect(ours.map((group: any) => group.matcher)).toEqual(["Grep", "Bash"]);
    expect(ours[1].hooks.map((hook: any) => hook.if)).toEqual([
      "Bash(grep *)",
      "Bash(rg *)",
      "Bash(git grep *)",
    ]);
    // Codex: every Bash command, through the filter script.
    expect(on.codex).toHaveLength(1);
    expect(on.codex[0]).toContain(filterScript());
    expect(on.codex[0]).toEndWith("hook search-context --agent codex");
    expect(fs.existsSync(filterScript())).toBe(true);
    // The grep reminder stays next to it.
    expect(
      hookCommands(claudeSettings()).some((c: string) => c.includes("claude-search-reminder")),
    ).toBe(true);

    // A plain rerun keeps the choice.
    for (const agent of ["claude", "codex"]) expectOk(cli(["setup", agent]));
    expect(searchHooks()).toEqual(on);

    for (const agent of ["claude", "codex"]) {
      const result = expectOk(cli(["setup", agent, "--no-search-context"]));
      expect(result.stdout).toContain("Search:  off");
    }
    expect(searchHooks()).toEqual({ claude: [], codex: [] });
    expect(
      hookCommands(claudeSettings()).some((c: string) => c.includes("claude-search-reminder")),
    ).toBe(true);
  });

  test("the Codex filter starts openez only for a search in an indexed project", () => {
    expectOk(cli(["setup", "codex", "--search-context"]));
    fs.mkdirSync(path.join(project, ".openez"), { recursive: true });
    fs.writeFileSync(path.join(project, ".openez", "workspace.json"), "{}");
    const run = (command: string, cwd: string) =>
      spawnSync(
        process.execPath,
        [filterScript(), process.execPath, "-e", "process.stdout.write('started')"],
        {
          input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd }),
          encoding: "utf8",
        },
      );
    expect(run("rg -n cartTotal src", project).stdout).toBe("started");
    expect(run("cd src && grep -rn cartTotal .", project).stdout).toBe("started");
    expect(run("git -C . grep cartTotal", project).stdout).toBe("started");
    expect(run("sed -n 1,20p src/cart.ts", project).stdout).toBe("");
    expect(run("rg cartTotal", home).stdout).toBe("");
    const broken = spawnSync(process.execPath, [filterScript(), process.execPath], {
      input: "not json",
      encoding: "utf8",
    });
    expect(broken.status).toBe(0);
    expect(broken.stdout).toBe("");
  });

  test("--dry-run shows the hook and writes nothing", () => {
    const result = expectOk(cli(["setup", "codex", "--dry-run", "--search-context"]));
    expect(result.stdout).toContain('"PreToolUse"');
    expect(fs.existsSync(codexHooks())).toBe(false);
    expect(fs.existsSync(filterScript())).toBe(false);
  });

  test("says when an agent has no search hook for it", () => {
    const result = expectOk(cli(["setup", "gemini", "--search-context"]));
    expect(result.stderr).toContain("--search-context is for claude and codex");
  });

  test("uninstall removes it and doctor checks it", () => {
    for (const agent of ["claude", "codex"]) expectOk(cli(["setup", agent, "--search-context"]));
    const doctor = cli(["doctor", "--json"]);
    expect(doctor.stdout).not.toContain("runs a file that is gone");

    expectOk(cli(["uninstall", "--yes"]));
    expect(fs.existsSync(claudeSettings())).toBe(false);
    if (fs.existsSync(codexHooks()))
      expect(fs.readFileSync(codexHooks(), "utf8")).not.toContain("search-context");
    expect(fs.existsSync(filterScript())).toBe(false);
  });
});

describe("openez doctor", () => {
  test("reports a configured agent and fails on a config it cannot read", () => {
    expectOk(cli(["setup", "codex"]));
    const ok = expectOk(cli(["doctor", "codex", "--json"]));
    const report = JSON.parse(ok.stdout);
    expect(report.ok).toBe(true);
    expect(
      report.checks.some(
        (check: any) =>
          check.agent === "codex" && check.level === "ok" && /MCP server/.test(check.message),
      ),
    ).toBe(true);

    write(path.join(home, ".codex", "config.toml"), "[mcp_servers.openez\n");
    const broken = cli(["doctor", "codex"]);
    expect(broken.status).toBe(1);
    expect(broken.stdout).toContain("✗ Codex: Could not parse");
  });

  test("warns when an entry starts another openez, and fails when its program is gone", () => {
    write(
      path.join(home, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: { openez: { command: process.execPath, args: ["/elsewhere/cli.cjs"] } },
      }),
    );
    const gone = cli(["doctor", "kiro"]);
    expect(gone.status).toBe(1);
    expect(gone.stdout).toContain("starts a program that is gone");

    write(
      path.join(home, ".kiro", "settings", "mcp.json"),
      JSON.stringify({
        mcpServers: { openez: { command: process.execPath, args: ["serve", "--mcp"] } },
      }),
    );
    const other = expectOk(cli(["doctor", "kiro"]));
    expect(other.stdout).toContain("starts another openez");
    expect(other.stdout).toContain("fix: openez setup kiro");
  });
});

describe("setup helpers used by uninstall", () => {
  test("removeCodexMcpServerText undoes upsert and keeps comments", () => {
    const original = '# top\nmodel = "o3"\n\n# about other\n[mcp_servers.other]\ncommand = "x"\n';
    const added = upsertCodexMcpServerText(original, "openez", { command: "bun", args: ["a"] })!;
    expect(removeCodexMcpServerText(added, "openez")).toBe(original);
    expect(removeCodexMcpServerText(original, "openez")).toBe(original);
  });

  test("removeCodexMcpServerText drops an emptied [mcp_servers] table", () => {
    const text = 'model = "o3"\n\n[mcp_servers]\n\n[mcp_servers.openez]\ncommand = "bun"\n';
    expect(removeCodexMcpServerText(text, "openez")).toBe('model = "o3"\n');
  });

  test("removeCodexMcpServerText refuses an inline entry rather than rewrite the file", () => {
    const text = 'mcp_servers = { openez = { command = "bun" } }\n';
    expect(removeCodexMcpServerText(text, "openez")).toBeUndefined();
  });

  test("removeAgentInstructions restores the file setup changed", () => {
    for (const original of ["# Rules\n", "# Rules", "# Rules\n\nMore.\n"]) {
      fs.writeFileSync(path.join(project, "AGENTS.md"), original);
      installAgentInstructions(project, "AGENTS.md");
      removeAgentInstructions(project, "AGENTS.md");
      expect(fs.readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe(
        original.endsWith("\n") ? original : `${original}\n`,
      );
    }
    fs.rmSync(path.join(project, "AGENTS.md"));
    installAgentInstructions(project, "AGENTS.md");
    expect(removeAgentInstructions(project, "AGENTS.md")).toBe(path.join(project, "AGENTS.md"));
    expect(fs.existsSync(path.join(project, "AGENTS.md"))).toBe(false);
    expect(removeAgentInstructions(project, "AGENTS.md")).toBeUndefined();
  });

  test("removeAgentInstructions refuses unmatched markers", () => {
    fs.writeFileSync(path.join(project, "AGENTS.md"), "<!-- openez:start -->\nhalf\n");
    expect(() => removeAgentInstructions(project, "AGENTS.md")).toThrow(/Unmatched/);
  });

  test("diffLines marks only the changed lines", () => {
    const diff = diffLines("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(diff.map((line) => `${line.kind}${line.text}`)).toEqual([" a", "-b", "+B", " c", "+d"]);
  });

  test("entryArgv and quotedPaths read every agent's shape", () => {
    expect(entryArgv({ command: "bun", args: ["x", "serve"] })).toEqual(["bun", "x", "serve"]);
    expect(entryArgv({ type: "local", command: ["bun", "x"] })).toEqual(["bun", "x"]);
    expect(entryArgv({})).toBeNull();
    expect(quotedPaths('"/usr/bin/bun" "/h/.openez/hooks/a.mjs" --flat')).toEqual([
      "/usr/bin/bun",
      "/h/.openez/hooks/a.mjs",
    ]);
  });
});

describe("openez upgrade", () => {
  test("detects the install channel from where openez runs", () => {
    const cases: Array<[string, boolean, string, string?]> = [
      ["/usr/lib/node_modules/@openez-graph/cli-linux-x64/bin/openez", true, "npm", "npm"],
      ["/usr/lib/node_modules/@openez-graph/cli/dist/cli.cjs", false, "npm", "npm"],
      [
        "/home/me/.bun/install/global/node_modules/@openez-graph/cli-darwin-arm64/bin/openez",
        true,
        "npm",
        "bun",
      ],
      [
        "/home/me/.local/share/pnpm/global/5/node_modules/@openez-graph/cli-linux-x64/bin/openez",
        true,
        "npm",
        "pnpm",
      ],
      ["/home/me/.npm/_npx/abc/node_modules/@openez-graph/cli-linux-x64/bin/openez", true, "npx"],
      ["C:\\Users\\me\\scoop\\apps\\openez\\current\\openez.exe", true, "scoop"],
      ["/home/me/.local/bin/openez", true, "binary"],
      ["C:\\Users\\me\\AppData\\Local\\openez\\bin\\openez.exe", true, "binary"],
      ["/src/openez-graph/apps/cli/src/cli.ts", false, "source"],
    ];
    for (const [location, standalone, channel, manager] of cases) {
      const info = detectInstallChannel(location, standalone);
      expect(`${location} -> ${info.channel}`).toBe(`${location} -> ${channel}`);
      if (manager) expect(info.packageManager).toBe(manager as any);
    }
  });

  test("plans the right command per channel", () => {
    const npm = { channel: "npm", location: "x", packageManager: "pnpm" } as const;
    expect(upgradePlan(npm, "1.11.0", "linux").run).toEqual(
      packageManagerInstallCommand("pnpm", "1.11.0"),
    );
    expect(upgradePlan(npm, "1.11.0", "win32").instruction).toContain("pnpm add -g");
    expect(upgradePlan({ channel: "scoop", location: "x" }, "1.11.0").run).toEqual([
      "scoop",
      "update",
      "openez",
    ]);
    expect(upgradePlan({ channel: "binary", location: "x" }, "1.11.0").selfReplace).toBe(true);
    expect(upgradePlan({ channel: "source", location: "x" }, "1.11.0").instruction).toContain(
      "git pull",
    );
  });

  test("accepts only plain release versions for upgrade", () => {
    for (const version of ["1.11.0", "1.11.0-beta.2", "1.0.0+build.5", "10.20.30-rc.1+sha.abc"]) {
      expect(`${version}: ${isUpgradeVersion(version)}`).toBe(`${version}: true`);
    }
    for (const version of [
      "v1.11.0",
      "1.11",
      "1.0.0-x&calc",
      "1.0.0-a|b",
      '1.0.0-"x"',
      "1.0.0-x/../../evil",
      "1.0.0-a..b",
      "1.0.0 ",
      "1.0.0-",
      "",
    ]) {
      expect(`${version}: ${isUpgradeVersion(version)}`).toBe(`${version}: false`);
    }
  });

  test("release asset names and SHA256SUMS parsing match the release", () => {
    expect(releaseArchiveName("linux", "x64")).toBe("openez-linux-x64.tar.gz");
    expect(releaseArchiveName("win32", "x64")).toBe("openez-win32-x64.zip");
    expect(releaseArchiveName("win32", "arm64")).toBeNull();
    const hash = "a".repeat(64);
    expect(
      parseSha256Sums(`${hash}  openez-linux-x64.tar.gz\n${hash} *openez-win32-x64.zip\n`),
    ).toEqual({
      "openez-linux-x64.tar.gz": hash,
      "openez-win32-x64.zip": hash,
    });
  });

  test("replaceExecutable swaps the file in place", () => {
    const target = path.join(root, "openez");
    const next = path.join(root, "next");
    fs.writeFileSync(target, "old");
    fs.writeFileSync(next, "new");
    replaceExecutable(next, target);
    expect(fs.readFileSync(target, "utf8")).toBe("new");
    expect(fs.readdirSync(root).filter((name) => name.includes(".new-"))).toEqual([]);
  });

  test("--check reports versions without changing anything", () => {
    const result = expectOk(cli(["upgrade", "--check", "--to", "99.0.0"]));
    expect(result.stdout).toContain("Requested: openez 99.0.0");
    expect(result.stdout).toContain("source checkout");
  });

  test("rejects a version that is not one", () => {
    const result = cli(["upgrade", "--to", "latest-ish"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not a version");
  });
});

describe("index version stamp", () => {
  test("compares versions by major, minor and patch", () => {
    expect(parseVersion("v1.10.0")).toEqual([1, 10, 0]);
    expect(parseVersion("nope")).toBeNull();
    expect(compareVersions("1.9.1", "1.10.0")).toBeLessThan(0);
    expect(compareVersions("1.11.0-rc.1", "1.11.0")).toBeLessThan(0);
    expect(compareVersions("1.10.0", "1.10.0")).toBe(0);
  });

  test("an index from an older minor release is stale, an older patch is not", () => {
    const { Database } = require("bun:sqlite");
    fs.mkdirSync(path.join(project, ".openez"));
    const db = new Database(path.join(project, ".openez", "index.sqlite"));
    db.run("CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.run("INSERT INTO index_meta VALUES ('fts_schema_version', '2')");
    expect(indexVersionStatus(project, "1.10.0")).toEqual({
      indexed: true,
      version: null,
      stale: true,
    });
    db.run("INSERT INTO index_meta VALUES ('openez_version', '1.9.4')");
    expect(indexVersionStatus(project, "1.10.0").stale).toBe(true);
    expect(indexVersionStatus(project, "1.9.9").stale).toBe(false);
    db.close();
    expect(indexVersionStatus(path.join(root, "nowhere"), "1.10.0").indexed).toBe(false);
  });
});
