import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { autoIndexAndSync } from "../apps/mcp/src/mcp-core";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  writeLocalWorkspaceConfig,
} from "../packages/db/src/sqlite/index";

// MCP startup indexes only a workspace the user registered with `openez init` or
// `openez setup`. Hosts launch the server from anywhere, and a freshly cloned repository must
// not be registered or indexed just because an agent was opened inside it.

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-autoreg-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  closeRegistryDb();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

function makeDir(...parts: string[]) {
  const dir = path.join(tempDir, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const registered = async () =>
  (await createRegistryRepository().listWorkspaces()).map((w) => w.rootPath);

describe("MCP autoIndexAndSync", () => {
  it("registers nothing for a cwd outside any git repository", async () => {
    const cwd = makeDir("plain");
    await autoIndexAndSync(cwd);
    expect(await registered()).toEqual([]);
    expect(fs.existsSync(path.join(cwd, ".openez"))).toBe(false);
  });

  it("does not register or index an unregistered git repository", async () => {
    const repo = makeDir("repo");
    fs.mkdirSync(path.join(repo, ".git"));
    await autoIndexAndSync(repo);
    expect(await registered()).toEqual([]);
    expect(fs.existsSync(path.join(repo, ".openez"))).toBe(false);
  });

  it("indexes a registered git repository", async () => {
    const repo = makeDir("repo");
    fs.mkdirSync(path.join(repo, ".git"));
    await createRegistryRepository().ensureWorkspace({ rootPath: repo });
    await autoIndexAndSync(repo);
    const [workspace] = await createRegistryRepository().listWorkspaces();
    expect(workspace.lastIndexedAt).toBeTruthy();
  });

  it("indexes a registered workspace from a subdirectory cwd through its local config", async () => {
    const repo = makeDir("repo");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: repo });
    await writeLocalWorkspaceConfig(workspace);
    const sub = makeDir("repo", "apps", "cli");
    await autoIndexAndSync(sub);
    expect(
      (await createRegistryRepository().getWorkspace(workspace.id))?.lastIndexedAt,
    ).toBeTruthy();
    expect(await registered()).toHaveLength(1);
  });

  it("ignores a planted local config that names another registered workspace", async () => {
    const victim = makeDir("victim");
    const victimWorkspace = await createRegistryRepository().ensureWorkspace({ rootPath: victim });
    const clone = makeDir("clone");
    fs.mkdirSync(path.join(clone, ".openez"));
    fs.writeFileSync(
      path.join(clone, ".openez", "workspace.json"),
      JSON.stringify({
        workspaceId: victimWorkspace.id,
        rootPath: clone,
        name: "clone",
        updatedAt: new Date().toISOString(),
      }),
    );
    await autoIndexAndSync(clone);
    expect(
      (await createRegistryRepository().getWorkspace(victimWorkspace.id))?.lastIndexedAt,
    ).toBeFalsy();
  });

  it("still indexes a non-git directory that was registered explicitly", async () => {
    const cwd = makeDir("explicit");
    await createRegistryRepository().ensureWorkspace({ rootPath: cwd });
    await autoIndexAndSync(cwd);
    const [workspace] = await createRegistryRepository().listWorkspaces();
    expect(workspace.lastIndexedAt).toBeTruthy();
  });
});
