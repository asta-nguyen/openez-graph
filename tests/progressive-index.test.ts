import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite";
import {
  getIndexingProgress,
  indexWorkspace,
  readIndexProgress,
} from "../packages/indexer/src/index-workspace";

let root: string;
const FILES = 200;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "openez-progressive-")));
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(root, "registry.sqlite");
  process.env.EMBEDDING_PROVIDER = "none";
  closeRegistryDb();
  closeAllWorkspaceDbs();
  fs.mkdirSync(path.join(root, "src"));
  for (let index = 0; index < FILES; index++) {
    fs.writeFileSync(
      path.join(root, "src", `f${index}.ts`),
      `export function handler${index}() {\n  return ${index};\n}\n`,
    );
  }
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
  delete process.env.EMBEDDING_PROVIDER;
});

describe("first index", () => {
  it("commits files in batches while parsing, so search answers before it finishes", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: root });
    const repo = createWorkspaceRepository(root);
    const seen: Array<{ documents: number; done: number; pending: number; stored?: number }> = [];
    let searchedEarly = false;
    const summary = await indexWorkspace({
      workspaceId: workspace.id,
      onProgress: async () => {
        const progress = getIndexingProgress(workspace.id);
        if (!progress) return;
        const documents = await repo.getDocumentCount();
        seen.push({
          documents,
          done: progress.done,
          pending: progress.pending.size,
          stored: readIndexProgress(repo)?.done,
        });
        if (!searchedEarly && documents > 0 && documents < FILES) {
          const [committed] = await repo.queryRaw("SELECT path FROM documents LIMIT 1");
          const name = path.basename(String(committed!.path), ".ts").replace("f", "handler");
          expect((await repo.fullTextSearch(name, 5)).length).toBeGreaterThan(0);
          searchedEarly = true;
        }
      },
    });

    expect(summary.filesUpdated).toBe(FILES);
    expect(await repo.getDocumentCount()).toBe(FILES);
    // Some progress report saw a partly written index, consistent with the progress counts.
    const partial = seen.filter((entry) => entry.documents > 0 && entry.documents < FILES);
    expect(partial.length).toBeGreaterThan(0);
    // Worker replies arriving on separate ticks must not each force a tiny commit.
    expect(partial.every((entry) => entry.done % 32 === 0)).toBe(true);
    for (const entry of seen) {
      expect(entry.documents).toBe(entry.done);
      // Stored for other processes in the same commit as the files.
      expect(entry.stored).toBe(entry.documents);
      expect(entry.pending).toBe(FILES - entry.done);
    }
    expect(searchedEarly).toBe(true);
    expect(getIndexingProgress(workspace.id)).toBeNull();
    expect(readIndexProgress(repo)).toBeNull();
  }, 60_000);

  it("updates an existing index in one transaction", async () => {
    const workspace = await createRegistryRepository().ensureWorkspace({ rootPath: root });
    await indexWorkspace({ workspaceId: workspace.id });
    fs.writeFileSync(path.join(root, "src", "f1.ts"), "export function changed() {}\n");
    let progressSeen = false;
    await indexWorkspace({
      workspaceId: workspace.id,
      onProgress: () => {
        if (getIndexingProgress(workspace.id)) progressSeen = true;
      },
    });
    expect(progressSeen).toBe(false);
    expect(
      (await createWorkspaceRepository(root).fullTextSearch("changed", 5)).map((hit) => hit.path),
    ).toEqual(["src/f1.ts"]);
  }, 60_000);
});
