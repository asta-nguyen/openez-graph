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

    const result = run(["init", project], project);
    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe(
      `Error: Refusing to use "${path.join(project, ".openez")}": it must be a real directory, ` +
        "not a symlink or file. Delete it and run 'openez init' again.",
    );
    // `index` never registers a folder, so it stops before touching the planted link.
    const indexed = run(["index", project], project);
    expect(indexed.status).toBe(1);
    expect(indexed.stderr.trim()).toBe(
      `Error: no workspace registered at ${project}. Run 'openez init' there to register and index it.`,
    );
    expect(await workspaceAt(project)).toBeNull();
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("index and watch leave an unregistered folder alone and point to openez init", async () => {
    const folder = path.join(tempRoot, "unregistered");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "a.ts"), "export const a = 1;\n");

    for (const command of ["index", "watch"]) {
      const result = run([command, folder], folder);
      expect(result.status).toBe(1);
      expect(result.stderr.trim()).toBe(
        `Error: no workspace registered at ${folder}. Run 'openez init' there to register and index it.`,
      );
    }
    expect(await workspaceAt(folder)).toBeNull();
    expect(fs.existsSync(path.join(folder, ".openez"))).toBe(false);
  });

  test("index from a subdirectory refreshes the registered project around it", async () => {
    const project = path.join(tempRoot, "project");
    const subdir = path.join(project, "src");
    fs.mkdirSync(subdir, { recursive: true });
    fs.writeFileSync(path.join(subdir, "a.ts"), "export function a() {\n  return 1;\n}\n");

    const original = process.env.AI_MEMORY_REGISTRY_DB_PATH;
    process.env.AI_MEMORY_REGISTRY_DB_PATH = registryPath;
    try {
      const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: project });
      await writeLocalWorkspaceConfig(workspace);
    } finally {
      closeRegistryDb();
      if (original === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
      else process.env.AI_MEMORY_REGISTRY_DB_PATH = original;
    }

    const result = run(["index"], subdir);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`Using workspace 'project' at ${project}.`);
    expect(JSON.parse(result.stdout.slice(result.stdout.indexOf("{")))).toMatchObject({
      filesScanned: 1,
      filesUpdated: 1,
    });
    expect(await workspaceAt(subdir)).toBeNull();
    expect(fs.existsSync(path.join(subdir, ".openez"))).toBe(false);

    // A missing path or a file inside the project is refused, not mapped to the project.
    const missing = path.join(project, "missing");
    const gone = run(["index", missing], project);
    expect(gone.status).toBe(1);
    expect(gone.stderr.trim()).toBe(`Error: path does not exist: ${missing}`);
    const file = path.join(subdir, "a.ts");
    const notDir = run(["watch", file], project);
    expect(notDir.status).toBe(1);
    expect(notDir.stderr.trim()).toBe(`Error: path is not a directory: ${file}`);
  });

  test("init returns once the index is searchable and builds the graph in the background", async () => {
    const project = path.join(tempRoot, "graph-later");
    fs.mkdirSync(project);
    fs.writeFileSync(
      path.join(project, "a.ts"),
      'import { b } from "./b";\nexport const a = () => b();\n',
    );
    fs.writeFileSync(path.join(project, "b.ts"), "export function b() {\n  return 1;\n}\n");

    const result = run(["init", project], project);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Building the call graph in the background");

    let workspace = await workspaceAt(project);
    expect(workspace?.documentCount).toBe(2);
    const deadline = Date.now() + 30_000;
    while (
      !(
        workspace?.graphStatus === "completed" &&
        workspace.graphGeneration === workspace.indexGeneration
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      workspace = await workspaceAt(project);
    }
    expect(workspace?.graphStatus).toBe("completed");
    expect(workspace?.edgeCount).toBeGreaterThan(0);
  });
});
