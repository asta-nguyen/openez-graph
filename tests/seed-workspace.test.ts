import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
  gitCommonDirOfRoot,
  seedWorkspaceDb,
} from "../packages/db/src/sqlite";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let tempRoot: string;
let mainRoot: string;
let worktreeRoot: string;

/** A main checkout with a `.git` directory and a linked worktree whose `.git` file points into it. */
function makeCheckouts(): void {
  const gitDir = path.join(mainRoot, ".git");
  fs.mkdirSync(path.join(gitDir, "worktrees", "wt"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(gitDir, "worktrees", "wt", "HEAD"), "ref: refs/heads/wt\n");
  fs.writeFileSync(path.join(gitDir, "worktrees", "wt", "commondir"), "../..\n");
  fs.mkdirSync(worktreeRoot, { recursive: true });
  fs.writeFileSync(
    path.join(worktreeRoot, ".git"),
    `gitdir: ${path.join(gitDir, "worktrees", "wt")}\n`,
  );
  // git links the worktree's git directory back to its .git file.
  fs.writeFileSync(
    path.join(gitDir, "worktrees", "wt", "gitdir"),
    `${path.join(worktreeRoot, ".git")}\n`,
  );
}

beforeEach(() => {
  tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-seed-")));
  mainRoot = path.join(tempRoot, "main");
  worktreeRoot = path.join(tempRoot, "wt");
  fs.mkdirSync(mainRoot);
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

describe("seeding an index from another checkout", () => {
  it("finds the shared git directory of a main checkout and its worktree", async () => {
    makeCheckouts();
    const shared = fs.realpathSync(path.join(mainRoot, ".git"));
    expect(await gitCommonDirOfRoot(mainRoot)).toBe(shared);
    expect(await gitCommonDirOfRoot(worktreeRoot)).toBe(shared);
    // A .git file naming another repository's worktree directory, without git's back-link to
    // it, is not a checkout of that repository: nothing would be copied into it.
    const forged = path.join(tempRoot, "forged");
    fs.mkdirSync(forged);
    fs.writeFileSync(
      path.join(forged, ".git"),
      `gitdir: ${path.join(mainRoot, ".git", "worktrees", "wt")}\n`,
    );
    expect(await gitCommonDirOfRoot(forged)).toBeNull();
    // A subdirectory is not the root of a checkout.
    fs.mkdirSync(path.join(mainRoot, "src"));
    expect(await gitCommonDirOfRoot(path.join(mainRoot, "src"))).toBeNull();
  });

  it("copies the index, points it at the new root and drops what belongs to the source", async () => {
    fs.writeFileSync(path.join(mainRoot, "a.ts"), "export function a() { return 1; }\n");
    const registry = createRegistryRepository();
    const main = await registry.ensureWorkspace({ rootPath: mainRoot });
    await indexWorkspace({ workspaceId: main.id });
    const source = createWorkspaceRepository(mainRoot);
    await source.executeRaw(
      "INSERT INTO memories (id, title, content, source) VALUES ('m1', 'note', 'text', 'agent')",
    );
    source.setMeta("graph_build_epoch", "7");
    closeAllWorkspaceDbs();

    fs.mkdirSync(worktreeRoot);
    expect(seedWorkspaceDb(mainRoot, worktreeRoot)).toBe(true);
    // Never over an existing index.
    expect(seedWorkspaceDb(mainRoot, worktreeRoot)).toBe(false);

    const copy = createWorkspaceRepository(worktreeRoot);
    const paths = await copy.queryRaw("SELECT absolute_path FROM documents");
    expect(paths.map((row) => row.absolute_path)).toEqual([path.join(worktreeRoot, "a.ts")]);
    expect(await copy.queryRaw("SELECT * FROM memories")).toHaveLength(0);
    expect(await copy.queryRaw("SELECT * FROM index_runs")).toHaveLength(0);
    expect(copy.getMeta("graph_build_epoch")).toBeNull();
    expect(
      fs.readdirSync(path.join(worktreeRoot, ".openez")).some((f) => f.includes(".seed")),
    ).toBe(false);
  });

  it("indexes a new worktree from the main checkout's index and matches a fresh index", async () => {
    makeCheckouts();
    fs.writeFileSync(path.join(mainRoot, "a.ts"), "export function a() { return b(); }\n");
    fs.writeFileSync(path.join(mainRoot, "b.ts"), "export function b() { return 1; }\n");
    fs.writeFileSync(path.join(mainRoot, "same.md"), "# same\n");
    const registry = createRegistryRepository();
    const main = await registry.ensureWorkspace({ rootPath: mainRoot });
    await indexWorkspace({ workspaceId: main.id });

    // The worktree has one file changed, one removed, one added and one the same.
    fs.writeFileSync(path.join(worktreeRoot, "a.ts"), "export function a2() { return 2; }\n");
    fs.writeFileSync(path.join(worktreeRoot, "c.ts"), "export function c() { return 3; }\n");
    fs.writeFileSync(path.join(worktreeRoot, "same.md"), "# same\n");
    const worktree = await registry.ensureWorkspace({ rootPath: worktreeRoot });
    await indexWorkspace({ workspaceId: worktree.id });

    // Seeded: the unchanged file kept the source's document row.
    const sameId = async (root: string) =>
      (
        await createWorkspaceRepository(root).queryRaw(
          "SELECT id FROM documents WHERE path = 'same.md'",
        )
      )[0]?.id;
    expect(await sameId(worktreeRoot)).toBe(await sameId(mainRoot));

    const documents = async (root: string) =>
      (
        await createWorkspaceRepository(root).queryRaw(
          "SELECT path, absolute_path, content_hash FROM documents ORDER BY path",
        )
      ).map((row) => [row.path, row.absolute_path, row.content_hash]);
    const seeded = await documents(worktreeRoot);
    expect(seeded.map((row) => row[0])).toEqual(["a.ts", "c.ts", "same.md"]);
    for (const row of seeded) expect(String(row[1]).startsWith(worktreeRoot)).toBe(true);

    // A full reindex never seeds; it must agree with the seeded result.
    await indexWorkspace({ workspaceId: worktree.id, mode: "full" });
    expect(await documents(worktreeRoot)).toEqual(seeded);
  });
});
