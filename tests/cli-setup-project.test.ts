import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  writeLocalWorkspaceConfig,
} from "../packages/db/src/sqlite";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");

describe("openez setup registers the Git project", () => {
  let tempRoot: string;
  let home: string;
  let registryPath: string;

  beforeEach(() => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-setup-project-")));
    home = path.join(tempRoot, "home");
    fs.mkdirSync(home);
    registryPath = path.join(tempRoot, "registry.sqlite");
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const setup = (target: string) =>
    spawnSync(process.execPath, [CLI, "setup", "kiro", target], {
      cwd: target,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        AI_MEMORY_REGISTRY_DB_PATH: registryPath,
      },
    });

  const workspaceAt = async (rootPath: string) => {
    closeRegistryDb();
    const original = process.env.AI_MEMORY_REGISTRY_DB_PATH;
    process.env.AI_MEMORY_REGISTRY_DB_PATH = registryPath;
    try {
      return await createRegistryRepository().getWorkspaceByPath(rootPath);
    } finally {
      closeRegistryDb();
      if (original === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
      else process.env.AI_MEMORY_REGISTRY_DB_PATH = original;
    }
  };

  test("seeds .openezignore at the Git root when run from a subdirectory", async () => {
    const repo = path.join(tempRoot, "repo");
    const subdir = path.join(repo, "src", "lib");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(subdir, { recursive: true });

    const result = setup(subdir);
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(repo, ".openezignore"))).toBe(true);
    expect(fs.existsSync(path.join(subdir, ".openezignore"))).toBe(false);
    expect(await workspaceAt(repo)).not.toBeNull();
  });

  test("registers a nested repository even when its parent project is registered", async () => {
    const parent = path.join(tempRoot, "parent");
    const child = path.join(parent, "vendor", "child");
    fs.mkdirSync(path.join(parent, ".git"), { recursive: true });
    fs.mkdirSync(path.join(child, ".git"), { recursive: true });

    const original = process.env.AI_MEMORY_REGISTRY_DB_PATH;
    process.env.AI_MEMORY_REGISTRY_DB_PATH = registryPath;
    try {
      const parentWorkspace = await createRegistryRepository().ensureWorkspace({
        rootPath: parent,
      });
      await writeLocalWorkspaceConfig(parentWorkspace);
    } finally {
      closeRegistryDb();
      if (original === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
      else process.env.AI_MEMORY_REGISTRY_DB_PATH = original;
    }

    const result = setup(child);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Registered workspace`);
    const childWorkspace = await workspaceAt(child);
    expect(childWorkspace).not.toBeNull();
    expect(fs.existsSync(path.join(child, ".openez", "workspace.json"))).toBe(true);

    // A second run finds the child's own entry and registers nothing new.
    const again = setup(child);
    expect(again.status).toBe(0);
    expect(again.stdout).not.toContain("Registered workspace");
  });

  const run = (args: string[], cwd: string) => {
    // Variables that would print a stack or move an agent's config out of the temporary HOME.
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      AI_MEMORY_REGISTRY_DB_PATH: registryPath,
    };
    for (const name of ["OPENEZ_DEBUG", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "COPILOT_HOME"]) {
      delete env[name];
    }
    return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env });
  };

  test("writes the agent's project files at the Git root when run from a subdirectory", () => {
    const repo = path.join(tempRoot, "repo");
    const subdir = path.join(repo, "src");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(subdir, { recursive: true });

    const result = run(["setup", "claude"], subdir);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Project: ${repo}`);
    expect(fs.existsSync(path.join(repo, "CLAUDE.md"))).toBe(true);
    expect(fs.existsSync(path.join(repo, ".claude", "settings.local.json"))).toBe(true);
    expect(fs.existsSync(path.join(subdir, "CLAUDE.md"))).toBe(false);
    expect(fs.existsSync(path.join(subdir, ".claude"))).toBe(false);
  });

  test("finds the Git root through a symlinked subdirectory", async () => {
    const repo = path.join(tempRoot, "repo");
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg"));
    const link = path.join(tempRoot, "pkg-link");
    fs.symlinkSync(path.join(repo, "pkg"), link);

    const result = run(["setup", "kiro", link], link);
    expect(result.status).toBe(0);
    expect(await workspaceAt(repo)).not.toBeNull();
    expect(fs.existsSync(path.join(repo, ".openezignore"))).toBe(true);
  });

  test("says nothing was registered outside a Git repository", async () => {
    const folder = path.join(tempRoot, "plain");
    fs.mkdirSync(folder);

    const result = run(["setup", "kiro", folder], folder);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("is not inside a Git repository, so no project was registered");
    expect(await workspaceAt(folder)).toBeNull();
  });

  test("refuses a symlinked .openez before registering the folder, with only the message", async () => {
    const project = path.join(tempRoot, "planted");
    const elsewhere = path.join(tempRoot, "elsewhere");
    fs.mkdirSync(project);
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(project, ".openez"));

    for (const command of ["init", "index"]) {
      const result = run([command, project], project);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        `Error: Refusing to use "${path.join(project, ".openez")}": it must be a real directory, ` +
          "not a symlink or file. Delete it and run 'openez init' again.",
      );
    }
    expect(await workspaceAt(project)).toBeNull();
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });
});
