import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { codeContext } from "../packages/core/src/graph";
import {
  closeAllWorkspaceDbs,
  closeRegistryDb,
  createRegistryRepository,
  createWorkspaceRepository,
} from "../packages/db/src/sqlite/index";
import { splitGraphReference } from "../packages/db/src/sqlite/graph-traversal-ops";

let tempRoot: string;
let workspaceRoot: string;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openez-callers-"));
  workspaceRoot = path.join(tempRoot, "ws");
  fs.mkdirSync(workspaceRoot);
  process.env.AI_MEMORY_REGISTRY_DB_PATH = path.join(tempRoot, "registry.sqlite");
  closeRegistryDb();
});

afterEach(() => {
  closeAllWorkspaceDbs();
  closeRegistryDb();
  fs.rmSync(tempRoot, { recursive: true, force: true });
  delete process.env.AI_MEMORY_REGISTRY_DB_PATH;
});

async function symbol(
  repo: ReturnType<typeof createWorkspaceRepository>,
  label: string,
  filePath: string,
): Promise<string> {
  return repo.upsertGraphNode({
    type: "symbol",
    label,
    refId: `${filePath}#${label}`,
    metadata: JSON.stringify({ filePath, startLine: 1 }),
  });
}

/** A busy file: `target` is defined in a file that also defines and imports
 *  many things, and has more callers than the traversal limit. */
async function buildBusyGraph(repo: ReturnType<typeof createWorkspaceRepository>) {
  const file = await repo.upsertGraphNode({ type: "file", label: "src/target.ts" });
  const target = await symbol(repo, "target", "src/target.ts");
  await repo.insertEdge({ fromNodeId: file, toNodeId: target, type: "defines" });
  for (let index = 0; index < 30; index++) {
    const imported = await repo.upsertGraphNode({ type: "file", label: `src/dep${index}.ts` });
    await repo.insertEdge({ fromNodeId: target, toNodeId: imported, type: "imports" });
  }
  for (let index = 0; index < 30; index++) {
    const callee = await symbol(repo, `callee${index}`, "src/target.ts");
    await repo.insertEdge({ fromNodeId: target, toNodeId: callee, type: "calls" });
  }
  for (let index = 0; index < 40; index++) {
    const caller = await symbol(repo, `caller${index}`, `src/caller${index}.ts`);
    await repo.insertEdge({ fromNodeId: caller, toNodeId: target, type: "calls" });
  }
  return { target };
}

