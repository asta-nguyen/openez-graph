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
      env: { ...process.env, HOME: home, AI_MEMORY_REGISTRY_DB_PATH: registryPath },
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
});
