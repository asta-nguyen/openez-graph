import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  closeRegistryDb,
  createRegistryRepository,
  removeWorkspace,
} from "../packages/db/src/sqlite/index";

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-remove-test-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  closeRegistryDb();
});

afterEach(() => {
  closeRegistryDb();
  fs.rmSync(tempDir, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

async function seedWorkspace(id: string, rootPath: string) {
  fs.mkdirSync(path.join(rootPath, ".openez"), { recursive: true });
  fs.writeFileSync(path.join(rootPath, ".openez", "workspace.json"), "{}\n");
  fs.writeFileSync(path.join(rootPath, ".openez", "index.sqlite"), "stub");
  return createRegistryRepository().createWorkspace({ id, name: id, rootPath });
}

describe("removeWorkspace", () => {
  it("removes by id: registry row and .openez dir", async () => {
    const root = path.join(tempDir, "proj-a");
    await seedWorkspace("ws-a", root);

    const report = await removeWorkspace({ id: "ws-a" });

    expect(report).toMatchObject({
      workspaceId: "ws-a",
      unregistered: true,
      dataDirRemoved: true,
    });
    expect(report?.warnings).toEqual([]);
    expect(await createRegistryRepository().listWorkspaces()).toHaveLength(0);
    expect(fs.existsSync(path.join(root, ".openez"))).toBe(false);
  });

  it("removes by rootPath", async () => {
    const root = path.join(tempDir, "proj-b");
    await seedWorkspace("ws-b", root);

    const report = await removeWorkspace({ rootPath: root });

    expect(report?.workspaceId).toBe("ws-b");
    expect(fs.existsSync(path.join(root, ".openez"))).toBe(false);
    expect(await createRegistryRepository().listWorkspaces()).toHaveLength(0);
  });

  it("unregisters with a warning when the project dir is already gone", async () => {
    const root = path.join(tempDir, "proj-gone");
    await seedWorkspace("ws-gone", root);
    fs.rmSync(root, { recursive: true, force: true });

    const report = await removeWorkspace({ id: "ws-gone" });

    expect(report?.unregistered).toBe(true);
    expect(report?.dataDirRemoved).toBe(false);
    expect(report?.warnings.length).toBeGreaterThan(0);
    expect(await createRegistryRepository().listWorkspaces()).toHaveLength(0);
  });

  it("warns for a live index lease but not an expired one", async () => {
    await seedWorkspace("ws-live", path.join(tempDir, "proj-live"));
    await seedWorkspace("ws-expired", path.join(tempDir, "proj-expired"));
    const repo = createRegistryRepository();
    expect(
      await repo.tryClaimIndexing(
        "ws-live",
        "owner-live",
        new Date(Date.now() + 60_000).toISOString(),
      ),
    ).toBe(true);
    expect(
      await repo.tryClaimIndexing(
        "ws-expired",
        "owner-expired",
        new Date(Date.now() - 60_000).toISOString(),
      ),
    ).toBe(true);

    const liveReport = await removeWorkspace({ id: "ws-live" });
    const expiredReport = await removeWorkspace({ id: "ws-expired" });

    expect(liveReport?.warnings.some((warning) => warning.includes("appears to be indexing"))).toBe(
      true,
    );
    expect(
      expiredReport?.warnings.some((warning) => warning.includes("appears to be indexing")),
    ).toBe(false);
  });

  it("returns null for an unknown workspace", async () => {
    expect(await removeWorkspace({ id: "nope" })).toBeNull();
  });
});

describe("removeWorkspace for a workspace at the home folder", () => {
  it("deletes only that workspace's files and keeps OpenEZ's shared folder", async () => {
    // A workspace at the home folder keeps its index in ~/.openez, next to the registry, the
    // master key and the agent hooks. Removing it used to delete that whole folder.
    const home = path.join(tempDir, "home");
    const shared = path.join(home, ".openez");
    fs.mkdirSync(path.join(shared, "hooks"), { recursive: true });
    closeRegistryDb();
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(shared, "registry.sqlite");
    fs.writeFileSync(path.join(shared, "master.key"), "key");
    fs.writeFileSync(path.join(shared, "hooks", "openez-search-hook.mjs"), "// hook");
    for (const name of ["index.sqlite-wal", "index.sqlite-shm", "index.sqlite.4242.tmp"]) {
      fs.writeFileSync(path.join(shared, name), "stub");
    }
    await seedWorkspace("home", home);
    const project = path.join(home, "projects", "app");
    await seedWorkspace("app", project);

    const report = await removeWorkspace({ id: "home" });

    expect(report).toMatchObject({
      workspaceId: "home",
      unregistered: true,
      dataDirRemoved: true,
      sharedDataDirKept: true,
    });
    expect(report?.warnings).toEqual([]);
    expect(fs.readdirSync(shared).sort()).toEqual(
      ["hooks", "master.key", "registry.sqlite"]
        .concat(fs.readdirSync(shared).filter((name) => name.startsWith("registry.sqlite-")))
        .sort(),
    );
    expect(fs.readFileSync(path.join(shared, "master.key"), "utf8")).toBe("key");
    expect(fs.existsSync(path.join(shared, "hooks", "openez-search-hook.mjs"))).toBe(true);
    // The other registered workspace, and its own index, are untouched.
    const remaining = await createRegistryRepository().listWorkspaces();
    expect(remaining.map((workspace) => workspace.id)).toEqual(["app"]);
    expect(fs.existsSync(path.join(project, ".openez", "index.sqlite"))).toBe(true);
  });

  it("still deletes a project's whole .openez folder", async () => {
    const root = path.join(tempDir, "proj-shared-check");
    await seedWorkspace("ws-plain", root);
    fs.writeFileSync(path.join(root, ".openez", "extra.txt"), "x");

    const report = await removeWorkspace({ id: "ws-plain" });

    expect(report?.sharedDataDirKept).toBe(false);
    expect(fs.existsSync(path.join(root, ".openez"))).toBe(false);
  });
});