describe("graph callers", () => {
  it("gives each edge type and direction its own limit", async () => {
    const repo = createWorkspaceRepository(workspaceRoot);
    const { target } = await buildBusyGraph(repo);

    const neighbors = await repo.graphNeighbors(target, 1, 10);
    const incomingCalls = neighbors.edges.filter(
      (edge) => edge.type === "calls" && edge.to_node_id === target,
    );
    const outgoingCalls = neighbors.edges.filter(
      (edge) => edge.type === "calls" && edge.from_node_id === target,
    );
    expect(incomingCalls).toHaveLength(10);
    expect(outgoingCalls).toHaveLength(10);
    expect(neighbors.edges.some((edge) => edge.type === "imports")).toBe(true);
  });

  it("filters edge types in the query, not after the limit", async () => {
    const repo = createWorkspaceRepository(workspaceRoot);
    const { target } = await buildBusyGraph(repo);

    const neighbors = await repo.graphNeighbors(target, 1, 25, { edgeTypes: ["calls"] });
    expect(neighbors.edges.every((edge) => edge.type === "calls")).toBe(true);
    expect(neighbors.edges.filter((edge) => edge.to_node_id === target)).toHaveLength(25);
  });

  it("seeds every symbol that shares a label", async () => {
    const repo = createWorkspaceRepository(workspaceRoot);
    const first = await symbol(repo, "render", "src/a.ts");
    const second = await symbol(repo, "render", "src/b.ts");
    const callerA = await symbol(repo, "useA", "src/use-a.ts");
    const callerB = await symbol(repo, "useB", "src/use-b.ts");
    await repo.insertEdge({ fromNodeId: callerA, toNodeId: first, type: "calls" });
    await repo.insertEdge({ fromNodeId: callerB, toNodeId: second, type: "calls" });

    const labels = (await repo.graphNeighbors("render", 1)).nodes.map((node) => node.label);
    expect(labels).toEqual(expect.arrayContaining(["useA", "useB"]));
    expect(repo.findGraphNodes("src/b.ts#render").map((node) => node.id)).toEqual([second]);
    expect(repo.findGraphNodes("src/b.ts:render").map((node) => node.id)).toEqual([second]);
  });

  it("splits path-qualified references", () => {
    expect(splitGraphReference("src/a.ts#render")).toEqual({
      path: "src/a.ts",
      label: "render",
      separator: "#",
    });
    expect(splitGraphReference("src/a.ts:render")).toEqual({
      path: "src/a.ts",
      label: "render",
      separator: ":",
    });
    expect(splitGraphReference("src/a.c++:12")).toEqual({
      path: "src/a.c++",
      label: "12",
      separator: ":",
    });
    expect(splitGraphReference("Scene::render")).toEqual({ label: "Scene::render" });
    expect(splitGraphReference("render")).toEqual({ label: "render" });
  });

  it("codeContext returns every caller and callee, with totals", async () => {
    const repo = createWorkspaceRepository(workspaceRoot);
    await buildBusyGraph(repo);
    const workspace = await createRegistryRepository().ensureWorkspace({
      rootPath: workspaceRoot,
    });

    const context = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "target",
      limit: 200,
      maxTokens: 20000,
    });
    expect(context.symbol?.label).toBe("target");
    expect(context.callers).toHaveLength(40);
    expect(context.callees).toHaveLength(30);
    expect(context.totalCallers).toBe(40);
    expect(context.totalCallees).toBe(30);

    // A small limit still returns both directions.
    const small = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "target",
      limit: 5,
    });
    expect(small.callers.length).toBeGreaterThan(0);
    expect(small.callees.length).toBeGreaterThan(0);
    expect(small.totalCallers).toBe(40);
  });

  it("codeContext picks the most-called definition and lists the others", async () => {
    const repo = createWorkspaceRepository(workspaceRoot);
    const rarely = await symbol(repo, "render", "src/a.ts");
    const often = await symbol(repo, "render", "src/b.ts");
    const inTest = await symbol(repo, "render", "src/__tests__/render.test.ts");
    for (let index = 0; index < 3; index++) {
      const caller = await symbol(repo, `useB${index}`, `src/use-b${index}.ts`);
      await repo.insertEdge({ fromNodeId: caller, toNodeId: often, type: "calls" });
    }
    for (let index = 0; index < 5; index++) {
      const caller = await symbol(repo, `testCaller${index}`, "src/__tests__/render.test.ts");
      await repo.insertEdge({ fromNodeId: caller, toNodeId: inTest, type: "calls" });
    }
    const caller = await symbol(repo, "useA", "src/use-a.ts");
    await repo.insertEdge({ fromNodeId: caller, toNodeId: rarely, type: "calls" });
    const workspace = await createRegistryRepository().ensureWorkspace({
      rootPath: workspaceRoot,
    });

    const context = await codeContext({ workspaceId: workspace.id, symbolOrPath: "render" });
    expect(context.symbol?.path).toBe("src/b.ts");
    expect(context.callers).toHaveLength(3);
    expect(context.otherDefinitions?.map((entry) => entry.path)).toEqual([
      "src/a.ts",
      "src/__tests__/render.test.ts",
    ]);

    const pinned = await codeContext({
      workspaceId: workspace.id,
      symbolOrPath: "src/a.ts#render",
    });
    expect(pinned.symbol?.path).toBe("src/a.ts");
    expect(pinned.callers.map((entry) => entry.symbol)).toEqual(["useA"]);
    expect(pinned.otherDefinitions).toBeUndefined();
  });
});
