import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { terminalLine } from "../apps/cli/src/memory-command";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";

const CLI = path.resolve(import.meta.dir, "../apps/cli/src/cli.ts");

describe("CLI memory list and rm", () => {
  let tempRoot: string;
  let workspaceRoot: string;
  let workspaceId: string;
  let firstId: string;
  let replacedId: string;
  let currentId: string;
  const originalRegistryDbPath = process.env.AI_MEMORY_REGISTRY_DB_PATH;

  beforeEach(async () => {
    closeRegistryDb();
    closeAllWorkspaceDbs();
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-cli-memory-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
    workspaceRoot = path.join(tempRoot, "workspace");
    fs.mkdirSync(path.join(workspaceRoot, "src"), { recursive: true });
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    workspaceId = workspace.id;
    const repo = createWorkspaceRepository(workspaceRoot);
    firstId = await repo.insertMemory({
      title: "Use SQLite",
      content: "Local-first storage.\nNo server.",
      tags: "decision,storage",
      source: "agent",
    });
    replacedId = await repo.insertMemory({
      title: "Cache v1",
      content: "LRU",
      source: "agent",
    });
    currentId = await repo.insertMemory({
      title: "Cache v2 \u001b[31mred\u001b[0m",
      content: "LRU with TTL",
      source: "agent",
      supersedesId: replacedId,
    });
    closeAllWorkspaceDbs();
    closeRegistryDb();
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    if (originalRegistryDbPath === undefined) delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    else process.env.AI_MEMORY_REGISTRY_DB_PATH = originalRegistryDbPath;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const run = (cwd: string, ...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: process.env });

  test("list shows the active notes of the current project", () => {
    const result = run(workspaceRoot, "memory", "list");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("2 memory notes in");
    expect(result.stdout).toContain(firstId);
    expect(result.stdout).toContain("Use SQLite [decision, storage]");
    expect(result.stdout).toContain("Local-first storage. No server.");
    expect(result.stdout).toContain(currentId);
    // Escape sequences stored in a note never reach the terminal.
    expect(result.stdout).not.toContain("\u001b");
    // A version replaced by a newer one is not listed.
    expect(result.stdout).not.toContain(replacedId);
  });

  test("list --json and --path / --workspace select the workspace", () => {
    const byPath = run(tempRoot, "memory", "list", "--path", workspaceRoot, "--json");
    expect(byPath.status).toBe(0);
    const parsed = JSON.parse(byPath.stdout);
    expect(parsed.workspaceId).toBe(workspaceId);
    expect(parsed.total).toBe(2);
    expect(parsed.memories.map((note: { id: string }) => note.id).sort()).toEqual(
      [firstId, currentId].sort(),
    );
    expect(parsed.memories.find((note: { id: string }) => note.id === firstId).tags).toEqual([
      "decision",
      "storage",
    ]);

    const byId = run(tempRoot, "memory", "list", "--workspace", workspaceId, "--limit", "1");
    expect(byId.status).toBe(0);
    expect(byId.stdout).toContain("1 of 2 memory notes");

    const outside = run(tempRoot, "memory", "list");
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain("is not in an OpenEZ workspace");
  });

  test("rm deletes a note with the versions it replaced and reports it", () => {
    const removed = run(workspaceRoot, "memory", "rm", currentId);
    expect(removed.status).toBe(0);
    expect(removed.stdout).toContain(`Removed memory note ${currentId}: Cache v2`);
    expect(removed.stdout).toContain(`1 earlier version it replaced: ${replacedId}`);

    const listed = JSON.parse(run(workspaceRoot, "memory", "list", "--json").stdout);
    expect(listed.memories.map((note: { id: string }) => note.id)).toEqual([firstId]);

    const again = run(workspaceRoot, "memory", "rm", currentId);
    expect(again.status).toBe(1);
    expect(again.stderr).toContain(`no memory note '${currentId}'`);

    const byWorkspace = run(
      tempRoot,
      "memory",
      "rm",
      firstId,
      "--workspace",
      workspaceId,
      "--json",
    );
    expect(byWorkspace.status).toBe(0);
    expect(JSON.parse(byWorkspace.stdout).deleted[0].title).toBe("Use SQLite");
    expect(run(workspaceRoot, "memory", "list").stdout).toContain("No memory notes");
  });

  test("a cloned .openez/workspace.json cannot select another project's notes", () => {
    // A repository that ships a workspace.json naming another registered workspace's ID.
    const clone = path.join(tempRoot, "clone");
    fs.mkdirSync(path.join(clone, ".openez"), { recursive: true });
    fs.writeFileSync(
      path.join(clone, ".openez", "workspace.json"),
      JSON.stringify({
        workspaceId,
        rootPath: clone,
        name: "clone",
        updatedAt: new Date().toISOString(),
      }),
    );

    const listed = run(clone, "memory", "list");
    expect(listed.status).toBe(1);
    expect(listed.stderr).toContain("is not in an OpenEZ workspace");
    expect(listed.stdout).not.toContain(firstId);

    const removed = run(clone, "memory", "rm", firstId);
    expect(removed.status).toBe(1);
    const stillThere = JSON.parse(run(workspaceRoot, "memory", "list", "--json").stdout);
    expect(stillThere.memories.map((note: { id: string }) => note.id)).toContain(firstId);
  });

  test("terminalLine flattens control characters and cuts long text", () => {
    expect(terminalLine("a\n\tb\u001b[2Jc", 20)).toBe("a b [2Jc");
    expect(terminalLine("x".repeat(30), 10)).toBe(`${"x".repeat(9)}…`);
  });

  test("terminalLine drops bidi controls and zero-width characters", () => {
    expect(terminalLine("safe\u202egnp.exe", 40)).toBe("safegnp.exe");
    expect(terminalLine("\u2066a\u2069\u200bb\u200fc\u2060d\ufeff", 40)).toBe("abcd");
  });
});
