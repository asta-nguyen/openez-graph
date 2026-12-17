import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  createRegistryRepository,
  createWorkspaceRepository,
  closeAllWorkspaceDbs,
  closeRegistryDb,
} from "../packages/db/src/sqlite/index";
import { memoryList, memoryRecall, memoryWrite } from "../packages/core/src/memory";
import { codeQuery } from "../packages/core/src/retrieval";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";

let tempRoot: string;
let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openez-e2e-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempDir, "registry.sqlite");
  closeRegistryDb();
  closeAllWorkspaceDbs();

  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-e2e-ws-"));
  fs.mkdirSync(path.join(tempRoot, "src"), { recursive: true });
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.rmSync(tempDir, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

async function setupWorkspaceWithContent() {
  const registry = createRegistryRepository();
  const workspace = await registry.createWorkspace({
    id: "test-e2e",
    name: "test-e2e",
    rootPath: tempRoot,
  });

  fs.writeFileSync(
    path.join(tempRoot, "src", "auth.ts"),
    `export function authenticate(user: string, password: string): boolean {
  // Check credentials against the database
  return user === "admin" && password === "secret";
}

export function logout(token: string): void {
  // Invalidate the session token
  console.log("User logged out");
}
`,
  );

  fs.writeFileSync(
    path.join(tempRoot, "README.md"),
    `# Authentication Module

This module handles user authentication and session management.

## Login Flow

The login flow uses the authenticate function to verify credentials.
`,
  );

  const repo = createWorkspaceRepository(tempRoot);

  // Insert documents and chunks manually
  const authDocId = await repo.insertDocument({
    path: "src/auth.ts",
    absolutePath: path.join(tempRoot, "src/auth.ts"),
    kind: "code",
    language: "typescript",
    contentHash: "h1",
    sizeBytes: 200,
    mtimeMs: Date.now(),
  });

  await repo.insertChunks([
    {
      documentId: authDocId,
      chunkIndex: 0,
      heading: null,
      content:
        "export function authenticate(user: string, password: string): boolean { return user === 'admin'; }",
      tokenCount: 20,
      contentHash: "c1",
      metadata: JSON.stringify({ kind: "code", startLine: 1, endLine: 3 }),
    },
    {
      documentId: authDocId,
      chunkIndex: 1,
      heading: null,
      content: "export function logout(token: string): void { console.log('User logged out'); }",
      tokenCount: 15,
      contentHash: "c2",
      metadata: JSON.stringify({ kind: "code", startLine: 5, endLine: 8 }),
    },
  ]);

  const readmeDocId = await repo.insertDocument({
    path: "README.md",
    absolutePath: path.join(tempRoot, "README.md"),
    kind: "markdown",
    language: "markdown",
    contentHash: "h2",
    sizeBytes: 150,
    mtimeMs: Date.now(),
  });

  await repo.insertChunks([
    {
      documentId: readmeDocId,
      chunkIndex: 0,
      heading: "Authentication Module",
      content: "This module handles user authentication and session management.",
      tokenCount: 12,
      contentHash: "c3",
      metadata: JSON.stringify({ kind: "markdown", startLine: 1, endLine: 3 }),
    },
  ]);

  await registry.updateWorkspace("test-e2e", {
    status: "indexed",
    indexingStatus: "completed",
    documentCount: 2,
    chunkCount: 3,
  });

  return workspace;
}

describe("end-to-end search pipeline", () => {
  it("FTS5 finds chunks by keyword", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);

    const results = await repo.fullTextSearch("authenticate", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.content.includes("authenticate"))).toBe(true);
    // Scores should be meaningful (not all 0.1)
    expect(results[0]?.score).not.toBe(0.1);
  });

  it("FTS5 searches file paths and headings", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);

    expect((await repo.fullTextSearch("auth.ts", 10))[0]?.path).toBe("src/auth.ts");
    expect((await repo.fullTextSearch("Authentication Module", 10))[0]?.path).toBe("README.md");
  });

  it("FTS5 ranks relevant results higher", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);

    const results = await repo.fullTextSearch("authentication", 10);
    expect(results.length).toBeGreaterThan(0);
    // The README chunk about "authentication" should rank well
    const readmeResult = results.find((r) => r.path === "README.md");
    expect(readmeResult).toBeDefined();
  });

  it("FTS5 handles multi-word queries", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);

    const results = await repo.fullTextSearch("user login", 10);
    expect(results.length).toBeGreaterThan(0);
  });

  it("FTS5 ranks unique file paths before applying the limit", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);

    const results = await repo.fullTextSearch("function", 10);
    expect(new Set(results.map((result) => result.path)).size).toBe(results.length);
  });

  it("codeQuery returns ranked results with sources", async () => {
    await setupWorkspaceWithContent();

    const result = await codeQuery({
      workspaceId: "test-e2e",
      query: "authenticate user",
      limit: 5,
      skipGraphExpand: true,
    });

    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.answerContext).toContain("authenticate");
    // Sources should have path and score
    expect(result.sources[0]?.path).toBeTruthy();
    expect(result.sources[0]?.score).toBeGreaterThan(0);
  });

  it("codeQuery expands through the ensured graph path", async () => {
    const workspace = await setupWorkspaceWithContent();

    const result = await codeQuery({
      workspaceId: workspace.id,
      query: "authenticate user",
      limit: 5,
      ensureGraph: ensureGraphReady,
    });

    expect(result.sources.length).toBeGreaterThan(0);
    expect(await createWorkspaceRepository(tempRoot).getNodeCount()).toBeGreaterThan(0);
  });

  it("codeQuery returns empty for no matches", async () => {
    await setupWorkspaceWithContent();

    const result = await codeQuery({
      workspaceId: "test-e2e",
      query: "zzznomatchxyz",
      limit: 5,
      skipGraphExpand: true,
    });

    expect(result.sources).toHaveLength(0);
    expect(result.answerContext).toBe("");
  });

  it("honors the caller's result limit", async () => {
    await setupWorkspaceWithContent();
    const repo = createWorkspaceRepository(tempRoot);
    const authDocument = await repo.getDocumentByPath("src/auth.ts");
    await repo.insertChunks([
      {
        documentId: authDocument!.id,
        chunkIndex: 2,
        heading: null,
        content: "Authentication policy for privileged users.",
        tokenCount: 7,
        contentHash: "c4",
        metadata: JSON.stringify({ kind: "code", startLine: 10, endLine: 10 }),
      },
    ]);
    const result = await codeQuery({
      workspaceId: "test-e2e",
      query: "authentication",
      limit: 1,
      skipGraphExpand: true,
    });

    expect(result.sources).toHaveLength(1);
  });

  it("recalls only the active version of a written memory", async () => {
    await setupWorkspaceWithContent();

    const original = await memoryWrite({
      workspaceId: "test-e2e",
      title: "Storage decision",
      content: "Use SQLite for local storage",
      tags: ["decision", "storage"],
    });
    await memoryWrite({
      workspaceId: "test-e2e",
      title: "Storage decision v2",
      content: "Use SQLite WAL for local storage",
      tags: ["decision", "storage"],
      supersedesId: original.id,
    });

    const result = await memoryRecall({ workspaceId: "test-e2e", query: "SQLite storage" });
    expect(result.memories).toHaveLength(1);
    expect(result.memories[0].title).toBe("Storage decision v2");
    expect(result.memories[0].tags).toEqual(["decision", "storage"]);
  });

  it("rejects a memory version with an unknown predecessor", async () => {
    await setupWorkspaceWithContent();

    await expect(
      memoryWrite({
        workspaceId: "test-e2e",
        title: "Broken version",
        content: "This should not be stored",
        supersedesId: "missing-memory",
      }),
    ).rejects.toThrow("Memory 'missing-memory' not found");
  });

  it("rejects notes over the size limits", async () => {
    await setupWorkspaceWithContent();

    await expect(
      memoryWrite({ workspaceId: "test-e2e", title: "t".repeat(201), content: "ok" }),
    ).rejects.toThrow("title must be at most 200 characters");
    await expect(
      memoryWrite({ workspaceId: "test-e2e", title: "ok", content: "c".repeat(4001) }),
    ).rejects.toThrow("content must be at most 4000 characters");
    await expect(
      memoryWrite({
        workspaceId: "test-e2e",
        title: "ok",
        content: "ok",
        tags: Array.from({ length: 21 }, (_, index) => `tag${index}`),
      }),
    ).rejects.toThrow("at most 20 tags");
    await expect(
      memoryWrite({ workspaceId: "test-e2e", title: "ok", content: "ok", tags: ["x".repeat(51)] }),
    ).rejects.toThrow("each tag must be at most 50 characters");

    await expect(
      memoryWrite({ workspaceId: "test-e2e", title: "ok", content: "ok", tags: ["a,b"] }),
    ).rejects.toThrow("tags must not contain commas");

    const atLimit = await memoryWrite({
      workspaceId: "test-e2e",
      title: "t".repeat(200),
      content: "c".repeat(4000),
    });
    expect(atLimit.id).toBeTruthy();
  });

  it("stores the trimmed note it validated", async () => {
    await setupWorkspaceWithContent();

    const written = await memoryWrite({
      workspaceId: "test-e2e",
      title: `  ${"t".repeat(200)}  `,
      content: `\n${"c".repeat(4000)}\n`,
      tags: [" padded ", "  "],
    });
    expect(written.title).toBe("t".repeat(200));

    const result = await memoryList({ workspaceId: "test-e2e" });
    const stored = result.memories.find((memory) => memory.id === written.id)!;
    expect(stored.title).toBe("t".repeat(200));
    expect(stored.content).toBe("c".repeat(4000));
    expect(stored.tags).toEqual(["padded"]);
  });
});
