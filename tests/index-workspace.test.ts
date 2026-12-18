import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import {
  FileTooLargeError,
  indexWorkspace,
  readFileWithinLimit,
  waitForFts,
} from "../packages/indexer/src/index-workspace";
import * as scanner from "../packages/indexer/src/scanner";
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { codeContext, graphNeighbors } from "../packages/core/src/graph";
import { countTokens } from "../packages/core/src/tokenizer";

let registryRoot: string;
let workspaceRoot: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-index-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-index-workspace-"));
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
});

describe("indexWorkspace", () => {
  it("skips files larger than index.max_file_bytes and drops their earlier copy", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "small.ts"), "export const small = 1;\n");
    const bigPath = path.join(workspaceRoot, "big.ts");
    fs.writeFileSync(bigPath, "export const big = 1;\n");
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });

    // Default limit (4 MB): both files are indexed.
    const first = await indexWorkspace({ workspaceId: workspace.id });
    expect(first.maxFileBytes).toBe(4 * 1024 * 1024);
    expect(first.maxCodeFileBytes).toBe(2 * 1024 * 1024);
    expect(first.skippedLargeFiles).toEqual([]);
    const firstPaths = (await createWorkspaceRepository(workspaceRoot).listDocuments()).map(
      (document) => document.path,
    );
    expect(firstPaths.sort()).toEqual(["big.ts", "small.ts"]);

    fs.writeFileSync(bigPath, `export const big = "${"x".repeat(200)}";\n`);
    const bigBytes = fs.statSync(bigPath).size;
    await registry.setSetting("index.max_file_bytes", "100");
    const second = await indexWorkspace({ workspaceId: workspace.id });
    expect(second.maxFileBytes).toBe(100);
    expect(second.skippedLargeFiles).toEqual([{ path: "big.ts", bytes: bigBytes, limit: 100 }]);
    expect(second.filesScanned).toBe(1);
    const paths = (await createWorkspaceRepository(workspaceRoot).listDocuments()).map(
      (document) => document.path,
    );
    expect(paths).toEqual(["small.ts"]);

    // Invalid values fall back to the default.
    for (const value of ["0", "-5", "4mb", ""]) {
      await registry.setSetting("index.max_file_bytes", value);
      const summary = await indexWorkspace({ workspaceId: workspace.id });
      expect(summary.maxFileBytes).toBe(4 * 1024 * 1024);
      expect(summary.skippedLargeFiles).toEqual([]);
    }
  });

  it("treats a file that grows past the limit after the scan like a scan-time skip", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "small.ts"), "export const small = 1;\n");
    const growPath = path.join(workspaceRoot, "grow.ts");
    fs.writeFileSync(growPath, "export const grow = 1;\n");
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });
    await registry.setSetting("index.max_code_file_bytes", "100");
    await indexWorkspace({ workspaceId: workspace.id });
    const repo = createWorkspaceRepository(workspaceRoot);
    expect((await repo.getDocumentByPath("grow.ts"))?.path).toBe("grow.ts");

    // Change it within the limit so it is read again, then grow it once the scan has run.
    fs.writeFileSync(growPath, "export const grow = 2;\n");
    const scan = scanner.scanWorkspaceFiles;
    const spy = spyOn(scanner, "scanWorkspaceFiles").mockImplementation(async (options) => {
      const files = await scan(options);
      fs.writeFileSync(growPath, `export const grow = "${"x".repeat(200)}";\n`);
      return files;
    });
    try {
      const summary = await indexWorkspace({ workspaceId: workspace.id });
      expect(summary.skippedLargeFiles.map((file) => [file.path, file.limit])).toEqual([
        ["grow.ts", 100],
      ]);
      expect(summary.filesScanned).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(await repo.getDocumentByPath("grow.ts")).toBeFalsy();
    expect((await repo.listDocuments()).map((document) => document.path)).toEqual(["small.ts"]);
  });

  it("reads a file only up to the limit", async () => {
    const filePath = path.join(workspaceRoot, "limit.txt");
    fs.writeFileSync(filePath, "x".repeat(100));
    expect(await readFileWithinLimit(filePath, 100)).toBe("x".repeat(100));
    await expect(readFileWithinLimit(filePath, 99)).rejects.toBeInstanceOf(FileTooLargeError);
    fs.writeFileSync(filePath, "");
    expect(await readFileWithinLimit(filePath, 10)).toBe("");
  });

  it("gives source code files the lower index.max_code_file_bytes limit", async () => {
    const body = `${"y".repeat(300)}\n`;
    fs.writeFileSync(
      path.join(workspaceRoot, "code.ts"),
      `export const value = "${body.trim()}";\n`,
    );
    fs.writeFileSync(path.join(workspaceRoot, "notes.md"), `# Notes\n\n${body}`);
    const codeBytes = fs.statSync(path.join(workspaceRoot, "code.ts")).size;
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });

    await registry.setSetting("index.max_code_file_bytes", "200");
    const summary = await indexWorkspace({ workspaceId: workspace.id });
    expect(summary.maxCodeFileBytes).toBe(200);
    expect(summary.skippedLargeFiles).toEqual([{ path: "code.ts", bytes: codeBytes, limit: 200 }]);
    const paths = (await createWorkspaceRepository(workspaceRoot).listDocuments()).map(
      (document) => document.path,
    );
    expect(paths).toEqual(["notes.md"]);

    // The code limit never raises a file above the general limit.
    await registry.setSetting("index.max_code_file_bytes", "100000");
    await registry.setSetting("index.max_file_bytes", "200");
    const capped = await indexWorkspace({ workspaceId: workspace.id });
    expect(capped.maxCodeFileBytes).toBe(200);
    expect(capped.skippedLargeFiles.map((file) => [file.path, file.limit])).toEqual([
      ["code.ts", 200],
      ["notes.md", 200],
    ]);
  });

  it("keeps embedding materialization explicit", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });
    await registry.setSetting("embedding.provider", "local");

    await indexWorkspace({ workspaceId: workspace.id });

    const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
      "SELECT count(*) AS c FROM embeddings",
    );
    expect(Number(rows[0]?.c ?? 0)).toBe(0);
  });

  it("removes deleted files and bounds large code chunks", async () => {
    const sourcePath = path.join(workspaceRoot, "large.ts");
    fs.writeFileSync(
      sourcePath,
      `export function helper() { return 1; }\nexport function caller() { return large(); }\nexport function large() {\n  helper();\n${"console.log('bounded');\n".repeat(1000)}}`,
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const repo = createWorkspaceRepository(workspaceRoot);
    const document = await repo.getDocumentByPath("large.ts");
    const chunks = await repo.getChunksByDocument(document!.id);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Math.max(...chunks.map((chunk) => chunk.tokenCount))).toBeLessThanOrEqual(1024);

    const context = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "large",
      hops: 1,
    });
    expect(context.symbol?.label).toBe("large");
    expect(context.callers).toHaveLength(1);
    expect(context.callees).toHaveLength(1);
    const limitedContext = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "large",
      hops: 1,
      limit: 2,
    });
    const limitedCount =
      Number(Boolean(limitedContext.symbol)) +
      limitedContext.files.length +
      limitedContext.callers.length +
      limitedContext.callees.length +
      limitedContext.relatedChunks.length;
    expect(limitedCount).toBeLessThanOrEqual(2);
    const largeEdges = await repo.queryRaw(
      `SELECT e.type, count(*) AS count
       FROM graph_edges e
       JOIN graph_nodes target ON target.id = e.to_node_id
       WHERE target.label = 'large'
       GROUP BY e.type`,
    );
    expect(largeEdges.find((edge) => edge.type === "defines")?.count).toBe(1);

    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    const runs = await repo.queryRaw("SELECT status FROM index_runs ORDER BY started_at");
    expect(runs.length).toBe(2);
    expect(runs.every((r) => r.status === "completed")).toBe(true);

    fs.unlinkSync(sourcePath);
    await indexWorkspace({ workspaceId: workspace.id });
    expect(await repo.getDocumentByPath("large.ts")).toBeNull();
    expect(await repo.getChunkCount()).toBe(0);
    expect(await repo.getNodeCount()).toBe(0);
  });

  it("rebuilds calls to an unchanged unique symbol during incremental indexing", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "helper.ts"),
      "export function helper() { return 1; }\n",
    );
    const callerPath = path.join(workspaceRoot, "caller.ts");
    fs.writeFileSync(
      callerPath,
      "import { helper } from './helper';\nexport function caller() { return helper(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    fs.writeFileSync(
      callerPath,
      "import { helper } from './helper';\nexport function caller() { return helper() + 1; }\n",
    );
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const context = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(context.callers).toHaveLength(1);
  });

  it("preserves inbound call edge when only callee implementation changes", async () => {
    const helperPath = path.join(workspaceRoot, "helper.ts");
    fs.writeFileSync(helperPath, "export function helper() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { helper } from './helper';\nexport function caller() { return helper(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const contextBefore = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextBefore.callers).toHaveLength(1);

    // Only change helper implementation, not its name/exports
    fs.writeFileSync(helperPath, "export function helper() { return 42; }\n");
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const contextAfter = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextAfter.callers).toHaveLength(1);
  });

  it("preserves inbound import edge when only imported file content changes", async () => {
    const targetPath = path.join(workspaceRoot, "target.ts");
    fs.writeFileSync(targetPath, "export function target() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "importer.ts"),
      "import { target } from './target';\nexport function useTarget() { return target(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const repo = createWorkspaceRepository(workspaceRoot);

    const importEdgesBefore = await repo.queryRaw(
      `SELECT count(*) AS c FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.from_node_id
       WHERE e.type = 'imports' AND n.label = 'importer.ts'`,
    );
    expect(Number(importEdgesBefore[0].c)).toBe(1);

    // Change only the target file content
    fs.writeFileSync(targetPath, "export function target() { return 2; }\n");
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const importEdgesAfter = await repo.queryRaw(
      `SELECT count(*) AS c FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.from_node_id
       WHERE e.type = 'imports' AND n.label = 'importer.ts'`,
    );
    expect(Number(importEdgesAfter[0].c)).toBe(1);
  });

  it("removes inbound call edge when callee symbol is deleted", async () => {
    const helperPath = path.join(workspaceRoot, "helper.ts");
    fs.writeFileSync(helperPath, "export function helper() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { helper } from './helper';\nexport function caller() { return helper(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const contextBefore = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextBefore.callers).toHaveLength(1);

    // Remove the helper symbol entirely
    fs.writeFileSync(helperPath, "export function otherFunc() { return 1; }\n");
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const contextAfter = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextAfter.symbol).toBeFalsy();
  });

  it("does not duplicate edges across repeated incremental runs with no changes", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "b.ts"),
      "import { a } from './a';\nexport function b() { return a(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const edgesAfter1 = await repo.getEdgeCount();

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const edgesAfter2 = await repo.getEdgeCount();

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const edgesAfter3 = await repo.getEdgeCount();

    expect(edgesAfter1).toBe(edgesAfter2);
    expect(edgesAfter2).toBe(edgesAfter3);
  });

  it("deduplicates repeated calls within the same function", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "repeated-call.ts"),
      "function caller() { helper(); helper(); }\nfunction helper() {}\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const rows = await createWorkspaceRepository(workspaceRoot).queryRaw(
      `SELECT count(*) AS c
       FROM graph_edges edge
       JOIN graph_nodes source ON source.id = edge.from_node_id
       JOIN graph_nodes target ON target.id = edge.to_node_id
       WHERE edge.type = 'calls' AND source.label = 'caller' AND target.label = 'helper'`,
    );
    expect(Number(rows[0]?.c ?? 0)).toBe(1);
  });

  it("deduplicates imports that resolve to the same file", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "target.ts"),
      "export const a = 1;\nexport const b = 2;\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "importer.ts"),
      "import { a } from './target';\nimport { b } from './target';\nexport const value = a + b;\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const imports = await repo.queryRaw(
      `SELECT count(*) AS count
       FROM graph_edges edge
       JOIN graph_nodes source ON source.id = edge.from_node_id
       JOIN graph_nodes target ON target.id = edge.to_node_id
       WHERE edge.type = 'imports' AND source.label = 'importer.ts' AND target.label = 'target.ts'`,
    );
    expect(imports).toEqual([{ count: 1 }]);
  });

  it("updates file metadata when content is unchanged", async () => {
    const sourcePath = path.join(workspaceRoot, "a.ts");
    fs.writeFileSync(sourcePath, "export const a = 1;\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });
    const triggersBefore = await repo.queryRaw(
      "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*' ORDER BY name",
    );
    const journalModeBefore = await repo.queryRaw("PRAGMA journal_mode");
    const synchronousBefore = await repo.queryRaw("PRAGMA synchronous");
    const touchedAt = new Date(Date.now() + 5_000);
    fs.utimesSync(sourcePath, touchedAt, touchedAt);

    const readSpy = spyOn(fsPromises, "open");
    const sourceWasRead = () =>
      readSpy.mock.calls.some(
        ([filePath]) => fs.realpathSync(String(filePath)) === fs.realpathSync(sourcePath),
      );
    expect((await indexWorkspace({ workspaceId: workspace.id })).filesUpdated).toBe(0);
    expect(sourceWasRead()).toBe(true);
    expect(
      await repo.queryRaw(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*' ORDER BY name",
      ),
    ).toEqual(triggersBefore);
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual(journalModeBefore);
    expect(await repo.queryRaw("PRAGMA synchronous")).toEqual(synchronousBefore);
    expect((await repo.getDocumentByPath("a.ts"))?.mtimeMs).toBe(
      Math.trunc(fs.statSync(sourcePath).mtimeMs),
    );
    readSpy.mockClear();
    expect((await indexWorkspace({ workspaceId: workspace.id })).filesUpdated).toBe(0);
    expect(sourceWasRead()).toBe(false);
    expect(
      await repo.queryRaw(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*' ORDER BY name",
      ),
    ).toEqual(triggersBefore);
    expect(await repo.queryRaw("PRAGMA journal_mode")).toEqual(journalModeBefore);
    expect(await repo.queryRaw("PRAGMA synchronous")).toEqual(synchronousBefore);
    readSpy.mockRestore();
  });

  it("rolls back changed chunks when bulk FTS insertion throws", async () => {
    const changedPath = path.join(workspaceRoot, "changed.ts");
    fs.writeFileSync(changedPath, "export function changed() { return 1; }\n");
    fs.writeFileSync(path.join(workspaceRoot, "stable.ts"), "export const stable = 2;\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    const repo = createWorkspaceRepository(workspaceRoot);
    const beforeChunks = await repo.queryRaw("SELECT id, content_hash FROM chunks ORDER BY id");

    fs.writeFileSync(changedPath, "export function changed() { return 12345; }\n");
    const markerPath = path.join(workspaceRoot, "fts-insert-result");
    closeAllWorkspaceDbs();
    closeRegistryDb();
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "helpers", "kill-during-fts-insert.ts"),
        workspace.id,
        "throw",
      ],
      {
        env: { ...process.env, OPENEZ_TEST_FTS_MARKER: markerPath },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const childLogs = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const childExit = await child.exited;
    const [childOutput, childError] = await childLogs;
    if (!fs.existsSync(markerPath)) {
      throw new Error(`FTS failure helper exited ${childExit}: ${childOutput}\n${childError}`);
    }
    expect(fs.readFileSync(markerPath, "utf-8")).toBe("error:forced FTS insert failure");
    expect(childExit).toBe(0);

    const afterFailure = createWorkspaceRepository(workspaceRoot);
    const afterChunks = await afterFailure.queryRaw(
      "SELECT id, content_hash FROM chunks ORDER BY id",
    );
    const fts = await afterFailure.queryRaw(
      `SELECT count(*) AS rows, count(DISTINCT rowid) AS ids,
        sum(rowid NOT IN (SELECT fts_key FROM chunks)) AS orphans FROM chunks_search`,
    );
    const triggers = await afterFailure.queryRaw(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
    );
    expect(afterChunks).toEqual(beforeChunks);
    expect(Number(fts[0]?.rows)).toBe(beforeChunks.length);
    expect(Number(fts[0]?.ids)).toBe(beforeChunks.length);
    expect(Number(fts[0]?.orphans ?? 0)).toBe(0);
    expect(triggers).toHaveLength(3);

    const beforeOpen = await afterFailure.queryRaw(
      "SELECT max(rowid) AS max_rowid FROM chunks_search",
    );
    closeAllWorkspaceDbs();
    const startedAt = performance.now();
    const reopened = createWorkspaceRepository(workspaceRoot);
    const elapsedMs = performance.now() - startedAt;
    const afterOpen = await reopened.queryRaw("SELECT max(rowid) AS max_rowid FROM chunks_search");
    expect(afterOpen[0]?.max_rowid).toBe(beforeOpen[0]?.max_rowid);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("keeps the previous index when the process is killed during FTS insertion", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "changed.ts"),
      "export function changed() { return 1; }\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "stable.ts"),
      "export function stable() { return 2; }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    const repo = createWorkspaceRepository(workspaceRoot);
    const beforeChunks = await repo.queryRaw("SELECT id, content_hash FROM chunks ORDER BY id");

    fs.writeFileSync(
      path.join(workspaceRoot, "changed.ts"),
      "export function changed() { return 12345; }\n",
    );
    const markerPath = path.join(workspaceRoot, "kill-marker");
    closeAllWorkspaceDbs();
    closeRegistryDb();
    const child = Bun.spawn(
      [
        process.execPath,
        path.join(import.meta.dir, "helpers", "kill-during-fts-insert.ts"),
        workspace.id,
        "kill",
      ],
      {
        env: { ...process.env, OPENEZ_TEST_FTS_MARKER: markerPath },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const childLogs = Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    const childExit = await child.exited;
    const [childOutput, childError] = await childLogs;
    if (!fs.existsSync(markerPath)) {
      throw new Error(`FTS kill helper exited ${childExit}: ${childOutput}\n${childError}`);
    }
    expect(fs.readFileSync(markerPath, "utf-8")).toBe("fts-inserted");
    expect(childExit).not.toBe(0);

    const afterCrash = createWorkspaceRepository(workspaceRoot);
    const afterChunks = await afterCrash.queryRaw(
      "SELECT id, content_hash FROM chunks ORDER BY id",
    );
    const fts = await afterCrash.queryRaw(
      `SELECT count(*) AS rows, count(DISTINCT rowid) AS ids,
        sum(rowid NOT IN (SELECT fts_key FROM chunks)) AS orphans FROM chunks_search`,
    );
    const triggers = await afterCrash.queryRaw(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
    );
    expect(afterChunks).toEqual(beforeChunks);
    expect(Number(fts[0]?.rows)).toBe(beforeChunks.length);
    expect(Number(fts[0]?.ids)).toBe(beforeChunks.length);
    expect(Number(fts[0]?.orphans ?? 0)).toBe(0);
    expect(triggers).toHaveLength(3);

    const beforeOpen = await afterCrash.queryRaw(
      "SELECT max(rowid) AS max_rowid FROM chunks_search",
    );
    closeAllWorkspaceDbs();
    const startedAt = performance.now();
    const reopened = createWorkspaceRepository(workspaceRoot);
    const elapsedMs = performance.now() - startedAt;
    const afterOpen = await reopened.queryRaw("SELECT max(rowid) AS max_rowid FROM chunks_search");
    expect(afterOpen[0]?.max_rowid).toBe(beforeOpen[0]?.max_rowid);
    expect(elapsedMs).toBeLessThan(500);
  }, 60_000);

  it("keeps FTS rows in sync when an incremental index replaces one of two files", async () => {
    const changedPath = path.join(workspaceRoot, "changed.ts");
    fs.writeFileSync(changedPath, "export function changed() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "stable.ts"),
      "export function stable() { return 2; }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);
    await indexWorkspace({ workspaceId: workspace.id });

    fs.writeFileSync(changedPath, "export function changed() { return 12345; }\n");
    const summary = await indexWorkspace({ workspaceId: workspace.id });
    expect(summary.filesUpdated).toBe(1);
    const rows = await repo.queryRaw(
      `SELECT (SELECT count(*) FROM chunks) AS chunks,
        count(*) AS rows, count(DISTINCT rowid) AS ids,
        sum(rowid NOT IN (SELECT fts_key FROM chunks)) AS orphans FROM chunks_search`,
    );
    const triggers = await repo.queryRaw(
      "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*'",
    );
    expect(Number(rows[0]?.rows)).toBe(Number(rows[0]?.chunks));
    expect(Number(rows[0]?.ids)).toBe(Number(rows[0]?.chunks));
    expect(Number(rows[0]?.orphans ?? 0)).toBe(0);
    expect(triggers).toHaveLength(3);

    const beforeOpen = await repo.queryRaw("SELECT max(rowid) AS max_rowid FROM chunks_search");
    closeAllWorkspaceDbs();
    const startedAt = performance.now();
    const reopened = createWorkspaceRepository(workspaceRoot);
    const elapsedMs = performance.now() - startedAt;
    const afterOpen = await reopened.queryRaw("SELECT max(rowid) AS max_rowid FROM chunks_search");
    expect(afterOpen[0]?.max_rowid).toBe(beforeOpen[0]?.max_rowid);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("never executes a legacy brain.config file from the indexed repository", async () => {
    const marker = path.join(workspaceRoot, "config-code-ran.txt");
    fs.writeFileSync(
      path.join(workspaceRoot, "brain.config.ts"),
      `Bun.write(${JSON.stringify(marker)}, "ran");\nexport default { retrieval: {} };\n`,
    );
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export const a = 1;\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await Bun.sleep(50);

    expect(fs.existsSync(marker)).toBe(false);
  });

  it("never modifies agent instructions while indexing or reindexing", async () => {
    const instructionsPath = path.join(workspaceRoot, "AGENTS.md");
    const instructions = "# User-owned instructions\n\nKeep this unchanged.\n";
    fs.writeFileSync(instructionsPath, instructions);
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await indexWorkspace({ workspaceId: workspace.id });
    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });

    expect(fs.readFileSync(instructionsPath, "utf-8")).toBe(instructions);
  });

  it("preserves memories and run history across full reindex", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });

    await repo.insertMemory({ title: "test-mem", content: "hello", source: "test" });
    await repo.insertQueryLog({ query: "test", mode: "fts", resultCount: 1 });

    expect(await repo.queryRaw("SELECT count(*) AS c FROM memories")).toEqual([{ c: 1 }]);
    expect(await repo.queryRaw("SELECT count(*) AS c FROM query_logs")).toEqual([{ c: 1 }]);
    const runsBefore = await repo.queryRaw("SELECT count(*) AS c FROM index_runs");
    const runsBeforeCount = Number(runsBefore[0].c);

    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function rebuiltNeedle() {}\n");
    await indexWorkspace({ workspaceId: workspace.id, mode: "full" });
    // Search must work on this connection, without reopening the DB to repair FTS.
    expect((await repo.fullTextSearch("rebuiltNeedle", 5)).map((hit) => hit.path)).toEqual([
      "a.ts",
    ]);

    expect(await repo.queryRaw("SELECT count(*) AS c FROM memories")).toEqual([{ c: 1 }]);
    expect(await repo.queryRaw("SELECT count(*) AS c FROM query_logs")).toEqual([{ c: 1 }]);
    const runsAfter = await repo.queryRaw("SELECT count(*) AS c FROM index_runs");
    expect(Number(runsAfter[0].c)).toBe(runsBeforeCount + 1);

    const docs = await repo.queryRaw("SELECT count(*) AS c FROM documents");
    expect(Number(docs[0].c)).toBe(1);
  });

  it("builds TS file and symbol nodes with valid chunk refIds", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "helper.ts"),
      "export function helper() { return 1; }\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { helper } from './helper';\nexport function caller() { return helper(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    // File nodes exist
    const fileNodes = await repo.queryRaw(
      `SELECT label, ref_id FROM graph_nodes WHERE type = 'file' ORDER BY label`,
    );
    expect(fileNodes.map((n: any) => n.label)).toContain("caller.ts");
    expect(fileNodes.map((n: any) => n.label)).toContain("helper.ts");

    // Symbol nodes exist with refId pointing to chunks (not documents)
    const symbolNodes = await repo.queryRaw(
      `SELECT label, ref_id FROM graph_nodes WHERE type = 'symbol' ORDER BY label`,
    );
    const helperNode = symbolNodes.find((n: any) => n.label === "helper");
    const callerNode = symbolNodes.find((n: any) => n.label === "caller");
    expect(helperNode).toBeTruthy();
    expect(callerNode).toBeTruthy();

    // refId should point to a chunk ID, not a document ID
    if (helperNode && helperNode.ref_id) {
      const chunkMatch = await repo.queryRaw(`SELECT count(*) AS c FROM chunks WHERE id = ?`, [
        helperNode.ref_id,
      ]);
      expect(Number(chunkMatch[0].c)).toBe(1);
    }

    // codeContext returns callers with source snippets
    const context = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(context.callers).toContainEqual(expect.objectContaining({ symbol: "caller" }));
    expect(context.symbol?.snippet).toContain("function helper");
  });

  it("creates imports edge from caller to target", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "target.ts"),
      "export function target() { return 1; }\n",
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { target } from './target';\nexport function caller() { return target(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const importEdges = await repo.queryRaw(
      `SELECT count(*) AS count
       FROM graph_edges edge
       JOIN graph_nodes source ON source.id = edge.from_node_id
       JOIN graph_nodes target ON target.id = edge.to_node_id
       WHERE edge.type = 'imports' AND source.label = 'caller.ts' AND target.label = 'target.ts'`,
    );
    expect(importEdges).toEqual([{ count: 1 }]);
  });

  it("isolates same-basename workspaces in graph cache", async () => {
    // Two workspaces whose root directories have the same basename
    const parentA = fs.mkdtempSync(path.join(os.tmpdir(), "openez-basename-"));
    const parentB = fs.mkdtempSync(path.join(os.tmpdir(), "openez-basename-"));
    const rootA = path.join(parentA, "project");
    const rootB = path.join(parentB, "project");
    fs.mkdirSync(rootA, { recursive: true });
    fs.mkdirSync(rootB, { recursive: true });

    try {
      fs.writeFileSync(path.join(rootA, "mod.ts"), "export function alpha() { return 1; }\n");
      fs.writeFileSync(path.join(rootB, "mod.ts"), "export function beta() { return 1; }\n");

      const wsA = await createRegistryRepository().ensureWorkspace({ rootPath: rootA });
      const wsB = await createRegistryRepository().ensureWorkspace({ rootPath: rootB });

      await indexWorkspace({ workspaceId: wsA.id });
      await indexWorkspace({ workspaceId: wsB.id });
      await ensureGraphReady(wsA.id);
      await ensureGraphReady(wsB.id);

      const repoA = createWorkspaceRepository(rootA);
      const repoB = createWorkspaceRepository(rootB);

      const symbolsA = await repoA.queryRaw(`SELECT label FROM graph_nodes WHERE type = 'symbol'`);
      const symbolsB = await repoB.queryRaw(`SELECT label FROM graph_nodes WHERE type = 'symbol'`);

      expect(symbolsA.map((s: any) => s.label)).toContain("alpha");
      expect(symbolsA.map((s: any) => s.label)).not.toContain("beta");
      expect(symbolsB.map((s: any) => s.label)).toContain("beta");
      expect(symbolsB.map((s: any) => s.label)).not.toContain("alpha");
    } finally {
      closeAllWorkspaceDbs();
      fs.rmSync(parentA, { recursive: true, force: true });
      fs.rmSync(parentB, { recursive: true, force: true });
    }
  });

  it("handles concurrent graph readiness checks without duplicates", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    fs.writeFileSync(path.join(workspaceRoot, "b.ts"), "export function b() { return a(); }\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    const repo = createWorkspaceRepository(workspaceRoot);

    await indexWorkspace({ workspaceId: workspace.id });

    // Two concurrent calls should share the same build promise
    await Promise.all([ensureGraphReady(workspace.id), ensureGraphReady(workspace.id)]);

    // One file node per path (no duplicates)
    const fileNodes = await repo.queryRaw(
      `SELECT label FROM graph_nodes WHERE type = 'file' ORDER BY label`,
    );
    expect(fileNodes.filter((n: any) => n.label === "a.ts")).toHaveLength(1);
    expect(fileNodes.filter((n: any) => n.label === "b.ts")).toHaveLength(1);

    // No duplicate symbol nodes
    const symbolNodes = await repo.queryRaw(
      `SELECT label, count(*) AS c FROM graph_nodes WHERE type = 'symbol' GROUP BY label`,
    );
    for (const sym of symbolNodes) {
      expect(Number((sym as any).c)).toBe(1);
    }

    // Every edge references existing nodes
    const edges = await repo.queryRaw(
      `SELECT e.from_node_id, e.to_node_id
       FROM graph_edges e
       WHERE NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.from_node_id)
          OR NOT EXISTS (SELECT 1 FROM graph_nodes n WHERE n.id = e.to_node_id)`,
    );
    expect(edges).toHaveLength(0);
  });

  it("invalidates stale call edge after reindex", async () => {
    const helperPath = path.join(workspaceRoot, "helper.ts");
    fs.writeFileSync(helperPath, "export function helper() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { helper } from './helper';\nexport function caller() { return helper(); }\n",
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const contextBefore = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextBefore.callers).toHaveLength(1);

    // Change caller to call a different function
    fs.writeFileSync(helperPath, "export function renamed() { return 1; }\n");
    fs.writeFileSync(
      path.join(workspaceRoot, "caller.ts"),
      "import { renamed } from './helper';\nexport function caller() { return renamed(); }\n",
    );
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    // Old call edge (caller -> helper) should be gone
    const contextAfter = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "helper",
      hops: 1,
    });
    expect(contextAfter.symbol).toBeFalsy();

    // New call edge (caller -> renamed) should be present
    const contextRenamed = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "renamed",
      hops: 1,
    });
    expect(contextRenamed.callers).toContainEqual(expect.objectContaining({ symbol: "caller" }));
  });

  it("removes deleted files from FTS in a deletion-only incremental run", async () => {
    const fns = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => `export function ${prefix}${i}() { return ${i}; }`).join(
        "\n",
      );
    fs.writeFileSync(path.join(workspaceRoot, "keep.ts"), fns("keepFn", 30));
    fs.writeFileSync(path.join(workspaceRoot, "gone.ts"), fns("goneFn", 30));
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await waitForFts(workspace.id);
    const repo = createWorkspaceRepository(workspaceRoot);
    const goneKeys = (
      await repo.queryRaw("SELECT fts_key FROM chunks WHERE document_id = ?", [
        (await repo.getDocumentByPath("gone.ts"))!.id,
      ])
    ).map((row) => row.fts_key);
    expect(goneKeys.length).toBeGreaterThan(0);

    const triggers = () =>
      repo.queryRaw(
        "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name GLOB 'chunks_search_*' ORDER BY name",
      );
    const before = await triggers();
    expect(before).toHaveLength(3);
    fs.unlinkSync(path.join(workspaceRoot, "gone.ts"));
    await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    expect(await triggers()).toEqual(before);

    const count = async (sql: string, params: unknown[] = []) =>
      Number((await repo.queryRaw(sql, params))[0]!.c);
    const marks = goneKeys.map(() => "?").join(",");
    expect(
      await count(`SELECT count(*) c FROM chunks_search WHERE rowid IN (${marks})`, goneKeys),
    ).toBe(0);
    expect(await count("SELECT count(*) c FROM chunks_search")).toBe(
      await count("SELECT count(*) c FROM chunks"),
    );
    expect(
      await count(
        "SELECT count(*) c FROM chunks_search WHERE rowid NOT IN (SELECT fts_key FROM chunks)",
      ),
    ).toBe(0);
    expect(
      (await repo.fullTextSearch("keepFn7", 5)).some((hit) => hit.content.includes("keepFn7")),
    ).toBe(true);

    // A later bulk write must still keep FTS in step.
    fs.writeFileSync(path.join(workspaceRoot, "added.ts"), "export function addedLater() {}\n");
    await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    await waitForFts(workspace.id);
    expect((await repo.fullTextSearch("addedLater", 5)).length).toBeGreaterThan(0);
    expect(await count("SELECT count(*) c FROM chunks_search")).toBe(
      await count("SELECT count(*) c FROM chunks"),
    );
  });

  it("resolves waitForFts for a registered workspace ID", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    // waitForFts should resolve immediately (FTS build already completed)
    await expect(waitForFts(workspace.id)).resolves.toBeUndefined();
  });

  it("preserves exact token counting after indexing", async () => {
    // Record an exact BPE count for text whose count differs from the
    // Math.ceil(length / 4) approximation.
    const sample = "The tokenizer must leave fast mode after indexing.";
    const exact = countTokens(sample);
    expect(exact).not.toBe(Math.ceil(sample.length / 4));

    fs.writeFileSync(path.join(workspaceRoot, "a.ts"), "export function a() { return 1; }\n");
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });

    // After indexing, exact BPE counting must be unchanged — indexing no
    // longer mutates global token-counting state.
    expect(countTokens(sample)).toBe(exact);
  });

  it("keeps token counting exact when indexing fails early (missing workspace ID)", async () => {
    const sample = "The tokenizer must leave fast mode after indexing.";
    const exact = countTokens(sample);
    expect(exact).not.toBe(Math.ceil(sample.length / 4));

    // No workspaceId and no rootPath — throws before runId is created.
    await expect(indexWorkspace({})).rejects.toThrow();

    // Token counting must remain exact even after an early indexing error.
    expect(countTokens(sample)).toBe(exact);
  });

  it("graphs nested functions and class methods as first-class symbols", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "symbols.ts"),
      [
        "function outer() { function inner() { helper(); } inner(); }",
        "class Service { run() { helper(); } }",
        "function helper() {}",
      ].join("\n"),
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    // `outer.inner` (nested function) should have a calls edge to `helper`.
    const innerNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "outer.inner",
      depth: 1,
    });
    expect(innerNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "outer.inner", to: "helper", type: "calls" }),
    );

    // `Service.run` (class method) should have a calls edge to `helper`.
    const methodNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "Service.run",
      depth: 1,
    });
    expect(methodNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "Service.run", to: "helper", type: "calls" }),
    );
  });

  it("resolves duplicate nested function calls to the correct lexical scope", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "shadow.ts"),
      [
        "function outer() { function helper() { deep(); } helper(); }",
        "function helper() {}",
        "function deep() {}",
      ].join("\n"),
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    // `outer` calls `helper` — graph should resolve to `outer.helper` (nested),
    // not the top-level `helper`, because of lexical scope.
    const outerNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "outer",
      depth: 1,
    });
    expect(outerNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "outer", to: "outer.helper", type: "calls" }),
    );

    // `outer.helper` calls `deep`
    const nestedNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "outer.helper",
      depth: 1,
    });
    expect(nestedNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "outer.helper", to: "deep", type: "calls" }),
    );
  });

  it("resolves calls from a nested sibling through its parent lexical scope", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "nested-siblings.ts"),
      [
        "function outer() {",
        "  function helper() {}",
        "  function worker() { helper(); }",
        "  worker();",
        "}",
        "function helper() {}",
      ].join("\n"),
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const workerNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "outer.worker",
      depth: 1,
    });
    expect(workerNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "outer.worker", to: "outer.helper", type: "calls" }),
    );
  });

  it("persists anonymous callback and this-method call edges", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "callback-service.ts"),
      [
        "function outer(items: number[]) { items.map(() => helper()); }",
        "function helper() {}",
        "class Service { run() { this.save(); } save() {} }",
      ].join("\n"),
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });

    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);

    const outerNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "outer",
      depth: 1,
    });
    expect(outerNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "outer", to: "helper", type: "calls" }),
    );

    const serviceNeighbors = await graphNeighbors({
      workspaceId: workspace.id,
      label: "Service.run",
      depth: 1,
    });
    expect(serviceNeighbors.edges).toContainEqual(
      expect.objectContaining({ from: "Service.run", to: "Service.save", type: "calls" }),
    );
  });

  it("indexes Ruby files with symbols and require_relative import edges", async () => {
    fs.mkdirSync(path.join(workspaceRoot, "lib"), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceRoot, "lib", "user.rb"),
      [
        "class User",
        "  def greet(name)",
        '    puts "Hello"',
        "  end",
        "",
        "  def self.admin?",
        "    true",
        "  end",
        "end",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(workspaceRoot, "lib", "helper.rb"),
      [
        'require_relative "./user"',
        "",
        "module Helper",
        "  def self.process(user)",
        "    user.greet",
        "  end",
        "end",
      ].join("\n"),
    );

    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const repo = createWorkspaceRepository(workspaceRoot);

    // helper.rb should have an import edge to user.rb
    const importEdges = await repo.queryRaw(
      `SELECT count(*) AS c FROM graph_edges e
       JOIN graph_nodes n ON n.id = e.from_node_id
       WHERE e.type = 'imports' AND n.label = 'lib/helper.rb'`,
    );
    expect(Number(importEdges[0]?.c ?? 0)).toBe(1);

    // User class symbol should exist
    const userSymbol = await repo.queryRaw(
      `SELECT label FROM graph_nodes
       WHERE type = 'symbol' AND label = 'User::greet'`,
    );
    expect(userSymbol.length).toBeGreaterThan(0);
  });

  it("indexes SCSS and Slim files via FallbackParser with no symbols", async () => {
    fs.writeFileSync(path.join(workspaceRoot, "app.scss"), ".container { max-width: 1200px; }\n");
    fs.writeFileSync(path.join(workspaceRoot, "index.slim"), "h1 Welcome\np Hello\n");

    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const repo = createWorkspaceRepository(workspaceRoot);

    const scssDoc = await repo.getDocumentByPath("app.scss");
    expect(scssDoc).not.toBeNull();
    const scssChunks = await repo.getChunksByDocument(scssDoc!.id);
    expect(scssChunks.length).toBeGreaterThanOrEqual(1);

    const slimDoc = await repo.getDocumentByPath("index.slim");
    expect(slimDoc).not.toBeNull();
    const slimChunks = await repo.getChunksByDocument(slimDoc!.id);
    expect(slimChunks.length).toBeGreaterThanOrEqual(1);

    // No symbol nodes for SCSS/Slim
    const symbolNodes = await repo.queryRaw(
      `SELECT count(*) AS c FROM graph_nodes WHERE type = 'symbol'`,
    );
    expect(Number(symbolNodes[0]?.c ?? 0)).toBe(0);
  });

  it("makes top-level describe blocks searchable through FTS", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "elbowArrow.test.tsx"),
      [
        'describe("elbow arrow routing", () => {',
        '  it("routes around obstacles", () => {',
        "    expect(1).toBe(1);",
        "  });",
        "});",
      ].join("\n"),
    );
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await waitForFts(workspace.id);

    const results = await createWorkspaceRepository(workspaceRoot).fullTextSearch("elbow", 10);
    expect(results.some((result) => result.content.includes("elbow arrow routing"))).toBe(true);
  });
});
