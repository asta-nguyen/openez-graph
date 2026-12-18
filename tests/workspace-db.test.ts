import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite/index";
import {
  composeFtsSearchText,
  FTS_SCHEMA_VERSION,
  FTS_VERSION_KEY,
} from "../packages/db/src/sqlite/fts-repository";
import { getFullWorkspaceDdl } from "../packages/db/src/sqlite/workspace-db";
import { indexedSearchTerms, termsOf } from "./helpers/fts";

let tempRoot: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-ws-"));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
  closeRegistryDb();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

describe("createWorkspaceRepository", () => {
  it("indexes memories.supersedes_id on new and existing databases", async () => {
    const indexRows = (repo: ReturnType<typeof createWorkspaceRepository>) =>
      repo.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_memories_supersedes_id'",
      );
    const repo = createWorkspaceRepository(tempRoot);
    expect(await indexRows(repo)).toHaveLength(1);

    await repo.queryRaw("DROP INDEX idx_memories_supersedes_id");
    closeAllWorkspaceDbs();
    expect(await indexRows(createWorkspaceRepository(tempRoot))).toHaveLength(1);
  });

  it("drops the redundant idx_graph_edges_from index on new and existing databases", async () => {
    const legacyRows = (repo: ReturnType<typeof createWorkspaceRepository>) =>
      repo.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_graph_edges_from'",
      );
    const repo = createWorkspaceRepository(tempRoot);
    expect(await legacyRows(repo)).toHaveLength(0);

    await repo.queryRaw("CREATE INDEX idx_graph_edges_from ON graph_edges(from_node_id)");
    closeAllWorkspaceDbs();
    expect(await legacyRows(createWorkspaceRepository(tempRoot))).toHaveLength(0);
  });

  it("restores dropped graph indexes when a large graph replace fails", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const graphIndexes = [
      "idx_graph_edges_to",
      "idx_graph_edges_type",
      "idx_graph_nodes_label",
      "idx_graph_nodes_type",
    ];
    const indexNames = async () =>
      (
        await repo.queryRaw(
          `SELECT name FROM sqlite_master WHERE type = 'index'
             AND name IN ('idx_graph_nodes_type', 'idx_graph_nodes_label',
                          'idx_graph_edges_to', 'idx_graph_edges_type')
           ORDER BY name`,
        )
      ).map((row) => String(row.name));
    const largeNodes = Array.from({ length: 2000 }, (_, i) => ({
      id: `n${i}`,
      type: "symbol",
      label: `sym${i}`,
      metadata: "{}",
    }));
    expect(await indexNames()).toEqual(graphIndexes);

    expect(() =>
      repo.replaceGraphArtifacts({
        buildEpoch: 1,
        nodes: largeNodes,
        edges: [{ id: "e1", fromNodeId: "n0", toNodeId: "missing", type: "calls" }],
      }),
    ).toThrow("1 edges to missing nodes");
    expect(await indexNames()).toEqual(graphIndexes);
    expect(await repo.getNodeCount()).toBe(0);

    expect(repo.replaceGraphArtifacts({ buildEpoch: 2, nodes: largeNodes, edges: [] })).toBe(true);
    expect(await indexNames()).toEqual(graphIndexes);
    expect(await repo.getNodeCount()).toBe(2000);
  });

  it("inserts and retrieves documents", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const docId = await repo.insertDocument({
      path: "src/index.ts",
      absolutePath: path.join(tempRoot, "src/index.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "abc123",
      sizeBytes: 100,
      mtimeMs: Date.now(),
    });

    expect(docId).toBeTruthy();

    const doc = await repo.getDocument(docId);
    expect(doc?.path).toBe("src/index.ts");
    expect(doc?.kind).toBe("code");
    expect(doc?.language).toBe("typescript");

    const byPath = await repo.getDocumentByPath("src/index.ts");
    expect(byPath?.id).toBe(docId);
  });

  it("inserts and retrieves chunks for a document", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const docId = await repo.insertDocument({
      path: "README.md",
      absolutePath: path.join(tempRoot, "README.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "hash1",
      sizeBytes: 200,
      mtimeMs: Date.now(),
    });

    const [chunkId] = await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        heading: "Intro",
        content: "Hello world",
        tokenCount: 5,
        contentHash: "chunkhash",
        metadata: JSON.stringify({ kind: "markdown" }),
      },
    ]);

    expect(chunkId).toBeTruthy();

    const chunks = await repo.getChunksByDocument(docId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.content).toBe("Hello world");
    expect(chunks[0]?.heading).toBe("Intro");
  });

  it("upserts graph nodes and finds them", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const nodeId = await repo.upsertGraphNode({
      type: "function",
      label: "myFunc",
      refId: "chunk-1",
      metadata: JSON.stringify({ file: "src/index.ts" }),
    });

    expect(nodeId).toBeTruthy();

    const found = await repo.findGraphNode("function", "myFunc");
    expect(found?.id).toBe(nodeId);
    expect(found?.refId).toBe("chunk-1");

    // Upsert again with same type+label should return same id
    const nodeId2 = await repo.upsertGraphNode({
      type: "function",
      label: "myFunc",
      refId: "chunk-2",
    });
    expect(nodeId2).toBe(nodeId);

    const updated = await repo.findGraphNode("function", "myFunc");
    expect(updated?.refId).toBe("chunk-2");

    await repo.upsertGraphNode({ type: "function", label: "myFunc" });
    expect((await repo.findGraphNode("function", "myFunc"))?.refId).toBe("chunk-2");
  });

  it("atomically rejects graph snapshots from an older fencing epoch", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    expect(
      repo.replaceGraphArtifacts({
        buildEpoch: 2,
        nodes: [{ id: "new-node", type: "file", label: "new.ts", metadata: "{}" }],
        edges: [],
      }),
    ).toBe(true);
    expect(
      repo.replaceGraphArtifacts({
        buildEpoch: 1,
        nodes: [{ id: "stale-node", type: "file", label: "stale.ts", metadata: "{}" }],
        edges: [],
      }),
    ).toBe(false);

    expect(await repo.findGraphNode("file", "new.ts")).not.toBeNull();
    expect(await repo.findGraphNode("file", "stale.ts")).toBeNull();
  });

  it("rejects a graph snapshot with an edge to a missing node and keeps the old graph", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    repo.replaceGraphArtifacts({
      buildEpoch: 1,
      nodes: [
        { id: "a", type: "file", label: "a.ts", metadata: "{}" },
        { id: "b", type: "file", label: "b.ts", metadata: "{}" },
      ],
      edges: [{ id: "e1", fromNodeId: "a", toNodeId: "b", type: "imports" }],
    });

    expect(() =>
      repo.replaceGraphArtifacts({
        buildEpoch: 2,
        nodes: [{ id: "c", type: "file", label: "c.ts", metadata: "{}" }],
        edges: [{ id: "e2", fromNodeId: "c", toNodeId: "missing", type: "imports" }],
      }),
    ).toThrow("1 edges to missing nodes");

    expect(await repo.findGraphNode("file", "a.ts")).not.toBeNull();
    expect(await repo.findGraphNode("file", "c.ts")).toBeNull();
    // Foreign keys are back on for the rest of the connection.
    const [pragma] = (await repo.queryRaw("PRAGMA foreign_keys")) as Array<{
      foreign_keys: number;
    }>;
    expect(pragma?.foreign_keys).toBe(1);
  });

  it("rejects graph snapshots when the stored fencing epoch is invalid", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    await repo.queryRaw(
      "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('graph_build_epoch', 'not-a-number')",
    );

    expect(() =>
      repo.replaceGraphArtifacts({
        buildEpoch: 1,
        nodes: [],
        edges: [],
      }),
    ).toThrow("Invalid stored graph build epoch");
  });

  it("keeps same-named symbols from different chunks separate", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const first = await repo.upsertGraphNode({ type: "symbol", label: "main", refId: "chunk-1" });
    const second = await repo.upsertGraphNode({ type: "symbol", label: "main", refId: "chunk-2" });

    expect(second).not.toBe(first);
    expect(await repo.getNodeCount()).toBe(2);
  });

  it("inserts edges and traverses neighbors", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const nodeA = await repo.upsertGraphNode({ type: "function", label: "funcA" });
    const nodeB = await repo.upsertGraphNode({ type: "function", label: "funcB" });
    const nodeC = await repo.upsertGraphNode({ type: "function", label: "funcC" });

    await repo.insertEdge({ fromNodeId: nodeA, toNodeId: nodeB, type: "calls" });
    await repo.insertEdge({ fromNodeId: nodeB, toNodeId: nodeC, type: "calls" });

    const neighbors = await repo.graphNeighbors("funcA", 1);
    expect(neighbors.nodes.map((node) => node.label)).toEqual(
      expect.arrayContaining(["funcA", "funcB"]),
    );
    expect(neighbors.nodes.map((node) => node.label)).not.toContain("funcC");
    expect((await repo.graphNeighbors(nodeA, 0)).nodes.map((node) => node.label)).toEqual([
      "funcA",
    ]);
  });

  it("deduplicates legacy edges before installing the unique index", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const nodeA = await repo.upsertGraphNode({ type: "function", label: "legacyA" });
    const nodeB = await repo.upsertGraphNode({ type: "function", label: "legacyB" });

    await repo.executeRaw("DROP INDEX idx_graph_edges_from_to_type");
    const insertSql =
      "INSERT INTO graph_edges (id, from_node_id, to_node_id, type, weight, metadata) VALUES (?, ?, ?, 'calls', 1, '{}')";
    await repo.executeRaw(insertSql, ["legacy-edge-1", nodeA, nodeB]);
    await repo.executeRaw(insertSql, ["legacy-edge-2", nodeA, nodeB]);
    expect(await repo.getEdgeCount()).toBe(2);

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    expect(await reopened.getEdgeCount()).toBe(1);
    expect(
      await reopened.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_graph_edges_from_to_type'",
      ),
    ).toEqual([{ name: "idx_graph_edges_from_to_type" }]);
  });

  it("fullTextSearch finds chunks by content", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const docId = await repo.insertDocument({
      path: "docs.md",
      absolutePath: path.join(tempRoot, "docs.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "h1",
      sizeBytes: 50,
      mtimeMs: Date.now(),
    });

    await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        content: "The authentication module handles login",
        tokenCount: 8,
        contentHash: "ch1",
        metadata: "{}",
      },
    ]);

    const results = await repo.fullTextSearch("authentication", 10);
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.content).toContain("authentication");
  });

  it("normalizes natural-language code verbs", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "writer.ts",
      absolutePath: path.join(tempRoot, "writer.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "writer",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        content: "function writeData() {}",
        tokenCount: 5,
        contentHash: "writer-chunk",
        metadata: "{}",
      },
    ]);

    expect(await repo.fullTextSearch("written?", 5)).toHaveLength(1);
  });

  it("does not defer a full FTS rebuild to the first query on a template index", () => {
    fs.mkdirSync(path.join(tempRoot, ".openez"));
    const db = new Database(path.join(tempRoot, ".openez", "index.sqlite"));
    db.exec(getFullWorkspaceDdl());
    db.close();
    expect(createWorkspaceRepository(tempRoot).getMeta(FTS_VERSION_KEY)).toBe(FTS_SCHEMA_VERSION);
  });

  it("backfills FTS rows when opening an existing database", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "legacy.md",
      absolutePath: path.join(tempRoot, "legacy.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "legacy",
      sizeBytes: 10,
      mtimeMs: 1,
    });

    await repo.executeRaw("DROP TRIGGER chunks_search_insert");
    await repo.executeRaw("DROP TRIGGER chunks_search_delete");
    await repo.executeRaw("DROP TRIGGER chunks_search_update");
    await repo.executeRaw("DROP TABLE chunks_search");
    repo.setMeta(FTS_VERSION_KEY, "2");
    await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        content: "legacy searchable content",
        tokenCount: 3,
        contentHash: "chunk",
        metadata: "{}",
      },
    ]);

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    expect(reopened.getMeta(FTS_VERSION_KEY)).toBe(FTS_SCHEMA_VERSION);
    expect(await reopened.fullTextSearch("searchable", 5)).toHaveLength(1);
  });

  it("repairs FTS rows when counts match but chunk keys are stale", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const documents = await Promise.all(
      ["old-a.ts", "old-b.ts", "new-c.ts"].map((documentPath) =>
        repo.insertDocument({
          path: documentPath,
          absolutePath: path.join(tempRoot, documentPath),
          kind: "code",
          language: "typescript",
          contentHash: documentPath,
          sizeBytes: 10,
          mtimeMs: 1,
        }),
      ),
    );
    const [oldChunkId] = await repo.insertChunks([
      {
        documentId: documents[0],
        chunkIndex: 0,
        content: "old alpha content",
        tokenCount: 3,
        contentHash: "old-a-chunk",
        metadata: "{}",
      },
      {
        documentId: documents[1],
        chunkIndex: 0,
        content: "old bravo content",
        tokenCount: 3,
        contentHash: "old-b-chunk",
        metadata: "{}",
      },
    ]);

    // Simulate an interrupted write while FTS triggers are disabled: one old
    // chunk is replaced, so both tables still have the same row count.
    repo.dropFtsTriggers();
    await repo.executeRaw("DELETE FROM chunks WHERE id = ?", [oldChunkId]);
    const [newChunkId] = await repo.insertChunks([
      {
        documentId: documents[2],
        chunkIndex: 0,
        content: "new charlie content",
        tokenCount: 3,
        contentHash: "new-c-chunk",
        metadata: "{}",
      },
    ]);

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    const ftsChunks = await reopened.queryRaw(
      "SELECT c.id AS chunk_id FROM chunks_search f LEFT JOIN chunks c ON c.fts_key = f.rowid",
    );
    expect(ftsChunks.map((row) => row.chunk_id)).toEqual(expect.arrayContaining([newChunkId]));
    expect(ftsChunks.map((row) => row.chunk_id)).not.toContain(oldChunkId);
    expect(ftsChunks.map((row) => row.chunk_id)).not.toContain(null);
  });

  it("repairs one missing FTS row among 6,000 chunks in under five seconds", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "large-repair.md",
      absolutePath: path.join(tempRoot, "large-repair.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "large-repair",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    await repo.insertChunks(
      Array.from({ length: 6_000 }, (_, chunkIndex) => ({
        documentId: docId,
        chunkIndex,
        content: `repair chunk ${chunkIndex}`,
        tokenCount: 3,
        contentHash: `repair:${chunkIndex}`,
        metadata: "{}",
      })),
    );
    await repo.executeRaw(
      "DELETE FROM chunks_search WHERE rowid = (SELECT min(rowid) FROM chunks_search)",
    );

    closeAllWorkspaceDbs();
    const startedAt = performance.now();
    const reopened = createWorkspaceRepository(tempRoot);
    const elapsedMs = performance.now() - startedAt;
    const rows = await reopened.queryRaw(
      "SELECT count(*) AS rows, count(DISTINCT rowid) AS ids FROM chunks_search",
    );

    expect(Number(rows[0]?.rows)).toBe(6_000);
    expect(Number(rows[0]?.ids)).toBe(6_000);
    expect(elapsedMs).toBeLessThan(1_000);
  }, 60_000);

  it("marks FTS dirty while its triggers are down and clean once they are restored", async () => {
    const ftsState = async (repo: ReturnType<typeof createWorkspaceRepository>) =>
      (await repo.queryRaw("SELECT value FROM index_meta WHERE key = 'fts_state'"))[0]?.value;
    const repo = createWorkspaceRepository(tempRoot);
    expect(await ftsState(repo)).toBe("clean");

    repo.dropFtsTriggers();
    expect(await ftsState(repo)).toBe("dirty");
    repo.restoreFtsTriggersOnly();
    expect(await ftsState(repo)).toBe("clean");

    // Triggers left down (an interrupted write): the next open checks, repairs and marks clean.
    repo.dropFtsTriggers();
    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    expect(await ftsState(reopened)).toBe("clean");
    const triggers = await reopened.queryRaw(
      "SELECT count(*) AS c FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'chunks'",
    );
    expect(Number(triggers[0]?.c)).toBe(3);
  });

  it("converges orphan and missing FTS rows without writing on the next open", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "duplicate-repair.md",
      absolutePath: path.join(tempRoot, "duplicate-repair.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "duplicate-repair",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    const chunkIds = await repo.insertChunks(
      Array.from({ length: 500 }, (_, chunkIndex) => ({
        documentId: docId,
        chunkIndex,
        content: `duplicate repair chunk ${chunkIndex}`,
        tokenCount: 4,
        contentHash: `duplicate-repair:${chunkIndex}`,
        metadata: "{}",
      })),
    );
    // A row for a key no chunk has, and a chunk without its row.
    await repo.executeRaw(
      "INSERT INTO chunks_search (rowid, path, heading, language, search_text) VALUES (999999, 'gone.md', '', '', 'orphan row')",
    );
    await repo.executeRaw(
      "DELETE FROM chunks_search WHERE rowid = (SELECT fts_key FROM chunks WHERE id = ?)",
      [chunkIds[1]],
    );
    // A write that can leave FTS like this drops the triggers first, which marks it dirty.
    repo.dropFtsTriggers();

    closeAllWorkspaceDbs();
    const firstOpen = createWorkspaceRepository(tempRoot);
    const firstRows = await firstOpen.queryRaw(
      `SELECT count(*) AS rows, sum(rowid NOT IN (SELECT fts_key FROM chunks)) AS orphans,
        max(rowid) AS max_rowid FROM chunks_search`,
    );
    expect(Number(firstRows[0]?.rows)).toBe(500);
    expect(Number(firstRows[0]?.orphans)).toBe(0);

    const firstMaxRowId = Number(firstRows[0]?.max_rowid);
    closeAllWorkspaceDbs();
    const startedAt = performance.now();
    const secondOpen = createWorkspaceRepository(tempRoot);
    const elapsedMs = performance.now() - startedAt;
    const secondRows = await secondOpen.queryRaw(
      "SELECT max(rowid) AS max_rowid FROM chunks_search",
    );

    expect(Number(secondRows[0]?.max_rowid)).toBe(firstMaxRowId);
    expect(elapsedMs).toBeLessThan(500);
  }, 60_000);

  it("removes the FTS rows of chunks deleted with the triggers down while backfilling missing chunks", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "null-repair.md",
      absolutePath: path.join(tempRoot, "null-repair.md"),
      kind: "markdown",
      language: "markdown",
      contentHash: "null-repair",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    const chunkIds = await repo.insertChunks(
      Array.from({ length: 3 }, (_, chunkIndex) => ({
        documentId: docId,
        chunkIndex,
        content: `null repair chunk ${chunkIndex}`,
        tokenCount: 4,
        contentHash: `null-repair:${chunkIndex}`,
        metadata: "{}",
      })),
    );
    await repo.executeRaw(
      "DELETE FROM chunks_search WHERE rowid = (SELECT fts_key FROM chunks WHERE id = ?)",
      [chunkIds[0]],
    );
    repo.dropFtsTriggers();
    await repo.executeRaw("DELETE FROM chunks WHERE id = ?", [chunkIds[1]]);

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    const rows = await reopened.queryRaw(
      `SELECT count(*) AS rows, sum(rowid NOT IN (SELECT fts_key FROM chunks)) AS orphans
       FROM chunks_search`,
    );

    expect(Number(rows[0]?.rows)).toBe(2);
    expect(Number(rows[0]?.orphans)).toBe(0);
    const ftsRows = await reopened.queryRaw(
      "SELECT c.id AS chunk_id FROM chunks_search f JOIN chunks c ON c.fts_key = f.rowid",
    );
    expect(ftsRows.map((row) => String(row.chunk_id)).sort()).toEqual(
      [chunkIds[0], chunkIds[2]].sort(),
    );
  });

  it("moves an index from before the contentless FTS table to fts_key, keeping chunks and embeddings", async () => {
    // A current index with only chunks and chunks_fts put back the way they were.
    createWorkspaceRepository(tempRoot);
    closeAllWorkspaceDbs();
    const legacy = new Database(path.join(tempRoot, ".openez", "index.sqlite"));
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TRIGGER chunks_search_insert;
      DROP TRIGGER chunks_search_delete;
      DROP TRIGGER chunks_search_update;
      DROP TABLE chunks_search;
      DROP TABLE chunks;
      CREATE TABLE chunks (id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL, heading TEXT, content TEXT NOT NULL, token_count INTEGER NOT NULL,
        content_hash TEXT NOT NULL, metadata TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
      CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, path, heading, language, search_text, tokenize = 'unicode61');
      INSERT INTO documents (id, path, absolute_path, kind, language, content_hash, size_bytes, mtime_ms)
        VALUES ('d1', 'a.ts', '/x/a.ts', 'code', 'typescript', 'h', 1, 1);
      INSERT INTO chunks (id, document_id, chunk_index, content, token_count, content_hash)
        VALUES ('c1', 'd1', 0, 'legacy alpha needle', 3, 'h1'), ('c2', 'd1', 1, 'legacy bravo needle', 3, 'h2');
      INSERT INTO embeddings (id, chunk_id, provider, model, dimensions, embedding)
        VALUES ('e1', 'c2', 'p', 'm', 1, x'00000000');
      INSERT INTO chunks_fts (chunk_id, path, heading, language, search_text)
        SELECT id, 'a.ts', '', 'typescript', content FROM chunks;
    `);
    legacy.close();

    const repo = createWorkspaceRepository(tempRoot);
    const chunks = await repo.queryRaw("SELECT id, fts_key FROM chunks ORDER BY fts_key");
    expect(chunks.map((row) => row.id)).toEqual(["c1", "c2"]);
    expect(chunks.every((row) => typeof row.fts_key === "number")).toBe(true);
    expect(await repo.queryRaw("SELECT id, chunk_id FROM embeddings")).toEqual([
      { id: "e1", chunk_id: "c2" },
    ]);
    expect((await repo.fullTextSearch("bravo", 5)).map((hit) => hit.id)).toEqual(["c2"]);
    expect(await repo.queryRaw("PRAGMA foreign_key_check")).toEqual([]);
    // Deleting a chunk still cascades to its embeddings.
    await repo.executeRaw("DELETE FROM chunks WHERE id = 'c2'");
    expect(await repo.queryRaw("SELECT id FROM embeddings")).toEqual([]);
    expect(
      await repo.queryRaw("SELECT name FROM sqlite_master WHERE name LIKE 'chunks_fts%'"),
    ).toEqual([]);
  });

  it("reopens an index an older version used meanwhile: drops its chunks_fts and repairs chunks_search", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    await repo.executeRaw(`INSERT INTO documents (id, path, absolute_path, kind, language,
      content_hash, size_bytes, mtime_ms) VALUES ('d1', 'a.ts', '/x/a.ts', 'code', 'typescript', 'h', 1, 1)`);
    await repo.executeRaw(`INSERT INTO chunks (id, document_id, chunk_index, content, token_count,
      content_hash) VALUES ('c1', 'd1', 0, 'alpha needle', 2, 'h1'), ('c2', 'd1', 1, 'bravo needle', 2, 'h2')`);
    closeAllWorkspaceDbs();

    // What an older version does on open: no chunks_fts, so it builds its own, with its triggers.
    const older = new Database(path.join(tempRoot, ".openez", "index.sqlite"));
    older.exec(`
      CREATE VIRTUAL TABLE chunks_fts USING fts5(chunk_id UNINDEXED, path, heading, language, search_text, tokenize = 'unicode61');
      INSERT OR REPLACE INTO index_meta (key, value) VALUES ('fts_schema_version', '2');
      INSERT INTO chunks_fts (chunk_id, path, heading, language, search_text)
        SELECT id, 'a.ts', '', 'typescript', content FROM chunks;
      CREATE TRIGGER chunks_fts_insert AFTER INSERT ON chunks BEGIN
        INSERT INTO chunks_fts (chunk_id, path, heading, language, search_text)
        VALUES (new.id, 'a.ts', '', 'typescript', new.content); END;
      CREATE TRIGGER chunks_fts_delete AFTER DELETE ON chunks BEGIN
        DELETE FROM chunks_fts WHERE chunk_id = old.id; END;
      -- Its writes: chunks_search keeps up through its own triggers.
      INSERT INTO chunks (id, document_id, chunk_index, content, token_count, content_hash)
        VALUES ('c3', 'd1', 2, 'charlie needle', 2, 'h3');
      DELETE FROM chunks WHERE id = 'c1';
      -- A drift with equal row counts, which only the full check finds.
      DELETE FROM chunks_search WHERE rowid = (SELECT fts_key FROM chunks WHERE id = 'c2');
      INSERT INTO chunks_search (rowid, path, heading, language, search_text)
        VALUES (999999, 'gone.ts', '', 'typescript', 'stale delta');
    `);
    older.close();

    const reopened = createWorkspaceRepository(tempRoot);
    expect(
      await reopened.queryRaw("SELECT name FROM sqlite_master WHERE name LIKE 'chunks_fts%'"),
    ).toEqual([]);
    const changes = await reopened.queryRaw("SELECT total_changes()");
    const ids = async (query: string) =>
      (await reopened.fullTextSearch(query, 5)).map((hit) => hit.id).sort();
    // One hit per document, so each chunk is checked by its own word.
    expect(await ids("bravo")).toEqual(["c2"]);
    expect(await ids("charlie")).toEqual(["c3"]);
    expect(await ids("alpha")).toEqual([]);
    expect(await ids("delta")).toEqual([]);
    // The old version's marker must not force the new table to rebuild on first search.
    expect(await reopened.queryRaw("SELECT total_changes()")).toEqual(changes);
    expect(
      await reopened.queryRaw(
        "SELECT count(*) AS c FROM chunks_search WHERE rowid NOT IN (SELECT fts_key FROM chunks)",
      ),
    ).toEqual([{ c: 0 }]);
  });

  it("opens a database with zero chunks without error", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    await expect(repo.getChunkCount()).resolves.toBe(0);
  });

  it("waits for a concurrent workspace write lock when opening the database needs a repair", async () => {
    createWorkspaceRepository(tempRoot);
    closeAllWorkspaceDbs();
    const dbPath = path.join(tempRoot, ".openez", "index.sqlite");
    // An up-to-date index opens without writing (see workspace-db-readonly-open.test.ts), so
    // give the open a stale FTS trigger to replace, which needs the write lock.
    const stale = new Database(dbPath);
    stale.exec("DROP TRIGGER chunks_search_delete");
    stale.exec("CREATE TRIGGER chunks_search_delete AFTER DELETE ON chunks BEGIN SELECT 1; END");
    stale.close();
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
         const db = new Database(${JSON.stringify(dbPath)});
         db.exec("BEGIN IMMEDIATE");
         console.log("locked");
         setTimeout(() => { db.exec("COMMIT"); db.close(); }, 500);`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const reader = child.stdout.getReader();
    const ready = await reader.read();
    expect(new TextDecoder().decode(ready.value)).toContain("locked");

    const startedAt = performance.now();
    let openError: unknown;
    try {
      createWorkspaceRepository(tempRoot);
    } catch (error) {
      openError = error;
    }
    const elapsedMs = performance.now() - startedAt;

    expect(await child.exited).toBe(0);
    expect(openError).toBeUndefined();
    expect(elapsedMs).toBeGreaterThanOrEqual(400);
  });

  it("keeps stale rebuild and backfill FTS text identical to application writes", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "stale-text.ts",
      absolutePath: path.join(tempRoot, "stale-text.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "stale-text",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    const cases = [
      { name: "empty", metadata: "{}" },
      { name: "malformed", metadata: "not json" },
      { name: "numeric", metadata: JSON.stringify({ searchText: 123 }) },
      { name: "blank", metadata: JSON.stringify({ searchText: "   " }) },
      { name: "ascii", metadata: JSON.stringify({ searchText: "  ascii needle  " }) },
      { name: "unicode", metadata: JSON.stringify({ searchText: "\u00a0unicode needle\u00a0" }) },
    ];
    const inputs = cases.map((testCase, chunkIndex) => ({
      documentId: docId,
      chunkIndex,
      content: `stale content ${testCase.name}`,
      tokenCount: 4,
      contentHash: `stale:${testCase.name}`,
      metadata: testCase.metadata,
    }));
    const chunkIds = await repo.insertChunks(inputs);

    await repo.executeRaw("DELETE FROM chunks_search");
    await repo.executeRaw(
      "INSERT INTO chunks_search (rowid, path, heading, language, search_text) SELECT fts_key, ?, ?, ?, ? FROM chunks WHERE id = ?",
      ["stale-text.ts", "", "typescript", "v1", chunkIds[0]],
    );
    repo.setMeta(FTS_VERSION_KEY, "1");

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    await reopened.fullTextSearch("stale", 10);
    const indexed = await indexedSearchTerms(reopened);
    const expected = await termsOf(
      reopened,
      inputs.map((input) => composeFtsSearchText(input.content, input.metadata)),
    );
    expect(Object.fromEntries(chunkIds.map((id) => [id, indexed[id]]))).toEqual(
      Object.fromEntries(chunkIds.map((id, index) => [id, expected[index]])),
    );
    const unicodeIndex = cases.findIndex((testCase) => testCase.name === "unicode");
    const [unicodeTerms] = await termsOf(reopened, [
      `unicode needle\n${inputs[unicodeIndex].content}`,
    ]);
    expect(indexed[chunkIds[unicodeIndex]]).toEqual(unicodeTerms);
  });

  it("rebuilds legacy FTS rows when the schema version is stale", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "legacy-long.ts",
      absolutePath: path.join(tempRoot, "legacy-long.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "legacy-long",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    const content = `${"padding ".repeat(100)} endNeedle`;
    const [chunkId] = await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        content,
        tokenCount: 200,
        contentHash: "legacy-long-chunk",
        metadata: "not json",
      },
    ]);

    await repo.executeRaw("DELETE FROM chunks_search");
    await repo.executeRaw(
      "INSERT INTO chunks_search (rowid, path, heading, language, search_text) SELECT fts_key, ?, ?, ?, ? FROM chunks WHERE id = ?",
      ["legacy-long.ts", "", "typescript", content.slice(0, 400), chunkId],
    );
    repo.setMeta(FTS_VERSION_KEY, "1");

    closeAllWorkspaceDbs();
    const reopened = createWorkspaceRepository(tempRoot);
    expect(await reopened.getMeta(FTS_VERSION_KEY)).toBe("1");
    expect(await reopened.fullTextSearch("endNeedle", 5)).toHaveLength(1);
    expect(await reopened.getMeta(FTS_VERSION_KEY)).toBe(FTS_SCHEMA_VERSION);

    const postRebuildDocumentId = await reopened.insertDocument({
      path: "post-rebuild.ts",
      absolutePath: path.join(tempRoot, "post-rebuild.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "post-rebuild",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    await reopened.insertChunks([
      {
        documentId: postRebuildDocumentId,
        chunkIndex: 0,
        content: "return true",
        tokenCount: 2,
        contentHash: "post-rebuild-chunk",
        metadata: JSON.stringify({ searchText: "post rebuild metadata needle" }),
      },
    ]);
    expect(await reopened.fullTextSearch("metadata", 5)).toHaveLength(1);
  });

  it("restores all FTS triggers before accepting new chunks", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    repo.dropFtsTriggers();
    repo.restoreFtsTriggersOnly();

    expect(
      await repo.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
      ),
    ).toHaveLength(3);

    const docId = await repo.insertDocument({
      path: "restored.ts",
      absolutePath: path.join(tempRoot, "restored.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "restored",
      sizeBytes: 10,
      mtimeMs: 1,
    });
    await repo.insertChunks([
      {
        documentId: docId,
        chunkIndex: 0,
        content: "restored trigger content",
        tokenCount: 3,
        contentHash: "restored-chunk",
        metadata: "{}",
      },
    ]);
    expect(await repo.fullTextSearch("trigger", 5)).toHaveLength(1);
  });

  it("rolls back trigger drops and chunk inserts together", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    const docId = await repo.insertDocument({
      path: "transaction.ts",
      absolutePath: path.join(tempRoot, "transaction.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "transaction",
      sizeBytes: 10,
      mtimeMs: 1,
    });

    await expect(
      repo.transaction(async () => {
        repo.dropFtsTriggers();
        await repo.insertChunks([
          {
            documentId: docId,
            chunkIndex: 0,
            content: "rolled back chunk",
            tokenCount: 3,
            contentHash: "rolled-back",
            metadata: "{}",
          },
        ]);
        throw new Error("roll back write");
      }),
    ).rejects.toThrow("roll back write");

    expect(await repo.getChunkCount()).toBe(0);
    expect(
      await repo.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
      ),
    ).toHaveLength(3);
  });

  it("restores FTS triggers inside the surrounding write transaction", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    await repo.transaction(async () => {
      repo.dropFtsTriggers();
      repo.restoreFtsTriggersOnly({ withinTransaction: true });
    });

    expect(
      await repo.queryRaw(
        "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
      ),
    ).toHaveLength(3);
  });

  it("counts documents, chunks, nodes, edges", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    await repo.insertDocument({
      path: "a.ts",
      absolutePath: path.join(tempRoot, "a.ts"),
      kind: "code",
      language: "typescript",
      contentHash: "h",
      sizeBytes: 10,
      mtimeMs: Date.now(),
    });

    expect(await repo.getDocumentCount()).toBe(1);
    expect(await repo.getChunkCount()).toBe(0);
    expect(await repo.getNodeCount()).toBe(0);
    expect(await repo.getEdgeCount()).toBe(0);
  });

  it("keeps optimized write mode in WAL with synchronous OFF", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    repo.setOptimizedWriteMode(true);
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
    expect(await repo.queryRaw("PRAGMA synchronous")).toEqual([{ synchronous: 0 }]);

    repo.setOptimizedWriteMode(false);
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
    expect(await repo.queryRaw("PRAGMA synchronous")).toEqual([{ synchronous: 1 }]);
    expect(await repo.queryRaw("PRAGMA locking_mode")).toEqual([{ locking_mode: "normal" }]);
  });

  it("migrates a MEMORY journal database back to WAL on disable", async () => {
    const repo = createWorkspaceRepository(tempRoot);
    // Force the database into MEMORY journal mode (the old broken state).
    await repo.executeRaw("PRAGMA journal_mode = MEMORY");
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual([{ journal_mode: "memory" }]);

    repo.setOptimizedWriteMode(false);
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual([{ journal_mode: "wal" }]);
    expect(await repo.queryRaw("PRAGMA synchronous")).toEqual([{ synchronous: 1 }]);
  });

  it("inserts and queries memories", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const memId = await repo.insertMemory({
      title: "Decision: use SQLite",
      content: "We chose SQLite for local-first storage",
      tags: "decision,storage",
      source: "agent",
    });

    expect(memId).toBeTruthy();
    expect((await repo.getMemory(memId))?.title).toBe("Decision: use SQLite");
    expect((await repo.searchMemories("SQLite storage", 10)).map((memory) => memory.id)).toEqual([
      memId,
    ]);
  });

  it("lists active memories and deletes a note with the versions it replaced", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const v1 = await repo.insertMemory({ title: "Cache v1", content: "LRU", source: "agent" });
    const v2 = await repo.insertMemory({
      title: "Cache v2",
      content: "LRU with TTL",
      source: "agent",
      supersedesId: v1,
    });
    const other = await repo.insertMemory({ title: "Logging", content: "pino", source: "user" });

    expect(await repo.countMemories()).toBe(2);
    expect((await repo.listMemories(10)).map((memory) => memory.id).sort()).toEqual(
      [v2, other].sort(),
    );
    expect(await repo.listMemories(1)).toHaveLength(1);

    const deleted = await repo.deleteMemory(v2);
    expect(deleted.map((memory) => memory.id)).toEqual([v2, v1]);
    expect(await repo.getMemory(v1)).toBeNull();
    expect((await repo.listMemories(10)).map((memory) => memory.id)).toEqual([other]);
    expect(await repo.deleteMemory("missing")).toEqual([]);
  });

  it("keeps a newer version when an older one is deleted", async () => {
    const repo = createWorkspaceRepository(tempRoot);

    const v1 = await repo.insertMemory({ title: "Old", content: "a", source: "agent" });
    const v2 = await repo.insertMemory({
      title: "New",
      content: "b",
      source: "agent",
      supersedesId: v1,
    });

    expect((await repo.deleteMemory(v1)).map((memory) => memory.id)).toEqual([v1]);
    expect((await repo.getMemory(v2))?.supersedesId).toBeNull();
    expect((await repo.listMemories(10)).map((memory) => memory.id)).toEqual([v2]);
  });
});
