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
import { ensureGraphReady } from "../packages/indexer/src/graph-service";
import { indexWorkspace } from "../packages/indexer/src/index-workspace";

let registryRoot: string;
let workspaceRoot: string;

beforeEach(() => {
  registryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-stable-ids-registry-"));
  workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-stable-ids-workspace-"));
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

interface NodeRow {
  id: string;
  label: string;
}
interface EdgeRow {
  id: string;
  from_node_id: string;
  to_node_id: string;
}
const rowsById = <T extends { id: string }>(rows: T[]) => new Map(rows.map((row) => [row.id, row]));

async function graphRows() {
  const repo = createWorkspaceRepository(workspaceRoot);
  return {
    nodes: rowsById((await repo.queryRaw("SELECT * FROM graph_nodes")) as unknown as NodeRow[]),
    edges: rowsById((await repo.queryRaw("SELECT * FROM graph_edges")) as unknown as EdgeRow[]),
  };
}

describe("stable graph ids", () => {
  it("keeps unchanged rows across rebuilds and writes only what changed", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "a.ts"),
      'import { b } from "./b";\nexport function a() { return b(); }\n',
    );
    fs.writeFileSync(path.join(workspaceRoot, "b.ts"), "export function b() { return 1; }\n");
    fs.writeFileSync(path.join(workspaceRoot, "c.ts"), "export function c() { return 2; }\n");
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const first = await graphRows();
    expect(first.nodes.size).toBeGreaterThan(0);

    // Edit a.ts (new symbol calling b) and delete c.ts, then rebuild.
    fs.writeFileSync(
      path.join(workspaceRoot, "a.ts"),
      'import { b } from "./b";\nexport function a() { return b(); }\nexport function a2() { return b(); }\n',
    );
    fs.rmSync(path.join(workspaceRoot, "c.ts"));
    await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    await ensureGraphReady(workspace.id);
    const second = await graphRows();

    const labels = (rows: Map<string, NodeRow>) =>
      [...rows.values()].map((row) => row.label).sort();
    expect(labels(second.nodes)).toContain("a2");
    expect(labels(second.nodes)).not.toContain("c");
    expect(labels(second.nodes)).not.toContain("c.ts");

    // b.ts and its symbol did not change: same ids, rows untouched (timestamps kept).
    for (const [id, row] of first.nodes) {
      if (row.label !== "b" && row.label !== "b.ts") continue;
      expect(second.nodes.get(id)).toEqual(row);
    }
    // Edges from unchanged files keep their id and row. (The indexer itself deletes the changed
    // file's outgoing edges before the graph build re-adds them.)
    const unchangedFrom = [...first.nodes.values()]
      .filter((row) => row.label === "b" || row.label === "b.ts")
      .map((row) => row.id);
    const kept = [...first.edges.values()].filter((row) =>
      unchangedFrom.includes(row.from_node_id),
    );
    expect(kept.length).toBeGreaterThan(0);
    for (const row of kept) expect(second.edges.get(row.id)).toEqual(row);
    // No edge points at a node that is gone.
    for (const edge of second.edges.values()) {
      expect(second.nodes.has(edge.from_node_id)).toBe(true);
      expect(second.nodes.has(edge.to_node_id)).toBe(true);
    }
  });

  it("rebuilding unchanged content keeps every row as it was", async () => {
    fs.writeFileSync(
      path.join(workspaceRoot, "x.ts"),
      "export function x() { return y(); }\nfunction y() { return 1; }\n",
    );
    const registry = createRegistryRepository();
    const workspace = await registry.ensureWorkspace({ rootPath: workspaceRoot });
    await indexWorkspace({ workspaceId: workspace.id });
    await ensureGraphReady(workspace.id);
    const first = await graphRows();

    // Touching the file forces a new index generation and graph build with identical content.
    fs.writeFileSync(path.join(workspaceRoot, "other.md"), "# notes\n");
    await indexWorkspace({ workspaceId: workspace.id, mode: "incremental" });
    await ensureGraphReady(workspace.id);
    const second = await graphRows();

    for (const [id, row] of first.nodes) expect(second.nodes.get(id)).toEqual(row);
    for (const [id, row] of first.edges) expect(second.edges.get(id)).toEqual(row);
  });
});
