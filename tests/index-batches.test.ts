import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import {
  DEFAULT_INDEX_BATCH_BYTES,
  DEFAULT_INDEX_BATCH_FILES,
  indexWorkspace,
  resolveIndexBatchLimits,
  splitIndexBatches,
} from "../packages/indexer/src/index-workspace";

// Indexing reads, parses and writes changed files one bounded batch at a time. Holding every
// changed file, its chunks and its FTS rows at once grew an MCP server past 25 GB on a home
// folder index (4.2 million chunks); on a 352 MB fixture the peak fell from 6.7 GB to 1.3 GB.

describe("splitIndexBatches", () => {
  const files = (sizes: number[]) => sizes.map((sizeBytes, index) => ({ id: index, sizeBytes }));
  const ids = (batches: Array<Array<{ id: number }>>) => batches.map((b) => b.map((f) => f.id));

  it("cuts at the byte budget and keeps the file order", () => {
    expect(ids(splitIndexBatches(files([4, 4, 4, 4, 4]), { maxBytes: 10, maxFiles: 100 }))).toEqual(
      [[0, 1], [2, 3], [4]],
    );
  });

  it("cuts at the file budget", () => {
    expect(ids(splitIndexBatches(files([1, 1, 1, 1, 1]), { maxBytes: 100, maxFiles: 2 }))).toEqual([
      [0, 1],
      [2, 3],
      [4],
    ]);
  });

  it("gives a file over the byte budget a batch of its own", () => {
    expect(ids(splitIndexBatches(files([2, 50, 2]), { maxBytes: 10, maxFiles: 100 }))).toEqual([
      [0],
      [1],
      [2],
    ]);
  });

  it("returns no batch for no files", () => {
    expect(splitIndexBatches([], { maxBytes: 10, maxFiles: 10 })).toEqual([]);
  });

  it("reads overrides from the environment and ignores bad values", () => {
    process.env.OPENEZ_INDEX_BATCH_BYTES = "1024";
    process.env.OPENEZ_INDEX_BATCH_FILES = "nope";
    try {
      expect(resolveIndexBatchLimits()).toEqual({
        maxBytes: 1024,
        maxFiles: DEFAULT_INDEX_BATCH_FILES,
      });
    } finally {
      delete process.env.OPENEZ_INDEX_BATCH_BYTES;
      delete process.env.OPENEZ_INDEX_BATCH_FILES;
    }
    expect(resolveIndexBatchLimits().maxBytes).toBe(DEFAULT_INDEX_BATCH_BYTES);
  });
});

describe("indexWorkspace in batches", () => {
  let registryRoot: string;
  let workspaceRoot: string;

  beforeEach(() => {
    registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-batch-registry-"));
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-batch-workspace-"));
    process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(registryRoot, "registry.sqlite");
    process.env.EMBEDDING_PROVIDER = "none";
    closeRegistryDb();
    closeAllWorkspaceDbs();
  });

  afterEach(() => {
    closeAllWorkspaceDbs();
    closeRegistryDb();
    fs.rmSync(registryRoot, { recursive: true, force: true });
    fs.rmSync(workspaceRoot, { recursive: true, force: true });
    delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
    delete process.env.EMBEDDING_PROVIDER;
    delete process.env.OPENEZ_INDEX_BATCH_FILES;
  });

  function writeFiles(count: number, word: string) {
    for (let i = 0; i < count; i++) {
      const dir = path.join(workspaceRoot, `pkg${i % 3}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, `file${i}.ts`),
        `export function ${word}${i}(value: number) {\n  return value + ${i}; // ${word}marker${i}\n}\n`,
      );
    }
  }

  /** Runs `fn` and returns the files read per batch, from the indexer's batch log lines. */
  async function filesPerBatch(fn: () => Promise<unknown>): Promise<number[]> {
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    (process.stderr as { write: unknown }).write = (chunk: unknown, ...rest: unknown[]) => {
      lines.push(...String(chunk).split("\n"));
      return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
    };
    try {
      await fn();
    } finally {
      (process.stderr as { write: unknown }).write = original;
    }
    const reads = lines
      .map((line) => /\[t\]\s+batch: (\d+)\/\d+ files read/.exec(line)?.[1])
      .filter((value): value is string => value !== undefined)
      .map(Number);
    return reads.map((read, index) => read - (index === 0 ? 0 : reads[index - 1]));
  }

  async function ftsState() {
    const repo = createWorkspaceRepository(workspaceRoot);
    const [row] = await repo.queryRaw(
      `SELECT (SELECT count(*) FROM chunks) AS chunks, count(*) AS fts,
        sum(chunk_id NOT IN (SELECT id FROM chunks)) AS orphans FROM chunks_fts`,
    );
    const triggers = await repo.queryRaw(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_fts_*'",
    );
    return {
      chunks: Number(row?.chunks),
      fts: Number(row?.fts),
      orphans: Number(row?.orphans ?? 0),
      triggers: triggers.length,
    };
  }

  it("never reads more files at once than the batch allows, and indexes them all", async () => {
    writeFiles(20, "alpha");
    process.env.OPENEZ_INDEX_BATCH_FILES = "3";
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    let summary: Awaited<ReturnType<typeof indexWorkspace>> | undefined;
    const batches = await filesPerBatch(async () => {
      summary = await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    });

    expect(batches).toEqual([3, 3, 3, 3, 3, 3, 2]);
    expect(summary?.filesUpdated).toBe(20);
    const state = await ftsState();
    expect(state.chunks).toBe(summary?.chunksWritten);
    expect(state.fts).toBe(state.chunks);
    expect(state.orphans).toBe(0);
    expect(state.triggers).toBe(3);
    const hits = await createWorkspaceRepository(workspaceRoot).fullTextSearch("alphamarker19", 5);
    expect(hits.length).toBeGreaterThan(0);
  });

  it("gives the same index as one batch", async () => {
    writeFiles(12, "beta");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const single = await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    const singleState = await ftsState();

    process.env.OPENEZ_INDEX_BATCH_FILES = "2";
    const batched = await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    expect(batched.filesUpdated).toBe(single.filesUpdated);
    expect(batched.chunksWritten).toBe(single.chunksWritten);
    expect(await ftsState()).toEqual(singleState);
  });

  it("leaves no stale FTS rows when changed files span several batches", async () => {
    writeFiles(10, "gamma");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });

    // Rewrite every file so each batch resets existing documents.
    process.env.OPENEZ_INDEX_BATCH_FILES = "4";
    writeFiles(10, "delta");
    const later = Date.now() / 1000 + 5;
    for (let i = 0; i < 10; i++) {
      fs.utimesSync(path.join(workspaceRoot, `pkg${i % 3}`, `file${i}.ts`), later, later);
    }
    const summary = await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    expect(summary.filesUpdated).toBe(10);

    const state = await ftsState();
    expect(state.fts).toBe(state.chunks);
    expect(state.orphans).toBe(0);
    expect(state.triggers).toBe(3);
    const repo = createWorkspaceRepository(workspaceRoot);
    expect(await repo.fullTextSearch("gammamarker3", 5)).toHaveLength(0);
    expect((await repo.fullTextSearch("deltamarker3", 5)).length).toBeGreaterThan(0);
  });
});
